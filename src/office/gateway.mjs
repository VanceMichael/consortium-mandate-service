// 受理网关对接与受理判定。
// 关键时间语义：网关可能先报"在途"，后补"回执"。最终受理只以可证明的接收时刻
// (acceptedAt)、该时刻有效的签认与受理规则为准；接收时刻未知或证据冲突时不得送评审。
import { HttpError, ms, timeLte, withinRightOpen } from './util.mjs';
import { verifyCredential, verifyMandate } from './directory.mjs';
import {
  evaluateConfirmation, findItem, findWindow, itemRef, materializeInvalidations, mustFindConsortium,
} from './catalog.mjs';

// 承诺级递交授权：dispatch 或 sign 都可提交自家已签子项；
// 只有 upload（材料上传）时明确拒绝，避免被写成共同报价承诺。
function verifyDispatchMandate(store, params) {
  const commit = verifyMandate(store, { ...params, action: 'dispatch' });
  if (commit.ok) return commit;
  const sign = verifyMandate(store, { ...params, action: 'sign' });
  if (sign.ok) return sign;
  const upload = verifyMandate(store, { ...params, action: 'upload' });
  if (upload.ok) return { ok: false, reason: 'upload-only-no-commitment' };
  return commit;
}

// 登记一笔递交。逐子项授权：只有持有该成员独立授权的经办人才能替该成员提交其子项；
// 牵头方只能整包准备，不能拿一张凭证替别家改报价。
export function createDispatch(store, params) {
  const { consortiumId, itemRefs, person, credential, externalRef, at } = params;
  const consortium = mustFindConsortium(store, consortiumId);
  const window = findWindow(store, consortium.lot);
  if (!withinRightOpen(window.starts, window.receiptUntil, at)) {
    throw new HttpError(409, 'outside-window', '当前时刻不在受理窗口内');
  }
  const cred = verifyCredential(store, { credential, person, at });
  if (!cred.ok) throw new HttpError(403, cred.reason, credential);

  const items = itemRefs.map((ref) => findItem(store, consortium.lot, consortium.proposal, ref));
  const owners = [...new Set(items.map((x) => x.owner))];
  for (const owner of owners) {
    if (owner !== cred.org) {
      throw new HttpError(403, 'cross-org-dispatch-denied', `不能替 ${owner} 递交子项`);
    }
  }
  // 递交承诺需要独立的承诺级授权（dispatch 或 sign）；只有 upload 的授权仅够递材料，
  // 不得写成共同报价。
  const mandate = verifyDispatchMandate(store, {
    organization: cred.org, person, packageId: consortium.lot, at,
  });
  if (!mandate.ok) {
    throw new HttpError(403, mandate.reason, cred.org);
  }

  const dispatch = {
    dispatchId: `DP-${store.state.dispatches.length + 1}`,
    consortiumId,
    lot: consortium.lot,
    proposal: consortium.proposal,
    org: cred.org,
    person,
    credential,
    mandate: mandate.mandate.mandate,
    itemRefs: items.map(itemRef),
    externalRef: externalRef ?? null,
    state: 'in-transit',
    createdAt: at,
    acceptedAt: null,
    reportedAt: null,
    itemResults: [],
    acceptanceSnapshot: null,
    abortReason: null,
    abortedAt: null,
  };
  store.state.dispatches.push(dispatch);
  return dispatch;
}

// 原样留存网关报送记录。
export function recordGateway(store, row) {
  const required = ['dispatch', 'proposal', 'state', 'reportedAt'];
  for (const key of required) {
    if (row[key] === undefined) throw new HttpError(400, 'gateway-field-missing', `缺少字段 ${key}`);
  }
  const record = { ...row };
  store.state.gatewayRecords.push(record);
  reconcile(store, record, row.reportedAt);
  return record;
}

