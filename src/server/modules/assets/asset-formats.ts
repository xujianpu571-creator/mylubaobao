import { extname } from 'node:path';
import { crc32 } from 'node:zlib';
import type { Asset, AssetKind } from '../../../contracts/assets.ts';
import { isOoxml, isLegacyOffice, zipEntries } from './office-formats.ts';

function isPng(bytes: Buffer) {
  if (bytes.length < 45 || bytes.readBigUInt64BE(0) !== 0x89504e470d0a1a0an) return false;
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR'
    || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)) return false;
  let hasImageData = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + size + 12;
    if (end > bytes.length) return false;
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return false;
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT' && size > 0) hasImageData = true;
    if (type === 'IEND') return hasImageData && size === 0 && end === bytes.length;
    offset = end;
  }
  return false;
}

export function jpegDimensions(bytes: Buffer) {
  if (bytes.length < 12 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return;
  let width = 0;
  let height = 0;
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset++] !== 0xff) return;
    while (bytes[offset] === 0xff) offset++;
    if (offset + 3 > bytes.length) return;
    const marker = bytes[offset++];
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length - 2) return;
    if (marker === 0xda) return width && height && offset + size < bytes.length - 2 ? { width, height } : undefined;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (size < 8) return;
      const frameHeight = bytes.readUInt16BE(offset + 3);
      const frameWidth = bytes.readUInt16BE(offset + 5);
      if (!frameWidth || !frameHeight) return;
      width = Math.max(width, frameWidth);
      height = Math.max(height, frameHeight);
    }
    offset += size;
  }
}

const isJpeg = (bytes: Buffer) => !!jpegDimensions(bytes);

function isGif(bytes: Buffer) {
  if (bytes.length < 25 || !/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))
    || !bytes.readUInt16LE(6) || !bytes.readUInt16LE(8)) return false;
  const colorTableSize = (flags: number) => (flags & 0x80) ? 3 * (2 << (flags & 7)) : 0;
  let offset = 13 + colorTableSize(bytes[10]);
  let hasFrame = false;
  while (offset < bytes.length) {
    const block = bytes[offset++];
    if (block === 0x3b) return hasFrame && offset === bytes.length;
    if (block === 0x21) {
      offset++;
    } else if (block === 0x2c) {
      if (offset + 10 > bytes.length || !bytes.readUInt16LE(offset + 4) || !bytes.readUInt16LE(offset + 6)) return false;
      offset += 10 + colorTableSize(bytes[offset + 8]);
      hasFrame = true;
    } else {
      return false;
    }
    while (offset < bytes.length) {
      const size = bytes[offset++];
      if (size === 0) break;
      offset += size;
    }
  }
  return false;
}

