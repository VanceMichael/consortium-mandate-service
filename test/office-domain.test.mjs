import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createStore } from '../src/office/store.mjs';
import { seedFromFixtures } from '../src/office/seed.mjs';
import {
  recordCredentialEvidence, revokeMandate, verifyCredential, verifyMandate,
} from '../src/office/directory.mjs';
import {
  confirmFormation, evaluateConfirmation, memberTrack, mustFindConsortium,
  signItem, withdrawConfirmation, withdrawFormation,
} from '../src/office/catalog.mjs';
import {
  buildReviewPackage, createDispatch, leadDashboard, recordGateway,
} from '../src/office/gateway.mjs';

const T0 = '2027-03-10T10:00:00Z';
const CRED = {
  'person-a': 'CR-1', 'person-c': 'CR-2', 'person-d': 'CR-4',
};

async function freshStore() {
  const dir = await mkdtemp(join(tmpdir(), 'office-'));
  const store = await createStore(join(dir, 'state.json'));
  await seedFromFixtures(store);
  // 登记演练证件有效证据。
  for (const [person, credential] of Object.entries(CRED)) {
    const issuer = credential === 'CR-1' ? 'city-id' : 'trade-id';
    const nativeOrg = credential === 'CR-4' ? 'ORG-7' : 'ORG-6';
    recordCredentialEvidence(store, {
      credential, issuer, nativeOrg, person, validityAt: '2027-03-04T09:00:00Z', status: 'valid',
    });
  }
  return { store, dir };
}

async function cleanup(dir) {
  await rm(dir, { recursive: true, force: true });
}

async function formAll(store, at = T0) {
  for (const [person, org] of [
    ['person-a', 'company-a'], ['person-c', 'company-b'], ['person-d', 'company-c'],
  ]) {
    confirmFormation(store, {
      consortiumId: 'CON-1', org, person, credential: CRED[person], at,
      sharedWith: ['intake-office'],
    });
  }
}

test('同号 nativeOrg 必须结合签发域，未登记的签发域不被信任', async () => {
  const { store, dir } = await freshStore();
  const ok = verifyCredential(store, { credential: 'CR-1', person: 'person-a', at: T0 });
  assert.equal(ok.ok, true);
  assert.equal(ok.org, 'company-a');
  // 同一份证件拿到一个未进信任目录的签发域上报：拒绝。
  recordCredentialEvidence(store, {
    credential: 'CR-9', issuer: 'rogue-id', nativeOrg: 'ORG-6',
    person: 'person-a', validityAt: T0, status: 'valid',
  });
  const rogue = verifyCredential(store, { credential: 'CR-9', person: 'person-a', at: T0 });
  assert.equal(rogue.ok, false);
  assert.equal(rogue.reason, 'issuer-not-trusted');
  await cleanup(dir);
});

test('一张证件不能替别家经办：跨机构签认与跨机构递交都被拒绝', async () => {
  const { store, dir } = await freshStore();
  await formAll(store);
  // person-a（company-a）试图签 company-b 的报价。
  assert.throws(
    () => signItem(store, {
      consortiumId: 'CON-1', ref: 'b-price:1', person: 'person-a',
      credential: 'CR-1', at: T0,
    }),
    (e) => e.code === 'not-item-owner');
  // person-a 试图替 b 递交。
  assert.throws(
    () => createDispatch(store, {
      consortiumId: 'CON-1', itemRefs: ['b-price:1'], person: 'person-a',
      credential: 'CR-1', at: T0,
    }),
    (e) => e.code === 'cross-org-dispatch-denied');
  await cleanup(dir);
});

test('只有 upload 授权的经办人不能被写成共同报价承诺', async () => {
  const { store, dir } = await freshStore();
  await formAll(store);
  // person-b 只有 upload，且没有证件证据：先补一张。
  recordCredentialEvidence(store, {
    credential: 'CR-3', issuer: 'trade-id', nativeOrg: 'ORG-6',
    person: 'person-b', validityAt: '2027-03-04T09:00:00Z', status: 'valid',
  });
  assert.throws(
    () => createDispatch(store, {
      consortiumId: 'CON-1', itemRefs: ['b-price:1'], person: 'person-b',
      credential: 'CR-3', at: T0,
    }),
    (e) => e.code === 'upload-only-no-commitment');
  await cleanup(dir);
});