// 用一条新的网关证据推进相关递交的状态机。
function reconcile(store, record, at) {
  const dispatch = store.state.dispatches.find(
    (d) => d.dispatchId === record.dispatch || d.externalRef === record.dispatch);
  if (!dispatch) {
    // 找不到对应办公室流水：登记为待核实，不能据此放行任何附件。
    openHold(store, {
      kind: 'orphan-gateway-record',
      ref: record.dispatch,
      at,
      detail: '网关报送找不到办公室登记流水',
    });
    return;
  }
  if (record.state === 'pending') {
    if (dispatch.state === 'in-transit') {
      dispatch.reportedAt = record.reportedAt;
    }
    return;
  }
  if (record.state === 'unconfirmed') {
    if (dispatch.state === 'in-transit') {
      dispatch.state = 'unconfirmed';
      dispatch.reportedAt = record.reportedAt;
      openHold(store, {
        kind: 'receipt-time-unknown',
        dispatchId: dispatch.dispatchId,
        ref: record.dispatch,
        at,
        detail: record.reason ?? '网关未能确认接收时刻',
      });
    }
    return;
  }
  if (record.state !== 'received') return;
  if (!record.acceptedAt) {
    openHold(store, {
      kind: 'receipt-time-unknown',
      dispatchId: dispatch.dispatchId,
      ref: record.dispatch,
      at,
      detail: '回执缺少可证明的接收时刻',
    });
    return;
  }
  accept(store, dispatch, record, at);
}

// 受理判定：以 acceptedAt 那一刻的事实为准做快照，事后撤权/证件变化不改变已受理结果。
function accept(store, dispatch, record, at) {
  const window = findWindow(store, dispatch.lot);
  const consortium = mustFindConsortium(store, dispatch.consortiumId);
  const acceptedAt = record.acceptedAt;

  if (dispatch.state === 'accepted' || dispatch.state === 'rejected') return; // 结果不可变
  if (!withinRightOpen(window.starts, window.receiptUntil, acceptedAt)) {
    finalize(store, dispatch, 'rejected', record, acceptedAt, 'outside-window-at-receipt');
    return;
  }

  // 同一受理时刻指向不同版本集合：先待核实，不送评审。
  const sameMoment = store.state.dispatches.find(
    (d) => d.dispatchId !== dispatch.dispatchId &&
      d.consortiumId === dispatch.consortiumId &&
      d.acceptedAt === acceptedAt);
  if (sameMoment) {
    openHold(store, {
      kind: 'same-moment-conflict',
      at,
      dispatchIds: [sameMoment.dispatchId, dispatch.dispatchId],
      detail: '同一接收时刻对应不同版本，等待受理办公室核实',
    });
  }

  // 在接收时刻重新校验证件与授权（而非现在）。
  const credThen = verifyCredential(store, {
    credential: dispatch.credential, person: dispatch.person, at: acceptedAt,
  });
  const mandateThen = credThen.ok
    ? verifyDispatchMandate(store, {
      organization: credThen.org, person: dispatch.person,
      packageId: dispatch.lot, at: acceptedAt,
    })
    : { ok: false, reason: credThen.reason };
  const member = consortium.members.find((m) => m.org === dispatch.org);
  const formationOk = member?.formationStatus === 'confirmed' &&
    (member.confirmedAt === null || timeLte(member.confirmedAt, acceptedAt));

  const itemResults = dispatch.itemRefs.map((ref) => {
    const row = findItem(store, dispatch.lot, dispatch.proposal, ref);
    if (!credThen.ok) return { itemRef: ref, decision: 'reject', reason: credThen.reason };
    if (!mandateThen.ok) return { itemRef: ref, decision: 'reject', reason: mandateThen.reason };
    if (!formationOk) return { itemRef: ref, decision: 'reject', reason: 'formation-not-confirmed' };
    const conf = store.state.confirmations.find(
      (c) => c.consortiumId === dispatch.consortiumId &&
        c.itemRef === ref && c.org === dispatch.org && c.status === 'active' &&
        timeLte(c.signedAt, acceptedAt));
    if (!conf) {
      return { itemRef: ref, decision: 'reject', reason: 'no-active-confirmation' };
    }
    const validity = evaluateConfirmation(store, conf, acceptedAt);
    if (!validity.ok) return { itemRef: ref, decision: 'reject', reason: validity.reason };
    return {
      itemRef: ref,
      decision: 'accept',
      confirmation: conf.confirmation,
      boundRefs: conf.boundRefs,
      privateClass: row.privateClass,
    };
  });

  const acceptedItems = itemResults.filter((x) => x.decision === 'accept');
  const state = acceptedItems.length === 0
    ? 'rejected'
    : acceptedItems.length === itemResults.length ? 'accepted' : 'accepted-partial';

  // 快照固化"当时有效的签认与凭证范围"，后续撤权不影响该结果。
  dispatch.acceptanceSnapshot = {
    acceptedAt,
    credential: dispatch.credential,
    credentialStatus: credThen.status ?? null,
    mandate: dispatch.mandate,
    mandateValid: mandateThen.ok,
    formationConfirmed: formationOk,
    window: { starts: window.starts, receiptUntil: window.receiptUntil },
  };
  dispatch.itemResults = itemResults;
  dispatch.acceptedAt = acceptedAt;
  dispatch.reportedAt = record.reportedAt;
  dispatch.state = state;
  if (state === 'rejected') dispatch.abortReason = itemResults.map((x) => x.reason).join(',');
}

