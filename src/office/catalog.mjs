// 报价/义务/附件版本目录与签认生命周期。
// 一个子项版本用 `${item}:${version}` 唯一标识；binds 指向其依赖的公共条款版本。
import { HttpError, ms } from './util.mjs';
import { verifyCredential, verifyMandate } from './directory.mjs';

export const itemRef = (row) => `${row.item}:${row.version}`;

export function findItem(store, lot, proposal, ref) {
  const [item, versionText] = ref.split(':');
  const version = Number(versionText);
  const row = store.state.catalog.find(
    (x) => x.lot === lot && x.proposal === proposal && x.item === item && x.version === version);
  if (!row) throw new HttpError(404, 'item-version-not-found', ref);
  return row;
}

// 一个子项版本的完整依赖闭包（直接 + 间接绑定的公共条款）。
export function dependencyClosure(store, lot, proposal, ref, seen = new Set()) {
  if (seen.has(ref)) return [];
  seen.add(ref);
  const row = findItem(store, lot, proposal, ref);
  const result = [];
  for (const dep of row.binds) {
    result.push(dep, ...dependencyClosure(store, lot, proposal, dep, seen));
  }
  return [...new Set(result)];
}

// 发布一个新版本。若公共条款升版，所有把旧版纳入依赖闭包的签认都要失效；
// 若只是某成员自己的子项升版，只影响引用该子项的签认，与别家无关。
export function publishItemVersion(store, input, at) {
  const required = ['lot', 'proposal', 'item', 'owner', 'privateClass'];
  for (const key of required) {
    if (input[key] === undefined) throw new HttpError(400, 'catalog-field-missing', `缺少字段 ${key}`);
  }
  const sameItem = store.state.catalog
    .filter((x) => x.lot === input.lot && x.proposal === input.proposal && x.item === input.item)
    .sort((a, b) => b.version - a.version);
  const version = input.version ?? ((sameItem[0]?.version ?? 0) + 1);
  if (sameItem.some((x) => x.version === version)) {
    throw new HttpError(409, 'item-version-exists', `${input.item}:${version}`);
  }
  const row = {
    lot: input.lot,
    proposal: input.proposal,
    item: input.item,
    version,
    owner: input.owner,
    binds: input.binds ?? [],
    amountCents: input.amountCents ?? 0,
    privateClass: input.privateClass,
    contentRef: input.contentRef ?? null,
    publishedAt: at,
  };
  for (const dep of row.binds) findItem(store, row.lot, row.proposal, dep);
  store.state.catalog.push(row);
  return { row, invalidated: invalidateByVersionChange(store, row, at) };
}

// 版本变更后计算失效的旧签认。
function invalidateByVersionChange(store, row, at) {
  const ref = itemRef(row);
  const invalidated = [];
  for (const conf of store.state.confirmations) {
    if (conf.status !== 'active') continue;
    if (conf.proposal !== row.proposal) continue;
    // 公共条款（owner=lead）升版：依赖该条款（任一新旧版本号）的成员签认全部失效。
    // 成员自有子项升版：只失效精确属于该子项的签认，与别家无关。
    const touched = row.owner === 'lead'
      ? conf.boundRefs.some((bound) => bound.startsWith(`${row.item}:`))
      : conf.itemRef.startsWith(`${row.item}:`);
    if (touched) {
      conf.status = 'invalid';
      conf.invalidatedAt = at;
      conf.invalidation = {
        reason: row.owner === 'lead' ? 'common-clause-revised' : 'own-item-revised',
        changedRef: ref,
      };
      invalidated.push(conf.confirmation);
    }
  }
  return invalidated;
}

