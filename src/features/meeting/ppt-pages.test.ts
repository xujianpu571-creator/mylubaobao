import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Presentation } from '@web-ppt/core';
import { firstVisibleSlide, resolveSlideIndex, stepVisiblePage } from './ppt-pages.ts';

function deck(total: number, hidden: number[]): Presentation {
  const hiddenSet = new Set(hidden);
  return { slides: Array.from({ length: total }, (_, index) => ({ hidden: hiddenSet.has(index) })) } as unknown as Presentation;
}

test('PPT 页码规则：隐藏页按最近可见页解析，步进跳过隐藏页', () => {
  const presentation = deck(6, [1, 3]);
  assert.equal(firstVisibleSlide(presentation), 0);
  // 共享页 2 落在隐藏页 → 取后面最近的可见页（下标 2，即第 3 页）。
  assert.equal(resolveSlideIndex(presentation, 2), 2);
  assert.equal(resolveSlideIndex(presentation, 4), 4);
  // 第 1 页(下标 0) 下一页跳过隐藏的第 2 页 → 第 3 页。
  assert.equal(stepVisiblePage(presentation, 1, 'next'), 3);
  // 第 3 页下一页跳过隐藏的第 4 页 → 第 5 页。
  assert.equal(stepVisiblePage(presentation, 3, 'next'), 5);
  // 最后一页没有下一页；第 3 页上一页回到第 1 页。
  assert.equal(stepVisiblePage(presentation, 6, 'next'), null);
  assert.equal(stepVisiblePage(presentation, 3, 'previous'), 1);
  assert.equal(stepVisiblePage(presentation, 1, 'previous'), null);
});

test('PPT 页码规则：首尾隐藏页与全隐藏边界不越界', () => {
  const presentation = deck(3, [0, 2]);
  assert.equal(firstVisibleSlide(presentation), 1);
  assert.equal(stepVisiblePage(presentation, 1, 'previous'), null);
  assert.equal(stepVisiblePage(presentation, 2, 'next'), null);
  const allHidden = deck(3, [0, 1, 2]);
  assert.equal(stepVisiblePage(allHidden, 1, 'next'), null);
  assert.equal(stepVisiblePage(allHidden, 1, 'previous'), null);
});

test('控台课件条把 PPT 纳入翻页：页数取 deck 解析结果，步进走讲台同一规则', () => {
  const strip = readFileSync(new URL('../admin/admin-course-strip.tsx', import.meta.url), 'utf8');
  assert.ok(strip.includes("activeCourse.kind === 'ppt'"), 'PPT 纳入 pagedKind');
  assert.ok(strip.includes('pptPages') && strip.includes('resolvePptPage'), 'PPT 翻页复用统一页码 helper 按可见页步进');
  assert.ok(strip.includes('acquirePptDeck'), '通过租约读取 deck 页数快照，避免解析中被淘汰');
  const ppt = readFileSync(new URL('./course-ppt.tsx', import.meta.url), 'utf8');
  assert.ok(ppt.includes('firstVisibleSlide') && ppt.includes('resolveSlideIndex'), '讲台复用共享页码 helper');
  assert.equal(/function pageIndex\(/.test(ppt), false, '讲台不再保留本地页码规则副本');
});
