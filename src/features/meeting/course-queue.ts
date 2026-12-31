import type { Asset } from '../../contracts/assets.ts';
import type { CanvasLayout } from '../../contracts/layout.ts';

export type CourseDirection = 'previous-course' | 'next-course';
type CourseSelection = { status: 'selected'; asset: Asset } | { status: 'empty' | 'boundary' };

// Word 现在有渲染兜底（本机 LibreOffice 精准转换，缺失时纯 JS 文字分页），
// 因此和 PDF/PPT 一样可以作为上下一个课件；否则它只能靠手点，翻页笔会跳过它。
const playableKinds = new Set<Asset['kind']>(['image', 'video', 'audio', 'pdf', 'text', 'ppt', 'word', 'html', 'keynote']);

export function pickAdjacentCourse(
  { courseQueue, activeCourseId }: Pick<CanvasLayout, 'courseQueue' | 'activeCourseId'>,
  assets: readonly Asset[],
  direction: CourseDirection,
): CourseSelection {
  const playableAssets = new Map(assets.filter(asset => asset.available && playableKinds.has(asset.kind))
    .map(asset => [asset.id, asset]));
  const active = activeCourseId === null ? -1 : courseQueue.indexOf(activeCourseId);
  if (active === -1) return { status: 'empty' };

  const step = direction === 'next-course' ? 1 : -1;
  for (let index = active + step; index >= 0 && index < courseQueue.length; index += step) {
    const asset = playableAssets.get(courseQueue[index]);
    if (asset) return { status: 'selected', asset };
  }
  return { status: courseQueue.some(id => playableAssets.has(id)) ? 'boundary' : 'empty' };
}

/**
 * 拖拽排序后的新队列：只重排传入的可见课件 id，队列里其它项（如缺失引用）保持原槽位不动。
 * 不在队列中的 id 忽略，重复 id 只取首个；返回与 queue 等长的排列，不会丢失引用。
 */
export function reorderCourseQueue(queue: readonly string[], ordered: readonly string[]): string[] {
  const next: string[] = [];
  const taken = new Set<string>();
  for (const id of ordered) {
    if (queue.includes(id) && !taken.has(id)) {
      taken.add(id);
      next.push(id);
    }
  }
  let index = 0;
  return queue.map(id => (taken.has(id) ? next[index++] : id));
}

/** 选择课件：唯一当前课件 activeCourseId，同时确保在课件队列里并打开课件模块显示。 */
export function selectCourse(layout: CanvasLayout, id: string): CanvasLayout {
  const courseQueue = layout.courseQueue.includes(id) ? layout.courseQueue : [...layout.courseQueue, id];
  return {
    ...layout,
    courseQueue,
    activeCourseId: id,
    nodes: layout.nodes.map(node => node.id === 'course' ? { ...node, enabled: true } : node),
  };
}

/** 添加课件引用即上台；移除当前课件时回落到下一个可用课件。 */
export function withCourse(layout: CanvasLayout, id: string, enabled: boolean, assets: readonly Asset[]): CanvasLayout {
  if (enabled) return selectCourse(layout, id);
  const courseQueue = layout.courseQueue.filter(courseId => courseId !== id);
  const activeCourseId = layout.activeCourseId === id
    ? courseQueue.find(candidate => assets.some(asset => asset.id === candidate && asset.available)) ?? courseQueue[0] ?? null
    : layout.activeCourseId;
  return { ...layout, courseQueue, activeCourseId };
}
