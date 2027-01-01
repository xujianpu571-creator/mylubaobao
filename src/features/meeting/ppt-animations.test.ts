import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AnimStep } from '@web-ppt/core';
import { animationGroupDuration } from './ppt-animations.ts';

function step(trigger: AnimStep['trigger'], delayMs: number, durationMs: number): AnimStep {
  return { target: 1, effect: 'fade', kind: 'entrance', trigger, delayMs, durationMs };
}

test('PPT 动画批次时长：withPrev 同步起跑、afterPrev 衔接、click 各自延迟', () => {
  assert.equal(animationGroupDuration([step('click', 0, 500), step('withPrev', 0, 500), step('withPrev', 100, 200)]), 500);
  assert.equal(animationGroupDuration([step('click', 0, 500), step('afterPrev', 200, 300)]), 1000);
  assert.equal(animationGroupDuration([]), 0);
});

test('PPT 动画游标：逐步点击不自动播完整页，控台步进/跳页由共享游标同步，回退落终态', () => {
  const ppt = readFileSync(new URL('./course-ppt.tsx', import.meta.url), 'utf8');
  assert.ok(ppt.includes("import { groupSteps, type Presentation } from '@web-ppt/core'"), '按 viewer 同一分组读取动画批次');
  assert.ok(ppt.includes('animate: true'), '讲台与控台监看都开启切换与元素动画');
  assert.ok(ppt.includes('media: canLocal ? \'player\' : \'badge\''), '控台监看仍不启媒体播放');
  assert.ok(ppt.includes('autoAdvance: false'), '关闭 Viewer 自动换片，避免自行跳步打断共享游标');
  // 删除整页自动播完：外部翻页不再自动连播所有动画批次。
  assert.ok(!ppt.includes('startAutoPlay') && !ppt.includes('autoPlayToken'), '不再存在整页自动播放逻辑');
  assert.ok(!ppt.includes('groupSteps(presentation.slides'), '不再由组件自己按组循环播放动画');
  // 游标语义：本地 next/prev 交给 Viewer 原生逐步推进；受控同步按 step 对齐，跳页/回退落终态。
  assert.ok(ppt.includes('viewer.next()') && ppt.includes('viewer.prev()'), '本地翻页逐批/逐页由 Viewer 原生推进');
  assert.ok(ppt.includes('function settleViewer('), '无动画定位到指定步（终态后收回），用于对齐共享游标与初始挂载');
  assert.ok(ppt.includes("director.landing === 'terminal'"), '控台跳页/回退按 terminal 落点显示');
  assert.ok(ppt.includes('sameCursor(') && ppt.includes('lastReport'), '上报前与共享游标/上次上报比对去重');
  assert.ok(ppt.includes('useCourseKeys('), '键盘翻页走统一翻页笔输入层');
  assert.ok(ppt.includes('canLocal ? 0 : total') && ppt.includes('settleViewer(instance, targetStep)'),
    '监看无步数时首屏无动画落到整页终态');
  assert.ok(ppt.includes("container.addEventListener('web-ppt-playback-error'"), '监听动画播放失败并恢复');
  // 挂载/落点初始化不预置 lastReport：具体游标对齐才当回声跳过，landing 落位后的实际步数（含 0/0）必须回报一次。
  assert.ok(ppt.includes('lastReport.current = null;') && !ppt.includes('lastReport.current = { page: instance'),
    'PPT 挂载后由统一去重判断是否回报，不预置已上报游标');
  assert.ok(ppt.includes('director.landing === undefined'), '落点指令落位后回报实际游标以清除 landing');
  const keynote = readFileSync(new URL('./course-keynote.tsx', import.meta.url), 'utf8');
  assert.ok(keynote.includes('lastReport.current = null;') && !keynote.includes('lastReport.current = { page: index + 1'),
    'Keynote 挂载不预置已上报游标');
  assert.ok(keynote.includes('director.landing === undefined') && keynote.includes('(director.count ?? 0) === count'),
    'Keynote 落点指令与首次总页数上报不被回声规则吞掉');
});

test('HTML 未上报可跳页协议/总页数时不伪造翻页：只提示在讲台操作，桥接保留无协议按逻辑页跳转', () => {
  const strip = readFileSync(new URL('../admin/admin-course-strip.tsx', import.meta.url), 'utf8');
  assert.ok(strip.includes("pagedKind === 'html' && total === null") && strip.includes('未获取 HTML 翻页信息，请在讲台操作'),
    'HTML 未上报翻页信息时只提示、不显示假页码');
  assert.ok(!strip.includes('h5Blind'), '不再为无协议 HTML 猜测下一页');
  const bridge = readFileSync(new URL('../../server/modules/assets/h5-bridge.ts', import.meta.url), 'utf8');
  assert.ok(bridge.includes('var logicalPage = 1') && bridge.includes('blindDelta'), '无协议固定分页 H5 记住逻辑页并按差值派发方向键');
  assert.ok(bridge.includes('if (!api()) logicalPage ='), '本地翻页同步更新逻辑页');
});
