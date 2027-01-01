import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

const panel = readFileSync(new URL('./admin-director-panel.tsx', import.meta.url), 'utf8');
const canvas = readFileSync(new URL('../meeting/meeting-canvas.tsx', import.meta.url), 'utf8');
const tools = readFileSync(new URL('../meeting/layout-tools.ts', import.meta.url), 'utf8');
const adminPage = readFileSync(new URL('./admin-page.tsx', import.meta.url), 'utf8');

test('模块显示不再列出实时字幕与互动弹幕，画布也不渲染这两个已下线模块', () => {
  assert.match(panel, /layout\.nodes\.filter\(node => node\.id !== 'qr' && !isRetiredDisplayModule\(node\.id\)\)/,
    '模块显示列表必须过滤已下线模块');
  assert.ok(!/moduleLabels\.captions|moduleLabels\.danmaku/.test(panel), '面板不得单独渲染字幕/弹幕设置');
  assert.match(canvas, /layout\.nodes\.filter\(node => node\.enabled && !isRetiredDisplayModule\(node\.id\)/,
    '画布可见节点必须排除已下线模块');
  assert.match(tools, /if \(isRetiredDisplayModule\(node\.id\)\) return node\.enabled \? \{ \.\.\.node, enabled: false \} : node;/,
    '排版方案不得重新启用已下线模块');
});

test('画布选中可取消：再点已选模块 toggle、点空白与 Esc 均取消选中', () => {
  assert.match(canvas, /wasSelected: selected === node\.id && !!onSelect/, '按下时记录是否已选中');
  assert.match(canvas, /if \(!cancelled && gesture\.wasSelected\) \{\s*suppressClick\.current = true;\s*onSelect\?\.\(null\);/,
    '单纯再点已选模块取消选中');
  assert.match(canvas, /if \(suppressClick\.current\) \{ suppressClick\.current = false; return; \}/,
    '抑制随后的 click 又把选中加回来');
  assert.match(canvas, /onPointerDown=\{liveCanvas \? clearOnBackdrop : undefined\}\s*onClick=\{liveCanvas \? clearOnBackdrop : undefined\}/,
    '空白点击 pointerdown 与 click 双兜底（仅主画布可见时，覆盖层不触发取消选中）');
  assert.match(adminPage, /if \(event\.key !== 'Escape' \|\| event\.defaultPrevented\) return/, 'Esc 监听跳过已处理的按键');
  assert.match(adminPage, /setSelected\(null\)/, 'Esc 取消选中并同步收起模块设置');
});
