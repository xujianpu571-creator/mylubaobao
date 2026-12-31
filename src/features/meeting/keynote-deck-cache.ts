import type { Deck } from '@dotkey/core';

type DeckEntry = {
  url: string;
  key: string;
  promise: Promise<Deck>;
  deck?: Deck;
  users: number;
  lastUsed: number;
  retired: boolean;
  failed: boolean;
  controller: AbortController;
};

export type KeynoteDeckLease = {
  deck: Deck;
  release: () => void;
};

const maxEntries = 2;
const entries = new Map<string, DeckEntry>();
let clock = 0;

async function readDeck(url: string, signal: AbortSignal): Promise<Deck> {
  const response = await fetch(url, { signal, cache: 'force-cache' });
  if (!response.ok) throw new Error(`读取课件失败（HTTP ${response.status}）`);
  const deck = await response.json() as Deck;
  if (!deck || !Array.isArray(deck.slides) || !deck.size) throw new Error('课件数据无效');
  return deck;
}

function disposeEntry(entry: DeckEntry) {
  // deck 是纯 JSON，没有 blob URL 需要释放；清空引用等待 GC。
  if (entry.users > 0) return;
  entry.deck = undefined;
}

function retireEntry(entry: DeckEntry) {
  if (entries.get(entry.key) === entry) entries.delete(entry.key);
  entry.retired = true;
  if (entry.users === 0) entry.controller.abort();
  disposeEntry(entry);
}

function prune() {
  if (entries.size <= maxEntries) return;
  const idle = [...entries.values()].filter(entry => entry.users === 0)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  for (const entry of idle) {
    if (entries.size <= maxEntries) break;
    retireEntry(entry);
  }
}

function ensureEntry(url: string, key: string): DeckEntry {
  const current = entries.get(key);
  if (current && current.url === url && !current.failed) return current;
  if (current) retireEntry(current);

  const controller = new AbortController();
  const entry: DeckEntry = {
    url, key, controller, users: 0, lastUsed: ++clock, retired: false, failed: false,
    promise: undefined as unknown as Promise<Deck>,
  };
  entry.promise = (async () => {
    const deck = await readDeck(url, controller.signal);
    entry.deck = deck;
    return deck;
  })().catch(error => {
    entry.failed = true;
    if (entries.get(key) === entry) entries.delete(key);
    entry.retired = true;
    throw error;
  });
  // 预取没有调用方等待，这里兜住拒绝，避免 unhandled rejection；真实调用方仍拿到同一错误。
  void entry.promise.catch(() => undefined);
  entries.set(key, entry);
  return entry;
}

function abortError(): DOMException {
  return new DOMException('解析已取消', 'AbortError');
}

/** 已取到的 Keynote deck 可直接使用，用于挂载首帧不闪占位。 */
export function peekKeynoteDeck(url: string, key: string): Deck | undefined {
  const entry = entries.get(key);
  return entry && !entry.failed && entry.url === url ? entry.deck : undefined;
}

/** 预取 deck JSON；不占用租约，容量不足时优先淘汰。 */
export function preloadKeynoteDeck(url: string, key: string) {
  if (peekKeynoteDeck(url, key)) return;
  ensureEntry(url, key);
  prune();
}

/**
 * 取得课件租约：同一份 deck 可在画布与预览间共享，全部释放后才允许淘汰。
 * 调用方取消只结束自己的等待，不取消共享请求，避免组件复挂载/切换预览留下永久失败的缓存。
 */
export function acquireKeynoteDeck(url: string, key: string, signal?: AbortSignal): Promise<KeynoteDeckLease> {
  if (signal?.aborted) return Promise.reject(abortError());
  const entry = ensureEntry(url, key);
  entry.users += 1;
  entry.lastUsed = ++clock;

  let released = false;
  let cancelHandler: (() => void) | undefined;
  function release() {
    if (released) return;
    released = true;
    if (cancelHandler) signal?.removeEventListener('abort', cancelHandler);
    entry.users -= 1;
    if (entry.retired) disposeEntry(entry);
    prune();
  }

  return new Promise<KeynoteDeckLease>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (cancelHandler) signal?.removeEventListener('abort', cancelHandler);
      fn();
    };
    cancelHandler = () => finish(() => { release(); reject(abortError()); });
    signal?.addEventListener('abort', cancelHandler, { once: true });
    entry.promise.then(
      deck => finish(() => resolve({ deck, release })),
      error => finish(() => { release(); reject(error); }),
    );
  });
}
