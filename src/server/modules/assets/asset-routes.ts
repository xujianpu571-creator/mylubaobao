import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { assetRemarkLength, cleanAssetRemark, maxAssetBytes, maxAssetRemarkLength, type Asset } from '../../../contracts/assets.ts';
import { PdfPreviewError } from '../../adapters/pdf/pdf-preview.ts';
import { WordPreviewError } from '../../adapters/word/word-preview.ts';
import { byteRange } from '../../byte-range.ts';
import { htmlCoursePolicy, injectH5Bridge } from './h5-bridge.ts';
import { KeynoteParseError, keynoteResource, loadKeynoteDeck, peekKeynoteDeck } from './keynote-deck.ts';
import { validateAsset, wordFormat } from './asset-formats.ts';
import type { createAssetStore } from './asset-store.ts';
import { createUploadSessions, UploadSessionError, uploadChunkBytes } from './asset-upload-sessions.ts';
import { createPreviewCache, type PreviewPage } from './preview-cache.ts';

function sendError(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ code, message, retryable: status >= 500, requestId: reply.request.id });
}

type AssetStore = ReturnType<typeof createAssetStore>;
export type RenderPage = (file: FileHandle, page: number, signal: AbortSignal, aspect?: number) => Promise<PreviewPage>;
export type RenderWordPage = (file: FileHandle, format: 'doc' | 'docx', page: number, signal: AbortSignal, aspect?: number) => Promise<PreviewPage>;

const aspectMin = 0.3;
const aspectMax = 4;

/** 课件选框宽高比：缺省返回 undefined（PDF 不需要；Word 保持 A4 旧版式）。 */
function parseAspect(value: unknown): { value?: number; invalid?: boolean } {
  if (value === undefined || value === '') return {};
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value)) return { invalid: true };
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < aspectMin || parsed > aspectMax) return { invalid: true };
  return { value: Math.round(parsed * 1000) / 1000 };
}

function registerPreviewRoute<Format extends string>(app: FastifyInstance, store: AssetStore,
  cache: ReturnType<typeof createPreviewCache>, path: string, label: string,
  formatOf: (asset: Asset) => Format | undefined, useAspect: boolean,
  render: (file: FileHandle, format: Format, page: number, signal: AbortSignal, aspect?: number) => Promise<PreviewPage>) {
  app.get<{ Params: { id: string }; Querystring: { page?: unknown; aspect?: unknown } }>(
    path, { exposeHeadRoute: false }, async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    const value = request.query.page ?? '1';
    const page = typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(page)) return sendError(reply, 400, 'INVALID_PAGE', `${label} 页码必须是大于零的整数。`);
    const parsedAspect = parseAspect(request.query.aspect);
    if (parsedAspect.invalid) return sendError(reply, 400, 'INVALID_ASPECT', '课件比例超出支持范围。');
    const aspect = useAspect ? parsedAspect.value : undefined;
    const { id } = request.params;
    const asset = store.getMetadata(id);
    const format = asset?.available && asset.purpose === 'course' ? formatOf(asset) : undefined;
    const unavailable = () => sendError(reply, 404, 'ASSET_UNAVAILABLE', `${label} 课件不存在或不可读取。`);
    if (!asset || !format) return unavailable();
    // 同一资产内容不可变（重复上传会生成新 id）；版式比例进 key，不同比例各自缓存。
    // key 只认「资产 + 类型 + 版式」：文件内容不可变，仅改名导致的格式细节变化不必重渲染。
    const cacheKey = [asset.id, asset.checksum, label, aspect === undefined ? 'default' : aspect.toFixed(3)].join(':');
    try {
      const { png, pageCount } = await cache.get(cacheKey, page, async () => {
        const content = await store.openContent(id);
        if (!content || formatOf(content.asset) !== format) throw new PdfPreviewError(404, 'ASSET_UNAVAILABLE', `${label} 课件不存在或不可读取。`);
        try {
          // 共享渲染不跟随单个请求中断：调用方断开也让页图落盘，后续请求直接命中。
          return await render(content.file, format, page, new AbortController().signal, aspect);
        } finally {
          await content.file.close();
        }
      });
      // 渲染期间资产可能被删除或改类型：返回前再确认一次，不可用就 404，不展示过期课件。
      const latest = store.getMetadata(id);
      if (!latest?.available || latest.purpose !== 'course' || formatOf(latest) !== format) return unavailable();
      return reply.header('Cache-Control', 'public, max-age=31536000, immutable')
        .type('image/png').header('X-Pdf-Pages', pageCount).send(png);
    } catch (error) {
      if (error instanceof PdfPreviewError || error instanceof WordPreviewError) {
        return sendError(reply, error.statusCode, error.code, error.message);
      }
      throw error;
    }
  });
}

