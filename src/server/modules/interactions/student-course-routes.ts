import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ParticipantStageCourse } from '../../../contracts/interaction.ts';
import type { createAssetStore } from '../assets/asset-store.ts';
import type { createPdfPreview } from '../../adapters/pdf/pdf-preview.ts';
import type { createWordPreview } from '../../adapters/word/word-preview.ts';
import { wordFormat } from '../assets/asset-formats.ts';
import { htmlCoursePolicy, injectH5Bridge } from '../assets/h5-bridge.ts';
import { KeynoteParseError, keynoteResource, loadKeynoteDeck, peekKeynoteDeck } from '../assets/keynote-deck.ts';
import { InteractionError } from './interaction-store.ts';

type CourseAssets = Pick<ReturnType<typeof createAssetStore>, 'getMetadata' | 'openContent'>;
type CourseLayout = { displayCourseId?: string | null; coursePage?: number };
type CourseRenderers = { pdf?: boolean; word?: boolean };
/** 电脑端左栏可直接只读查看的课件类型；视频同步 / 音频暂不纳入。H5 走沙箱 iframe + 短时票据。 */
const viewableKinds = new Set(['image', 'pdf', 'word', 'ppt', 'text', 'html', 'keynote']);
// H5 的 iframe 地址不能带自定义鉴权头，改由已鉴权的参与者先换一张只读当前课件的短时票据。
// 票据只允许读取当前讲台 H5 课件本身，过期即失效，不携带参与者身份，也不授予任何写能力。
const h5TicketPattern = /^[A-Za-z0-9_-]{24}$/;
const h5TicketTtlMs = 2 * 60 * 1000;
const maxH5Tickets = 2_000;
// Keynote 的 deck JSON 与图片等媒体由浏览器直接请求（img 带不了鉴权头），同样用只读短时票据放行；
// 图片可能随翻页在整节课内陆续加载，有效期放宽到 30 分钟，且仅限当前讲台 Keynote 课件。
const keynoteTicketTtlMs = 30 * 60 * 1000;

/**
 * 讲台当前课件（displayCourseId 指向的课件）与共享页码。
 * 无课件、已移除或不是课件用途时返回 null；前端据此镜像左栏并如实提示不支持的类型。
 */
export function resolveStageCourse(layout: CourseLayout | undefined, assets: CourseAssets | undefined,
  renderers: CourseRenderers = {}): ParticipantStageCourse | null {
  const id = layout?.displayCourseId;
  if (!id) return null;
  const asset = assets?.getMetadata(id);
  if (!asset?.available || asset.purpose !== 'course') return null;
  const sharedPage = layout?.coursePage;
  const page = Number.isSafeInteger(sharedPage) && (sharedPage as number) > 0 ? sharedPage as number : 1;
  const viewable = viewableKinds.has(asset.kind)
    && (asset.kind !== 'pdf' || renderers.pdf === true)
    && (asset.kind !== 'word' || renderers.word === true);
  return { id: asset.id, name: asset.name, kind: asset.kind, page, viewable };
}

