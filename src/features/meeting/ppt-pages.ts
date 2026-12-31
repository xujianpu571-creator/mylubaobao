import type { Presentation } from '@web-ppt/core';
import { pptPages, resolvePptPage } from './course-pagination.ts';

/**
 * PPT 共享页码 ↔ 幻灯片下标的统一规则。
 * 讲台放映（course-ppt）与控台课件条翻页共用同一份实现（course-pagination），避免两端对隐藏页的处理分叉。
 */

/** 第一张可放映（未标记隐藏）的幻灯片下标；全部隐藏时退回 0。 */
export function firstVisibleSlide(presentation: Presentation): number {
  const pages = pptPages(presentation.slides);
  return pages.visible.length ? pages.visible[0] - 1 : 0;
}

/** 共享页码 → 幻灯片下标（落在隐藏页时按最近可见页解析，避免落到隐藏页）。 */
export function resolveSlideIndex(presentation: Presentation, page: number): number {
  const resolved = resolvePptPage(pptPages(presentation.slides), page);
  return resolved === undefined ? 0 : resolved - 1;
}

/** 从当前共享页码前进/后退到下一个可见页，返回目标共享页码；没有可去的页时返回 null。 */
export function stepVisiblePage(presentation: Presentation, page: number, direction: 'previous' | 'next'): number | null {
  const pages = pptPages(presentation.slides);
  const index = pages.visible.indexOf(resolveSlideIndex(presentation, page) + 1);
  if (index < 0) return null;
  return direction === 'next' ? pages.visible[index + 1] ?? null : pages.visible[index - 1] ?? null;
}
