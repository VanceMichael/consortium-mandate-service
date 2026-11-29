// 信任目录与证件解析。
// 受理方只承认"信任目录内的签发方"；同一 nativeOrg 会在不同 issuer 域里重复出现，
// 因此主体身份必须由 (issuer, nativeOrg) 共同确定，不能只看对端编号。
import { HttpError, ms, withinRightOpen } from './util.mjs';

// 某签发域在时刻 at 是否被受理方信任。
export function issuerTrustedAt(directory, issuer, nativeOrg, at) {
  return directory.some((row) =>
    row.issuer === issuer &&
    row.nativeOrg === nativeOrg &&
    withinRightOpen(row.enabledFrom, row.enabledUntil, at));
}

// 由目录锚点把签发域主体翻译成本地机构号。
export function resolveOrg(directory, issuer, nativeOrg, at) {
  const hit = directory.find((row) =>
    row.issuer === issuer &&
    row.nativeOrg === nativeOrg &&
    withinRightOpen(row.enabledFrom, row.enabledUntil, at));
  return hit?.org ?? null;
}

// 取一份证件在某时刻的最新已知状态。证据按 validityAt 升序，取不晚于 at 的最后一条。
export function credentialStatusAt(store, credentialId, at) {
  const rows = store.state.credentials
    .filter((row) => row.credential === credentialId && ms(row.validityAt) <= ms(at))
    .sort((a, b) => ms(a.validityAt) - ms(b.validityAt));
  if (rows.length === 0) {
    return { status: 'unknown', evidence: null };
  }
  const evidence = rows.at(-1);
  return { status: evidence.status, evidence };
}

// 完整校验：某证件在 at 时刻能否证明 person 属于某机构。
// 返回 { ok, org, reason, evidence }，调用方据此决定能否经办/签认。
export function verifyCredential(store, { credential, person, at }) {
  const { status, evidence } = credentialStatusAt(store, credential, at);
  if (!evidence) {
    return { ok: false, org: null, reason: 'credential-evidence-missing' };
  }
  if (status !== 'valid') {
    return { ok: false, org: null, reason: `credential-${status}`, evidence };
  }
  if (evidence.person !== person) {
    return { ok: false, org: null, reason: 'person-mismatch', evidence };
  }
  if (!issuerTrustedAt(store.state.directory, evidence.issuer, evidence.nativeOrg, at)) {
    return { ok: false, org: null, reason: 'issuer-not-trusted', evidence };
  }
  const org = resolveOrg(store.state.directory, evidence.issuer, evidence.nativeOrg, at);
  if (!org) return { ok: false, org: null, reason: 'org-unresolved', evidence };
  return { ok: true, org, reason: null, evidence };
}

// 授权校验：机构在 at 时刻是否允许 person 做 action、覆盖 package 范围。
// allows 是动作集合；packages 是征集范围；activeUntil 为右开终点。
export function verifyMandate(store, { organization, person, action, packageId, at }) {
  const mandate = store.state.mandates.find((row) =>
    row.organization === organization &&
    row.person === person &&
    withinRightOpen(row.activeFrom, row.activeUntil, at));
  if (!mandate) return { ok: false, reason: 'mandate-missing-or-expired', mandate: null };
  if (!rowAllows(mandate, action)) return { ok: false, reason: 'action-out-of-mandate', mandate };
  if (!mandate.packages.includes(packageId)) return { ok: false, reason: 'package-out-of-mandate', mandate };
  return { ok: true, reason: null, mandate };
}

// 授权书动作词彼此独立：upload 只够递材料，不含 dispatch/sign 承诺动作。
const ACTION_ALIASES = {
  prepare: ['prepare'],
  sign: ['sign'],
  dispatch: ['dispatch'],
  upload: ['upload'],
  withdraw: ['withdraw'],
};

function rowAllows(mandate, action) {
  const granted = new Set(mandate.allows.flatMap((word) => ACTION_ALIASES[word] ?? [word]));
  return granted.has(action);
}

// 登记/替换一份授权书；重复编号视为修订，旧版保留在 history 中供复核。
export function upsertMandate(store, input) {
  const required = ['mandate', 'organization', 'person', 'issuedBy', 'allows', 'packages', 'activeFrom'];
  for (const key of required) {
    if (input[key] === undefined) throw new HttpError(400, 'mandate-field-missing', `缺少字段 ${key}`);
  }
  const record = { activeUntil: null, ...input };
  const idx = store.state.mandates.findIndex((row) => row.mandate === record.mandate);
  if (idx >= 0) {
    const old = store.state.mandates[idx];
    store.state.mandates[idx] = record;
    return { mandate: record, superseded: old };
  }
  store.state.mandates.push(record);
  return { mandate: record, superseded: null };
}

// 法人撤权：记录撤权时刻。已在有效授权下取得网关接收时刻的递交不受影响（在接受时单独快照）。
export function revokeMandate(store, mandateId, revokedAt, reason = 'legal-revocation') {
  const mandate = store.state.mandates.find((row) => row.mandate === mandateId);
  if (!mandate) throw new HttpError(404, 'mandate-not-found', mandateId);
  if (mandate.activeUntil !== null && ms(mandate.activeUntil) <= ms(revokedAt)) {
    return mandate; // 已失效，重复撤权保持原终点
  }
  mandate.activeUntil = revokedAt;
  mandate.revocation = { at: revokedAt, reason };
  return mandate;
}

// 写入一条签发域证据，同 (credential, validityAt) 重复报送时要求状态一致，否则标记冲突。
export function recordCredentialEvidence(store, row) {
  const dup = store.state.credentials.find(
    (x) => x.credential === row.credential && x.validityAt === row.validityAt);
  if (dup) {
    if (dup.status !== row.status) {
      dup.conflict = { incoming: row.status, at: new Date().toISOString() };
      return { record: dup, conflict: true };
    }
    return { record: dup, conflict: false };
  }
  const record = { ...row };
  store.state.credentials.push(record);
  return { record, conflict: false };
}
