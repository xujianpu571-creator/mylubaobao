import { parse, type Presentation } from '@web-ppt/core';

type DeckEntry = {
  url: string;
  key: string;
  promise: Promise<Presentation>;
  presentation?: Presentation;
  users: number;
  lastUsed: number;
  /** 原始文件字节数：缓存除条数上限外再按总字节设预算，避免多份大课件同时驻留。 */
  bytes: number;
  retired: boolean;
  failed: boolean;
  controller: AbortController;
};

export type PptDeckLease = {
  presentation: Presentation;
  release: () => void;
};

const maxEntries = 3;
/** 解析结果驻留的内存预算（按原始文件字节估算）；超出时按最近最少使用淘汰空闲条目。 */
const maxTotalBytes = 160 * 1024 * 1024;
const entries = new Map<string, DeckEntry>();
let clock = 0;

async function readBytes(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(url, { signal, cache: 'force-cache' });
  if (!response.ok) throw new Error(`读取课件失败（HTTP ${response.status}）`);
  return response.arrayBuffer();
}

/**
 * 主线程解析真实课件。实测 43MB / 10 页 .pptx 解析约 14ms，
 * 足够快且稳定；此前引入的 Worker 消息协议在浏览器中会导致放映失败，已回退。
 * 老式 .ppt 与 OOXML .pptx 都由官方 parse 统一处理。
 */
function parseBytes(bytes: ArrayBuffer): Promise<Presentation> {
  return parse(bytes);
}

function disposeEntry(entry: DeckEntry) {
  if (entry.users > 0 || !entry.presentation) return;
  entry.presentation.dispose?.();
  entry.presentation = undefined;
}

function retireEntry(entry: DeckEntry) {
  if (entries.get(entry.key) === entry) entries.delete(entry.key);
  entry.retired = true;
  // 仍有调用方在等这份解析时不要中止，否则会把他们的放映一起打掉；
  // 无人等待才停止仍在进行的读取，避免后台无意义占用。
  if (entry.users === 0) entry.controller.abort();
  disposeEntry(entry);
}

function totalBytes() {
  let total = 0;
  for (const entry of entries.values()) total += entry.bytes;
  return total;
}

function prune() {
  if (entries.size <= maxEntries && totalBytes() <= maxTotalBytes) return;
  const idle = [...entries.values()].filter(entry => entry.users === 0)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  for (const entry of idle) {
    if (entries.size <= maxEntries && totalBytes() <= maxTotalBytes) break;
    retireEntry(entry);
  }
}

/**
 * 缓存条目的读取与解析只由条目自己的 controller 控制，绝不接受某个组件的
 * AbortSignal。组件卸载/StrictMode 复挂载只取消它自己的等待，不污染共享 Promise。
 */
function ensureEntry(url: string, key: string): DeckEntry {
  const current = entries.get(key);
  if (current && current.url === url && !current.failed) return current;
  if (current) retireEntry(current);

  const controller = new AbortController();
  const entry: DeckEntry = {
    url, key, controller, users: 0, lastUsed: ++clock, bytes: 0, retired: false, failed: false,
    promise: undefined as unknown as Promise<Presentation>,
  };
  entry.promise = (async () => {
    const bytes = await readBytes(url, controller.signal);
    if (controller.signal.aborted) throw new DOMException('解析已取消', 'AbortError');
    entry.bytes = bytes.byteLength;
    const presentation = await parseBytes(bytes);
    entry.presentation = presentation;
    return presentation;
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

/** 已解析完成的课件可直接取到，用于挂载首帧不闪占位。 */
export function peekPptDeck(url: string, key: string): Presentation | undefined {
  const entry = entries.get(key);
  return entry && !entry.failed && entry.url === url ? entry.presentation : undefined;
}

/** 预取课件字节与解析结果；不占用租约，容量不足时优先淘汰。 */
export function preloadPptDeck(url: string, key: string) {
  if (peekPptDeck(url, key)) return;
  ensureEntry(url, key);
  prune();
}

/** 等待课件读取与解析完成（不占租约），供只需页数等只读信息的调用方；失败时拒绝。 */
export function loadPptDeck(url: string, key: string): Promise<Presentation> {
  return ensureEntry(url, key).promise;
}

/**
 * 取得课件租约：同一份 Presentation 可在画布与预览间共享，
 * 全部释放后才允许淘汰并释放图片 URL。调用方取消只结束自己的等待，
 * 不取消共享解析；这样组件复挂载/切换预览不会留下永久失败的缓存。
 */
export function acquirePptDeck(url: string, key: string, signal?: AbortSignal): Promise<PptDeckLease> {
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

  return new Promise<PptDeckLease>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (cancelHandler) signal?.removeEventListener('abort', cancelHandler);
      fn();
    };
    // 调用方中止：只拒绝本次等待并归还租约，共享条目继续解析，后续挂载可直接命中。
    cancelHandler = () => finish(() => { release(); reject(abortError()); });
    signal?.addEventListener('abort', cancelHandler, { once: true });
    entry.promise.then(
      presentation => finish(() => resolve({ presentation, release })),
      error => finish(() => { release(); reject(error); }),
    );
  });
}