export function registerAssetRoutes(app: FastifyInstance, store: AssetStore,
  renderPdfPage?: RenderPage, renderWordPage?: RenderWordPage,
  options: { previewCacheDir?: string } = {}) {
  const previewCache = createPreviewCache(options.previewCacheDir ?? join(tmpdir(), 'mylubaobao-preview-cache'));
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof Error && 'code' in error && error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return sendError(reply, 413, 'ASSET_TOO_LARGE', `文件大小不能超过 ${maxAssetBytes / 1024 / 1024} MB。`);
    }
    throw error;
  });

  app.get('/api/assets', (_request, reply) => reply.header('Cache-Control', 'no-store').send(store.list()));

  // 课件备注：挂在资产上（同一文件的备注跨场保留），清空字符串即删除备注。
  app.patch<{ Params: { id: string } }>('/api/assets/:id/remark', {
    // 备注上限 40 字，显式给小额度，避免 fixture/网关的小 bodyLimit 或全局额度影响。
    bodyLimit: 4 * 1024,
  }, (request, reply) => {
    const body = (request.body ?? {}) as { remark?: unknown };
    if (typeof body.remark !== 'string') {
      return sendError(reply, 400, 'ASSET_INVALID_REMARK', '备注内容无效。');
    }
    const remark = cleanAssetRemark(body.remark);
    if (assetRemarkLength(remark) > maxAssetRemarkLength) {
      return sendError(reply, 400, 'ASSET_REMARK_TOO_LONG', `备注不能超过 ${maxAssetRemarkLength} 个字。`);
    }
    const asset = store.setRemark(request.params.id, remark);
    if (!asset) return sendError(reply, 404, 'ASSET_UNAVAILABLE', '课件不存在。');
    return reply.header('Cache-Control', 'no-store').send(asset);
  });

  app.post<{ Querystring: { purpose?: unknown } }>('/api/assets', {
    bodyLimit: maxAssetBytes,
  }, async (request, reply) => {
    if (!store.configured) return sendError(reply, 503, 'ASSET_STORAGE_UNAVAILABLE', '本机课件存储尚未配置。');
    const { purpose } = request.query;
    if (purpose !== 'course' && purpose !== 'background') {
      return sendError(reply, 400, 'ASSET_INVALID_PURPOSE', '请选择有效的课件或背景上传入口。');
    }
    if (!Buffer.isBuffer(request.body)) {
      return sendError(reply, 415, 'ASSET_INVALID_UPLOAD', '请上传文件原始内容。');
    }

    const checked = validateAsset(request.headers['x-asset-name'], request.headers['x-asset-type'], request.body);
    if ('error' in checked) return sendError(reply, checked.status, 'ASSET_INVALID_FILE', checked.error);
    if (purpose === 'background' && checked.kind !== 'image') {
      return sendError(reply, 415, 'ASSET_INVALID_BACKGROUND', '画布背景只支持图片。');
    }

    const asset = await store.save({ ...checked, purpose }, request.body);
    return reply.code(201).header('Cache-Control', 'no-store').send(asset);
  });

  // 分片上传：托管网关（stgw）把单请求体卡在 100 MiB，整包直传会让大课件根本传不上去。
  // 前端对小文件仍走上面的整包接口，大文件切片后在这里合并成一个资产。
  const uploads = createUploadSessions(store);
  const uploadFailure = (reply: FastifyReply, error: unknown) => {
    if (error instanceof UploadSessionError) return sendError(reply, error.status, error.code, error.message);
    throw error;
  };

  app.post<{ Querystring: { purpose?: unknown } }>('/api/assets/uploads', {
    // 这里只是 JSON { size }，大小固定；显式给小额度，避免继承全局 bodyLimit
    // 限制过小时被误判成超大请求。
    bodyLimit: 4 * 1024,
  }, (request, reply) => {
    const { purpose } = request.query;
    if (purpose !== 'course' && purpose !== 'background') {
      return sendError(reply, 400, 'ASSET_INVALID_PURPOSE', '请选择有效的课件或背景上传入口。');
    }
    const body = (request.body ?? {}) as { size?: unknown };
    try {
      const session = uploads.begin({
        name: request.headers['x-asset-name'],
        mime: request.headers['x-asset-type'],
        purpose,
        size: body.size,
      });
      return reply.code(201).header('Cache-Control', 'no-store').send(session);
    } catch (error) {
      return uploadFailure(reply, error);
    }
  });

  app.put<{ Params: { id: string; sequence: string } }>(
    '/api/assets/uploads/:id/chunks/:sequence',
    { bodyLimit: uploadChunkBytes },
    async (request, reply) => {
      if (!Buffer.isBuffer(request.body)) {
        return sendError(reply, 415, 'ASSET_INVALID_UPLOAD', '请上传文件分片原始内容。');
      }
      const sequence = Number(request.params.sequence);
      try {
        return reply.header('Cache-Control', 'no-store')
          .send(await uploads.write(request.params.id, sequence, request.body));
      } catch (error) {
        return uploadFailure(reply, error);
      }
    });

  app.post<{ Params: { id: string } }>('/api/assets/uploads/:id/complete', async (request, reply) => {
    try {
      const asset = await uploads.complete(request.params.id);
      return reply.code(201).header('Cache-Control', 'no-store').send(asset);
    } catch (error) {
      return uploadFailure(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/assets/uploads/:id', async (request, reply) => {
    await uploads.discard(request.params.id);
    return reply.code(204).send();
  });

  if (renderPdfPage) registerPreviewRoute(app, store, previewCache, '/api/assets/:id/pdf-preview', 'PDF',
    asset => asset.kind === 'pdf' && asset.mime === 'application/pdf' ? 'pdf' : undefined, false,
    (file, _format, page, signal) => renderPdfPage(file, page, signal));
  if (renderWordPage) registerPreviewRoute(app, store, previewCache, '/api/assets/:id/word-preview', 'Word', wordFormat, true,
    (file, format, page, signal, aspect) => renderWordPage(file, format, page, signal, aspect));

  app.route<{ Params: { id: string }; Querystring: { v?: string; h5bridge?: string } }>({
    method: ['GET', 'HEAD'],
    url: '/api/assets/:id/content',
    exposeHeadRoute: false,
    handler: async (request, reply) => {
      const content = await store.openContent(request.params.id);
      if (!content) return sendError(reply, 404, 'ASSET_UNAVAILABLE', '课件文件不存在或不可读取。');
      const { asset, file } = content;
      const range = request.headers.range;
      const partial = range === undefined ? undefined : byteRange(range, asset.size);

      // 带正确校验和的 URL 指向不可变内容，可长缓存；未带或不一致时维持 no-store。
      const immutableVersion = typeof request.query.v === 'string' && request.query.v === asset.checksum;
      reply.header('Cache-Control', immutableVersion ? 'public, max-age=31536000, immutable' : 'no-store')
        .header('X-Content-Type-Options', 'nosniff').header('Accept-Ranges', 'bytes');
      if (range !== undefined && !partial) {
        await file.close();
        reply.header('Content-Range', `bytes */${asset.size}`);
        return sendError(reply, 416, 'ASSET_RANGE_UNAVAILABLE', '请求的文件范围不可读取。');
      }

      const officeFile = asset.kind === 'ppt' || asset.kind === 'word' || asset.kind === 'keynote';
      const fileName = encodeURIComponent(asset.name).replace(/['()*]/g, (char) => '%' + char.charCodeAt(0).toString(16));
      // H5 舞台桥接视图：只在显式请求时注入翻页桥接脚本，并禁用长缓存（桥接脚本版本可随服务端更新）。
      if (asset.kind === 'html' && request.query.h5bridge === '1' && request.method === 'GET') {
        const raw = await file.readFile();
        await file.close();
        const injected = Buffer.from(injectH5Bridge(raw.toString('utf8')), 'utf8');
        return reply.header('Cache-Control', 'no-store')
          .header('X-Content-Type-Options', 'nosniff')
          .header('Accept-Ranges', 'bytes')
          .type('text/html; charset=utf-8')
          .header('Content-Disposition', `inline; filename*=UTF-8''${fileName}`)
          .header('Content-Security-Policy', htmlCoursePolicy)
          .header('Content-Length', injected.length)
          .send(injected);
      }
      reply.type(asset.kind === 'text' ? 'text/plain; charset=utf-8' : asset.mime)
        .header('Content-Disposition', `${officeFile ? 'attachment' : 'inline'}; filename*=UTF-8''${fileName}`);
      if (asset.kind === 'html') reply.header('Content-Security-Policy', htmlCoursePolicy);
      if (partial) {
        reply.code(206).header('Content-Range', `bytes ${partial.start}-${partial.end}/${asset.size}`);
      }
      reply.header('Content-Length', partial ? partial.end - partial.start + 1 : asset.size);
      if (request.method === 'HEAD') {
        await file.close();
        return reply.send();
      }
      return reply.send(file.createReadStream(partial));
    },
  });

  // Keynote 课件：服务端解析为纯 JSON deck，媒体资源按需单独下发。
  // 浏览器端不做 protobuf 解析（参与者页严格 CSP 不允许 eval），只渲染 JSON。
  async function readKeynote(id: string) {
    const asset = store.getMetadata(id);
    if (!asset?.available || asset.kind !== 'keynote') return undefined;
    const cached = peekKeynoteDeck(id, asset.checksum);
    if (cached) return { asset, deck: cached };
    const content = await store.openContent(id);
    if (!content || content.asset.kind !== 'keynote') return undefined;
    try {
      const bytes = await content.file.readFile();
      return { asset: content.asset, deck: loadKeynoteDeck(content.asset.id, content.asset.checksum, bytes) };
    } finally { await content.file.close(); }
  }
  const keynoteFailure = (reply: FastifyReply, error: unknown) => {
    if (error instanceof KeynoteParseError) return sendError(reply, 422, 'KEYNOTE_PARSE_FAILED', 'Keynote 文件无法解析。');
    throw error;
  };

  app.get<{ Params: { id: string }; Querystring: { v?: string } }>('/api/assets/:id/keynote', async (request, reply) => {
    let result;
    try { result = await readKeynote(request.params.id); } catch (error) { return keynoteFailure(reply, error); }
    if (!result) return sendError(reply, 404, 'ASSET_UNAVAILABLE', 'Keynote 课件不存在或不可读取。');
    const immutable = typeof request.query.v === 'string' && request.query.v === result.asset.checksum;
    return reply.type('application/json; charset=utf-8')
      .header('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('X-Keynote-Slides', String(result.deck.slideCount))
      .send(result.deck.json);
  });

  app.get<{ Params: { id: string; resourceId: string } }>('/api/assets/:id/keynote-resource/:resourceId', async (request, reply) => {
    const { id, resourceId } = request.params;
    let result;
    try { result = await readKeynote(id); } catch (error) { return keynoteFailure(reply, error); }
    if (!result) return sendError(reply, 404, 'ASSET_UNAVAILABLE', 'Keynote 课件不存在或不可读取。');
    const resource = keynoteResource(result.asset.id, result.asset.checksum, resourceId);
    if (!resource) return sendError(reply, 404, 'ASSET_UNAVAILABLE', '课件资源不存在。');
    return reply.type(resource.mime)
      .header('Cache-Control', 'public, max-age=31536000, immutable')
      .header('X-Content-Type-Options', 'nosniff')
      .send(resource.bytes);
  });
}
