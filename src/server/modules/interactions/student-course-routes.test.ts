import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import type { Asset } from '../../../contracts/assets.ts';
import { registerStudentCourseRoutes, resolveStageCourse } from './student-course-routes.ts';
import { InteractionError } from './interaction-store.ts';
import { participantError } from './participant-core.ts';

const id = 'aef8bbe2-8b0b-45ed-aa30-946dc0d61c62';
const baseAsset = (over: Partial<Asset>): Asset => ({
  id, kind: 'image', purpose: 'course', name: '课堂课件示例.png', mime: 'image/png', size: 4,
  available: true, createdAt: 1, ...over,
} as Asset);

function assetsOf(asset: Asset | null, bytes = Buffer.from('data')) {
  return {
    getMetadata: (assetId: string) => (asset && assetId === asset.id ? asset : undefined),
    openContent: async (assetId: string) => (asset && assetId === asset.id
      ? { asset, file: { readFile: async () => bytes, close: async () => {} } }
      : null),
  } as never;
}

test('resolveStageCourse：只镜像讲台当前课件，并如实标注电脑端可查看的类型', () => {
  const assets = assetsOf(baseAsset({}));
  assert.equal(resolveStageCourse(undefined, assets), null, '未提供布局时为 null');
  assert.equal(resolveStageCourse({}, assets), null, '未选课件时为 null');
  assert.equal(resolveStageCourse({ displayCourseId: null }, assets), null);
  assert.equal(resolveStageCourse({ displayCourseId: id }, undefined), null, '缺少素材存储时为 null');
  assert.equal(resolveStageCourse({ displayCourseId: id }, assetsOf(baseAsset({ available: false }))), null, '不可用素材不展示');
  assert.equal(resolveStageCourse({ displayCourseId: id }, assetsOf(baseAsset({ purpose: 'background' }))), null, '背景素材不当作课件');

  const image = resolveStageCourse({ displayCourseId: id, coursePage: 3 }, assets);
  assert.deepEqual(image, { id, name: '课堂课件示例.png', kind: 'image', page: 3, viewable: true });
  assert.equal(resolveStageCourse({ displayCourseId: id, coursePage: 0 }, assets)?.page, 1, '非法页码回退第 1 页');
  assert.equal(resolveStageCourse({ displayCourseId: id }, assets)?.page, 1, '缺省页码为第 1 页');

  assert.equal(resolveStageCourse({ displayCourseId: id }, assetsOf(baseAsset({ kind: 'text', mime: 'text/plain' })))?.viewable, true);
  assert.equal(resolveStageCourse({ displayCourseId: id }, assetsOf(baseAsset({ kind: 'ppt' })))?.viewable, true);
  assert.equal(resolveStageCourse({ displayCourseId: id }, assetsOf(baseAsset({ kind: 'video', mime: 'video/mp4' })))?.viewable, false,
    '视频暂不纳入电脑端课件只读镜像');
  assert.equal(resolveStageCourse({ displayCourseId: id }, assetsOf(baseAsset({ kind: 'html' })))?.viewable, true,
    'H5 走沙箱 iframe 只读镜像');
  assert.equal(resolveStageCourse({ displayCourseId: id }, assetsOf(baseAsset({ kind: 'keynote', mime: 'application/vnd.apple.keynote' })))?.viewable, true,
    'Keynote 由电脑端独立入口解析渲染');

  const pdfAsset = assetsOf(baseAsset({ kind: 'pdf', mime: 'application/pdf' }));
  assert.equal(resolveStageCourse({ displayCourseId: id }, pdfAsset)?.viewable, false, '无 PDF 渲染器时不可看');
  assert.equal(resolveStageCourse({ displayCourseId: id }, pdfAsset, { pdf: true })?.viewable, true);
  const wordAsset = assetsOf(baseAsset({ kind: 'word' }));
  assert.equal(resolveStageCourse({ displayCourseId: id }, wordAsset)?.viewable, false, '无 Word 渲染器时不可看');
  assert.equal(resolveStageCourse({ displayCourseId: id }, wordAsset, { word: true })?.viewable, true);
});

