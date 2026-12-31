import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { assetRemarkLength, cleanAssetRemark, maxAssetRemarkLength } from '../../contracts/assets.ts';

const strip = readFileSync(new URL('./admin-course-strip.tsx', import.meta.url), 'utf8');
const adminPage = readFileSync(new URL('./admin-page.tsx', import.meta.url), 'utf8');
const api = readFileSync(new URL('../meeting/meeting-api.ts', import.meta.url), 'utf8');

test('课件备注清理控制字符、合并空白并按字符计数', () => {
  assert.equal(cleanAssetRemark('  张三的演讲文件\r\n（第一天）\t '), '张三的演讲文件 （第一天）');
  assert.equal(cleanAssetRemark('\u0000\u0007'), '');
  assert.equal(maxAssetRemarkLength, 40);
  assert.equal(assetRemarkLength('😀'.repeat(40)), 40);
  assert.ok(assetRemarkLength(cleanAssetRemark('备注'.repeat(21))) > maxAssetRemarkLength);
});

test('课件条备注行独立于选课件按钮：行内编辑、Enter/失焦保存、Esc 取消、清空删除', () => {
  assert.match(strip, /onRemark: \(assetId: string, remark: string\) => void/);
  // 备注控件渲染在 course-card-select 按钮之外，不会误触切换课件。
  const selectStart = strip.indexOf('className="course-card-select"');
  const selectEnd = strip.indexOf('</button>', selectStart);
  const remarkAt = strip.indexOf('editingRemark ? (');
  assert.ok(selectStart > 0 && selectEnd > selectStart && remarkAt > selectEnd, '备注编辑入口独立于卡片选择按钮');
  assert.match(strip, /const next = cleanAssetRemark\(edit\.draft\)/);
  assert.match(strip, /assetRemarkLength\(next\) > maxAssetRemarkLength/);
  assert.match(strip, /onRemark\(edit\.id, next\)/);
  assert.match(strip, /maxLength=\{maxAssetRemarkLength\}/);
  assert.match(strip, /event\.key === 'Enter'[\s\S]{0,120}event\.currentTarget\.blur\(\)/);
  assert.match(strip, /event\.key === 'Escape'[\s\S]{0,80}cancelRemarkEdit\(\)/);
  assert.match(strip, /onClick=\{\(\) => startRemarkEdit\(asset\)\}/);
  assert.match(adminPage, /onRemark=\{\(assetId, remark\) => void saveRemark\(assetId, remark\)\}/);
  assert.match(adminPage, /meetingApi\.setAssetRemark\(assetId, remark\)/);
  assert.match(api, /setAssetRemark: async[\s\S]{0,260}invalidateAssetsCache\(\)/);
});

test('课件卡片拖拽排序：6px 阈值进入拖拽、中线换位、松手按 courseQueue 写回且不改当前课件', () => {
  assert.match(strip, /Math\.hypot\(dx, dy\) < 6/);
  assert.match(strip, /setPointerCapture\(session\.pointerId\)/);
  assert.match(strip, /session\.centers\[i\] < move\.clientX/);
  assert.match(strip, /const courseQueue = reorderCourseQueue\(layout\.courseQueue, ids\)/);
  assert.match(strip, /onChangeLayout\(\{ \.\.\.layout, courseQueue \}\)/);
  assert.ok(!/onChangeLayout\(\{[^}]*activeCourseId/.test(strip), '拖拽排序不改 activeCourseId，不重置页码');
  assert.match(strip, /key\.key !== 'Escape'[\s\S]{0,160}cancelDrag\(\)/);
  assert.match(strip, /data-dragging=\{dragging \? 'true' : undefined\}/);
  assert.match(strip, /onPointerDown=\{event => startDrag\(event, asset, index\)\}/);
});
