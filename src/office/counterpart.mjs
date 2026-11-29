// 外部对端适配：把本地演练对端（partner.mjs）的 feeds/exchange 协议
// 翻译成办公室内部证据。受理侧可通过 PARTNER_URL 接续不同机构的演练凭证与网关回执，
// 对端不可达时退回已缓存证据，不阻断本地业务。
import { recordCredentialEvidence } from './directory.mjs';
import { recordGateway } from './gateway.mjs';

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error(`对端返回 ${response.status}`);
  return response.json();
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  return { http: response.status, body: await response.json() };
}

// 全量拉取签发域证据 feed 并入库。网关回执属于强时序证据，默认只拉签发域；
// 显式传入 ingestIntake=true 时才把 intake 报送送入受理状态机（找不到流水会挂待核实）。
export async function syncFeeds(store, baseUrl, { ingestIntake = false } = {}) {
  const summary = { issuerStatus: 0, gateway: 0, unreachable: null };
  try {
    const issuerFeed = await getJson(`${baseUrl}/feeds/issuer-status`);
    for (const row of issuerFeed.records ?? []) {
      recordCredentialEvidence(store, { ...row, source: 'partner-feed' });
      summary.issuerStatus += 1;
    }
    if (ingestIntake) {
      const intakeFeed = await getJson(`${baseUrl}/feeds/intake`);
      for (const row of intakeFeed.records ?? []) {
        recordGateway(store, { ...row, source: 'partner-feed' });
        summary.gateway += 1;
      }
    }
  } catch (error) {
    summary.unreachable = String(error.message ?? error);
  }
  return summary;
}

// 按 exchange 协议逐次读取一条流水的回执，直到拿到最终状态，再交给状态机。
export async function pullExchange(store, baseUrl, source, op, ref, dispatchId) {
  const replies = [];
  let last;
  for (let i = 0; i < 6; i += 1) {
    last = await postJson(`${baseUrl}/exchange/${source}`, { op, ref });
    replies.push(last);
    const state = last.body.state;
    if (state === 'received' || state === 'unconfirmed') break;
  }
  const body = last.body;
  if (source === 'intake') {
    recordGateway(store, {
      dispatch: dispatchId ?? ref,
      receipt: body.receipt ?? null,
      proposal: body.proposal ?? null,
      acceptedAt: body.acceptedAt ?? null,
      reportedAt: new Date().toISOString(),
      state: body.state,
      reason: body.reason,
      source: 'partner-exchange',
      ref,
    });
  } else if (source === 'issuer') {
    // 签发域撤权查询结果登记为一条 revoked 证据。
    recordCredentialEvidence(store, {
      credential: ref,
      issuer: body.issuer,
      nativeOrg: body.nativeOrg,
      person: null,
      validityAt: body.revokedAt,
      status: 'revoked',
      source: 'partner-exchange',
    });
  }
  return { replies: replies.map((r) => ({ http: r.http, body: r.body })), applied: body };
}