// 成员法人侧的签认：落到具体子项版本及其依赖的公共条款版本。
// 证件证明"人属于该机构"，授权书证明"机构允许此人签此包"，两者缺一不可。
export function signItem(store, params) {
  const { consortiumId, ref, person, credential, at } = params;
  const consortium = mustFindConsortium(store, consortiumId);
  const window = findWindow(store, consortium.lot);
  const row = findItem(store, consortium.lot, consortium.proposal, ref);
  if (ms(at) >= ms(window.receiptUntil)) {
    throw new HttpError(409, 'window-closed', '受理窗口已关闭，不能新增签认');
  }
  const cred = verifyCredential(store, { credential, person, at });
  if (!cred.ok) throw new HttpError(403, cred.reason, credential);
  if (cred.org !== row.owner) {
    throw new HttpError(403, 'not-item-owner', `该子项属于 ${row.owner}，不能由 ${cred.org} 签认`);
  }
  const mandate = verifyMandate(store, {
    organization: cred.org, person, action: 'sign', packageId: consortium.lot, at,
  });
  if (!mandate.ok) throw new HttpError(403, mandate.reason, ref);

  const member = consortium.members.find((m) => m.org === cred.org);
  if (!member) throw new HttpError(409, 'org-not-in-consortium', cred.org);
  if (member.formationStatus !== 'confirmed') {
    throw new HttpError(409, 'formation-not-confirmed', `${cred.org} 尚未在受理服务确认组队`);
  }

  const duplicate = store.state.confirmations.find(
    (c) => c.consortiumId === consortiumId && c.itemRef === ref && c.status === 'active');
  if (duplicate) throw new HttpError(409, 'confirmation-exists', ref);

  const boundRefs = [ref, ...dependencyClosure(store, consortium.lot, consortium.proposal, ref)];
  const record = {
    confirmation: `CF-${store.state.confirmations.length + 1}`,
    consortiumId,
    lot: consortium.lot,
    proposal: consortium.proposal,
    itemRef: ref,
    boundRefs: [...new Set(boundRefs)],
    org: cred.org,
    person,
    credential,
    credentialEvidenceAt: cred.evidence.validityAt,
    mandate: mandate.mandate.mandate,
    privateClassAtSign: row.privateClass,
    signedAt: at,
    status: 'active',
    invalidatedAt: null,
    invalidation: null,
  };
  store.state.confirmations.push(record);
  return record;
}

// 成员撤回自己的签认（独立 withdraw 权限）；已取得回执的历史递交保留当时快照。
export function withdrawConfirmation(store, params) {
  const { confirmationId, person, credential, at, reason = 'member-withdrew' } = params;
  const conf = store.state.confirmations.find((c) => c.confirmation === confirmationId);
  if (!conf) throw new HttpError(404, 'confirmation-not-found', confirmationId);
  const cred = verifyCredential(store, { credential, person, at });
  if (!cred.ok || cred.org !== conf.org) throw new HttpError(403, 'withdraw-denied', confirmationId);
  const mandate = verifyMandate(store, {
    organization: conf.org, person, action: 'withdraw', packageId: conf.lot, at,
  });
  if (!mandate.ok) throw new HttpError(403, mandate.reason, confirmationId);
  if (conf.status === 'active') {
    conf.status = 'withdrawn';
    conf.invalidatedAt = at;
    conf.invalidation = { reason };
  }
  return conf;
}

// 动态重算一份签认此刻是否仍有效，并给出失效原因。
// 显式状态（withdrawn/invalid）保持不变；active 的签认实时核对证件、授权与组队状态。
export function evaluateConfirmation(store, conf, at) {
  if (conf.status !== 'active') {
    return { ok: false, reason: conf.invalidation?.reason ?? conf.status };
  }
  const cred = verifyCredential(store, {
    credential: conf.credential, person: conf.person, at,
  });
  if (!cred.ok) return { ok: false, reason: cred.reason };
  const mandate = verifyMandate(store, {
    organization: conf.org, person: conf.person, action: 'sign',
    packageId: conf.lot, at,
  });
  if (!mandate.ok) return { ok: false, reason: mandate.reason };
  const consortium = store.state.consortiums.find((c) => c.consortiumId === conf.consortiumId);
  const member = consortium?.members.find((m) => m.org === conf.org);
  if (!member || member.formationStatus !== 'confirmed') {
    return { ok: false, reason: 'formation-not-confirmed' };
  }
  // 依赖闭包中的任一公共条款在 at 之前已发布新版本，旧确认不自动跟过来。
  // 发布时刻晚于 at 的新版本不影响当时的判断（事后才出现的修订不能追溯否定）。
  for (const ref of conf.boundRefs) {
    const [item] = ref.split(':');
    const latest = store.state.catalog
      .filter((x) => x.lot === conf.lot && x.proposal === conf.proposal && x.item === item)
      .filter((x) => !x.publishedAt || ms(x.publishedAt) <= ms(at))
      .sort((a, b) => b.version - a.version)[0];
    if (latest && itemRef(latest) !== ref && latest.owner === 'lead') {
      return { ok: false, reason: 'common-clause-revised', reSignRef: itemRef(latest) };
    }
  }
  return { ok: true, reason: null };
}

