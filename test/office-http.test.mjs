import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createStore } from '../src/office/store.mjs';
import { seedFromFixtures } from '../src/office/seed.mjs';
import { createOffice } from '../src/office/http.mjs';
import { createPartner } from '../src/partner.mjs';

async function start(setup) {
  const dir = await mkdtemp(join(tmpdir(), 'office-http-'));
  const store = await createStore(join(dir, 'state.json'));
  await seedFromFixtures(store);
  await setup?.(store);
  await store.save();
  const office = createOffice(store);
  office.listen(0, '127.0.0.1');
  await once(office, 'listening');
  return {
    base: `http://127.0.0.1:${office.address().port}`,
    store,
    close: async () => {
      office.closeAllConnections();
      await new Promise((resolve, reject) => office.close((e) => (e ? reject(e) : resolve())));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function startPartner() {
  const partner = await createPartner();
  partner.listen(0, '127.0.0.1');
  await once(partner, 'listening');
  return {
    base: `http://127.0.0.1:${partner.address().port}`,
    close: () => {
      partner.closeAllConnections();
      return new Promise((resolve, reject) => partner.close((e) => (e ? reject(e) : resolve())));
    },
  };
}

async function call(base, method, path, { token, body, drillTime } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers['x-office-token'] = token;
  if (drillTime) headers['x-drill-time'] = drillTime;
  const response = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

const T = '2027-03-10T10:00:00Z';

async function bootOfficeWithEvidence(store) {
  const evidence = [
    ['CR-1', 'city-id', 'ORG-6', 'person-a'],
    ['CR-2', 'trade-id', 'ORG-6', 'person-c'],
    ['CR-4', 'trade-id', 'ORG-7', 'person-d'],
    ['CR-3', 'trade-id', 'ORG-6', 'person-b'],
  ];
  for (const [credential, issuer, nativeOrg, person] of evidence) {
    store.state.credentials.push({
      credential, issuer, nativeOrg, person,
      validityAt: '2027-03-04T09:00:00Z', status: 'valid', source: 'test',
    });
  }
}

test('无会话被拒；经办会话不能查别家密件，撤权后会话立即失效', async () => {
  const env = await start(bootOfficeWithEvidence);
  try {
    const noToken = await call(env.base, 'GET', '/consortiums/CON-1/confirmations');
    assert.equal(noToken.status, 401);

    const opA = await call(env.base, 'POST', '/sessions/operator', {
      body: { person: 'person-a', credential: 'CR-1' }, drillTime: T,
    });
    assert.equal(opA.status, 200);
    const tokenA = opA.json.token;
    assert.equal(opA.json.org, 'company-a');

    const opB = await call(env.base, 'POST', '/sessions/operator', {
      body: { person: 'person-d', credential: 'CR-4' }, drillTime: T,
    });
    const tokenD = opB.json.token;

    // c-attachment:1 是 issuer-only 密件，company-a 不是 owner：拒绝并留审计。
    const denied = await call(env.base, 'GET',
      '/consortiums/CON-1/items/c-attachment:1/content', { token: tokenA, drillTime: T });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error, 'cross-org-access-denied');

    // owner 自己可以读。
    const own = await call(env.base, 'GET',
      '/consortiums/CON-1/items/c-attachment:1/content', { token: tokenD, drillTime: T });
    assert.equal(own.status, 200);

    // 证件被撤（经办人调岗）：旧经办会话立即失效。
    const officer = await call(env.base, 'POST', '/sessions/officer', { body: {}, drillTime: T });
    await call(env.base, 'POST', '/evidence/issuer', {
      token: officer.json.token, drillTime: '2027-03-11T08:00:00Z',
      body: {
        credential: 'CR-1', issuer: 'city-id', nativeOrg: 'ORG-6', person: 'person-a',
        validityAt: '2027-03-11T08:00:00Z', status: 'revoked',
      },
    });
    const stale = await call(env.base, 'GET', '/members/me/track', {
      token: tokenA, drillTime: '2027-03-11T08:01:00Z',
    });
    assert.equal(stale.status, 401);
    assert.equal(stale.json.error, 'credential-no-longer-valid');
  } finally {
    await env.close();
  }
});

test('端到端：组队确认、逐机构签认、网关在途到回执、评审只能看真实受理材料', async () => {
  const env = await start(bootOfficeWithEvidence);
  const partner = await startPartner();
  try {
    const officer = await call(env.base, 'POST', '/sessions/officer', { body: {}, drillTime: T });
    const officerToken = officer.json.token;

    // 从对端同步信任目录证件证据（演练 feed 含 CR-2 在 12:00 的撤权记录）。
    const sync = await call(env.base, 'POST', '/counterpart/sync', {
      token: officerToken, drillTime: T, body: { partnerUrl: partner.base },
    });
    assert.equal(sync.status, 200);
    assert.ok(sync.json.issuerStatus >= 4);
    // 当前演练时点在撤权之前：补一条更早的有效证据，保证 11:58 的递交落在授权期内。
    await call(env.base, 'POST', '/evidence/issuer', {
      token: officerToken, drillTime: T,
      body: {
        credential: 'CR-2', issuer: 'trade-id', nativeOrg: 'ORG-6', person: 'person-c',
        validityAt: '2027-03-03T12:00:00Z', status: 'valid',
      },
    });

    const login = async (person, credential) =>
      call(env.base, 'POST', '/sessions/operator', {
        body: { person, credential }, drillTime: T,
      }).then((r) => r.json.token);
    const tokenA = await login('person-a', 'CR-1');
    const tokenC = await login('person-c', 'CR-2');
    const tokenD = await login('person-d', 'CR-4');

    // 三家法人各自确认组队（不能由一张凭证代办）。
    for (const [token, org] of [[tokenA, 'company-a'], [tokenC, 'company-b'], [tokenD, 'company-c']]) {
      const r = await call(env.base, 'POST', '/consortiums/CON-1/formation', {
        token, drillTime: T, body: { org, shareToOffice: ['profile'] },
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
    }

    // 各自签认自家子项版本。
    const sign = async (token, itemRef) =>
      call(env.base, 'POST', '/consortiums/CON-1/confirmations', {
        token, drillTime: T, body: { itemRef },
      });
    assert.equal((await sign(tokenA, 'a-price:1')).status, 200);
    assert.equal((await sign(tokenC, 'b-price:1')).status, 200);
    assert.equal((await sign(tokenD, 'c-attachment:1')).status, 200);

    // person-a 不能替 b 改报价。
    const cross = await call(env.base, 'POST', '/consortiums/CON-1/dispatches', {
      token: tokenA, drillTime: '2027-03-12T11:58:00Z',
      body: { itemRefs: ['b-price:1'], externalRef: 'D-bad' },
    });
    assert.equal(cross.status, 403);

    // 三笔独立授权递交，外部流水号与对端回放一致。
    const d1 = await call(env.base, 'POST', '/consortiums/CON-1/dispatches', {
      token: tokenA, drillTime: '2027-03-12T11:58:00Z',
      body: { itemRefs: ['a-price:1'], externalRef: 'D-1' },
    });
    const d2 = await call(env.base, 'POST', '/consortiums/CON-1/dispatches', {
      token: tokenC, drillTime: '2027-03-12T11:59:55Z',
      body: { itemRefs: ['b-price:1'], externalRef: 'D-2' },
    });
    const d3 = await call(env.base, 'POST', '/consortiums/CON-1/dispatches', {
      token: tokenD, drillTime: '2027-03-12T11:58:30Z',
      body: { itemRefs: ['c-attachment:1'], externalRef: 'D-3' },
    });
    assert.equal(d1.status, 200);
    assert.equal(d2.json.state, 'in-transit');

    // D-1：先 202 在途，再 200 回执。
    const ex1 = await call(env.base, 'POST', '/counterpart/exchange', {
      token: officerToken, drillTime: '2027-03-12T12:00:16Z',
      body: { partnerUrl: partner.base, source: 'intake', op: 'receive', ref: 'D-1', dispatchId: 'D-1' },
    });
    assert.equal(ex1.status, 200);
    assert.equal(ex1.json.applied.state, 'received');

    // D-2：回查后确认无法证明接收时刻 → unconfirmed，挂待核实，不进评审。
    const ex2 = await call(env.base, 'POST', '/counterpart/exchange', {
      token: officerToken, drillTime: '2027-03-12T12:00:16Z',
      body: { partnerUrl: partner.base, source: 'intake', op: 'query', ref: 'D-2', dispatchId: 'D-2' },
    });
    assert.equal(ex2.json.applied.state, 'unconfirmed');

    // D-3 直接用 feed 中已有 received 记录（R-3，12:00:02 接收）。
    await call(env.base, 'POST', '/gateway/records', {
      token: officerToken, drillTime: '2027-03-12T12:00:17Z',
      body: {
        dispatch: 'D-3', receipt: 'R-3', proposal: 'PK-1',
        acceptedAt: '2027-03-12T12:00:02Z', reportedAt: '2027-03-12T12:00:17Z', state: 'received',
      },
    });

    // 牵头人看板：可递交组合、受理结果、等待事项。
    const dash = await call(env.base, 'GET', '/consortiums/CON-1', {
      token: tokenA, drillTime: '2027-03-12T12:05:00Z',
    });
    assert.equal(dash.status, 200);
    assert.ok(dash.json.openHolds.some((h) => h.kind === 'receipt-time-unknown'));
    const states = Object.fromEntries(dash.json.dispatches.map((d) => [d.externalRef, d.state]));
    assert.equal(states['D-1'], 'accepted');
    assert.equal(states['D-2'], 'unconfirmed');
    assert.equal(states['D-3'], 'accepted');

    // 评审令牌只能看 review 类、且真实受理的材料。
    const reviewTok = await call(env.base, 'POST', '/sessions/review', {
      token: officerToken, drillTime: '2027-03-12T12:06:00Z',
      body: { consortiumId: 'CON-1' },
    });
    const pkg = await call(env.base, 'GET', '/consortiums/CON-1/review-package', {
      token: reviewTok.json.token, drillTime: '2027-03-12T12:06:00Z',
    });
    assert.deepEqual(pkg.json.items.map((x) => x.itemRef).sort(), ['a-price:1']);
    // b-price 在 D-2 未确认接收时刻，不得给评审；c 是 issuer-only 也不给评审。
    const contentB = await call(env.base, 'GET',
      '/consortiums/CON-1/items/b-price:1/content', {
        token: reviewTok.json.token, drillTime: '2027-03-12T12:06:00Z',
      });
    assert.equal(contentB.status, 403);

    // 受理台视角能看到完整证据链，包括谁同意的与密件分级。
    const officerPkg = await call(env.base, 'GET', '/consortiums/CON-1/review-package', {
      token: officerToken, drillTime: '2027-03-12T12:06:00Z',
    });
    assert.ok(officerPkg.json.items.some((x) => x.itemRef === 'c-attachment:1'));
    assert.ok(officerPkg.json.excluded.some((x) => x.state === 'unconfirmed'));

    // 成员追踪：b 在撤权生效前（11:59:59）能看到自己的签认与在途状态。
    const track = await call(env.base, 'GET', '/members/me/track', {
      token: tokenC, drillTime: '2027-03-12T11:59:59Z',
    });
    assert.equal(track.status, 200);
    assert.equal(track.json.tracking[0].itemRef, 'b-price:1');

    // 联合体内部也不能跨机构读密件：company-a 读 company-c 的 issuer-only 附件被拒并留痕。
    const crossRead = await call(env.base, 'GET',
      '/consortiums/CON-1/items/c-attachment:1/content', {
        token: tokenA, drillTime: '2027-03-12T12:00:40Z',
      });
    assert.equal(crossRead.status, 403);

    // 审计里留得下跨机构拒绝记录。
    const audit = await call(env.base, 'GET', '/audit', {
      token: officerToken, drillTime: '2027-03-12T12:06:00Z',
    });
    assert.ok(audit.json.audit.some((a) => a.action === 'operator-denied'));
  } finally {
    await env.close();
    await partner.close();
  }
});

test('成员撤回资料公开后，评审与别家都读不到其内容；已受理快照不受追溯影响', async () => {
  const env = await start(bootOfficeWithEvidence);
  try {
    const officer = await call(env.base, 'POST', '/sessions/officer', { body: {}, drillTime: T });
    const officerToken = officer.json.token;
    const tokenA = (await call(env.base, 'POST', '/sessions/operator', {
      body: { person: 'person-a', credential: 'CR-1' }, drillTime: T,
    })).json.token;
    const tokenC = (await call(env.base, 'POST', '/sessions/operator', {
      body: { person: 'person-c', credential: 'CR-2' }, drillTime: T,
    })).json.token;
    for (const [token, org] of [[tokenA, 'company-a'], [tokenC, 'company-b']]) {
      await call(env.base, 'POST', '/consortiums/CON-1/formation', {
        token, drillTime: T, body: { org },
      });
    }
    await call(env.base, 'POST', '/consortiums/CON-1/confirmations', {
      token: tokenA, drillTime: T, body: { itemRef: 'a-price:1' },
    });
    const d = await call(env.base, 'POST', '/consortiums/CON-1/dispatches', {
      token: tokenA, drillTime: '2027-03-12T11:58:00Z',
      body: { itemRefs: ['a-price:1'], externalRef: 'D-1' },
    });
    await call(env.base, 'POST', '/gateway/records', {
      token: officerToken, drillTime: '2027-03-12T12:00:15Z',
      body: {
        dispatch: 'D-1', receipt: 'R-1', proposal: 'PK-1',
        acceptedAt: '2027-03-12T11:59:18Z', reportedAt: '2027-03-12T12:00:15Z', state: 'received',
      },
    });
    const reviewTok = (await call(env.base, 'POST', '/sessions/review', {
      token: officerToken, drillTime: '2027-03-12T12:01:00Z', body: { consortiumId: 'CON-1' },
    })).json.token;
    const before = await call(env.base, 'GET', '/consortiums/CON-1/items/a-price:1/content', {
      token: reviewTok, drillTime: '2027-03-12T12:01:30Z',
    });
    assert.equal(before.status, 200);

    // company-a 撤回对受理方的资料公开（如联系方式撤回）。
    const revoke = await call(env.base, 'POST', '/consortiums/CON-1/access/withdraw', {
      token: tokenA, drillTime: '2027-03-12T12:02:00Z', body: { org: 'company-a', reason: 'contact-withdrawn' },
    });
    assert.equal(revoke.status, 200);

    const after = await call(env.base, 'GET', '/consortiums/CON-1/items/a-price:1/content', {
      token: reviewTok, drillTime: '2027-03-12T12:02:30Z',
    });
    assert.equal(after.status, 403);
    assert.equal(after.json.error, 'not-visible-to-review');

    // 评审包里该子项也一并消失，但受理台视角仍保留受理记录。
    const reviewPkg = await call(env.base, 'GET', '/consortiums/CON-1/review-package', {
      token: reviewTok, drillTime: '2027-03-12T12:02:30Z',
    });
    assert.deepEqual(reviewPkg.json.items, []);
    assert.deepEqual(reviewPkg.json.committedOrgs, []);

    // 别家经办也读不到。
    const cross = await call(env.base, 'GET', '/consortiums/CON-1/items/a-price:1/content', {
      token: tokenC, drillTime: '2027-03-12T12:02:30Z',
    });
    assert.equal(cross.status, 403);

    // 受理台为复核证据链仍可读取（留 officer-read 审计），不受成员撤回影响。
    const officerRead = await call(env.base, 'GET', '/consortiums/CON-1/items/a-price:1/content', {
      token: officerToken, drillTime: '2027-03-12T12:02:40Z',
    });
    assert.equal(officerRead.status, 200);
    assert.equal(officerRead.json.itemRef, 'a-price:1');

    // 已受理结果与快照仍然保留（受理台可查，凭证范围不变）。
    const pkg = await call(env.base, 'GET', '/consortiums/CON-1/review-package', {
      token: officerToken, drillTime: '2027-03-12T12:03:00Z',
    });
    const item = pkg.json.items.find((x) => x.itemRef === 'a-price:1');
    assert.ok(item);
    assert.equal(d.json.dispatchId, item.dispatchId);
  } finally {
    await env.close();
  }
});
