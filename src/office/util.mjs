// 受理办公室服务的基础工具：时间、编号、错误与 HTTP 小工具。
// 演练环境允许通过 x-drill-time 请求头或 DRILL_CLOCK 环境变量固定"当前时刻"，
// 这样可以在同一套数据上复现窗口截止、撤权、回执迟到等时序场景。

export class HttpError extends Error {
  constructor(status, code, detail) {
    super(code);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export function parseTime(value) {
  if (value === null || value === undefined) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new HttpError(400, 'bad-time', `无法解析时刻：${value}`);
  return ms;
}

// 统一以毫秒数比较，ISO 字符串只在存储与输出时出现。
export const ms = (value) => (value === null || value === undefined ? null : parseTime(value));

// t 是否落在 [start, end) 右开区间内；end 为空表示无限期。
export function withinRightOpen(start, end, t) {
  const at = ms(t);
  if (start !== null && at < ms(start)) return false;
  if (end !== null && at >= ms(end)) return false;
  return true;
}

export function timeLte(a, b) {
  return ms(a) <= ms(b);
}

export async function readJson(request, limit = 65_536) {
  let bytes = '';
  for await (const chunk of request) {
    bytes += chunk;
    if (Buffer.byteLength(bytes) > limit) throw new HttpError(413, 'payload-too-large', `请求超过 ${limit} 字节`);
  }
  if (!bytes) return {};
  try {
    return JSON.parse(bytes);
  } catch {
    throw new HttpError(400, 'bad-json', '请求体应为 JSON');
  }
}

export function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}