test('签认落到子项版本及其依赖的公共条款版本', async () => {
  const { store, dir } = await freshStore();
  await formAll(store);
  const conf = signItem(store, {
    consortiumId: 'CON-1', ref: 'a-price:1', person: 'person-a', credential: 'CR-1', at: T0,
  });
  assert.deepEqual(conf.boundRefs.sort(), ['a-price:1', 'common-supply:1']);
  assert.equal(evaluateConfirmation(store, conf, T0).ok, true);
  await cleanup(dir);
});

test('公共条款升版后旧确认不自动跟随，成员自有证件更换不连累别家', async () => {
  const { store, dir } = await freshStore();
  await formAll(store);
  const a = signItem(store, {
    consortiumId: 'CON-1', ref: 'a-price:1', person: 'person-a', credential: 'CR-1', at: T0,
  });
  const c = signItem(store, {
    consortiumId: 'CON-1', ref: 'c-attachment:1', person: 'person-d', credential: 'CR-4', at: T0,
  });
  // 公共条款 common-supply 发布 v2：a 的确认依赖它，失效；c 的附件不依赖，保持有效。
  const { invalidated } = await import('../src/office/catalog.mjs')
    .then((m) => m.publishItemVersion(store, {
      lot: 'lot-lake', proposal: 'PK-1', item: 'common-supply', owner: 'lead',
      privateClass: 'members', binds: [],
    }, '2027-03-10T11:00:00Z'));
  assert.deepEqual(invalidated, [a.confirmation]);
  assert.equal(evaluateConfirmation(store, a, '2027-03-10T11:01:00Z').ok, false);
  assert.equal(evaluateConfirmation(store, c, '2027-03-10T11:01:00Z').ok, true);
  // c 更换自己的证件：只影响 c 自己。
  recordCredentialEvidence(store, {
    credential: 'CR-5', issuer: 'trade-id', nativeOrg: 'ORG-7',
    person: 'person-d', validityAt: '2027-03-10T12:00:00Z', status: 'valid',
  });
  assert.equal(evaluateConfirmation(store, a, '2027-03-10T12:01:00Z').ok, false);
  assert.equal(evaluateConfirmation(store, c, '2027-03-10T12:01:00Z').ok, true);
  await cleanup(dir);
});

test('经理去职撤权：在途递交受影响，已取得接收时刻的受理结果保留原凭证范围', async () => {
  const { store, dir } = await freshStore();
  await formAll(store);
  signItem(store, {
    consortiumId: 'CON-1', ref: 'b-price:1', person: 'person-c', credential: 'CR-2', at: T0,
  });
  const inTransit = createDispatch(store, {
    consortiumId: 'CON-1', itemRefs: ['b-price:1'], person: 'person-c',
    credential: 'CR-2', externalRef: 'D-late', at: '2027-03-12T11:58:00Z',
  });
  const earlier = createDispatch(store, {
    consortiumId: 'CON-1', itemRefs: ['b-price:1'], person: 'person-c',
    credential: 'CR-2', externalRef: 'D-early', at: '2027-03-12T11:55:00Z',
  });
  // 早先一笔在 11:59:18 取得回执（撤权 12:00 之前）。
  recordGateway(store, {
    dispatch: 'D-early', proposal: 'PK-1', state: 'received',
    acceptedAt: '2027-03-12T11:59:18Z', reportedAt: '2027-03-12T12:00:15Z',
  });
  assert.equal(earlier.state, 'accepted');
  // 撤权通知到达。
  revokeMandate(store, 'M3', '2027-03-12T12:00:00Z', 'manager-left');
  recordCredentialEvidence(store, {
    credential: 'CR-2', issuer: 'trade-id', nativeOrg: 'ORG-6', person: 'person-c',
    validityAt: '2027-03-12T12:00:00Z', status: 'revoked',
  });
  // 在途那笔之后才收到回执：以接收时刻判定，若接收时刻在撤权后则拒绝。
  recordGateway(store, {
    dispatch: 'D-late', proposal: 'PK-1', state: 'received',
    acceptedAt: '2027-03-12T12:00:05Z', reportedAt: '2027-03-12T12:00:20Z',
  });
  assert.equal(inTransit.state, 'rejected');
  assert.equal(earlier.state, 'accepted');
  assert.equal(earlier.acceptanceSnapshot.mandateValid, true);
  await cleanup(dir);
});