function isWebp(bytes: Buffer) {
  if (bytes.length < 26 || bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WEBP' || bytes.readUInt32LE(4) !== bytes.length - 8) return false;
  const first = bytes.toString('ascii', 12, 16);
  if (!['VP8 ', 'VP8L', 'VP8X'].includes(first)) return false;
  let offset = 12;
  let hasFrame = false;
  for (; offset + 8 <= bytes.length;) {
    const tag = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    const end = body + size + (size % 2);
    if (end > bytes.length) return false;
    if (tag === 'VP8 ' && size >= 10 && bytes.subarray(body + 3, body + 6).equals(Buffer.from([0x9d, 1, 0x2a]))) hasFrame = true;
    if (tag === 'VP8L' && size >= 5 && bytes[body] === 0x2f) hasFrame = true;
    if (tag === 'ANMF' && first === 'VP8X' && size > 24) hasFrame = true;
    offset = end;
  }
  return hasFrame && offset === bytes.length;
}

function isMp4(bytes: Buffer) {
  let hasBrand = false;
  let hasMovie = false;
  let hasData = false;
  let offset = 0;
  for (; offset + 8 <= bytes.length;) {
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    let size = bytes.readUInt32BE(offset);
    let header = 8;
    if (size === 1) {
      header = 16;
      if (offset + header > bytes.length) return false;
      size = Number(bytes.readBigUInt64BE(offset + 8));
    } else if (size === 0) {
      size = bytes.length - offset;
    }
    if (size < header || offset + size > bytes.length) return false;
    if (type === 'ftyp') {
      const payloadSize = size - header;
      if (payloadSize < 8 || payloadSize > 4096 || payloadSize % 4 !== 0) return false;
      const start = offset + header;
      const brandMatches = (at: number) => /^(?:iso[m2-9]|mp4[12]|avc1|dash|M4V |cmf[cv])$/.test(bytes.toString('latin1', at, at + 4));
      hasBrand = brandMatches(start);
      for (let at = start + 8; at < offset + size && !hasBrand; at += 4) {
        hasBrand = brandMatches(at);
      }
    }
    if (type === 'moov' && size > header) hasMovie = true;
    if (type === 'mdat' && size > header) hasData = true;
    offset += size;
  }
  return offset === bytes.length && hasBrand && hasMovie && hasData;
}

function vint(bytes: Buffer, offset: number, id = false) {
  const first = bytes[offset];
  if (!first) return undefined;
  let width = 1;
  let mask = 0x80;
  while (!(first & mask)) {
    mask >>= 1;
    width++;
  }
  if ((id && width > 4) || offset + width > bytes.length) return undefined;
  const end = offset + width;
  const unknown = !id && (first & (mask - 1)) === mask - 1 &&
    bytes.subarray(offset + 1, end).every((byte) => byte === 0xff);
  if (unknown) return { value: 0, end, unknown };
  let value = id ? first : first & (mask - 1);
  for (let i = 1; i < width; i++) value = value * 256 + bytes[offset + i];
  return Number.isSafeInteger(value) ? { value, end, unknown } : undefined;
}

function isWebm(bytes: Buffer) {
  if (bytes.length < 16 || bytes.readUInt32BE(0) !== 0x1a45dfa3) return false;
  const header = vint(bytes, 4);
  if (!header || header.unknown) return false;
  const end = header.end + header.value;
  if (end + 5 > bytes.length || bytes.readUInt32BE(end) !== 0x18538067) return false;
  let isWebmType = false;
  for (let offset = header.end; offset < end;) {
    const id = vint(bytes, offset, true);
    const field = id && vint(bytes, id.end);
    if (!id || !field || field.unknown || field.end + field.value > end) return false;
    offset = field.end + field.value;
    if (id.value === 0x4282 && bytes.toString('ascii', field.end, offset) === 'webm') isWebmType = true;
  }
  const segment = vint(bytes, end + 4);
  if (!isWebmType || !segment) return false;
  const segmentEnd = segment.unknown ? bytes.length : segment.end + segment.value;
  if (segmentEnd !== bytes.length) return false;
  let tracks = false;
  let cluster = false;
  for (let offset = segment.end; offset < segmentEnd;) {
    const id = vint(bytes, offset, true);
    const field = id && vint(bytes, id.end);
    if (!id || !field || field.end + field.value > segmentEnd) return false;
    if (id.value === 0x1654ae6b && field.value > 0) tracks = true;
    if (id.value === 0x1f43b675) {
      if (field.unknown) return tracks && field.end < segmentEnd;
      if (field.value > 0) cluster = true;
    }
    if (field.unknown) return false;
    offset = field.end + field.value;
  }
  return tracks && cluster;
}

function isWav(bytes: Buffer) {
  return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WAVE' && bytes.readUInt32LE(4) === bytes.length - 8;
}

function isMp3(bytes: Buffer) {
  // ID3v2 标签头，或 MPEG 音频帧同步字（11 位全 1 + 2 位版本/层）。
  if (bytes.length >= 10 && bytes.toString('ascii', 0, 3) === 'ID3' &&
      bytes[3] <= 0x0f && bytes[4] <= 0x0f && bytes[5] <= 0x0f && bytes[6] <= 0x0f) return true;
  if (bytes.length < 4 || bytes[0] !== 0xff || (bytes[1] & 0xe0) !== 0xe0) return false;
  const version = (bytes[1] >> 3) & 0x03;
  const layer = (bytes[1] >> 1) & 0x03;
  return version !== 0x01 && layer !== 0x00 && (bytes[2] & 0xf0) !== 0xf0;
}

function isPdf(bytes: Buffer) {
  return /^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(bytes.toString('ascii', 0, 10)) &&
    /%%EOF[\u0009\u000a\u000c\u000d ]*$/.test(bytes.toString('latin1', Math.max(0, bytes.length - 1024)));
}

function isUtf8Text(bytes: Buffer) {
  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const start = content.trimStart();
    return content.length > 0 && !/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u.test(content)
      && !/^<(?:!doctype\b|\?xml\b|!--|html\b|svg\b|script\b|head\b|body\b|iframe\b)/i.test(start);
  } catch {
    return false;
  }
}

// H5 课件只收单文件 HTML：必须以合法的网页标记开头（doctype / html / head / meta / 注释 / xml 声明），
// 且开头片段里必须出现 html/head/body 结构。一段普通文本或纯脚本改名 .html 会被拒绝。
function isHtml(bytes: Buffer) {
  try {
    const head = new TextDecoder('utf-8', { fatal: true })
      .decode(bytes.subarray(0, 4096), { stream: bytes.length > 4096 }).replace(/^\uFEFF/, '').trimStart();
    return /^(?:<!doctype\s+html\b|<html\b|<head\b|<meta\b|<!--|<\?xml\b)/i.test(head)
      && /<(?:html|head|body)\b/i.test(head);
  } catch {
    return false;
  }
}

