import assert from 'node:assert/strict';
import { test } from 'node:test';
import { advanceCursor, cursorShape, mergeCoursePage, retreatCursor, sameCursor } from './course-page.ts';
import type { CoursePageState } from './meeting.ts';

test('游标形状与比较：缺省 step/steps 视为 0', () => {
  assert.deepEqual(cursorShape({ page: 3 }), { page: 3, step: 0, steps: 0 });
  assert.deepEqual(cursorShape(null), { page: 0, step: 0, steps: 0 });
  assert.equal(sameCursor({ page: 2, step: 1, steps: 3 }, { page: 2, step: 1, steps: 3 }), true);
  assert.equal(sameCursor({ page: 2 }, { page: 2, step: 0, steps: 0 }), true);
  assert.equal(sameCursor({ page: 2, step: 1, steps: 3 }, { page: 2, step: 0, steps: 3 }), false);
  assert.equal(sameCursor({ page: 2 }, { page: 3 }), false);
});

test('mergeCoursePage：无变化返回原对象，不递增 revision', () => {
  const state: CoursePageState = { page: 2, revision: 5, step: 1, steps: 3 };
  assert.equal(mergeCoursePage(state, { page: 2 }), state);
  assert.equal(mergeCoursePage(state, { page: 2, step: 1, steps: 3 }), state);
  const bare: CoursePageState = { page: 2, revision: 5 };
  assert.equal(mergeCoursePage(bare, { page: 2 }), bare);
});

test('mergeCoursePage：同页步进保留未给出的字段并递增 revision', () => {
  const state: CoursePageState = { page: 4, revision: 2, step: 0, steps: 3, count: 12 };
  const first = mergeCoursePage(state, { page: 4, step: 1 });
  assert.deepEqual(first, { page: 4, revision: 3, step: 1, steps: 3, count: 12 });
  const second = mergeCoursePage(first, { page: 4, steps: 4 });
  assert.deepEqual(second, { page: 4, revision: 4, step: 1, steps: 4, count: 12 });
  // 讲台回报具体步数（带 step/steps）：清掉落点指令。
  const consoleLanding = mergeCoursePage(second, { page: 4, landing: 'terminal' });
  assert.equal(consoleLanding.landing, 'terminal');
  const settled = mergeCoursePage(consoleLanding, { page: 4, step: 4, steps: 4 });
  assert.deepEqual(settled, { page: 4, revision: 6, step: 4, steps: 4, count: 12 });
});

test('mergeCoursePage：换页清空上页步数，显式落点保留到讲台回报', () => {
  const state: CoursePageState = { page: 4, revision: 7, step: 3, steps: 3, count: 12 };
  const next = mergeCoursePage(state, { page: 5 });
  assert.deepEqual(next, { page: 5, revision: 8, count: 12 });
  const jumped = mergeCoursePage(next, { page: 9, landing: 'terminal' });
  assert.deepEqual(jumped, { page: 9, revision: 9, count: 12, landing: 'terminal' });
  // 讲台落终态后回报：清掉 landing。
  const reported = mergeCoursePage(jumped, { page: 9, step: 2, steps: 2 });
  assert.deepEqual(reported, { page: 9, revision: 10, count: 12, step: 2, steps: 2 });
  // 换页时带 step/steps（讲台首次进入即回报）直接写入。
  const direct = mergeCoursePage(state, { page: 6, step: 0, steps: 2 });
  assert.deepEqual(direct, { page: 6, revision: 8, count: 12, step: 0, steps: 2 });
});

test('mergeCoursePage：count 变化即使游标不变也递增 revision', () => {
  const state: CoursePageState = { page: 3, revision: 1, step: 1, steps: 2, count: 9 };
  assert.deepEqual(mergeCoursePage(state, { page: 3, step: 1, steps: 2, count: 11 }),
    { page: 3, revision: 2, step: 1, steps: 2, count: 11 });
  assert.equal(mergeCoursePage(state, { page: 3, step: 1, steps: 2, count: 9 }), state);
});

test('advanceCursor / retreatCursor：先走本页动画步再跨页', () => {
  assert.deepEqual(advanceCursor({ page: 2, step: 0, steps: 2 }, 3), { page: 2, step: 1, steps: 2 });
  assert.deepEqual(advanceCursor({ page: 2, step: 2, steps: 2 }, 3), { page: 3 });
  assert.deepEqual(advanceCursor({ page: 2 }, 3), { page: 3 });
  assert.equal(advanceCursor({ page: 5, step: 1, steps: 1 }), null);

  assert.deepEqual(retreatCursor({ page: 3, step: 2, steps: 2 }, 2), { page: 3, step: 1, steps: 2 });
  assert.deepEqual(retreatCursor({ page: 3, step: 0, steps: 2 }, 2), { page: 2, landing: 'terminal' });
  assert.deepEqual(retreatCursor({ page: 3 }, 2), { page: 2, landing: 'terminal' });
  assert.equal(retreatCursor({ page: 1, step: 0, steps: 2 }), null);
});
