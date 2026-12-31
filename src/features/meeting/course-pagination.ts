export type PptPages = { count: number; visible: number[] };

export function pptPages(slides: readonly { hidden?: boolean }[]): PptPages {
  return { count: slides.length, visible: slides.flatMap((slide, index) => slide.hidden ? [] : [index + 1]) };
}

// 共享页码沿用原片序号。指定页隐藏时优先向后找，末尾则回退到最后一张可见页。
export function resolvePptPage({ visible }: PptPages, page: number) {
  return visible.find(value => value >= page) ?? visible.at(-1);
}

function validPage(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 100_000;
}

export function h5Progress(page: unknown, count: unknown) {
  if (!validPage(page)) return null;
  if (count === undefined) return { page, count: null };
  return validPage(count) && count >= page ? { page, count } : null;
}
