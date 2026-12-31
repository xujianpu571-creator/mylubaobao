import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';
import Fastify, { type FastifyInstance } from 'fastify';
import { maxAssetBytes, type Asset } from '../../../contracts/assets.ts';
import type { MeetingArchiveDetail } from '../../../contracts/meeting-archive.ts';
import type { MeetingSnapshot } from '../../../contracts/meeting.ts';
import { PdfPreviewError, type createPdfPreview } from '../../adapters/pdf/pdf-preview.ts';
import type { createWordPreview } from '../../adapters/word/word-preview.ts';
import { createApp } from '../../app.ts';
import { registerAssetRoutes } from './asset-routes.ts';
import { uploadChunkBytes } from './asset-upload-sessions.ts';
import { createAssetStore } from './asset-store.ts';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'mylubaobao-assets-'));
  const directory = join(root, 'assets');
  const open = async (renderPdfPage?: ReturnType<typeof createPdfPreview>['render'],
    renderWordPage?: ReturnType<typeof createWordPreview>['render']) => {
    const db = new DatabaseSync(join(root, 'test.sqlite'));
    const store = createAssetStore(db, directory);
    const app = Fastify({ bodyLimit: 16 });
    app.addHook('onClose', async () => db.close());
    app.register(async (scope) => registerAssetRoutes(scope, store, renderPdfPage, renderWordPage,
      { previewCacheDir: join(root, 'preview-cache') }));
    await app.ready();
    return { app, db, store };
  };
  // node:test 按注册顺序执行 after。Windows 必须先释放 SQLite 文件句柄，再清理目录。
  const cleanup = (close: () => Promise<void>) => t.after(async () => {
    try { await close(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  return { root, directory, open, cleanup };
}

test('the host PDF preview rasterizes the requested page and keeps the original private route independent', async t => {
  const files = await fixture(t);
  const source = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\nstartxref\n9\n%%EOF\n');
  const seen: number[] = [];
  const { app, store } = await files.open(async (file, page) => {
    seen.push(page);
    assert.deepEqual(await file.readFile(), source);
    if (page > 2) throw new PdfPreviewError(404, 'PDF_PREVIEW_PAGE_NOT_FOUND', '该 PDF 页码不存在。');
    return { png, pageCount: 2 };
  });
  files.cleanup(() => app.close());
  const pdf = await store.save({ name: 'synthetic.pdf', kind: 'pdf', mime: 'application/pdf', purpose: 'course' }, source);
  const url = '/api/assets/' + pdf.id + '/pdf-preview';
  const text = await upload(app, 'plain.txt', Buffer.from('测试'));
  assert.equal(text.statusCode, 201);
  assert.equal((await app.inject('/api/assets/' + text.json().id + '/pdf-preview')).statusCode, 404);
  for (const suffix of ['?page=0', '?page=1&page=2', '?page=1.5']) {
    const invalid = await app.inject(url + suffix);
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().code, 'INVALID_PAGE');
  }
  assert.equal(seen.length, 0);
  for (const suffix of ['', '?page=2']) {
    const preview = await app.inject(url + suffix);
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.headers['content-type'], 'image/png');
    assert.equal(preview.headers['x-pdf-pages'], '2');
    assert.equal(preview.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.deepEqual(preview.rawPayload, png);
  }
  // 已渲染过的页直接命中页图缓存，不再调用渲染器。
  const again = await app.inject(url + '?page=1');
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.rawPayload, png);
  assert.deepEqual(seen, [1, 2]);
  const invalid = await app.inject(url + '?page=3');
  assert.equal(invalid.statusCode, 404);
  assert.equal(invalid.json().code, 'PDF_PREVIEW_PAGE_NOT_FOUND');
  assert.deepEqual(seen, [1, 2, 3]);
  assert.deepEqual((await app.inject('/api/assets/' + pdf.id + '/content')).rawPayload, source);
});

test('the host Word preview accepts only available Word originals and returns the requested PNG', async t => {
  const files = await fixture(t);
  const source = wordPackage();
  const seen: Array<{ format: string; page: number }> = [];
  const { app, db } = await files.open(undefined, async (file, format, page) => {
    seen.push({ format, page });
    assert.deepEqual(await file.readFile(), source);
    return { png, pageCount: 2 };
  });
  files.cleanup(() => app.close());
  const uploaded = await upload(app, 'synthetic.DOCX', source);
  assert.equal(uploaded.statusCode, 201, uploaded.body);
  const { id } = uploaded.json();
  const url = '/api/assets/' + id + '/word-preview';
  for (const suffix of ['?page=0', '?page=1&page=2', '?page=1.5', '?page=9999999999999999']) {
    const invalid = await app.inject(url + suffix);
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().code, 'INVALID_PAGE');
  }
  assert.equal((await app.inject({ method: 'HEAD', url })).statusCode, 404);
  assert.equal(seen.length, 0);
  for (const suffix of ['', '?page=2']) {
    const preview = await app.inject(url + suffix);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.headers['content-type'], 'image/png');
    assert.equal(preview.headers['x-pdf-pages'], '2');
    assert.equal(preview.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(preview.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(preview.rawPayload, png);
  }
  const original = await app.inject('/api/assets/' + id + '/content');
  assert.match(original.headers['content-disposition'] ?? '', /^attachment;/);
  assert.deepEqual(original.rawPayload, source);
  db.prepare('UPDATE assets SET mime = ? WHERE id = ?').run('application/msword', id);
  assert.equal((await app.inject(url)).statusCode, 404);
  db.prepare('UPDATE assets SET name = ? WHERE id = ?').run('synthetic.doc', id);
  assert.equal((await app.inject(url)).statusCode, 200);
  const background = await upload(app, 'background.docx', source, { purpose: 'background' });
  assert.equal(background.statusCode, 415);
  await rm(join(files.directory, id));
  assert.equal((await app.inject(url)).statusCode, 404);
  const text = await upload(app, 'plain.txt', Buffer.from('测试'));
  assert.equal((await app.inject('/api/assets/' + text.json().id + '/word-preview')).statusCode, 404);
  // 第 1 页此前已渲染并缓存；改名 .doc 后同页仍命中缓存，不重复渲染。
  assert.deepEqual(seen, [{ format: 'docx', page: 1 }, { format: 'docx', page: 2 }]);
});

test('the Word preview verifies availability after rendering and keeps the shared render alive after disconnect', async t => {
  const files = await fixture(t);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const seen: number[] = [];
  const { app, store } = await files.open(undefined, async (_file, _format, page, signal) => {
    seen.push(page);
    if (page === 1) await rm(join(files.directory, first.id));
    else {
      entered();
      await gate;
      assert.equal(signal.aborted, false, '共享渲染不因单个请求断开而中止');
    }
    return { png, pageCount: 2 };
  });
  files.cleanup(() => app.close());
  const data = { name: 'synthetic.docx', kind: 'word',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', purpose: 'course' } as const;
  const first = await store.save(data, wordPackage());
  const missing = await app.inject('/api/assets/' + first.id + '/word-preview');
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().code, 'ASSET_UNAVAILABLE');
  const second = await store.save(data, wordPackage());
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const controller = new AbortController();
  const request = fetch(origin + '/api/assets/' + second.id + '/word-preview?page=2', { signal: controller.signal });
  const cancelled = assert.rejects(request, { name: 'AbortError' });
  await Promise.race([started, cancelled.then(() => assert.fail('render did not start'))]);
  controller.abort();
  await cancelled;
  release();
  // 共享渲染继续完成并落盘：随后请求直接命中页图缓存，不再调用渲染器。
  const deadline = Date.now() + 2_000;
  let hit = await app.inject('/api/assets/' + second.id + '/word-preview?page=2');
  while (hit.statusCode !== 200 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
    hit = await app.inject('/api/assets/' + second.id + '/word-preview?page=2');
  }
  assert.equal(hit.statusCode, 200);
  assert.deepEqual(hit.rawPayload, png);
  assert.deepEqual(seen, [1, 2], '断开后共享渲染完成，缓存命中不再重渲染');
});

test('the production Word preview stays local-only, never leaks paths, and still renders without a converter', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mylubaobao-word-host-'));
  const publicOrigin = 'https://word-preview.example.test';
  const loopback = '127.0.0.1';
  const reservation = createServer().listen(0, loopback);
  await once(reservation, 'listening');
  const bound = reservation.address();
  assert.ok(bound && typeof bound !== 'string');
  reservation.close();
  await once(reservation, 'close');
  const app = createApp({ databasePath: ':memory:', assetDirectory: root,
    interactionBindings: () => [{ name: 'test', address: loopback, netmask: '255.255.255.255' }],
    publicInteraction: { origin: publicOrigin, port: bound.port } });
  t.after(async () => { try { await app.close(); } finally { await rm(root, { recursive: true, force: true }); } });
  const uploaded = await upload(app, 'synthetic.docx', wordPackage());
  assert.equal(uploaded.statusCode, 201, uploaded.body);
  const url = '/api/assets/' + uploaded.json().id + '/word-preview';
  for (const headers of [{ Host: 'public.example.test' }, { Origin: 'https://public.example.test' }]) {
    assert.equal((await app.inject({ url, headers })).statusCode, 403);
  }
  const response = await app.inject(url);
  // 没有转换器时不再 503：改走纯 JS 分页渲染，页图照样返回。
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers['content-type'], 'image/png');
  // 降级路径同样不得把本机文件名或临时目录泄进响应头。
  assert.doesNotMatch(JSON.stringify(response.headers), /synthetic\.docx|mylubaobao-word-host-/);

  const meeting = (await app.inject('/api/meetings/current')).json();
  const started = await app.inject({ method: 'POST', url: `/api/meetings/${meeting.id}/commands`,
    payload: { action: 'start', requestId: 'word-route-local-only', expectedRevision: meeting.revision } });
  assert.equal(started.statusCode, 200, started.body);
  const interaction = `/api/meetings/${meeting.id}/interaction`;
  const lan = await app.inject({ method: 'POST', url: interaction + '/entry', payload: { address: loopback } });
  assert.equal(lan.statusCode, 200, lan.body);
  const lanOrigin = new URL(lan.json().entry.url).origin;
  assert.equal((await fetch(lanOrigin + url, { signal: AbortSignal.timeout(2_000) })).status, 404);
  const opened = await app.inject({ method: 'POST', url: interaction + '/public-entry' });
  assert.equal(opened.statusCode, 200, opened.body);
  const publicStatus = await new Promise<number | undefined>((resolve, reject) => {
    const req = request({ host: loopback, port: bound.port, path: url, headers: { Host: new URL(publicOrigin).host } }, reply => {
      reply.resume();
      resolve(reply.statusCode);
    });
    req.on('error', reject);
    req.setTimeout(2_000, () => req.destroy(new Error('Public loopback request timed out')));
    req.end();
  });
  assert.equal(publicStatus, 404);
});