test('desktop-course 路由：仅当前课件可读，类型不支持与翻页冲突分别给出明确错误码', async () => {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _request, reply) => participantError(error, reply));
  let layout: { displayCourseId?: string | null; coursePage?: number } = { displayCourseId: id, coursePage: 2 };
  let asset = baseAsset({});
  const bytes = Buffer.from('课件正文');
  const pdfPageCount = 5;
  let unauthorized = false;
  registerStudentCourseRoutes(app, {
    authenticate: () => { if (unauthorized) throw new InteractionError(401, 'INTERACTION_UNAUTHORIZED', '请重新加入。'); },
    current: () => layout,
    assets: {
      getMetadata: () => asset.available ? asset : undefined,
      openContent: async () => ({ asset, file: { readFile: async () => bytes, close: async () => {} } }),
    } as never,
    pdf: (async (_file: unknown, page: number) => ({ png: Buffer.from('PNG' + page), pageCount: pdfPageCount })) as never,
  });

  const state = await app.inject({ url: '/api/participant/desktop-course' });
  assert.equal(state.statusCode, 200);
  assert.deepEqual(state.json(), { id, name: '课堂课件示例.png', kind: 'image', page: 2, viewable: true });
  assert.equal(state.headers['cache-control'], 'no-store');

  const image = await app.inject({ url: `/api/participant/desktop-course/${id}` });
  assert.equal(image.statusCode, 200);
  assert.equal(image.headers['content-type'], 'image/png');
  assert.equal(image.body, '课件正文');

  const missing = await app.inject({ url: '/api/participant/desktop-course/00000000-0000-4000-8000-000000000000' });
  assert.equal(missing.statusCode, 403);
  assert.equal(missing.json().code, 'COURSE_UNAVAILABLE');

  asset = baseAsset({ kind: 'text', mime: 'text/plain', name: '笔记.txt' });
  const text = await app.inject({ url: `/api/participant/desktop-course/${id}` });
  assert.equal(text.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(text.body, '课件正文');

  asset = baseAsset({ kind: 'keynote', mime: 'application/vnd.apple.keynote', name: '讲座.key' });
  const keynote = await app.inject({ url: `/api/participant/desktop-course/${id}` });
  assert.equal(keynote.statusCode, 200);
  assert.equal(keynote.headers['content-type'], 'application/vnd.apple.keynote');
  assert.equal(keynote.body, '课件正文');

  asset = baseAsset({ kind: 'video', mime: 'video/mp4' });
  const video = await app.inject({ url: `/api/participant/desktop-course/${id}` });
  assert.equal(video.statusCode, 403);
  assert.equal(video.json().message, '该课件暂不支持在电脑查看。');

  asset = baseAsset({ kind: 'pdf', mime: 'application/pdf' });
  const pdf = await app.inject({ url: `/api/participant/desktop-course/${id}?page=2` });
  assert.equal(pdf.statusCode, 200);
  assert.equal(pdf.headers['content-type'], 'image/png');
  assert.equal(pdf.headers['x-pdf-pages'], '5');
  assert.equal(pdf.body, 'PNG2');

  const stale = await app.inject({ url: `/api/participant/desktop-course/${id}?page=1` });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, 'COURSE_PAGE_CHANGED');

  const badPage = await app.inject({ url: `/api/participant/desktop-course/${id}?page=0` });
  assert.equal(badPage.statusCode, 400);
  assert.equal(badPage.json().code, 'INVALID_PAGE');

  // 渲染期间讲台翻页：渲染结果作废，要求客户端按新页码重取。
  layout = { displayCourseId: id, coursePage: 2 };
  const concurrent = Fastify({ logger: false });
  concurrent.setErrorHandler((error, _request, reply) => participantError(error, reply));
  registerStudentCourseRoutes(concurrent, {
    authenticate: () => {},
    current: () => layout,
    assets: { getMetadata: () => asset, openContent: async () => ({ asset, file: { readFile: async () => bytes, close: async () => {} } }) } as never,
    pdf: (async () => { layout = { displayCourseId: id, coursePage: 4 }; return { png: Buffer.from('PNG'), pageCount: 5 }; }) as never,
  });
  const changed = await concurrent.inject({ url: `/api/participant/desktop-course/${id}?page=2` });
  assert.equal(changed.statusCode, 409);
  assert.equal(changed.json().code, 'COURSE_PAGE_CHANGED');

  layout = { displayCourseId: null };
  const closed = await app.inject({ url: '/api/participant/desktop-course' });
  assert.equal(closed.statusCode, 200);
  assert.equal(closed.body, 'null');

  unauthorized = true;
  const denied = await app.inject({ url: '/api/participant/desktop-course' });
  assert.equal(denied.statusCode, 401);
  assert.equal(denied.json().code, 'INTERACTION_UNAUTHORIZED');
  await app.close();
  await concurrent.close();
});

