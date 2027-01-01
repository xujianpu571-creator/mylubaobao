import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { stageSceneLabels } from '../../contracts/meeting.ts';

const canvas = readFileSync(new URL('./meeting-canvas.tsx', import.meta.url), 'utf8');
const board = readFileSync(new URL('./classwork-board.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('./meeting-canvas.css', import.meta.url), 'utf8');
const admin = readFileSync(new URL('../admin/admin-page.tsx', import.meta.url), 'utf8');

test('讲台画面第五档「作业」：共用作业卡片流，不复制逻辑', () => {
  assert.equal(stageSceneLabels.work, '作业');
  assert.match(canvas, /scene === 'work' && meetingId && <ClassworkBoard meetingId=\{meetingId\}/,
    '作业档作为覆盖层渲染，底层画布保活');
  assert.match(canvas, /<ClassworkBoard meetingId=\{meetingId\}/);
  assert.ok(!canvas.includes('function PausedClassworkBoard'), '结束态与作业档共用 ClassworkBoard，不再内联副本');
  assert.ok(!canvas.includes('assignmentApi.meetingStream'), '画布不再自取作业数据');
  assert.match(admin, /\{ value: 'work', icon: 'grid' \}/);
  assert.match(css, /\.meeting-canvas\.scene-classwork > \.paused-classwork-board/);
});

test('作业卡片流纯只读：讲台与监看不提供点击、详情与来源切换', () => {
  assert.ok(!board.includes('<button type="button" className="classwork-card"'), '卡片不是按钮、不绑定点击');
  assert.ok(!board.includes('classwork-detail'), '只读画面不再有关闭/详情弹层');
  assert.ok(!board.includes('meetingApi.previous'), '讲台不提供本场/上一堂课切换');
  assert.match(board, /<div className="classwork-card">/, '卡片为静态展示容器');
  assert.ok(board.includes('本场作业'), '标题静态标注本场作业');
});

test('课间休息为独立画面档：仅 break 档整屏显示倒计时，课间可切其它档位查看', () => {
  assert.equal(stageSceneLabels.break, '课间休息');
  assert.match(canvas, /function CanvasBreak\(/);
  assert.match(canvas, /scene === 'break' && <CanvasBreak remainingMs=\{breakRemainingMs\} \/>/,
    '课间档作为覆盖层叠在保活画布上');
  assert.ok(!canvas.includes('{paused && <CanvasBreak'), '不再在 paused 时无条件覆盖其它画面档');
  assert.ok(!canvas.includes('inert={paused}'), '课间查看其它档位时画布不再被 inert 锁死');
  assert.ok(css.includes('.canvas-break'), 'CSS 保留课间整屏倒计时样式');
  assert.ok(!canvas.includes('minutes-break'), '不再隐藏底层节点');
  // 画面档切换不再 return 另一棵树：主画布始终挂载，被覆盖时仅隐藏并 inert 保活。
  assert.match(canvas, /data-canvas-live=\{liveCanvas \? 'true' : 'false'\}/, '主画布带保活标记');
  assert.match(canvas, /inert=\{liveCanvas \? undefined : true\}/, '覆盖场景下底层 inert');
  assert.match(canvas, /visibility: liveCanvas \? undefined : 'hidden'/, '覆盖场景下底层仅隐藏不卸载');
  // 聚焦档（课件/互动）同样不卸载其它模块：非目标节点保留挂载，仅隐藏并屏蔽交互。
  assert.match(canvas, /const visibleNodes = focusNode && !activeNodes\.some\(node => node\.id === focusNode\.id\)/,
    '聚焦档保留全部节点在树上，仅把目标模块铺满');
  assert.match(canvas, /const hidden = focusTarget !== null && !focused;/, '聚焦档非目标模块标记为隐藏');
  assert.match(canvas, /visibility: 'hidden' as const, pointerEvents: 'none' as const/, '隐藏模块不可见且不参与命中');
  assert.match(canvas, /courseActive=\{courseVisible\}/, '聚焦档切走课件时课件仅停本地控制，不重建');
  assert.equal(/if \(scene === 'break'\) \{\s*return/.test(canvas), false, '不再为画面档整棵替换画布');
  // 原位倒计时不再切课间剩余：clockFace 只保留课时剩余 / 超时。
  const clockFace = canvas.match(/function clockFace\([\s\S]*?\n\}/)?.[0] ?? '';
  assert.ok(clockFace.length > 0, 'clockFace 存在');
  assert.ok(!clockFace.includes('paused') && !clockFace.includes('breakRemainingMs'), 'clock 模块课间不显示课间剩余');
  assert.match(admin, /\{ value: 'break', icon: 'pause' \}/);
  assert.match(admin, /option\.value === 'break' && visiblePhase !== 'paused'/);
});

test('结束态解锁画面档位：档位只随命令在途禁用', () => {
  assert.match(admin, /const sceneDisabled = lifecyclePending \|\| session\.commandPending/);
  assert.match(admin, /disabled=\{sceneDisabled \|\| unavailable\}/);
  assert.match(canvas, /const splitOverlay = scene === 'summary' && summaryPhase/);
});
