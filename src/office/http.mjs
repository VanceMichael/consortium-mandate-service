// 受理办公室 HTTP 服务：纯 Node 标准库，路由集中在此，业务规则在目录/网关/鉴权模块。
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { HttpError, ms, readJson, send } from './util.mjs';
import {
  recordCredentialEvidence, revokeMandate, upsertMandate,
} from './directory.mjs';
import {
  confirmFormation, evaluateConfirmation, findItem, memberTrack, mustFindConsortium,
  publishItemVersion, signItem, withdrawConfirmation, withdrawFormation,
} from './catalog.mjs';
import {
  buildReviewPackage, createDispatch, leadDashboard, recordGateway,
  resolveHold, withdrawAcceptedItem,
} from './gateway.mjs';
import {
  assertContentVisible, authenticate, createOfficerSession, createOperatorSession,
  issueReviewToken, requireKind, requireOrg, revokeContentAccess, revokeSession,
} from './auth.mjs';
import { pullExchange, syncFeeds } from './counterpart.mjs';

export function createOffice(store, config = {}) {
  const partnerUrl = config.partnerUrl ?? process.env.PARTNER_URL ?? 'http://127.0.0.1:8080';
  const routes = [];
  function route(method, pattern, handler, options = {}) {
    // :name 参数编译成非贪婪捕获组，避免吞掉后续路径段。
    const paramNames = [...pattern.matchAll(/:([a-z]+)/g)].map((m) => m[1]);
    const source = pattern.replaceAll(/:([a-z]+)/g, '([^/]+)');
    routes.push({
      method, pattern: new RegExp(`^${source}$`), handler, options, paramNames,
    });
  }

  // ---------- 健康/会话 ----------
  route('GET', '/health', () => ({ status: 'ok', service: 'intake-office' }), { auth: false });

  route('POST', '/sessions/operator', async (req, body, ctx) => {
    const session = createOperatorSession(store, { ...body, at: ctx.at });
    await store.save();
    return session;
  }, { auth: false });

  route('POST', '/sessions/officer', async (req, body, ctx) => {
    // 演练环境用 OFFICER_SECRET 做最小保护；未配置时仅本地监听可用。
    const secret = process.env.OFFICER_SECRET;
    if (secret && body.secret !== secret) {
      throw new HttpError(403, 'bad-officer-secret', '受理台口令不正确');
    }
    return createOfficerSession(store, ctx.at);
  }, { auth: false, officerToken: true });

  route('POST', '/sessions/review', async (req, body, ctx) => {
    requireKind(ctx.session, 'officer');
    const token = issueReviewToken(store, body.consortiumId, ctx.at);
    await store.save();
    return token;
  });

  route('GET', '/sessions/me', async (req, body, ctx) => ctx.session);

  route('POST', '/sessions/revoke', async (req, body, ctx) => {
    requireKind(ctx.session, 'officer');
    const result = revokeSession(store, body.token, ctx.at);
    await store.save();
    return result;
  });

  // ---------- 信任目录/证件/授权 ----------
  route('GET', '/directory', async (req, body, ctx) => {
    requireKind(ctx.session, 'officer');
    return { anchors: store.state.directory };
  });

  route('GET', '/credentials', async (req, body, ctx) => {
    requireKind(ctx.session, 'officer');
    return { records: store.state.credentials };
  });

  route('POST', '/evidence/issuer', async (req, body, ctx) => {
    requireKind(ctx.session, 'officer');
    const result = recordCredentialEvidence(store, { ...body, source: 'manual' });
    await store.save();
    return result;
  });

  route('POST', '/mandates', async (req, body, ctx) => {
    requireKind(ctx.session, 'officer');
    const result = upsertMandate(store, body);
    await store.save();
    return result;
  });

  route('POST', '/mandates/revoke', async (req, body, ctx) => {
    requireKind(ctx.session, 'officer');
    const mandate = revokeMandate(store, body.mandate, body.at ?? ctx.at, body.reason);
    await store.save();
    return mandate;
  });

  // ---------- 外部对端 ----------
  route('POST', '/counterpart/sync', async (req, body, ctx) => {
    requireKind(ctx.session, 'officer');
    const summary = await syncFeeds(store, body.partnerUrl ?? partnerUrl, {
      ingestIntake: body.ingestIntake === true,
    });
    await store.save();
    return summary;
  });

  route('POST', '/counterpart/exchange', async (req, body, ctx) => {
    requireKind(ctx.session, 'officer');
    const result = await pullExchange(
      store, body.partnerUrl ?? partnerUrl, body.source, body.op, body.ref, body.dispatchId);
    await store.save();
    return result;
  });

  // ---------- 窗口/版本目录 ----------
  route('GET', '/windows', async () => ({ windows: store.state.windows }), { auth: false });

  route('GET', '/catalog', async (req, body, ctx) => {
    const url = new URL(req.url, 'http://office');
    const lot = url.searchParams.get('lot');
    const proposal = url.searchParams.get('proposal');
    const rows = store.state.catalog.filter(
      (x) => (!lot || x.lot === lot) && (!proposal || x.proposal === proposal));
    return { items: rows };
  });

  route('POST', '/catalog', async (req, body, ctx) => {
    requireKind(ctx.session, 'officer');
    const result = publishItemVersion(store, body, ctx.at);
    await store.save();
    return result;
  });

  // ---------- 联合体 ----------
  route('POST', '/consortiums', async (req, body, ctx) => {
    requireKind(ctx.session, 'officer');
    const consortium = {
      consortiumId: `CON-${store.state.consortiums.length + 1}`,
      lot: body.lot,
      proposal: body.proposal,
      leadOrg: body.leadOrg,
      members: body.members.map((org) => ({
        org,
        formationStatus: 'pending',
        confirmedAt: null,
        withdrawnAt: null,
        shareToOffice: [],
      })),
      createdAt: ctx.at,
    };
    store.state.consortiums.push(consortium);
    await store.save();
    return consortium;
  });

  route('GET', '/consortiums/:id', async (req, body, ctx, params) => {
    const consortium = mustFindConsortium(store, params.id);
    // 牵头人看板只对联合体成员机构与受理台开放，但不要求属于每一个成员。
    if (ctx.session.kind === 'operator' &&
      !consortium.members.some((m) => m.org === ctx.session.org)) {
      throw new HttpError(403, 'cross-org-access-denied', '非联合体成员不能查看看板');
    }
    return leadDashboard(store, consortium.consortiumId, ctx.at);
  });

  route('POST', '/consortiums/:id/formation', async (req, body, ctx, params) => {
    const consortium = mustFindConsortium(store, params.id);
    requireOrg(ctx.session, body.org);
    const result = confirmFormation(store, {
      consortiumId: consortium.consortiumId,
      org: body.org,
      person: ctx.session.person,
      credential: ctx.session.credential,
      at: ctx.at,
      sharedWith: body.shareToOffice,
    });
    await store.save();
    return result;
  });

  route('POST', '/consortiums/:id/formation/withdraw', async (req, body, ctx, params) => {
    const consortium = mustFindConsortium(store, params.id);
    requireOrg(ctx.session, body.org);
    const result = withdrawFormation(store, {
      consortiumId: consortium.consortiumId,
      org: body.org,
      person: ctx.session.person,
      credential: ctx.session.credential,
      at: ctx.at,
    });
    await store.save();
    return result;
  });

  route('POST', '/consortiums/:id/access/withdraw', async (req, body, ctx, params) => {
    const consortium = mustFindConsortium(store, params.id);
    requireOrg(ctx.session, body.org);
    const grant = revokeContentAccess(store, {
      consortiumId: consortium.consortiumId, org: body.org, at: ctx.at, reason: body.reason,
    });
    await store.save();
    return grant;
  });

  // ---------- 签认 ----------
  route('POST', '/consortiums/:id/confirmations', async (req, body, ctx, params) => {
    const record = signItem(store, {
      consortiumId: params.id,
      ref: body.itemRef,
      person: ctx.session.person,
      credential: ctx.session.credential,
      at: ctx.at,
    });
    await store.save();
    return record;
  });

  route('GET', '/consortiums/:id/confirmations', async (req, body, ctx, params) => {
    const consortium = mustFindConsortium(store, params.id);
    const rows = store.state.confirmations.filter((c) => c.consortiumId === consortium.consortiumId);
    // 经办会话只能看本机构签认；受理台可看全部并附实时有效性。
    const visible = ctx.session.kind === 'officer'
      ? rows
      : rows.filter((c) => c.org === ctx.session.org);
    return {
      confirmations: visible.map((c) => ({
        ...c,
        currentValidity: ctx.session.kind === 'officer'
          ? evaluateConfirmation(store, c, ctx.at)
          : undefined,
      })),
    };
  });

  route('POST', '/confirmations/:cid/withdraw', async (req, body, ctx, params) => {
    const result = withdrawConfirmation(store, {
      confirmationId: params.cid,
      person: ctx.session.person,
      credential: ctx.session.credential,
      at: ctx.at,
      reason: body.reason,
    });
    await store.save();
    return result;
  });

  route('GET', '/members/me/track', async (req, body, ctx) => {
    requireKind(ctx.session, 'operator');
    return {
      org: ctx.session.org,
      tracking: memberTrack(store, ctx.session.org, ctx.at),
    };
  });

  // ---------- 递交与网关 ----------
  route('POST', '/consortiums/:id/dispatches', async (req, body, ctx, params) => {
    const dispatch = createDispatch(store, {
      consortiumId: params.id,
      itemRefs: body.itemRefs,
      person: ctx.session.person,
      credential: ctx.session.credential,
      externalRef: body.externalRef,
      at: ctx.at,
    });
    await store.save();
    return dispatch;
  });

  route('GET', '/consortiums/:id/dispatches', async (req, body, ctx, params) => {
    const consortium = mustFindConsortium(store, params.id);
    if (ctx.session.kind === 'operator') {
      const member = consortium.members.find((m) => m.org === ctx.session.org);
      if (!member) throw new HttpError(403, 'cross-org-access-denied', '非联合体成员');
    }
    return {
      dispatches: store.state.dispatches.filter((d) => d.consortiumId === consortium.consortiumId),
    };
  });

  route('POST', '/gateway/records', async (req, body, ctx, params) => {
    requireKind(ctx.session, 'officer');
    const record = recordGateway(store, { ...body, source: 'manual' });
    await store.save();
    return record;
  });

  route('POST', '/dispatches/:did/withdraw-item', async (req, body, ctx, params) => {
    const dispatch = store.state.dispatches.find((d) => d.dispatchId === params.did);
    if (!dispatch) throw new HttpError(404, 'dispatch-not-found', params.did);
    const result = withdrawAcceptedItem(store, {
      consortiumId: dispatch.consortiumId,
      ref: body.itemRef,
      person: ctx.session.person,
      credential: ctx.session.credential,
      at: ctx.at,
    });
    await store.save();
    return result;
  });

  route('GET', '/holds', async (req, body, ctx) => {
    requireKind(ctx.session, 'officer');
    return { holds: store.state.holds };
  });

  route('POST', '/holds/:hid/resolve', async (req, body, ctx, params) => {
    requireKind(ctx.session, 'officer');
    const hold = resolveHold(store, params.hid, body, ctx.at);
    await store.save();
    return hold;
  });

  // ---------- 评审包与资料内容 ----------
  route('GET', '/consortiums/:id/review-package', async (req, body, ctx, params) => {
    const consortium = mustFindConsortium(store, params.id);
    if (ctx.session.kind === 'review' && ctx.session.consortiumId !== consortium.consortiumId) {
      throw new HttpError(403, 'review-token-scope-mismatch', consortium.consortiumId);
    }
    requireKind(ctx.session, 'officer', 'review');
    const pkg = buildReviewPackage(store, consortium.consortiumId, ctx.at);
    // 评审令牌只能看到 review 类条目，且成员已撤回公开授权的内容也要剔除；
    // 受理台同时可见密件分级与完整证据（复核需要，不受撤回影响）。
    if (ctx.session.kind === 'review') {
      const visible = pkg.reviewItems.filter((item) => {
        const row = findItem(store, consortium.lot, consortium.proposal, item.itemRef);
        const revoked = store.state.accessGrants.some(
          (g) => g.org === row.owner && g.consortiumId === consortium.consortiumId &&
            ms(g.revokedAt) <= ms(ctx.at));
        return !revoked;
      });
      return {
        ...pkg,
        items: visible,
        reviewItems: visible,
        committedOrgs: [...new Set(visible.map((x) => x.agreedBy))].sort(),
      };
    }
    return pkg;
  });

  route('GET', '/consortiums/:id/items/:ref/content', async (req, body, ctx, params) => {
    const consortium = mustFindConsortium(store, params.id);
    const ref = decodeURIComponent(params.ref);
    const row = findItem(store, consortium.lot, consortium.proposal, ref);
    assertContentVisible(store, {
      session: ctx.session,
      ownerOrg: row.owner,
      privateClass: row.privateClass,
      consortiumId: consortium.consortiumId,
      at: ctx.at,
    });
    if (ctx.session.kind === 'review') {
      const pkg = buildReviewPackage(store, consortium.consortiumId, ctx.at);
      if (!pkg.reviewItems.some((x) => x.itemRef === ref)) {
        throw new HttpError(403, 'not-accepted-for-review', '该版本未形成有效受理');
      }
    }
    await store.markDirty?.();
    return {
      itemRef: ref,
      owner: row.owner,
      privateClass: row.privateClass,
      contentRef: row.contentRef,
      amountCents: row.amountCents,
      binds: row.binds,
    };
  });

  route('GET', '/audit', async (req, body, ctx) => {
    requireKind(ctx.session, 'officer');
    return { audit: store.state.audit };
  });

  async function handler(request, response) {
    try {
      const url = new URL(request.url, 'http://office');
      if (request.method === 'GET' && url.pathname === '/health') {
        return send(response, 200, { status: 'ok', service: 'intake-office' });
      }
      const at = request.headers['x-drill-time'] || process.env.DRILL_CLOCK || new Date().toISOString();
      store.dirty = false; // 每个请求独立计脏，确保本次审计/状态变更被落盘
      const body = ['POST', 'PUT', 'PATCH'].includes(request.method) ? await readJson(request) : {};
      const match = routes.find((r) => r.method === request.method && r.pattern.test(url.pathname));
      if (!match) return send(response, 404, { error: '找不到此入口', path: url.pathname });

      let session = null;
      if (match.options.auth !== false) {
        session = authenticate(store, request, at);
        if (match.options.officerToken) requireKind(session, 'officer');
      }
      const params = extractParams(match, url.pathname);
      const result = await match.handler(request, body, { at, session, store }, params);
      if (store.dirty) await store.save();
      return send(response, 200, result);
    } catch (error) {
      // 拒绝访问也可能写了审计日志，尽力落盘后再回错误。
      if (store.dirty) {
        try { await store.save(); } catch { /* 忽略审计落盘失败 */ }
      }
      if (error instanceof HttpError) {
        return send(response, error.status, { error: error.code, detail: error.detail ?? null });
      }
      return send(response, 500, { error: 'internal-error', detail: String(error?.message ?? error) });
    }
  }

  return createServer((req, res) => {
    handler(req, res).catch((error) => send(res, 500, { error: 'internal-error', detail: String(error) }));
  });
}

function extractParams(match, pathname) {
  const values = match.pattern.exec(pathname).slice(1);
  return Object.fromEntries(match.paramNames.map((name, i) => [name, values[i]]));
}
