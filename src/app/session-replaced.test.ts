import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

const main = readFileSync(new URL('./main.tsx', import.meta.url), 'utf8');
const dialog = readFileSync(new URL('../features/admin/stage-pairing-dialog.tsx', import.meta.url), 'utf8');
const keynote = readFileSync(new URL('../features/meeting/course-keynote.tsx', import.meta.url), 'utf8');

test('控台写请求收到 403 STAGE_SESSION_ONLY 时按会话被替换处理，不当作普通保存失败', () => {
  assert.ok(main.includes('response.status === 403') && main.includes("body?.code === 'STAGE_SESSION_ONLY'"),
    '仅识别 403 且错误码为 STAGE_SESSION_ONLY');
  assert.ok(main.includes("new Event('admin:session-replaced')"), '派发会话被替换事件');
  assert.ok(main.includes("window.addEventListener('admin:session-replaced'"), 'Root 监听会话被替换');
  assert.ok(main.includes('sessionReplaced.current && lastRole.current && lastRole.current !== role'),
    '读到新角色与上次不同才退回身份选择并提示');
  assert.ok(main.includes('setEntry(\'choose\')'), '退回身份选择页');
  assert.ok(dialog.includes('另一台设备') && dialog.includes('无痕窗口'), '配对弹窗提示讲台需用另一台设备或无痕窗口打开');
});

test('Keynote 课件按服务端解析 JSON + 带票资源地址渲染，浏览器内不做解析', () => {
  assert.ok(keynote.includes('KeynoteProvider') && keynote.includes('SlidePlayer') && keynote.includes('<Stage'),
    '复用 @dotkey/react 查看器');
  assert.ok(keynote.includes('resolveResource') && keynote.includes('assetKeynoteResourceUrl'), '媒体资源走带鉴权的资源地址');
  assert.ok(keynote.includes('assetKeynoteDeckUrl'), 'deck JSON 由服务端下发');
  assert.ok(!keynote.includes('parseKeynote'), '浏览器端不再解析 .key（CSP 不允许 eval）');
});
