import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

const adminPage = readFileSync(new URL('./admin-page.tsx', import.meta.url), 'utf8');
const session = readFileSync(new URL('../meeting/use-meeting-session.ts', import.meta.url), 'utf8');

test('主控按钮只跟生命周期命令在途：切课件等轻量命令不再让「上课」按钮闪动', () => {
  assert.match(adminPage, /const commandDisabled = lifecyclePending \|\| session\.commandPending \|\| uploading/,
    'commandDisabled 只认生命周期在途（与 layoutDisabled 同口径）');
  assert.ok(!/session\.busy/.test(adminPage), '控台不得用 session.busy（任意命令在途）禁用主按钮与输入框');
  assert.match(session, /setCommandPending\(queue\.current\.some\(\(\{ action \}\) => isMeetingLifecycleAction\(action\.action\)\)\)/,
    'commandPending 只对上课/下课/继续上课/结束课程等生命周期动作置真');
  assert.match(session, /if \(!busy && !failure\) return;/, 'busy 仍保留用于会话层自身的补发逻辑');
});