// Keynote（.key）是 ZIP 包：新版包内为 Index/*.iwa（iWork 压缩 protobuf）与 Metadata/*.plist，
// 旧版 index.apxl 没有 .iwa，会被这里拒绝（解析器只支持新版包）。
function isKeynote(bytes: Buffer) {
  const entries = zipEntries(bytes);
  if (!entries) return false;
  const names = [...entries.keys()];
  return names.some(name => /^Index\/[^/]+\.iwa$/.test(name))
    && names.some(name => name.startsWith('Metadata/'));
}

type Format = { kind: AssetKind; mime: string; aliases?: string[]; check: (bytes: Buffer) => boolean };
const jpeg: Format = { kind: 'image', mime: 'image/jpeg', check: isJpeg };
const formats: Record<string, Format> = {
  '.png': { kind: 'image', mime: 'image/png', check: isPng },
  '.jpg': jpeg,
  '.jpeg': jpeg,
  '.gif': { kind: 'image', mime: 'image/gif', check: isGif },
  '.webp': { kind: 'image', mime: 'image/webp', check: isWebp },
  '.mp4': { kind: 'video', mime: 'video/mp4', check: isMp4 },
  '.webm': { kind: 'video', mime: 'video/webm', check: isWebm },
  '.mp3': { kind: 'audio', mime: 'audio/mpeg', check: isMp3 },
  '.wav': { kind: 'audio', mime: 'audio/wav', check: isWav },
  '.pdf': { kind: 'pdf', mime: 'application/pdf', check: isPdf },
  '.txt': { kind: 'text', mime: 'text/plain', check: isUtf8Text },
  '.html': { kind: 'html', mime: 'text/html', check: isHtml },
  '.htm': { kind: 'html', mime: 'text/html', check: isHtml },
  '.pptx': { kind: 'ppt', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', check: (bytes) => isOoxml(bytes, 'ppt') },
  '.docx': { kind: 'word', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', check: (bytes) => isOoxml(bytes, 'word') },
  '.ppt': { kind: 'ppt', mime: 'application/vnd.ms-powerpoint', check: (bytes) => isLegacyOffice(bytes, 'ppt') },
  '.doc': { kind: 'word', mime: 'application/msword', check: (bytes) => isLegacyOffice(bytes, 'word') },
  '.key': {
    kind: 'keynote', mime: 'application/vnd.apple.keynote',
    // 不同浏览器/系统给 .key 的 MIME 不一致，统一按包内结构校验，这里只放行已知别名。
    aliases: ['application/x-iwork-keynote-sffkey', 'application/zip', 'application/x-zip-compressed'],
    check: isKeynote,
  },
};

export function wordFormat(asset: Asset) {
  if (asset.kind !== 'word') return undefined;
  const extension = extname(asset.name).toLowerCase();
  if (extension === '.doc' && asset.mime === formats['.doc'].mime) return 'doc';
  if (extension === '.docx' && asset.mime === formats['.docx'].mime) return 'docx';
}

function safeName(value: string | string[] | undefined) {
  if (typeof value !== 'string' || value.length > 255 * 3) return undefined;
  try {
    const name = decodeURIComponent(value);
    const forbidden = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069/\\<>:"|?*]/u;
    return name.length > 0 && name === name.trim() && Buffer.byteLength(name) <= 255 && !forbidden.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

type AssetValidation = { name: string; kind: AssetKind; mime: string } | { status: 400 | 415; error: string };

export function validateAsset(
  nameHeader: string | string[] | undefined,
  mimeHeader: string | string[] | undefined,
  bytes: Buffer,
): AssetValidation {
  const name = safeName(nameHeader);
  if (!name) return { status: 400, error: '文件名无效。请选择不含路径或特殊字符的文件。' };
  if (!bytes.length) return { status: 400, error: '请选择有内容的文件。' };
  const extension = extname(name).toLowerCase();
  const format = Object.hasOwn(formats, extension) ? formats[extension] : undefined;
  if (!format) return { status: 415, error: '暂不支持此文件格式。' };
  const mime = typeof mimeHeader === 'string' ? mimeHeader.trim().toLowerCase() : mimeHeader;
  if (mime !== undefined && mime !== '' && mime !== 'application/octet-stream' && mime !== format.mime
    && !(typeof mime === 'string' && format.aliases?.includes(mime))) {
    return { status: 415, error: '文件类型与扩展名不一致。' };
  }
  if (!format.check(bytes)) return { status: 415, error: '文件内容与扩展名不一致，或文件已损坏。' };
  return { name, kind: format.kind, mime: format.mime };
}
