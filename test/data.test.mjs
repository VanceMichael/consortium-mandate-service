import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

async function source(name) {
  return JSON.parse(await readFile(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8'));
}

test('同号主体的凭据须结合签发域，承诺条款引用实际修订', async () => {
  const [issuers, proposal, partner] = await Promise.all(['issuers', 'proposal', 'partner'].map(source));
  const orgs = new Set(issuers.filter((x) => x.nativeOrg === 'ORG-6').map((x) => x.org));
  assert.equal(orgs.size, 2);
  for (const row of partner.feeds['issuer-status']) {
    assert.ok(issuers.some((x) => x.issuer === row.issuer && x.nativeOrg === row.nativeOrg));
  }
  for (const row of proposal) {
    assert.ok(row.binds.every((item) => proposal.some((x) => item === `${x.item}:${x.version}`)));
  }
  assert.ok(partner.feeds.intake.some((x) => x.acceptedAt === null && x.state === 'pending'));
});
