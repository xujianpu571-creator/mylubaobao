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

test('讲台/控台监看保留 PPT 动画与切换：受控翻页自动按批播放，回退落终态，本地翻页逐批点击', () => {
  const ppt = readFileSync(new URL('./course-ppt.tsx', import.meta.url), 'utf8');
  assert.ok(ppt.includes("import { groupSteps, type Presentation } from '@web-ppt/core'"), '按 viewer 同一分组读取动画批次');
  assert.ok(ppt.includes('animate: true'), '讲台与控台监看都开启切换与元素动画');
  assert.ok(ppt.includes('media: canLocal ? \'player\' : \'badge\''), '控台监看仍不启媒体播放');
  assert.ok(ppt.includes('if (!canLocal) instance.finishAnimations()'), '监看首屏直接呈现完整页面');
  assert.ok(ppt.includes('startAutoPlay(viewer, presentation, target, delay)'), '外部翻页后自动播放目标页动画');
  assert.ok(ppt.includes("viewer.goTo(target, 'backward')") && ppt.includes('viewer.finishAnimations()'), '回退不播切换并落终态');
  assert.ok(ppt.includes('autoPlayToken.current += 1'), '本地翻页/卸载会取消外部触发的自动播放');
});

test('H5 总页数未上报时不锁死翻页：下一页与跳页照常可用，桥接按逻辑页补齐方向键', () => {
  const strip = readFileSync(new URL('../admin/admin-course-strip.tsx', import.meta.url), 'utf8');
  assert.ok(strip.includes("const h5Blind = pagedKind === 'html' && total === null"), 'H5 未知总页数单独放行');
  assert.ok(strip.includes('h5Blind ? currentPage + 1'), 'H5 未知总页数仍可下一页');
  assert.ok(strip.includes('const canJump = total !== null || pagedKind === \'html\''), 'H5 未知总页数仍可点击跳页');
  const bridge = readFileSync(new URL('../../server/modules/assets/h5-bridge.ts', import.meta.url), 'utf8');
  assert.ok(bridge.includes('var logicalPage = 1') && bridge.includes('blindDelta'), '无协议固定分页 H5 记住逻辑页并按差值派发方向键');
  assert.ok(bridge.includes('if (!api()) logicalPage ='), '本地翻页同步更新逻辑页');
});
