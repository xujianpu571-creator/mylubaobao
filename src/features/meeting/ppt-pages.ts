import type { Presentation } from '@web-ppt/core';

/**
 * PPT 共享页码 ↔ 幻灯片下标的统一规则。
 * 讲台放映（course-ppt）与控台课件条翻页共用，避免两端对隐藏页的处理分叉。
 */

/** 第一张可放映（未标记隐藏）的幻灯片下标；全部隐藏时退回 0。 */
export function firstVisibleSlide(presentation: Presentation): number {
  const index = presentation.slides.findIndex(slide => !slide.hidden);
  return index < 0 ? 0 : index;
}

/** 共享页码 → 幻灯片下标（落在隐藏页时按最近可见页解析，避免落到隐藏页）。 */
export function resolveSlideIndex(presentation: Presentation, page: number): number {
  const total = presentation.slides.length;
  const raw = Math.min(total - 1, Math.max(0, Math.trunc(page) - 1));
  if (!presentation.slides[raw]?.hidden) return raw;
  for (let index = raw + 1; index < total; index += 1) if (!presentation.slides[index].hidden) return index;
  for (let index = raw - 1; index >= 0; index -= 1) if (!presentation.slides[index].hidden) return index;
  return raw;
}

/** 从当前共享页码前进/后退到下一个可见页，返回目标共享页码；没有可去的页时返回 null。 */
export function stepVisiblePage(presentation: Presentation, page: number, direction: 'previous' | 'next'): number | null {
  const slides = presentation.slides;
  const current = resolveSlideIndex(presentation, page);
  if (direction === 'next') {
    for (let index = current + 1; index < slides.length; index += 1) {
      if (!slides[index].hidden) return index + 1;
    }
    return null;
  }
  for (let index = current - 1; index >= 0; index -= 1) {
    if (!slides[index].hidden) return index + 1;
  }
  return null;
}