export function registerStudentCourseRoutes(app: FastifyInstance, options: {
  authenticate: (request: FastifyRequest) => unknown;
  current: () => CourseLayout | undefined;
  assets?: CourseAssets;
  pdf?: ReturnType<typeof createPdfPreview>['render'];
  word?: ReturnType<typeof createWordPreview>['render'];
}) {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const h5Tickets = new Map<string, { assetId: string; expiresAt: number }>();
  const keynoteTickets = new Map<string, { assetId: string; expiresAt: number }>();
  function pruneTickets(tickets: Map<string, { assetId: string; expiresAt: number }>, now = Date.now()) {
    for (const [key, entry] of tickets) {
      if (entry.expiresAt <= now) tickets.delete(key);
    }
    // 极端情况下（大量并发换票）兜底控制内存：丢弃最早过期的旧票。
    if (tickets.size >= maxH5Tickets) {
      for (const key of tickets.keys()) {
        tickets.delete(key);
        if (tickets.size < maxH5Tickets) break;
      }
    }
  }
  function pruneH5Tickets(now = Date.now()) {
    pruneTickets(h5Tickets, now);
  }
  function course(request: FastifyRequest) {
    options.authenticate(request);
    return resolveStageCourse(options.current(), options.assets, { pdf: !!options.pdf, word: !!options.word });
  }
  app.get('/api/participant/desktop-course', (request, reply) =>
    reply.header('Cache-Control', 'no-store').send(course(request)));
  app.get<{ Params: { id: string }; Querystring: { page?: string } }>('/api/participant/desktop-course/:id', async (request, reply) => {
    const selected = course(request);
    if (!selected || selected.id !== request.params.id) throw new InteractionError(403, 'COURSE_UNAVAILABLE', '当前课件已关闭。');
    if (!selected.viewable) throw new InteractionError(403, 'COURSE_UNAVAILABLE', '该课件暂不支持在电脑查看。');
    // H5 不能以原始字节同源直出：必须经 /h5 票据路由带沙箱 CSP 与桥接脚本下发。
    if (selected.kind === 'html') throw new InteractionError(403, 'COURSE_UNAVAILABLE', '该课件请通过课件窗口查看。');
    const content = await options.assets?.openContent(selected.id);
    if (!content) throw new InteractionError(404, 'COURSE_UNAVAILABLE', '无法读取课件。');
    try {
      if (selected.kind === 'pdf' || selected.kind === 'word') {
        const raw = request.query.page;
        if (raw !== undefined && !/^[1-9]\d{0,15}$/.test(raw)) throw new InteractionError(400, 'INVALID_PAGE', '课件页码无效。');
        const page = raw === undefined ? selected.page : Number(raw);
        if (!Number.isSafeInteger(page)) throw new InteractionError(400, 'INVALID_PAGE', '课件页码无效。');
        if (page !== selected.page) throw new InteractionError(409, 'COURSE_PAGE_CHANGED', '讲台已翻页。');
        const format = wordFormat(content.asset);
        const result = selected.kind === 'pdf' && options.pdf
          ? await options.pdf(content.file, page, AbortSignal.timeout(60_000))
          : options.word && format ? await options.word(content.file, format, page, AbortSignal.timeout(60_000)) : null;
        if (!result) throw new InteractionError(503, 'COURSE_UNAVAILABLE', '预览不可用。');
        const latest = course(request);
        if (latest?.id !== selected.id || latest.page !== page) throw new InteractionError(409, 'COURSE_PAGE_CHANGED', '讲台已翻页。');
        return reply.type('image/png').header('X-Pdf-Pages', String(result.pageCount)).header('Cache-Control', 'no-store').send(result.png);
      }
      // Only the active course is readable. No student writes or asset catalogue access.
      const bytes = await content.file.readFile();
      if (course(request)?.id !== selected.id) throw new InteractionError(403, 'COURSE_UNAVAILABLE', '当前课件已关闭。');
      return reply.type(selected.kind === 'text' ? 'text/plain; charset=utf-8' : content.asset.mime)
        .header('Cache-Control', 'no-store').send(bytes);
    } finally { await content.file.close(); }
  });
  // 已鉴权的参与者换取当前 H5 课件的短时只读票据；iframe 只能用这张票据请求课件内容。
  app.get<{ Params: { id: string } }>('/api/participant/desktop-course/:id/h5-ticket', (request, reply) => {
    const selected = course(request);
    if (!selected || selected.id !== request.params.id) throw new InteractionError(403, 'COURSE_UNAVAILABLE', '当前课件已关闭。');
    if (!selected.viewable || selected.kind !== 'html') throw new InteractionError(403, 'COURSE_UNAVAILABLE', '该课件暂不支持在电脑查看。');
    pruneH5Tickets();
    const ticket = randomBytes(18).toString('base64url');
    h5Tickets.set(ticket, { assetId: selected.id, expiresAt: Date.now() + h5TicketTtlMs });
    return reply.header('Cache-Control', 'no-store')
      .send({ url: `/api/participant/desktop-course/${selected.id}/h5?ticket=${ticket}` });
  });
  // H5 课件只读镜像：与讲台一致注入翻页桥接脚本，并用 CSP sandbox 压进不透明源；
  // 只接受票据访问（不带参与者鉴权头），内容随当前讲台课件关闭/切换立即失效。
  app.get<{ Params: { id: string }; Querystring: { ticket?: unknown } }>('/api/participant/desktop-course/:id/h5', async (request, reply) => {
    const { id } = request.params;
    const ticket = request.query.ticket;
    const entry = typeof ticket === 'string' && h5TicketPattern.test(ticket) ? h5Tickets.get(ticket) : undefined;
    if (!entry || entry.expiresAt <= Date.now() || entry.assetId !== id) {
      throw new InteractionError(403, 'COURSE_UNAVAILABLE', '当前课件已关闭。');
    }
    const selected = resolveStageCourse(options.current(), options.assets, { pdf: !!options.pdf, word: !!options.word });
    if (!selected || selected.id !== id || selected.kind !== 'html' || !selected.viewable) {
      throw new InteractionError(403, 'COURSE_UNAVAILABLE', '当前课件已关闭。');
    }
    const content = await options.assets?.openContent(id);
    if (!content) throw new InteractionError(404, 'COURSE_UNAVAILABLE', '无法读取课件。');
    try {
      const raw = await content.file.readFile();
      const injected = Buffer.from(injectH5Bridge(raw.toString('utf8')), 'utf8');
      const fileName = encodeURIComponent(content.asset.name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
      return reply.type('text/html; charset=utf-8')
        .header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', `inline; filename*=UTF-8''${fileName}`)
        .header('Content-Security-Policy', htmlCoursePolicy)
        .header('Content-Length', injected.length)
        .send(injected);
    } finally { await content.file.close(); }
  });
  // Keynote 课件：浏览器只渲染服务端解析好的纯 JSON deck（参与者页 CSP 不允许 eval，
  // 所以不在浏览器里跑 protobuf 解析）。deck 与图片等媒体都用只读票据放行，绑定当前讲台 Keynote 课件。
  function keynoteCourse(request: FastifyRequest, id: string) {
    const ticket = (request.query as { ticket?: unknown }).ticket;
    const entry = typeof ticket === 'string' && h5TicketPattern.test(ticket) ? keynoteTickets.get(ticket) : undefined;
    if (!entry || entry.expiresAt <= Date.now() || entry.assetId !== id) {
      throw new InteractionError(403, 'COURSE_UNAVAILABLE', '当前课件已关闭。');
    }
    const selected = resolveStageCourse(options.current(), options.assets, { pdf: !!options.pdf, word: !!options.word });
    if (!selected || selected.id !== id || selected.kind !== 'keynote' || !selected.viewable) {
      throw new InteractionError(403, 'COURSE_UNAVAILABLE', '当前课件已关闭。');
    }
    return selected;
  }
  app.get<{ Params: { id: string } }>('/api/participant/desktop-course/:id/keynote-ticket', (request, reply) => {
    const selected = course(request);
    if (!selected || selected.id !== request.params.id) throw new InteractionError(403, 'COURSE_UNAVAILABLE', '当前课件已关闭。');
    if (!selected.viewable || selected.kind !== 'keynote') throw new InteractionError(403, 'COURSE_UNAVAILABLE', '该课件暂不支持在电脑查看。');
    pruneTickets(keynoteTickets);
    const ticket = randomBytes(18).toString('base64url');
    keynoteTickets.set(ticket, { assetId: selected.id, expiresAt: Date.now() + keynoteTicketTtlMs });
    return reply.header('Cache-Control', 'no-store').send({ ticket });
  });
  app.get<{ Params: { id: string }; Querystring: { ticket?: unknown } }>('/api/participant/desktop-course/:id/keynote', async (request, reply) => {
    const selected = keynoteCourse(request, request.params.id);
    const meta = options.assets?.getMetadata(selected.id);
    if (!meta) throw new InteractionError(404, 'COURSE_UNAVAILABLE', '无法读取课件。');
    const cached = peekKeynoteDeck(meta.id, meta.checksum);
    if (cached) {
      return reply.type('application/json; charset=utf-8').header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff').send(cached.json);
    }
    const content = await options.assets?.openContent(selected.id);
    if (!content) throw new InteractionError(404, 'COURSE_UNAVAILABLE', '无法读取课件。');
    try {
      const bytes = await content.file.readFile();
      const deck = loadKeynoteDeck(content.asset.id, content.asset.checksum, bytes);
      return reply.type('application/json; charset=utf-8').header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff').send(deck.json);
    } catch (error) {
      if (error instanceof KeynoteParseError) throw new InteractionError(422, 'COURSE_UNAVAILABLE', '无法读取课件。');
      throw error;
    } finally { await content.file.close(); }
  });
  app.get<{ Params: { id: string }; Querystring: { ticket?: unknown; rid?: unknown } }>(
    '/api/participant/desktop-course/:id/keynote-resource', async (request, reply) => {
    const selected = keynoteCourse(request, request.params.id);
    const rid = request.query.rid;
    if (typeof rid !== 'string') throw new InteractionError(404, 'COURSE_UNAVAILABLE', '课件资源不存在。');
    const meta = options.assets?.getMetadata(selected.id);
    if (!meta) throw new InteractionError(404, 'COURSE_UNAVAILABLE', '无法读取课件。');
    let resource = keynoteResource(meta.id, meta.checksum, rid);
    if (!resource) {
      // 解析缓存被淘汰或首次直接请求资源：重新解析一次再取。
      const content = await options.assets?.openContent(selected.id);
      if (!content) throw new InteractionError(404, 'COURSE_UNAVAILABLE', '无法读取课件。');
      try {
        const bytes = await content.file.readFile();
        loadKeynoteDeck(content.asset.id, content.asset.checksum, bytes);
      } catch (error) {
        if (error instanceof KeynoteParseError) throw new InteractionError(422, 'COURSE_UNAVAILABLE', '无法读取课件。');
        throw error;
      } finally { await content.file.close(); }
      resource = keynoteResource(meta.id, meta.checksum, rid);
    }
    if (!resource) throw new InteractionError(404, 'COURSE_UNAVAILABLE', '课件资源不存在。');
    return reply.type(resource.mime).header('Cache-Control', 'private, max-age=3600')
      .header('X-Content-Type-Options', 'nosniff').send(resource.bytes);
  });
  app.get<{ Params: { filename: string } }>('/participant-assets/:filename', async (request, reply) => {
    const name = request.params.filename;
    if (!/^[A-Za-z0-9_-]+\.js$/.test(name)) return reply.code(404).send();
    try { return reply.type('text/javascript').header('Cache-Control', 'no-store').send(await readFile(join(root, 'dist/assets', name))); }
    catch { return reply.code(404).send(); }
  });
}
