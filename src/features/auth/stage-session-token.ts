/**
 * 讲台标签页级令牌：存 sessionStorage（仅当前标签页可见），随同源 API 请求以 X-Stage-Token 头发送。
 * 与 Cookie 分离后，同一浏览器可同时开控台（管理员 Cookie）与讲台（本标签页令牌），互不顶替。
 */
const tabKey = 'mylubaobao:stage-tab';

export function readStageTabToken(): string | null {
  try { return window.sessionStorage.getItem(tabKey); } catch { return null; }
}

export function saveStageTabToken(token: string) {
  try { window.sessionStorage.setItem(tabKey, token); } catch { /* 存储不可用时退化为 Cookie 会话 */ }
}

export function clearStageTabToken() {
  try { window.sessionStorage.removeItem(tabKey); } catch { /* 忽略 */ }
}
