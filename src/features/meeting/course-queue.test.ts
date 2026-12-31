import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Asset } from '../../contracts/assets.ts';
import type { CanvasLayout } from '../../contracts/layout.ts';
import { pickAdjacentCourse, reorderCourseQueue, selectCourse, withCourse } from './course-queue.ts';

function asset(id: string, kind: Asset['kind'], available = true): Asset {
  return { id, kind, available, purpose: 'course', name: id, mime: '', size: 1, checksum: '', createdAt: '' };
}

const image = asset('image', 'image');
const video = asset('video', 'video');
const pdf = asset('pdf', 'pdf');
const text = asset('text', 'text');
const presentation = asset('slides', 'ppt');
const document = asset('document', 'word');
const unavailable = asset('unavailable', 'image', false);

test('course selection includes PPT and Word, skipping missing and unavailable files in both directions', () => {
  const assets = [text, document, video, presentation, pdf, unavailable, image];
  const courseQueue = [image.id, presentation.id, 'missing', video.id, unavailable.id, pdf.id, document.id, text.id];
  const step = (activeCourseId: string, direction: 'previous-course' | 'next-course') =>
    pickAdjacentCourse({ courseQueue, activeCourseId }, assets, direction);

  assert.deepEqual(step(image.id, 'next-course'), { status: 'selected', asset: presentation });
  assert.deepEqual(step(presentation.id, 'next-course'), { status: 'selected', asset: video });
  assert.deepEqual(step(video.id, 'previous-course'), { status: 'selected', asset: presentation });
  assert.deepEqual(step(video.id, 'next-course'), { status: 'selected', asset: pdf });
  // Word 有渲染兜底后进入可播放范围：pdf → Word → text 首尾相接。
  assert.deepEqual(step(pdf.id, 'next-course'), { status: 'selected', asset: document });
  assert.deepEqual(step(document.id, 'next-course'), { status: 'selected', asset: text });
  assert.deepEqual(step(text.id, 'previous-course'), { status: 'selected', asset: document });
  assert.deepEqual(step(image.id, 'previous-course'), { status: 'boundary' });
  assert.deepEqual(step(text.id, 'next-course'), { status: 'boundary' });
});

test('an unavailable active item keeps its position as a direction anchor', () => {
  const assets = [image, unavailable, pdf];
  const courseQueue = [image.id, 'missing', unavailable.id, pdf.id];
  for (const activeCourseId of ['missing', unavailable.id]) {
    assert.deepEqual(pickAdjacentCourse({ courseQueue, activeCourseId }, assets, 'previous-course'),
      { status: 'selected', asset: image });
    assert.deepEqual(pickAdjacentCourse({ courseQueue, activeCourseId }, assets, 'next-course'),
      { status: 'selected', asset: pdf });
  }

  assert.deepEqual(pickAdjacentCourse({ courseQueue: [image.id, unavailable.id], activeCourseId: unavailable.id }, assets, 'next-course'),
    { status: 'boundary' });
});

test('course selection reports empty when the queue contains no playable files', () => {
  assert.deepEqual(pickAdjacentCourse({ courseQueue: [], activeCourseId: null }, [image], 'next-course'), { status: 'empty' });
  const layout = { courseQueue: ['missing', unavailable.id], activeCourseId: 'missing' };
  assert.deepEqual(pickAdjacentCourse(layout, [image, unavailable], 'next-course'), { status: 'empty' });
  assert.deepEqual(pickAdjacentCourse(layout, [image, unavailable], 'previous-course'), { status: 'empty' });
});

function courseLayout(courseQueue: string[], activeCourseId: string | null): CanvasLayout {
  return { courseQueue, activeCourseId, nodes: [{ id: 'course', enabled: true }] } as unknown as CanvasLayout;
}

test('selectCourse makes the clicked course active even when another was playing', () => {
  const layout = courseLayout([presentation.id], presentation.id);
  const switched = selectCourse(layout, document.id);
  assert.deepEqual(switched.courseQueue, [presentation.id, document.id]);
  assert.equal(switched.activeCourseId, document.id);
  assert.equal(selectCourse(switched, presentation.id).activeCourseId, presentation.id);
  assert.equal(switched.nodes[0].enabled, true);
});

test('withCourse enabling a newly uploaded course selects it immediately', () => {
  const layout = courseLayout([presentation.id], presentation.id);
  const next = withCourse(layout, document.id, true, [presentation, document]);
  assert.equal(next.activeCourseId, document.id);
  assert.deepEqual(next.courseQueue, [presentation.id, document.id]);
});

test('withCourse disabling the active course falls back to an available course', () => {
  const layout = courseLayout([presentation.id, document.id], document.id);
  const next = withCourse(layout, document.id, false, [presentation, document]);
  assert.equal(next.activeCourseId, presentation.id);
  assert.deepEqual(next.courseQueue, [presentation.id]);
});

test('reorderCourseQueue applies the dragged visible order and keeps missing references in their slots', () => {
  const queue = [image.id, 'missing', presentation.id, pdf.id, text.id];
  // 可见课件 [image, presentation, pdf, text] 拖成 pdf 在前、text 其次；缺失引用留在原槽位。
  assert.deepEqual(reorderCourseQueue(queue, [pdf.id, text.id, image.id, presentation.id]),
    [pdf.id, 'missing', text.id, image.id, presentation.id]);
  // 缺失引用的槽位不动，所以只传入部分可见 id 时顺序不变；未知 id 与重复 id 被忽略。
  assert.deepEqual(reorderCourseQueue(queue, [pdf.id, '未知', pdf.id]), queue);
  assert.deepEqual(reorderCourseQueue(queue, [image.id, 'missing', presentation.id, pdf.id, text.id]), queue);
  assert.deepEqual(reorderCourseQueue([], [image.id]), []);
});