// 把 active 但实时已不成立的签认落库为 invalid（用于成员追踪页面展示失效原因）。
export function materializeInvalidations(store, at) {
  const changed = [];
  for (const conf of store.state.confirmations) {
    if (conf.status !== 'active') continue;
    const result = evaluateConfirmation(store, conf, at);
    if (!result.ok) {
      conf.status = 'invalid';
      conf.invalidatedAt = at;
      conf.invalidation = { reason: result.reason, reSignRef: result.reSignRef ?? null };
      changed.push(conf);
    }
  }
  if (changed.length > 0) store.markDirty?.();
  return changed;
}

// 成员视角：签过哪些条款、是否还有效、失效原因、应补签哪个版本。
export function memberTrack(store, org, at) {
  materializeInvalidations(store, at);
  return store.state.confirmations
    .filter((c) => c.org === org)
    .map((c) => {
      const [item] = c.itemRef.split(':');
      const latest = store.state.catalog
        .filter((x) => x.lot === c.lot && x.proposal === c.proposal && x.item === item)
        .sort((a, b) => b.version - a.version)[0];
      return {
        confirmation: c.confirmation,
        itemRef: c.itemRef,
        boundRefs: c.boundRefs,
        signedAt: c.signedAt,
        status: c.status,
        invalidation: c.invalidation,
        shouldReSign: c.status !== 'active' && latest ? itemRef(latest) : null,
      };
    });
}

// ---------- 联合体与窗口 ----------

export function findWindow(store, lot) {
  const window = store.state.windows.find((w) => w.lot === lot);
  if (!window) throw new HttpError(404, 'window-not-found', lot);
  return window;
}

export function mustFindConsortium(store, consortiumId) {
  const consortium = store.state.consortiums.find((c) => c.consortiumId === consortiumId);
  if (!consortium) throw new HttpError(404, 'consortium-not-found', consortiumId);
  return consortium;
}

// 各法人在受理服务确认组队；证件与授权只证明归属与经办权，组队仍必须由法人在此确认。
export function confirmFormation(store, params) {
  const { consortiumId, org, person, credential, at, sharedWith = [] } = params;
  const consortium = mustFindConsortium(store, consortiumId);
  const cred = verifyCredential(store, { credential, person, at });
  if (!cred.ok) throw new HttpError(403, cred.reason, credential);
  if (cred.org !== org) throw new HttpError(403, 'org-credential-mismatch', org);
  const mandate = verifyMandate(store, {
    organization: org, person, action: 'sign', packageId: consortium.lot, at,
  });
  if (!mandate.ok) throw new HttpError(403, mandate.reason, org);
  const member = consortium.members.find((m) => m.org === org);
  if (!member) throw new HttpError(409, 'org-not-in-consortium', org);
  member.formationStatus = 'confirmed';
  member.confirmedAt = at;
  member.shareToOffice = [...new Set(sharedWith)];
  return consortium;
}

// 法人撤回组队确认。尚未取得回执的在途递交随之失效；已受理的结果保留原凭证范围。
export function withdrawFormation(store, params) {
  const { consortiumId, org, person, credential, at } = params;
  const consortium = mustFindConsortium(store, consortiumId);
  const cred = verifyCredential(store, { credential, person, at });
  if (!cred.ok || cred.org !== org) throw new HttpError(403, 'formation-withdraw-denied', org);
  const member = consortium.members.find((m) => m.org === org);
  if (!member) throw new HttpError(404, 'member-not-found', org);
  member.formationStatus = 'withdrawn';
  member.withdrawnAt = at;
  const affected = [];
  for (const dispatch of store.state.dispatches) {
    if (dispatch.consortiumId !== consortiumId) continue;
    if (dispatch.state === 'in-transit' || dispatch.state === 'draft') {
      dispatch.state = 'aborted';
      dispatch.abortReason = 'formation-withdrawn';
      dispatch.abortedAt = at;
      affected.push(dispatch.dispatchId);
    }
  }
  return { consortium, abortedDispatches: affected };
}