function finalize(store, dispatch, state, record, acceptedAt, reason) {
  dispatch.state = state;
  dispatch.acceptedAt = acceptedAt;
  dispatch.reportedAt = record.reportedAt;
  dispatch.abortReason = reason;
  dispatch.abortedAt = record.reportedAt;
  dispatch.acceptanceSnapshot = { acceptedAt, rejectReason: reason };
}

function openHold(store, payload) {
  const hold = {
    holdId: `HOLD-${store.state.holds.length + 1}`,
    status: 'open',
    openedAt: payload.at,
    ...payload,
    resolution: null,
  };
  store.state.holds.push(hold);
  return hold;
}

// 受理办公室核实后处理待办：确认排除或人工确认接收时刻。
export function resolveHold(store, holdId, resolution, at) {
  const hold = store.state.holds.find((h) => h.holdId === holdId);
  if (!hold) throw new HttpError(404, 'hold-not-found', holdId);
  hold.status = 'resolved';
  hold.resolution = { at, ...resolution };
  return hold;
}

// 成员撤回自己已受理的子项修订（独立 withdraw 授权，且窗口仍开）。
export function withdrawAcceptedItem(store, params) {
  const { consortiumId, ref, person, credential, at } = params;
  const consortium = mustFindConsortium(store, consortiumId);
  const window = findWindow(store, consortium.lot);
  if (!withinRightOpen(window.starts, window.receiptUntil, at)) {
    throw new HttpError(409, 'window-closed', '窗口关闭后不能撤回');
  }
  const cred = verifyCredential(store, { credential, person, at });
  if (!cred.ok) throw new HttpError(403, cred.reason, credential);
  const row = findItem(store, consortium.lot, consortium.proposal, ref);
  if (row.owner !== cred.org) throw new HttpError(403, 'cross-org-withdraw-denied', ref);
  const mandate = verifyMandate(store, {
    organization: cred.org, person, action: 'withdraw', packageId: consortium.lot, at,
  });
  if (!mandate.ok) throw new HttpError(403, mandate.reason, ref);

  const withdrawals = [];
  for (const dispatch of store.state.dispatches) {
    if (dispatch.consortiumId !== consortiumId) continue;
    const result = dispatch.itemResults.find((x) => x.itemRef === ref && x.decision === 'accept');
    if (!result) continue;
    result.decision = 'withdrawn';
    result.withdrawnAt = at;
    result.withdrawCredential = credential;
    withdrawals.push(dispatch.dispatchId);
  }
  return { ref, withdrawnFrom: withdrawals };
}

