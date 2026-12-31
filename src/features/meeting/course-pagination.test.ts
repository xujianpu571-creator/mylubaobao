import assert from 'node:assert/strict';
import test from 'node:test';
import { h5Progress, pptPages, resolvePptPage } from './course-pagination.ts';

test('PPT 按原页码跳过首尾和中间隐藏页，全部隐藏时不提供翻页', () => {
  const pages = pptPages([true, false, true, false, true].map(hidden => ({ hidden })));
  assert.deepEqual(pages, { count: 5, visible: [2, 4] });
  assert.equal(resolvePptPage(pages, 1), 2);
  assert.equal(resolvePptPage(pages, 3), 4);
  assert.equal(resolvePptPage(pages, 5), 4);
  assert.equal(resolvePptPage(pptPages([{ hidden: true }]), 1), undefined);
});

test('HTML 页数必须有效，缺少总页数时只接收当前页，不猜测边界', () => {
  assert.deepEqual(h5Progress(2, 39), { page: 2, count: 39 });
  assert.deepEqual(h5Progress(2, undefined), { page: 2, count: null });
  for (const invalid of [0, -1, 1.2, '3', null, true, 100_001, NaN]) {
    assert.equal(h5Progress(invalid, 39), null);
    assert.equal(h5Progress(1, invalid), null);
  }
  assert.equal(h5Progress(3, 2), null);
});