test('接收时刻未知的在途递交不进评审，并生成牵头人可查的待核实事项', async () => {
  const { store, dir } = await freshStore();
  await formAll(store);
  signItem(store, {
    consortiumId: 'CON-1', ref: 'a-price:1', person: 'person-a', credential: 'CR-1', at: T0,
  });
  const pending = createDispatch(store, {
    consortiumId: 'CON-1', itemRefs: ['a-price:1'], person: 'person-a',
    credential: 'CR-1', externalRef: 'D-2', at: '2027-03-12T11:59:55Z',
  });
  recordGateway(store, {
    dispatch: 'D-2', proposal: 'PK-1', state: 'unconfirmed',
    acceptedAt: null, reportedAt: '2027-03-12T12:00:10Z', reason: '未确认外部接收时刻',
  });
  assert.equal(pending.state, 'unconfirmed');
  const dash = leadDashboard(store, 'CON-1', '2027-03-12T12:05:00Z');
  assert.ok(dash.openHolds.some((h) => h.kind === 'receipt-time-unknown'));
  const pkg = buildReviewPackage(store, 'CON-1', '2027-03-12T12:05:00Z');
  assert.deepEqual(pkg.reviewItems, []);
  assert.ok(pkg.excluded.some((x) => x.dispatchId === pending.dispatchId));
  await cleanup(dir);
});

test('同一受理时刻指向不同版本先待核实', async () => {
  const { store, dir } = await freshStore();
  await formAll(store);
  signItem(store, {
    consortiumId: 'CON-1', ref: 'a-price:1', person: 'person-a', credential: 'CR-1', at: T0,
  });
  const d1 = createDispatch(store, {
    consortiumId: 'CON-1', itemRefs: ['a-price:1'], person: 'person-a',
    credential: 'CR-1', externalRef: 'D-x', at: '2027-03-12T11:58:00Z',
  });
  const d2 = createDispatch(store, {
    consortiumId: 'CON-1', itemRefs: ['a-price:1'], person: 'person-a',
    credential: 'CR-1', externalRef: 'D-y', at: '2027-03-12T11:58:30Z',
  });
  const sameAt = '2027-03-12T11:59:00Z';
  recordGateway(store, {
    dispatch: 'D-x', proposal: 'PK-1', state: 'received',
    acceptedAt: sameAt, reportedAt: sameAt,
  });
  recordGateway(store, {
    dispatch: 'D-y', proposal: 'PK-1', state: 'received',
    acceptedAt: sameAt, reportedAt: sameAt,
  });
  assert.ok(store.state.holds.some((h) => h.kind === 'same-moment-conflict' && h.status === 'open'));
  const pkg = buildReviewPackage(store, 'CON-1', '2027-03-12T12:05:00Z');
  // 待核实未解除前，相关递交不给评审。
  assert.deepEqual(pkg.reviewItems, []);
  assert.equal(d1.state, 'accepted');
  assert.equal(d2.state, 'accepted');
  await cleanup(dir);
});

test('评审包按最后一份有效受理取修订，issuer-only 密件不向评审公开', async () => {
  const { store, dir } = await freshStore();
  await formAll(store);
  signItem(store, {
    consortiumId: 'CON-1', ref: 'a-price:1', person: 'person-a', credential: 'CR-1', at: T0,
  });
  signItem(store, {
    consortiumId: 'CON-1', ref: 'b-price:1', person: 'person-c', credential: 'CR-2', at: T0,
  });
  signItem(store, {
    consortiumId: 'CON-1', ref: 'c-attachment:1', person: 'person-d', credential: 'CR-4', at: T0,
  });
  const d1 = createDispatch(store, {
    consortiumId: 'CON-1', itemRefs: ['a-price:1'], person: 'person-a',
    credential: 'CR-1', externalRef: 'D-1', at: '2027-03-12T11:58:00Z',
  });
  createDispatch(store, {
    consortiumId: 'CON-1', itemRefs: ['b-price:1'], person: 'person-c',
    credential: 'CR-2', externalRef: 'D-1b', at: '2027-03-12T11:58:10Z',
  });
  createDispatch(store, {
    consortiumId: 'CON-1', itemRefs: ['c-attachment:1'], person: 'person-d',
    credential: 'CR-4', externalRef: 'D-1c', at: '2027-03-12T11:58:20Z',
  });
  recordGateway(store, {
    dispatch: 'D-1', proposal: 'PK-1', state: 'received',
    acceptedAt: '2027-03-12T11:59:18Z', reportedAt: '2027-03-12T12:00:15Z',
  });
  recordGateway(store, {
    dispatch: 'D-1b', proposal: 'PK-1', state: 'received',
    acceptedAt: '2027-03-12T11:59:19Z', reportedAt: '2027-03-12T12:00:15Z',
  });
  recordGateway(store, {
    dispatch: 'D-1c', proposal: 'PK-1', state: 'received',
    acceptedAt: '2027-03-12T11:59:20Z', reportedAt: '2027-03-12T12:00:15Z',
  });
  assert.equal(d1.state, 'accepted');
  const pkg = buildReviewPackage(store, 'CON-1', '2027-03-12T12:05:00Z');
  // c-attachment:1 是 issuer-only，不进 reviewItems，但仍在完整 items 与承诺机构里。
  assert.deepEqual(pkg.reviewItems.map((x) => x.itemRef).sort(), ['a-price:1', 'b-price:1']);
  assert.ok(pkg.items.some((x) => x.itemRef === 'c-attachment:1'));
  assert.deepEqual(pkg.committedOrgs, ['company-a', 'company-b', 'company-c']);
  await cleanup(dir);
});