// 评审侧材料：每个子项取"最后一份有效受理"的修订；未确认接收时刻/待核实/被拒的不得进入。
export function buildReviewPackage(store, consortiumId, at) {
  materializeInvalidations(store, at);
  const consortium = mustFindConsortium(store, consortiumId);
  const accepted = store.state.dispatches.filter(
    (d) => d.consortiumId === consortiumId &&
      (d.state === 'accepted' || d.state === 'accepted-partial') &&
      !store.state.holds.some((h) => h.status === 'open' &&
        (h.dispatchIds ?? []).includes(d.dispatchId)));

  const byItem = new Map();
  for (const dispatch of accepted) {
    for (const result of dispatch.itemResults.filter((x) => x.decision === 'accept')) {
      const row = findItem(store, dispatch.lot, dispatch.proposal, result.itemRef);
      const prev = byItem.get(result.itemRef);
      if (!prev || ms(dispatch.acceptedAt) > ms(prev.acceptedAt)) {
        byItem.set(result.itemRef, {
          itemRef: result.itemRef,
          privateClass: row.privateClass,
          acceptedAt: dispatch.acceptedAt,
          dispatchId: dispatch.dispatchId,
          receipt: dispatch.externalRef,
          confirmation: result.confirmation,
          agreedBy: row.owner,
          boundRefs: result.boundRefs,
        });
      }
    }
  }

  const items = [...byItem.values()].sort((a, b) => a.itemRef.localeCompare(b.itemRef));
  // 可见性分层：这里给出"真实受理"全集供受理台复核；对评审会话再由 HTTP 层
  // 按 privateClass 与 accessGrants（成员撤回公开）过滤，密件与已撤回内容不发给评审。
  const reviewItems = items.filter((x) => x.privateClass === 'review');
  const committedOrgs = [...new Set(items.map((x) => x.agreedBy))].sort();
  return {
    consortiumId,
    generatedAt: at,
    basis: '最后一份有效受理版本；接收时刻未知或待核实的递交已排除',
    committedOrgs,
    items,
    reviewItems,
    excluded: store.state.dispatches
      .filter((d) => d.consortiumId === consortiumId &&
        ['in-transit', 'unconfirmed', 'rejected', 'aborted'].includes(d.state))
      .map((d) => ({ dispatchId: d.dispatchId, state: d.state, reason: d.abortReason })),
  };
}

// 牵头人视角：当前可递交组合、外部受理结果、等待事项。
export function leadDashboard(store, consortiumId, at) {
  materializeInvalidations(store, at);
  const consortium = mustFindConsortium(store, consortiumId);
  const window = findWindow(store, consortium.lot);
  const memberStatus = consortium.members.map((m) => {
    const active = store.state.confirmations.filter(
      (c) => c.consortiumId === consortiumId && c.org === m.org && c.status === 'active');
    return {
      org: m.org,
      formationStatus: m.formationStatus,
      confirmedAt: m.confirmedAt,
      shareToOffice: m.shareToOffice,
      activeConfirmations: active.map((c) => c.itemRef),
    };
  });
  const submittable = store.state.catalog
    .filter((x) => x.lot === consortium.lot && x.proposal === consortium.proposal)
    .filter((x) => {
      const ref = itemRef(x);
      // 可递交 = 该版本存在一份此刻仍有效的签认。
      return store.state.confirmations.some((c) =>
        c.consortiumId === consortiumId && c.itemRef === ref &&
        c.status === 'active' && evaluateConfirmation(store, c, at).ok);
    })
    .map(itemRef);

  return {
    consortiumId,
    window,
    windowOpen: withinRightOpen(window.starts, window.receiptUntil, at),
    members: memberStatus,
    submittableCombinations: groupByOwner(store, consortium, submittable),
    dispatches: store.state.dispatches
      .filter((d) => d.consortiumId === consortiumId)
      .map((d) => ({
        dispatchId: d.dispatchId,
        org: d.org,
        externalRef: d.externalRef,
        state: d.state,
        itemRefs: d.itemRefs,
        acceptedAt: d.acceptedAt,
        itemResults: d.itemResults,
      })),
    openHolds: store.state.holds.filter((h) => h.status === 'open'),
  };
}

function groupByOwner(store, consortium, refs) {
  const groups = {};
  for (const ref of refs) {
    const row = findItem(store, consortium.lot, consortium.proposal, ref);
    (groups[row.owner] ??= []).push(ref);
  }
  return groups;
}