function upload(app: FastifyInstance,
  name: string, payload: Buffer, options: { purpose?: string; mime?: string } = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/assets?purpose=' + (options.purpose ?? 'course'),
    headers: {
      'content-type': 'application/octet-stream',
      'x-asset-name': encodeURIComponent(name),
      ...(options.mime ? { 'x-asset-type': options.mime } : {}),
    },
    payload,
  });
}

function zip(parts: Record<string, string>) {
  const entries = Object.entries(parts);
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const path = Buffer.from(name);
    const body = Buffer.from(content);
    const compressed = deflateRawSync(body);
    const checksum = crc32(body);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(path.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(path.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, path, compressed);
    directory.push(central, path);
    offset += local.length + path.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...directory, end]);
}

function wordPackage() {
  const part = 'word/document.xml';
  return zip({
    '[Content_Types].xml': '<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    [part]: '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>',
  });
}

test('persists original bytes and metadata across reopen, with safe single-range reads', async (t) => {
  const files = await fixture(t);
  const first = await files.open();
  const response = await upload(first.app, '课堂背景.PNG', png, { purpose: 'background', mime: 'image/png' });
  assert.equal(response.statusCode, 201, response.body);
  const asset = response.json();
  assert.equal(asset.name, '课堂背景.PNG');
  assert.equal(asset.purpose, 'background');
  assert.equal(asset.mime, 'image/png');
  assert.equal(asset.kind, 'image');
  assert.equal(asset.size, png.length);
  assert.equal(asset.available, true);
  assert.equal(asset.checksum, createHash('sha256').update(png).digest('hex'));
  await first.app.close();

  const second = await files.open();
  files.cleanup(() => second.app.close());
  assert.equal(second.store.exists(asset.id, 'background'), true);
  assert.equal(second.store.exists(asset.id, 'course'), false);
  const list = await second.app.inject('/api/assets');
  assert.deepEqual(list.json(), [asset]);

  const url = '/api/assets/' + asset.id + '/content';
  const full = await second.app.inject(url);
  assert.equal(full.statusCode, 200);
  assert.equal(full.headers['content-type'], 'image/png');
  assert.equal(full.headers['cache-control'], 'no-store');
  assert.deepEqual(full.rawPayload, png);
  const immutable = await second.app.inject(url + '?v=' + asset.checksum);
  assert.equal(immutable.statusCode, 200);
  assert.equal(immutable.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.deepEqual(immutable.rawPayload, png);
  const staleVersion = await second.app.inject(url + '?v=outdated');
  assert.equal(staleVersion.headers['cache-control'], 'no-store');

  for (const [range, start, end] of [['bytes=2-6', 2, 6], ['bytes=2-', 2, png.length - 1], ['bytes=-5', png.length - 5, png.length - 1]] as const) {
    const partial = await second.app.inject({ url, headers: { range } });
    assert.equal(partial.statusCode, 206);
    assert.equal(partial.headers['content-range'], 'bytes ' + start + '-' + end + '/' + png.length);
    assert.deepEqual(partial.rawPayload, png.subarray(start, end + 1));
  }
  const head = await second.app.inject({ method: 'HEAD', url });
  assert.equal(head.statusCode, 200);
  assert.equal(head.headers['content-length'], String(png.length));
  assert.equal(head.rawPayload.length, 0);
  const invalid = await second.app.inject({ url, headers: { range: 'bytes=1000-' } });
  assert.equal(invalid.statusCode, 416);
  assert.equal(invalid.headers['content-range'], 'bytes */' + png.length);
});

test('rejects mismatched bytes and MIME, active markup, traversal, and non-image backgrounds', async (t) => {
  const files = await fixture(t);
  const { app, store } = await files.open();
  files.cleanup(() => app.close());

  for (const [name, payload, options] of [
    ['fake.png', Buffer.from('not an image'), {}],
    ['image.png', png, { mime: 'application/pdf' }],
    ['image.png', png.subarray(0, 20), {}],
    ['script.html', Buffer.from('<script>alert(1)</script>'), {}],
    ['vector.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), {}],
    ['vector.txt', Buffer.from('<?xml version="1.0"?> <svg xmlns="http://www.w3.org/2000/svg"/>'), {}],
    ['../../private.png', png, {}],
    ['folder\\private.png', png, {}],
    ['notes.txt', Buffer.from('课堂讲义'), { purpose: 'background' }],
    ['notes.txt', Buffer.from('课堂讲义'), { purpose: 'unknown' }],
  ] as const) {
    const response = await upload(app, name, payload, options);
    assert.ok(response.statusCode >= 400 && response.statusCode < 500, name + ': ' + response.body);
  }
  assert.deepEqual((await app.inject('/api/assets')).json(), []);

  const tooLarge = await app.inject({
    method: 'POST',
    url: '/api/assets?purpose=course',
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(maxAssetBytes + 1),
      'x-asset-name': 'notes.txt',
    },
    payload: Buffer.from('x'),
  });
  assert.equal(tooLarge.statusCode, 413, tooLarge.body);
  assert.equal(tooLarge.json().code, 'ASSET_TOO_LARGE');

  const notes = await upload(app, 'notes.txt', Buffer.from('课堂讲义'));
  assert.equal(notes.statusCode, 201, notes.body);
  assert.equal(notes.json().mime, 'text/plain');
  assert.equal(store.exists(notes.json().id, 'course'), true);
  assert.equal(store.exists(notes.json().id, 'background'), false);
  assert.equal((await readdir(files.directory)).length, 1);

  const traversal = await app.inject('/api/assets/%2e%2e%2fprivate/content');
  assert.equal(traversal.statusCode, 404);
});

test('H5 bridge view injects the paging bridge only on h5bridge=1 and keeps sandbox policy', async (t) => {
  const files = await fixture(t);
  const { app } = await files.open();
  files.cleanup(() => app.close());

  const page = Buffer.from('<!doctype html><html><head><title>slides</title></head><body><main>课件</main></body></html>');
  const html = await upload(app, '分页.html', page);
  const id = html.json().id;
  const checksum = html.json().checksum;

  const raw = await app.inject('/api/assets/' + id + '/content');
  assert.equal(raw.statusCode, 200);
  assert.equal(raw.body.includes('data-mylubaobao-h5-bridge'), false, '原始内容不注入桥接脚本');

  const bridged = await app.inject('/api/assets/' + id + '/content?v=' + checksum + '&h5bridge=1');
  assert.equal(bridged.statusCode, 200);
  assert.equal(bridged.headers['cache-control'], 'no-store', '桥接视图不做长缓存');
  assert.equal(Number(bridged.headers['content-length']), Buffer.byteLength(bridged.body), 'Content-Length 与注入后一致');
  const scriptAt = bridged.body.indexOf('data-mylubaobao-h5-bridge');
  const bodyEnd = bridged.body.indexOf('</body>');
  assert.ok(scriptAt > -1 && bodyEnd > scriptAt, '桥接脚本插在 </body> 之前');
  assert.ok(bridged.body.startsWith('<!doctype html>'));
  assert.match(bridged.body, /mylubaobaoCourse/);
  const policy = String(bridged.headers['content-security-policy'] ?? '');
  assert.match(policy, /\bsandbox\b/);
  assert.match(policy, /allow-scripts/);
  assert.doesNotMatch(policy, /allow-same-origin/);

  // 非 HTML 课件带同一参数仍原样下发，不注入脚本。
  const text = await upload(app, 'note.txt', Buffer.from('纯文本课件'));
  const plain = await app.inject('/api/assets/' + text.json().id + '/content?h5bridge=1');
  assert.equal(plain.statusCode, 200);
  assert.equal(plain.body, '纯文本课件');
});

// H5 课件是用户上传的可执行页面，必须同时满足：
// ① 只有真正以文档声明开头的 HTML 才收；② 下发时强制进 sandbox 不透明源。
test('accepts single-file H5 courseware but sandboxes it away from the app origin', async (t) => {
  const files = await fixture(t);
  const { app } = await files.open();
  files.cleanup(() => app.close());

  const page = Buffer.from('<!doctype html><html><head><style>body{margin:0}</style></head>' +
    '<body><script>document.body.dataset.ready="1"</script>课件</body></html>');
  const html = await upload(app, '第一讲.html', page);
  assert.equal(html.statusCode, 201, html.body);
  assert.equal(html.json().kind, 'html');
  assert.equal(html.json().mime, 'text/html');

  // 4 KiB 嗅探窗口可能在一个合法 UTF-8 字符的中间截断。
  const boundary = Buffer.from('<html><body>'.padEnd(4095) + '课件</body></html>');
  const chinese = await upload(app, '中文.html', boundary);
  assert.equal(chinese.statusCode, 201, chinese.body);
  const truncated = await upload(app, 'incomplete.html', boundary.subarray(0, 4096));
  assert.equal(truncated.statusCode, 415, truncated.body);

  const legacy = await upload(app, 'index.htm', Buffer.from('<html lang="zh"><body>H5</body></html>'));
  assert.equal(legacy.statusCode, 201, legacy.body);

  const content = await app.inject('/api/assets/' + html.json().id + '/content');
  assert.equal(content.statusCode, 200);
  assert.match(content.headers['content-type'] ?? '', /^text\/html\b/);
  const policy = String(content.headers['content-security-policy'] ?? '');
  assert.match(policy, /\bsandbox\b/);
  assert.match(policy, /allow-scripts/);
  assert.doesNotMatch(policy, /allow-same-origin/);

  for (const [name, payload, options] of [
    // 纯脚本或半截标签不是页面，不能靠改扩展名混进来。
    ['bare.html', Buffer.from('<script>alert(1)</script>'), {}],
    ['page.html', page, { mime: 'application/pdf' }],
    ['page.html', page, { purpose: 'background' }],
  ] as const) {
    const rejected = await upload(app, name, payload, options);
    assert.ok(rejected.statusCode >= 400 && rejected.statusCode < 500, name + ': ' + rejected.body);
  }
});

test('accepts Keynote (.key) courseware packages and rejects lookalikes', async (t) => {
  const files = await fixture(t);
  const { app } = await files.open();
  t.after(() => app.close());

  // Keynote 新版包 = ZIP 内的 Index/*.iwa（iWork 压缩 protobuf）+ Metadata/*.plist。
  const keynote = zip({ 'Index/Slide.iwa': 'iwa-stream', 'Metadata/Properties.plist': '<plist/>' });
  const uploaded = await upload(app, '第一讲.key', keynote);
  assert.equal(uploaded.statusCode, 201, uploaded.body);
  assert.equal(uploaded.json().kind, 'keynote');
  assert.equal(uploaded.json().mime, 'application/vnd.apple.keynote');
  const sffkey = await upload(app, '第二讲.key', keynote, { mime: 'application/x-iwork-keynote-sffkey' });
  assert.equal(sffkey.statusCode, 201, sffkey.body);

  const content = await app.inject('/api/assets/' + uploaded.json().id + '/content');
  assert.equal(content.statusCode, 200);
  assert.equal(content.headers['content-type'], 'application/vnd.apple.keynote');
  assert.match(String(content.headers['content-disposition']), /^attachment;/);

  for (const [name, payload, options] of [
    ['plain.key', zip({ 'file.txt': 'ordinary ZIP' }), {}],
    ['no-metadata.key', zip({ 'Index/Slide.iwa': 'iwa-stream' }), {}],
    ['no-index.key', zip({ 'Metadata/Properties.plist': '<plist/>' }), {}],
    ['not-zip.key', Buffer.from('not a keynote package'), {}],
    ['page.key', keynote, { mime: 'application/pdf' }],
    ['page.key', keynote, { purpose: 'background' }],
  ] as const) {
    const rejected = await upload(app, name, payload, options);
    assert.ok(rejected.statusCode >= 400 && rejected.statusCode < 500, name + ': ' + rejected.body);
  }
});

test('cleans failed writes and refuses to serve replaced or missing files', async (t) => {
  const files = await fixture(t);
  const { app, db, store } = await files.open();
  files.cleanup(() => app.close());

  db.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON assets BEGIN SELECT RAISE(ABORT, 'test'); END;");
  const failed = await upload(app, 'image.png', png);
  assert.equal(failed.statusCode, 500, failed.body);
  assert.deepEqual(await readdir(files.directory), []);
  db.exec('DROP TRIGGER fail_insert');

  const success = await upload(app, 'image.png', png);
  const { id } = success.json();
  const [key] = await readdir(files.directory);
  await rm(join(files.directory, key));
  const privatePath = join(files.root, 'private');
  await writeFile(privatePath, png);
  await symlink(privatePath, join(files.directory, key));
  assert.equal(store.exists(id, 'course'), false);
  assert.equal((await app.inject('/api/assets')).json()[0].available, false);
  assert.equal((await app.inject('/api/assets/' + id + '/content')).statusCode, 404);
});

test('accepts a PPTX package and rejects an ordinary ZIP or a mismatched Office package', async (t) => {
  const files = await fixture(t);
  const { app } = await files.open();
  files.cleanup(() => app.close());
  const main = 'ppt/presentation.xml';
  const parts = {
    '[Content_Types].xml': '<Types><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>',
    '_rels/.rels': '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>',
    [main]: '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
  };
  const presentation = zip(parts);
  assert.equal((await upload(app, 'slides.pptx', presentation)).statusCode, 201);
  assert.equal((await upload(app, 'fake.docx', presentation)).statusCode, 415);
  assert.equal((await upload(app, 'fake.pptx', zip({ 'file.txt': 'ordinary ZIP' }))).statusCode, 415);
  assert.equal((await upload(app, 'fake.pptx', zip({ ...parts, [main]: '<html/>' }))).statusCode, 415);
});

test('accepts real WAV and MP3 audio and rejects mislabeled content', async (t) => {
  const files = await fixture(t);
  const { app } = await files.open();
  files.cleanup(() => app.close());
  // WAV: RIFF header + WAVE + data chunk length matching file.
  const data = Buffer.from('audio sample bytes');
  const wav = Buffer.alloc(12 + 8 + data.length);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(4 + 8 + data.length, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('data', 12, 'ascii');
  wav.writeUInt32LE(data.length, 16);
  data.copy(wav, 20);
  const wavResponse = await upload(app, 'lecture.wav', wav, { mime: 'audio/wav' });
  assert.equal(wavResponse.statusCode, 201, wavResponse.body);
  // MP3: ID3v2 header.
  const id3 = Buffer.alloc(10);
  id3.write('ID3', 0, 'ascii');
  id3[3] = 3; id3[4] = 0; id3[5] = 0; id3[6] = 0; id3[7] = 0; id3[8] = 0; id3[9] = 0;
  assert.equal((await upload(app, 'song.mp3', Buffer.concat([id3, Buffer.from('frame')]), { mime: 'audio/mpeg' })).statusCode, 201);
  // Mislabeled content and broken headers are rejected.
  assert.equal((await upload(app, 'fake.wav', Buffer.from('not a wav at all'))).statusCode, 415);
  assert.equal((await upload(app, 'fake.mp3', Buffer.from('plain text file'))).statusCode, 415);
});

test('removing a PPT preserves saved uses and keeps old removal records through upgrade', async t => {
  const files = await fixture(t);
  const databasePath = join(files.root, 'app.sqlite');
  let app = createApp({ databasePath });
  files.cleanup(() => app.close());

  const presentation = zip({
    '[Content_Types].xml': '<Types><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>',
    '_rels/.rels': '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>',
    'ppt/presentation.xml': '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
  });
  const uploaded = await upload(app, 'slides.pptx', presentation);
  assert.equal(uploaded.statusCode, 201, uploaded.body);
  const ppt = uploaded.json<Asset>();
  const other = await upload(app, 'notes.txt', Buffer.from('会议资料'));
  assert.equal(other.statusCode, 201, other.body);
  const notes = other.json<Asset>();

  let meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const archivedId = meeting.id;
  const command = async (action: object, requestId = randomUUID(), revision = meeting.revision) => {
    const response = await app.inject({
      method: 'POST', url: '/api/meetings/' + meeting.id + '/commands',
      payload: { ...action, requestId, expectedRevision: revision },
    });
    assert.equal(response.statusCode, 200, response.body);
    meeting = response.json<MeetingSnapshot>();
  };
  await command({ action: 'replace-layout', surface: 'display',
    layout: { ...meeting.layouts.display, courseQueue: [ppt.id, notes.id], activeCourseId: ppt.id } });
  await command({ action: 'replace-layout', surface: 'mobile',
    layout: { ...meeting.layouts.mobile, courseQueue: [ppt.id], activeCourseId: ppt.id } });
  await command({ action: 'start' });
  await command({ action: 'end' });
  await command({ action: 'exit' });
  // 结束课程换新场：新草稿保留排版但清空上一场课件队列与当前课件。
  assert.deepEqual(meeting.layouts.display.courseQueue, []);
  assert.equal(meeting.layouts.display.activeCourseId, null);
  // 在新课程里重新放入课件，验证移除 PPT 后仍保留其余课件并顺移当前课件。
  await command({ action: 'replace-layout', surface: 'display',
    layout: { ...meeting.layouts.display, courseQueue: [ppt.id, notes.id], activeCourseId: ppt.id } });
  await command({ action: 'replace-layout', surface: 'mobile',
    layout: { ...meeting.layouts.mobile, courseQueue: [ppt.id], activeCourseId: ppt.id } });

  const removal = { action: 'remove-ppt-course', assetId: ppt.id };
  const revision = meeting.revision;
  const requestId = randomUUID();
  await command(removal, requestId, revision);
  await command(removal, requestId, revision);
  assert.equal(meeting.revision, revision + 1);
  assert.deepEqual(meeting.layouts.display.courseQueue, [notes.id]);
  assert.equal(meeting.layouts.display.activeCourseId, notes.id);
  assert.deepEqual(meeting.layouts.mobile.courseQueue, []);
  assert.equal(meeting.layouts.mobile.activeCourseId, null);

  await app.close();
  const legacy = new DatabaseSync(databasePath);
  try {
    legacy.exec(`
      DROP TABLE IF EXISTS removed_courses;
      CREATE TABLE IF NOT EXISTS removed_ppt_courses (
        asset_id TEXT PRIMARY KEY NOT NULL REFERENCES assets(id)
      ) STRICT;
    `);
    legacy.prepare('INSERT OR IGNORE INTO removed_ppt_courses (asset_id) VALUES (?)').run(ppt.id);
  } finally {
    legacy.close();
  }
  app = createApp({ databasePath });
  const catalog = (await app.inject('/api/assets')).json<Asset[]>();
  assert.equal(catalog.find(asset => asset.id === ppt.id)?.removedFromList, true);
  assert.equal(catalog.find(asset => asset.id === notes.id)?.removedFromList, undefined);
  const migrated = new DatabaseSync(databasePath, { readOnly: true });
  try {
    assert.equal(migrated.prepare('SELECT asset_id FROM removed_courses WHERE asset_id = ?').get(ppt.id)?.asset_id, ppt.id);
  } finally {
    migrated.close();
  }
  await command(removal, requestId, revision);
  assert.equal(meeting.revision, revision + 1);
  assert.deepEqual((await app.inject('/api/meetings/current')).json<MeetingSnapshot>().layouts, meeting.layouts);
  const archive = await app.inject('/api/meetings/' + archivedId + '/materials');
  assert.equal(archive.statusCode, 200, archive.body);
  assert.equal(archive.json<MeetingArchiveDetail>().assets.find(asset => asset.id === ppt.id)?.available, true);
  const original = await app.inject('/api/assets/' + ppt.id + '/content');
  assert.equal(original.statusCode, 200);
  assert.deepEqual(original.rawPayload, presentation);

  // 文本课件与 Word 课件同属可移除范围；只有画布背景这类非课件资产才拒绝。
  const textRemoval = await app.inject({
    method: 'POST', url: '/api/meetings/' + meeting.id + '/commands',
    payload: { ...removal, assetId: notes.id, requestId: randomUUID(), expectedRevision: meeting.revision },
  });
  assert.equal(textRemoval.statusCode, 200, textRemoval.body);
});

test('the course removal command removes every course asset but never a background', async t => {
  const files = await fixture(t);
  const app = createApp({ databasePath: join(files.root, 'app.sqlite') });
  files.cleanup(() => app.close());
  const add = async (name: string, bytes: Buffer, purpose?: Asset['purpose']) => {
    const response = await upload(app, name, bytes, { purpose });
    assert.equal(response.statusCode, 201, response.body);
    return response.json<Asset>().id;
  };
  const image = await add('slide.png', png);
  const video = await add('clip.mp4', Buffer.from(
    '000000106674797069736f6d303030300000000c6d6f6f766d6574610000000d6d646174766964656f', 'hex'));
  const pdf = await add('handout.pdf', Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\nstartxref\n9\n%%EOF\n'));
  const background = await add('canvas.png', png, 'background');
  const notes = await add('notes.txt', Buffer.from('会议资料'));
  const word = await add('notes.docx', wordPackage());

  let meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const command = (action: object) => app.inject({
    method: 'POST', url: '/api/meetings/' + meeting.id + '/commands',
    payload: { ...action, requestId: randomUUID(), expectedRevision: meeting.revision },
  });
  const setup = await command({
    action: 'replace-layout', surface: 'display',
    layout: {
      ...meeting.layouts.display, courseQueue: [image, video, pdf], activeCourseId: image,
      background: { ...meeting.layouts.display.background, assetId: image },
    },
  });
  assert.equal(setup.statusCode, 200, setup.body);
  meeting = setup.json<MeetingSnapshot>();
  for (const [id, next] of [[image, video], [video, pdf], [pdf, null]] as const) {
    const removed = await command({ action: 'remove-course', assetId: id });
    assert.equal(removed.statusCode, 200, removed.body);
    meeting = removed.json<MeetingSnapshot>();
    assert.equal(meeting.layouts.display.courseQueue.includes(id), false);
    assert.equal(meeting.layouts.display.activeCourseId, next);
    assert.equal(meeting.layouts.display.background.assetId, image);
  }
  // 课件白名单不再按类型裁剪：Word / 文本课件同样能移除，否则无法渲染的 Word 会成为永远挂着的死文件。
  for (const id of [notes, word]) {
    const removed = await command({ action: 'remove-course', assetId: id });
    assert.equal(removed.statusCode, 200, removed.body);
    meeting = removed.json<MeetingSnapshot>();
    assert.equal(meeting.layouts.display.courseQueue.includes(id), false);
  }
  // 画布背景不是课件，永远不能走移除课件命令。
  const unsupported = await command({ action: 'remove-course', assetId: background });
  assert.equal(unsupported.statusCode, 404, unsupported.body);
  const catalog = (await app.inject('/api/assets')).json<Asset[]>();
  assert.deepEqual(catalog.filter(asset => asset.removedFromList).map(asset => asset.id), [image, video, pdf, notes, word]);
});

test('Word preview falls back to pure JS rendering instead of a missing-component error', async t => {
  const files = await fixture(t);
  const app = createApp({ databasePath: join(files.root, 'app.sqlite') });
  files.cleanup(() => app.close());
  const uploaded = await upload(app, 'lesson.docx', wordPackage());
  assert.equal(uploaded.statusCode, 201, uploaded.body);
  const asset = uploaded.json<Asset>();
  const page = await app.inject('/api/assets/' + asset.id + '/word-preview?page=1');
  // 没有 LibreOffice 时也必须出图：这是「Word 课件加进来就废掉」的回归闸门。
  assert.equal(page.statusCode, 200, page.body);
  assert.equal(page.headers['content-type'], 'image/png');
  assert.equal(page.rawPayload.subarray(1, 4).toString(), 'PNG');
  assert.ok(Number(page.headers['x-pdf-pages']) >= 1);
});

/** 分片上传的辅助：按服务端声明的 chunkBytes 切片发送。 */
function sliceOf(content: Buffer, chunkBytes: number, sequence: number) {
  const start = sequence * chunkBytes;
  return content.subarray(start, Math.min(start + chunkBytes, content.length));
}

test('chunked upload assembles a multi-chunk file, tolerates retries, and rejects disorder', async (t) => {
  const files = await fixture(t);
  const { app } = await files.open();
  files.cleanup(() => app.close());
  // 刚好跨过一片：既验证多片合并，也不让测试自身占太多内存。
  const content = Buffer.alloc(uploadChunkBytes + 1024, 'a');
  const name = encodeURIComponent('大课件.txt');
  const begin = await app.inject({
    method: 'POST', url: '/api/assets/uploads?purpose=course',
    headers: { 'x-asset-name': name }, payload: { size: content.length },
  });
  assert.equal(begin.statusCode, 201, begin.body);
  const session = begin.json<{ id: string; chunks: number; chunkBytes: number }>();
  assert.equal(session.chunks, 2);
  assert.equal(session.chunkBytes, uploadChunkBytes);

  const put = (sequence: number, payload: Buffer) => app.inject({
    method: 'PUT', url: '/api/assets/uploads/' + session.id + '/chunks/' + sequence,
    headers: { 'content-type': 'application/octet-stream' }, payload,
  });

  // 乱序会被拒：服务端据此保证合并顺序，不必记录每片的位置。
  const outOfOrder = await put(1, sliceOf(content, session.chunkBytes, 1));
  assert.equal(outOfOrder.statusCode, 409, outOfOrder.body);
  assert.equal(outOfOrder.json().code, 'ASSET_UPLOAD_OUT_OF_ORDER');
  // 片长必须与声明一致，否则合并结果会错位。
  const wrongSize = await put(0, Buffer.alloc(1024, 'a'));
  assert.equal(wrongSize.statusCode, 400, wrongSize.body);
  const first = await put(0, sliceOf(content, session.chunkBytes, 0));
  assert.equal(first.statusCode, 200, first.body);
  // 重发已收下的片按幂等处理，便于前端超时后重试。
  const repeated = await put(0, sliceOf(content, session.chunkBytes, 0));
  assert.equal(repeated.statusCode, 200, repeated.body);
  assert.equal(repeated.json().received, first.json().received);

  // 缺片时不允许提前合并。
  const incomplete = await app.inject({ method: 'POST', url: '/api/assets/uploads/' + session.id + '/complete' });
  assert.equal(incomplete.statusCode, 400, incomplete.body);
  assert.equal(incomplete.json().code, 'ASSET_UPLOAD_INCOMPLETE');

  assert.equal((await put(1, sliceOf(content, session.chunkBytes, 1))).statusCode, 200);
  const complete = await app.inject({ method: 'POST', url: '/api/assets/uploads/' + session.id + '/complete' });
  assert.equal(complete.statusCode, 201, complete.body);
  const asset = complete.json<Asset>();
  assert.equal(asset.size, content.length);
  assert.equal(asset.name, '大课件.txt');

  const served = await app.inject('/api/assets/' + asset.id + '/content');
  assert.equal(served.statusCode, 200);
  assert.equal(served.rawPayload.length, content.length);
  assert.ok(served.rawPayload.equals(content), '合并后的字节必须与上传内容完全一致');

  // 会话结束后暂存区不留碎片。
  assert.deepEqual(await readdir(join(files.directory, '.uploads')), []);
  // 会话已摘除，重复合并只会得到「已失效」而不是重复入库。
  const again = await app.inject({ method: 'POST', url: '/api/assets/uploads/' + session.id + '/complete' });
  assert.equal(again.statusCode, 404, again.body);
});

test('chunked upload rejects oversize sessions and invalid sessions before writing anything', async (t) => {
  const files = await fixture(t);
  const { app } = await files.open();
  files.cleanup(() => app.close());
  const name = encodeURIComponent('超大.pptx');
  const tooLarge = await app.inject({
    method: 'POST', url: '/api/assets/uploads?purpose=course',
    headers: { 'x-asset-name': name }, payload: { size: maxAssetBytes + 1 },
  });
  assert.equal(tooLarge.statusCode, 413, tooLarge.body);
  assert.equal(tooLarge.json().code, 'ASSET_TOO_LARGE');
  // 上限本身要放行，否则 150 MB 的课件正好卡在边界上传不上去。
  const atLimit = await app.inject({
    method: 'POST', url: '/api/assets/uploads?purpose=course',
    headers: { 'x-asset-name': name }, payload: { size: maxAssetBytes },
  });
  assert.equal(atLimit.statusCode, 201, atLimit.body);

  for (const size of [0, -1, 1.5, '9' as unknown as number]) {
    const invalid = await app.inject({
      method: 'POST', url: '/api/assets/uploads?purpose=course',
      headers: { 'x-asset-name': name }, payload: { size },
    });
    assert.equal(invalid.statusCode, 400, `size=${String(size)} ${invalid.body}`);
  }

  const unknown = await app.inject({
    method: 'PUT', url: '/api/assets/uploads/00000000-0000-4000-8000-000000000000/chunks/0',
    headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('a'),
  });
  assert.equal(unknown.statusCode, 404, unknown.body);
  const badId = await app.inject({
    method: 'PUT', url: '/api/assets/uploads/../../etc/chunks/0',
    headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('a'),
  });
  assert.equal(badId.statusCode, 404, badId.body);
});

test('chunked upload validates the assembled bytes and cleans up when the format is wrong', async (t) => {
  const files = await fixture(t);
  const { app } = await files.open();
  files.cleanup(() => app.close());
  const content = Buffer.alloc(uploadChunkBytes + 16, 'a');
  const begin = await app.inject({
    method: 'POST', url: '/api/assets/uploads?purpose=course',
    headers: { 'x-asset-name': encodeURIComponent('伪装.pptx') }, payload: { size: content.length },
  });
  const session = begin.json<{ id: string; chunkBytes: number; chunks: number }>();
  for (let sequence = 0; sequence < session.chunks; sequence += 1) {
    const written = await app.inject({
      method: 'PUT', url: '/api/assets/uploads/' + session.id + '/chunks/' + sequence,
      headers: { 'content-type': 'application/octet-stream' }, payload: sliceOf(content, session.chunkBytes, sequence),
    });
    assert.equal(written.statusCode, 200, written.body);
  }
  const complete = await app.inject({ method: 'POST', url: '/api/assets/uploads/' + session.id + '/complete' });
  assert.equal(complete.statusCode, 415, complete.body);
  assert.equal(complete.json().code, 'ASSET_INVALID_FILE');
  assert.deepEqual(await readdir(join(files.directory, '.uploads')), []);
  assert.deepEqual((await app.inject('/api/assets')).json<Asset[]>(), []);
});

test('course remarks persist on the asset, validate input and migrate old databases', async (t) => {
  const files = await fixture(t);
  const { app, store } = await files.open();
  files.cleanup(() => app.close());
  const saved = await store.save({ name: 'notes.txt', kind: 'text', mime: 'text/plain', purpose: 'course' }, Buffer.from('hi'));
  assert.equal(saved.remark, '');
  const patch = (id: string, remark: unknown) => app.inject({
    method: 'PATCH', url: '/api/assets/' + id + '/remark', payload: { remark },
  });

  const updated = await patch(saved.id, '  张三的演讲文件\n（第 2 天）  ');
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json().remark, '张三的演讲文件 （第 2 天）');
  assert.equal(updated.headers['cache-control'], 'no-store');
  const listed = (await app.inject('/api/assets')).json<Asset[]>();
  assert.equal(listed.find(asset => asset.id === saved.id)?.remark, '张三的演讲文件 （第 2 天）');

  // 40 个字符（emoji 按字符计数）允许；超长、非文本与不存在的资产均拒绝；清空即删除备注。
  assert.equal((await patch(saved.id, '备注'.repeat(20))).statusCode, 200);
  const emoji = await patch(saved.id, '😀'.repeat(40));
  assert.equal(emoji.statusCode, 200, emoji.body);
  assert.equal(emoji.json().remark, '😀'.repeat(40));
  const tooLong = await patch(saved.id, '字'.repeat(41));
  assert.equal(tooLong.statusCode, 400);
  assert.equal(tooLong.json().code, 'ASSET_REMARK_TOO_LONG');
  const invalid = await patch(saved.id, 123);
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().code, 'ASSET_INVALID_REMARK');
  const cleared = await patch(saved.id, '');
  assert.equal(cleared.statusCode, 200);
  assert.equal(cleared.json().remark, '');
  assert.equal((await patch('00000000-0000-4000-8000-000000000000', 'x')).statusCode, 404);
  const background = await store.save({ name: 'bg.png', kind: 'image', mime: 'image/png', purpose: 'background' }, png);
  assert.equal((await patch(background.id, 'x')).statusCode, 404);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/assets/' + saved.id + '/remark', payload: {} })).statusCode, 400);

  // 旧库没有 remark 列：启动时补列，旧数据备注为空串且可写。
  const db = new DatabaseSync(join(files.root, 'legacy.sqlite'));
  db.exec(await readFile(new URL('../../db/migrations/003-assets.sql', import.meta.url), 'utf8'));
  db.prepare(`INSERT INTO assets (id, kind, purpose, name, mime, size, storage_key, checksum, created_at)
    VALUES (?, 'text', 'course', 'old.txt', 'text/plain', 2, ?, ?, '2026-01-01T00:00:00.000Z')`)
    .run(saved.id, saved.id, 'a'.repeat(64));
  const legacy = createAssetStore(db, join(files.root, 'legacy-assets'));
  assert.equal(legacy.list()[0]?.remark, '');
  assert.equal(legacy.setRemark(saved.id, '旧库备注')?.remark, '旧库备注');
  assert.equal(legacy.getMetadata(saved.id)?.remark, '旧库备注');
  db.close();
});
