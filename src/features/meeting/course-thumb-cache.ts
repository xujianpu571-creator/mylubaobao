import { slideToPng } from '@web-ppt/core';
import { acquirePptDeck } from './ppt-deck-cache.ts';

type Entry = { promise: Promise<string | null>; url?: string; state: 'pending' | 'ready' | 'error'; used: number };

const maxEntries = 24;
const entries = new Map<string, Entry>();
let clock = 0;

/**
 * 课件条缩略图缓存：PPT 首页光栅化为 PNG、文本取开头片段。
 * 与课件页图缓存（course-page-cache）同一思路：按资产 + 校验和缓存 blob URL，
 * 讲台、监看、课件条共享，失败只在本次回退图标、下次重进可重试。
 */
function prune() {
  if (entries.size <= maxEntries) return;
  const idle = [...entries.entries()].sort((a, b) => a[1].used - b[1].used);
  for (const [key, entry] of idle) {
    if (entries.size <= maxEntries) break;
    entries.delete(key);
    if (entry.url?.startsWith('blob:')) URL.revokeObjectURL(entry.url);
  }
}

export function peekPptThumb(key: string): string | undefined {
  const entry = entries.get('ppt:' + key);
  return entry?.state === 'ready' ? entry.url : undefined;
}

export function loadPptThumb(url: string, key: string, deckKey: string): Promise<string | null> {
  const cacheKey = 'ppt:' + key;
  const existing = entries.get(cacheKey);
  if (existing) {
    existing.used = ++clock;
    return existing.promise;
  }
  const record: Entry = { promise: undefined as unknown as Promise<string | null>, state: 'pending', used: ++clock };
  record.promise = (async () => {
    const { presentation, release } = await acquirePptDeck(url, deckKey);
    try {
      const slide = presentation.slides.find(item => !item.hidden) ?? presentation.slides[0];
      if (!slide) throw new Error('课件没有可预览的页面');
      const blob = await slideToPng(presentation, slide, 0.25);
      const objectUrl = URL.createObjectURL(blob);
      record.url = objectUrl;
      record.state = 'ready';
      return objectUrl;
    } finally {
      release();
    }
  })().catch(() => {
    record.state = 'error';
    if (entries.get(cacheKey) === record) entries.delete(cacheKey);
    return null;
  });
  entries.set(cacheKey, record);
  prune();
  return record.promise;
}

export function peekTextPreview(key: string): string | undefined {
  const entry = entries.get('text:' + key);
  return entry?.state === 'ready' ? entry.url : undefined;
}

export function loadTextPreview(url: string, key: string): Promise<string | null> {
  const cacheKey = 'text:' + key;
  const existing = entries.get(cacheKey);
  if (existing) {
    existing.used = ++clock;
    return existing.promise;
  }
  const record: Entry = { promise: undefined as unknown as Promise<string | null>, state: 'pending', used: ++clock };
  record.promise = (async () => {
    const response = await fetch(url, { cache: 'force-cache' });
    if (!response.ok) throw new Error('读取文本失败');
    const text = (await response.text()).replace(/\r\n?/g, '\n').trim();
    record.url = text.slice(0, 240);
    record.state = 'ready';
    return record.url;
  })().catch(() => {
    record.state = 'error';
    if (entries.get(cacheKey) === record) entries.delete(cacheKey);
    return null;
  });
  entries.set(cacheKey, record);
  prune();
  return record.promise;
}