test('H5 课件：短时票据换取带沙箱 CSP 与桥接脚本的只读镜像', async () => {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _request, reply) => participantError(error, reply));
  // 模拟参与者入口 onRequest 统一加的安全头：H5 路由必须覆盖为课件沙箱 CSP，而不是继承 frame-ancestors 'none'。
  app.addHook('onRequest', async (_request, reply) => {
    reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  });
  let layout: { displayCourseId?: string | null; coursePage?: number } = { displayCourseId: id, coursePage: 2 };
  const asset = baseAsset({ kind: 'html', mime: 'text/html', name: '互动课件.html' });
  const html = Buffer.from('<!doctype html><html><body><h1>H5</h1></body></html>');
  let authorized = true;
  registerStudentCourseRoutes(app, {
    authenticate: () => { if (!authorized) throw new InteractionError(401, 'INTERACTION_UNAUTHORIZED', '请重新加入。'); },
    current: () => layout,
    assets: {
      getMetadata: () => asset,
      openContent: async () => ({ asset, file: { readFile: async () => html, close: async () => {} } }),
    } as never,
  });

  const state = await app.inject({ url: '/api/participant/desktop-course' });
  assert.equal(state.statusCode, 200);
  assert.equal(state.json().kind, 'html');
  assert.equal(state.json().viewable, true);

  // 原始字节路由不直出 H5：避免无沙箱同源 HTML。
  const raw = await app.inject({ url: `/api/participant/desktop-course/${id}` });
  assert.equal(raw.statusCode, 403);
  assert.equal(raw.json().code, 'COURSE_UNAVAILABLE');

  const ticketResponse = await app.inject({ url: `/api/participant/desktop-course/${id}/h5-ticket` });
  assert.equal(ticketResponse.statusCode, 200);
  assert.equal(ticketResponse.headers['cache-control'], 'no-store');
  const { url } = ticketResponse.json() as { url: string };
  assert.match(url, new RegExp(`^/api/participant/desktop-course/${id}/h5\\?ticket=[A-Za-z0-9_-]{24}$`));

  // iframe 导航带不了鉴权头：凭票据可取，响应覆盖为课件沙箱 CSP 并注入桥接脚本。
  authorized = false;
  const page = await app.inject({ url });
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.match(String(page.headers['content-security-policy']), /^sandbox allow-scripts; default-src 'none'/);
  assert.doesNotMatch(String(page.headers['content-security-policy']), /frame-ancestors/);
  assert.match(page.body, /data-mylubaobao-h5-bridge/);
  assert.match(page.body, /<h1>H5<\/h1>/);

  // 伪造票据拒绝。
  const forged = await app.inject({ url: `/api/participant/desktop-course/${id}/h5?ticket=${'a'.repeat(24)}` });
  assert.equal(forged.statusCode, 403);
  assert.equal(forged.json().code, 'COURSE_UNAVAILABLE');

  // 讲台切走课件后票据立即失效。
  layout = { displayCourseId: null };
  const closed = await app.inject({ url });
  assert.equal(closed.statusCode, 403);

  // 非 H5 课件不能换票，也不受影响。
  layout = { displayCourseId: id };
  const imageApp = Fastify({ logger: false });
  imageApp.setErrorHandler((error, _request, reply) => participantError(error, reply));
  registerStudentCourseRoutes(imageApp, {
    authenticate: () => {},
    current: () => ({ displayCourseId: id }),
    assets: {
      getMetadata: () => baseAsset({}),
      openContent: async () => ({ asset: baseAsset({}), file: { readFile: async () => Buffer.from('x'), close: async () => {} } }),
    } as never,
  });
  const notH5 = await imageApp.inject({ url: `/api/participant/desktop-course/${id}/h5-ticket` });
  assert.equal(notH5.statusCode, 403);
  await app.close();
  await imageApp.close();
});

test('Keynote 课件：票据只发给当前 Keynote 课件，伪造票据或换走课件即拒', async () => {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _request, reply) => participantError(error, reply));
  let layout: { displayCourseId?: string | null } = { displayCourseId: id };
  let asset = baseAsset({ kind: 'keynote', mime: 'application/vnd.apple.keynote', name: '讲座.key' });
  registerStudentCourseRoutes(app, {
    authenticate: () => {},
    current: () => layout,
    assets: {
      getMetadata: () => asset,
      openContent: async () => ({ asset, file: { readFile: async () => Buffer.from('not-a-real-key'), close: async () => {} } }),
    } as never,
  });

  const ticketResponse = await app.inject({ url: `/api/participant/desktop-course/${id}/keynote-ticket` });
  assert.equal(ticketResponse.statusCode, 200);
  assert.equal(ticketResponse.headers['cache-control'], 'no-store');
  const { ticket } = ticketResponse.json() as { ticket: string };
  assert.match(ticket, /^[A-Za-z0-9_-]{24}$/);

  // 伪造票据：deck 与媒体资源都拒绝。
  const forgedDeck = await app.inject({ url: `/api/participant/desktop-course/${id}/keynote?ticket=${'a'.repeat(24)}` });
  assert.equal(forgedDeck.statusCode, 403);
  assert.equal(forgedDeck.json().code, 'COURSE_UNAVAILABLE');
  const forgedResource = await app.inject({ url: `/api/participant/desktop-course/${id}/keynote-resource?ticket=${'a'.repeat(24)}&rid=1` });
  assert.equal(forgedResource.statusCode, 403);
  assert.equal(forgedResource.json().code, 'COURSE_UNAVAILABLE');

  // 有效票据但缺资源 id：404；讲台切走课件后票据立即失效。
  const noRid = await app.inject({ url: `/api/participant/desktop-course/${id}/keynote-resource?ticket=${ticket}` });
  assert.equal(noRid.statusCode, 404);
  assert.equal(noRid.json().code, 'COURSE_UNAVAILABLE');
  layout = { displayCourseId: null };
  const closed = await app.inject({ url: `/api/participant/desktop-course/${id}/keynote?ticket=${ticket}` });
  assert.equal(closed.statusCode, 403);

  // 非 Keynote 课件不能换票。
  layout = { displayCourseId: id };
  asset = baseAsset({});
  const notKeynote = await app.inject({ url: `/api/participant/desktop-course/${id}/keynote-ticket` });
  assert.equal(notKeynote.statusCode, 403);
  assert.equal(notKeynote.json().message, '该课件暂不支持在电脑查看。');
  await app.close();
});
