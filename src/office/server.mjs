// 受理办公室服务入口。默认监听 127.0.0.1:8090，数据落 data/office-state.json。
// 首次启动自动从 fixtures 播种；设置 RESEED=1 可清空重来。
import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStore } from './store.mjs';
import { createOffice } from './http.mjs';
import { seedFromFixtures } from './seed.mjs';

export async function startOffice(options = {}) {
  const rawFile = options.dataFile ?? process.env.OFFICE_DATA ?? 'data/office-state.json';
  const file = isAbsolute(rawFile) ? rawFile : resolve(process.cwd(), rawFile);
  const store = await createStore(file);
  const fresh = store.state.consortiums.length === 0 || process.env.RESEED === '1';
  if (fresh) {
    await store.reset();
    await seedFromFixtures(store);
    await store.save();
  }
  const server = createOffice(store, { partnerUrl: process.env.PARTNER_URL });
  return { server, store };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8090);
  const { server, store } = await startOffice();
  await mkdir(dirname(store.file), { recursive: true });
  server.listen(port, '127.0.0.1', () => {
    console.log(`受理办公室服务已监听 http://127.0.0.1:${server.address().port}`);
    console.log(`状态文件：${store.file}`);
  });
}
