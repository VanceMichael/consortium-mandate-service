// 本地演练用持久层：全部状态写入一个 JSON 文件，原子替换。
// 生产系统应换成数据库；这里把读写集中在一处，领域逻辑只依赖 load/save 接口。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const EMPTY_STATE = {
  schemaVersion: 1,
  directory: [],          // 信任目录锚点（受理方登记的签发域）
  mandates: [],           // 法人对个人的授权书及其撤权记录
  catalog: [],            // 子项/公共条款版本（来源业务资料 + 后续修订）
  windows: [],            // 征集批次与受理窗口
  credentials: [],        // 来自签发域对端的证件状态证据
  consortiums: [],        // 联合体及其组队确认
  confirmations: [],      // 各成员对具体版本的签认
  dispatches: [],         // 办公室登记的递交（在途/受理/拒绝）
  gatewayRecords: [],     // 网关对端原始报送，原样留存
  holds: [],              // 待核实事项（同时刻冲突、证据冲突等）
  reviewTokens: [],       // 评审侧访问令牌
  sessions: [],           // 经办/受理台会话
  accessGrants: [],       // 资料可见授权及成员撤回
  audit: [],              // 审计日志（谁在何时访问了什么）
};

export async function createStore(file) {
  await mkdir(dirname(file), { recursive: true });
  let state;
  try {
    state = JSON.parse(await readFile(file, 'utf8'));
    for (const key of Object.keys(EMPTY_STATE)) {
      state[key] ??= [];
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = structuredClone(EMPTY_STATE);
  }

  async function save() {
    const tmp = `${file}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
    await rename(tmp, file);
    store.dirty = false;
  }

  const store = {
    file,
    state,
    dirty: false,
    save,
    markDirty() {
      store.dirty = true;
    },
    reset() {
      // 同时替换闭包变量与对外属性，保证后续 save 写到同一份新状态。
      state = structuredClone(EMPTY_STATE);
      store.state = state;
      store.dirty = true;
      return save();
    },
  };
  return store;
}
