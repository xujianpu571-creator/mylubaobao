import { createRequire } from 'node:module';
import type { Deck, KeynoteDocument } from '@dotkey/core';

// @dotkey/core 的 ESM 入口以无扩展名方式引用 protobufjs/light，Node ESM 解析会报找不到模块；
// 服务端统一走 CJS 入口（protobufjs 在 CJS 下解析正常）。解析只在服务端做，浏览器只拿纯 JSON。
type DotkeyCore = typeof import('@dotkey/core');
const core = createRequire(import.meta.url)('@dotkey/core') as DotkeyCore;

export class KeynoteParseError extends Error {}

type CachedResource = { mime: string; bytes: Buffer };
type Entry = {
  key: string;
  document: KeynoteDocument;
  json: string;
  slideCount: number;
  resources: Map<string, CachedResource>;
  lastUsed: number;
};

// 同时只保留最近两份 deck（讲台当前 + 控台监看共用同一份；切换课件时淘汰旧的一份）。
const maxEntries = 2;
const entries = new Map<string, Entry>();
let clock = 0;
// Keynote 资源 id 是数字串；限制字符集避免把任意路径带进资源查询。
const resourceIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

function retire(entry: Entry) {
  if (entries.get(entry.key) === entry) entries.delete(entry.key);
  entry.resources.clear();
}

function prune() {
  if (entries.size <= maxEntries) return;
  const idle = [...entries.values()].sort((a, b) => a.lastUsed - b.lastUsed);
  while (entries.size > maxEntries && idle.length) retire(idle.shift()!);
}

/**
 * 解析 .key 包为可下发的 deck JSON（纯数据、不含媒体二进制），并在内存里保留解析结果，
 * 供同一课件的媒体资源按需读取与转码（TIFF → PNG 等）。同一 assetId + checksum 直接命中缓存。
 */
export function loadKeynoteDeck(assetId: string, checksum: string, bytes: Buffer): { json: string; slideCount: number } {
  const cached = peekKeynoteDeck(assetId, checksum);
  if (cached) return cached;
  let document: KeynoteDocument;
  try {
    document = core.parseKeynoteSync(bytes);
  } catch (cause) {
    throw new KeynoteParseError(cause instanceof Error ? cause.message : 'Keynote 文件无法解析。');
  }
  if (!document.deck.slides.length) throw new KeynoteParseError('Keynote 没有可放映的幻灯片。');
  const key = assetId + ':' + checksum;
  const json = JSON.stringify(document.deck);
  const entry: Entry = {
    key, document, json, slideCount: document.deck.slides.length,
    resources: new Map(), lastUsed: ++clock,
  };
  entries.set(key, entry);
  prune();
  return { json, slideCount: entry.slideCount };
}

/** 已解析缓存的 deck JSON；命中时无需再读原文件（媒体资源请求走这里避免重复读大文件）。 */
export function peekKeynoteDeck(assetId: string, checksum: string): { json: string; slideCount: number } | undefined {
  const entry = entries.get(assetId + ':' + checksum);
  if (!entry) return undefined;
  entry.lastUsed = ++clock;
  return { json: entry.json, slideCount: entry.slideCount };
}

/** 读取已解析 deck 的单个媒体资源；未缓存过则按 dotkey 规则读取/转码并缓存。 */
export function keynoteResource(assetId: string, checksum: string, resourceId: string): CachedResource | undefined {
  if (!resourceIdPattern.test(resourceId)) return undefined;
  const entry = entries.get(assetId + ':' + checksum);
  if (!entry) return undefined;
  const cached = entry.resources.get(resourceId);
  if (cached) return cached;
  const info = entry.document.resource(resourceId);
  if (!info?.available) return undefined;
  const bytes = entry.document.resourceBytes(resourceId);
  if (!bytes?.length) return undefined;
  const resource: CachedResource = { mime: info.mimeType, bytes: Buffer.from(bytes) };
  entry.resources.set(resourceId, resource);
  return resource;
}

export type { Deck };