test('成员能追踪签过的条款、失效原因与应补签版本；撤回组队确认中止在途递交', async () => {
  const { store, dir } = await freshStore();
  await formAll(store);
  signItem(store, {
    consortiumId: 'CON-1', ref: 'a-price:1', person: 'person-a', credential: 'CR-1', at: T0,
  });
  const d = createDispatch(store, {
    consortiumId: 'CON-1', itemRefs: ['a-price:1'], person: 'person-a',
    credential: 'CR-1', externalRef: 'D-pending', at: '2027-03-11T10:00:00Z',
  });
  withdrawFormation(store, {
    consortiumId: 'CON-1', org: 'company-a', person: 'person-a',
    credential: 'CR-1', at: '2027-03-11T11:00:00Z',
  });
  assert.equal(d.state, 'aborted');
  const tracking = memberTrack(store, 'company-a', '2027-03-11T11:05:00Z');
  const row = tracking.find((x) => x.itemRef === 'a-price:1');
  assert.equal(row.status, 'invalid');
  assert.equal(row.invalidation.reason, 'formation-not-confirmed');
  assert.equal(row.shouldReSign, 'a-price:2');
  await cleanup(dir);
});

test('窗口终点为右开：恰在终点时刻的回执被拒', async () => {
  const { store, dir } = await freshStore();
  await formAll(store);
  signItem(store, {
    consortiumId: 'CON-1', ref: 'a-price:1', person: 'person-a', credential: 'CR-1', at: T0,
  });
  const d = createDispatch(store, {
    consortiumId: 'CON-1', itemRefs: ['a-price:1'], person: 'person-a',
    credential: 'CR-1', externalRef: 'D-edge', at: '2027-03-12T12:00:50Z',
  });
  recordGateway(store, {
    dispatch: 'D-edge', proposal: 'PK-1', state: 'received',
    acceptedAt: '2027-03-12T12:01:00Z', reportedAt: '2027-03-12T12:01:10Z',
  });
  assert.equal(d.state, 'rejected');
  assert.equal(d.abortReason, 'outside-window-at-receipt');
  await cleanup(dir);
});

test('撤签需要独立 withdraw 权限；仅 sign 授权不能撤', async () => {
  const { store, dir } = await freshStore();
  await formAll(store);
  const conf = signItem(store, {
    consortiumId: 'CON-1', ref: 'b-price:1', person: 'person-c', credential: 'CR-2', at: T0,
  });
  // M3 只允许 sign。
  assert.throws(
    () => withdrawConfirmation(store, {
      confirmationId: conf.confirmation, person: 'person-c', credential: 'CR-2', at: T0,
    }),
    (e) => e.code === 'action-out-of-mandate');
  // company-d（M4 含 withdraw）撤自己的签认可以成功。
  const confD = signItem(store, {
    consortiumId: 'CON-1', ref: 'c-attachment:1', person: 'person-d', credential: 'CR-4', at: T0,
  });
  const withdrawn = withdrawConfirmation(store, {
    confirmationId: confD.confirmation, person: 'person-d', credential: 'CR-4', at: T0,
  });
  assert.equal(withdrawn.status, 'withdrawn');
  await cleanup(dir);
});

test('未组队确认的成员不能签认，防止被写成共同报价', async () => {
  const { store, dir } = await freshStore();
  assert.throws(
    () => signItem(store, {
      consortiumId: 'CON-1', ref: 'a-price:1', person: 'person-a',
      credential: 'CR-1', at: T0,
    }),
    (e) => e.code === 'formation-not-confirmed');
  const consortium = mustFindConsortium(store, 'CON-1');
  assert.equal(consortium.members[0].formationStatus, 'pending');
  await cleanup(dir);
});
