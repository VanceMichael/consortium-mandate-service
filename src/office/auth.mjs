// 会话与可见性控制。
// 三类会话：
//  - operator：经办会话，绑定机构/个人/证件，按机构边界隔离；
//  - review：评审会话，只能看真实受理且 privateClass=review 的材料；
//  - officer：受理办公室会话，可复核全部证据链。
// 所有资料读取都过审计日志；成员撤回联系方式或经办人调岗后，旧会话立即失效，
// 且任何会话都不能跨机构查出别家密件。
import { randomUUID } from 'node:crypto';
import { HttpError, ms } from './util.mjs';
import { verifyCredential } from './directory.mjs';

export function createOperatorSession(store, params) {
  const { person, credential, at } = params;
  const result = verifyCredential(store, { credential, person, at });
  if (!result.ok) throw new HttpError(403, result.reason, credential);
  const session = {
    token: `tok-op-${randomUUID()}`,
    kind: 'operator',
    org: result.org,
    person,
    credential,
    createdAt: at,
    revokedAt: null,
  };
  store.state.sessions ??= [];
  store.state.sessions.push(session);
  return session;
}

export function createOfficerSession(store, at) {
  const session = { token: `tok-officer-${randomUUID()}`, kind: 'officer', createdAt: at, revokedAt: null };
  store.state.sessions ??= [];
  store.state.sessions.push(session);
  return session;
}

export function issueReviewToken(store, consortiumId, at, scope = 'review-class') {
  const token = {
    token: `tok-review-${randomUUID()}`,
    kind: 'review',
    consortiumId,
    scope,
    issuedAt: at,
    revokedAt: null,
  };
  store.state.reviewTokens.push(token);
  return token;
}

function findSession(store, token) {
  return (store.state.sessions ?? []).find((s) => s.token === token)
    ?? store.state.reviewTokens.find((s) => s.token === token)
    ?? null;
}

// 每次请求鉴权：经办会话要实时复核证件，证件被撤/调岗即失效。
export function authenticate(store, request, at) {
  const token = request.headers['x-office-token'];
  if (!token) throw new HttpError(401, 'token-required', '缺少 x-office-token');
  const session = findSession(store, token);
  if (!session) throw new HttpError(401, 'session-unknown', '会话不存在');
  if (session.revokedAt && ms(session.revokedAt) <= ms(at)) {
    throw new HttpError(401, 'session-revoked', '会话已被撤回');
  }
  if (session.kind === 'operator') {
    const check = verifyCredential(store, {
      credential: session.credential, person: session.person, at,
    });
    if (!check.ok) throw new HttpError(401, 'credential-no-longer-valid', check.reason);
    if (check.org !== session.org) throw new HttpError(401, 'org-binding-changed', '证件归属已变化');
  }
  return session;
}

export function requireKind(session, ...kinds) {
  if (!kinds.includes(session.kind)) {
    throw new HttpError(403, 'forbidden-session-kind', `需要 ${kinds.join('/')} 会话`);
  }
}

export function requireOrg(session, org) {
  if (session.kind === 'officer') return;
  if (session.kind !== 'operator' || session.org !== org) {
    throw new HttpError(403, 'cross-org-access-denied', `不能访问 ${org} 的资料`);
  }
}

// 资料可见性分级：
//  members     仅联合体成员机构与受理台可见；
//  issuer-only 仅签发域/受理台可见，评审侧拿不到内容；
//  review      真实受理后可进入评审包。
// 另外成员可撤回自己资料对受理方的公开授权（accessGrants 记录）。
export function assertContentVisible(store, params) {
  const { session, ownerOrg, privateClass, consortiumId, at } = params;
  const grantRevoked = store.state.accessGrants.some(
    (g) => g.org === ownerOrg && g.consortiumId === consortiumId &&
      g.kind === 'content-access' && ms(g.revokedAt) <= ms(at));

  if (session.kind === 'officer') {
    audit(store, { at, session: session.token, action: 'officer-read', ownerOrg, privateClass });
    return;
  }
  if (session.kind === 'review') {
    if (privateClass !== 'review' || grantRevoked) {
      audit(store, { at, session: session.token, action: 'review-denied', ownerOrg, privateClass });
      throw new HttpError(403, 'not-visible-to-review', `${privateClass} 资料不对评审公开`);
    }
    audit(store, { at, session: session.token, action: 'review-read', ownerOrg, privateClass });
    return;
  }
  // 经办会话：只能看本机构，或同联合体内 privateClass=members 的共享资料。
  if (session.org === ownerOrg) {
    audit(store, { at, session: session.token, action: 'operator-read-own', ownerOrg, privateClass });
    return;
  }
  if (privateClass === 'members' && !grantRevoked && inSameConsortium(store, session.org, ownerOrg, consortiumId)) {
    audit(store, { at, session: session.token, action: 'operator-read-shared', ownerOrg, privateClass });
    return;
  }
  audit(store, { at, session: session.token, action: 'operator-denied', ownerOrg, privateClass });
  throw new HttpError(403, 'cross-org-access-denied', '别家密件不可查');
}

function inSameConsortium(store, orgA, orgB, consortiumId) {
  const consortium = store.state.consortiums.find((c) => c.consortiumId === consortiumId);
  if (!consortium) return false;
  const orgs = consortium.members.map((m) => m.org);
  return orgs.includes(orgA) && orgs.includes(orgB);
}

// 成员撤回资料公开（如联系方式撤回）。只影响此后读取，不修改已受理快照。
export function revokeContentAccess(store, params) {
  const { consortiumId, org, at, reason = 'contact-withdrawn' } = params;
  const grant = {
    grantId: `GRANT-${store.state.accessGrants.length + 1}`,
    consortiumId,
    org,
    kind: 'content-access',
    revokedAt: at,
    reason,
  };
  store.state.accessGrants.push(grant);
  return grant;
}

export function revokeSession(store, token, at) {
  const session = findSession(store, token);
  if (!session) throw new HttpError(404, 'session-not-found', token);
  session.revokedAt = at;
  return session;
}

export function audit(store, entry) {
  store.state.audit.push({ at: entry.at, ...entry });
  store.markDirty?.();
}
