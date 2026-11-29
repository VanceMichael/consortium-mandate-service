// 演练种子：把仓库 fixtures 的业务资料装入受理办公室状态。
// 所有数据均为合成数据；种子可重复执行（按业务编号去重）。
import { readFile } from 'node:fs/promises';
import { upsertMandate } from './directory.mjs';

async function loadFixture(name) {
  const url = new URL(`../../fixtures/${name}.json`, import.meta.url);
  return JSON.parse(await readFile(url, 'utf8'));
}

export async function seedFromFixtures(store, options = {}) {
  const [issuers, mandates, proposal, windowRows] = await Promise.all(
    ['issuers', 'mandates', 'proposal', 'window'].map(loadFixture));

  store.state.directory = structuredClone(issuers);
  store.state.windows = structuredClone(windowRows);
  store.state.mandates = [];
  for (const row of mandates) upsertMandate(store, structuredClone(row));

  store.state.catalog = structuredClone(proposal).map((row, index) => ({
    ...row,
    contentRef: `content://${row.lot}/${row.item}/v${row.version}`,
    // 演练数据无发布时刻：v1 统一在窗口开始前发布，v2 在 11:59:30 发布（R-1 与 R-3 之间）。
    publishedAt: row.version === 1
      ? '2027-03-03T08:59:00Z'
      : (options.v2PublishedAt ?? '2027-03-12T11:59:30Z'),
    seedIndex: index,
  }));

  // 按 window.json 建立联合体骨架，组队确认留待各法人在受理服务完成。
  store.state.consortiums = windowRows.map((w, i) => ({
    consortiumId: `CON-${i + 1}`,
    lot: w.lot,
    proposal: 'PK-1',
    leadOrg: w.proposer,
    members: w.requiredMembers.map((org) => ({
      org,
      formationStatus: 'pending',
      confirmedAt: null,
      withdrawnAt: null,
      shareToOffice: [],
    })),
    createdAt: w.starts,
  }));

  return {
    directory: store.state.directory.length,
    mandates: store.state.mandates.length,
    catalog: store.state.catalog.length,
    windows: store.state.windows.length,
    consortiums: store.state.consortiums.length,
  };
}
