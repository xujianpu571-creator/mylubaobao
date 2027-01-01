import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../../app.ts';
import { createLocalAdminAuth } from '../auth/local-admin-auth.ts';

// 测试里断言任意 JSON 字段结构，放宽类型避免逐字段声明。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

/** 云端参与者路由直接挂在主应用上：业务 4xx 必须保留真实 code / message，不能被通用「请求格式无效。」吞掉。 */
test('cloud participant routes keep InteractionError code and message', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mylubaobao-cloud-participant-errors-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dist = join(dir, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  const databasePath = join(dir, 'mylubaobao.sqlite');
  const authPath = join(dir, 'admin-auth.json');
  const host = { host: 'meeting.example.com', origin: 'https://meeting.example.com' };
  const app = createApp({
    databasePath, distDirectory: dist, cloudMode: true, allowedHost: 'meeting.example.com',
    adminAuth: createLocalAdminAuth(authPath),
  });
  t.after(() => app.close());
  const call = async (method: string, url: string,
    { cookie, token, payload, rawBody, contentType }: {
      cookie?: string; token?: string; payload?: unknown; rawBody?: string; contentType?: string;
    } = {}) => {
    const headers: Record<string, string> = { ...host };
    if (cookie) headers.cookie = cookie;
    if (token) headers.authorization = `Bearer ${token}`;
    if (payload !== undefined) headers['content-type'] = 'application/json';
    if (contentType) headers['content-type'] = contentType;
    const injector = app as unknown as {
      inject(input: { method: string; url: string; headers: Record<string, string>; payload?: unknown }):
        Promise<{ statusCode: number; body: string; headers: Record<string, unknown> }>;
    };
    const response = await injector.inject({
      method, url, headers,
      ...(payload !== undefined ? { payload } : {}),
      ...(rawBody !== undefined ? { payload: rawBody } : {}),
    });
    let body: unknown = null;
    try { body = JSON.parse(response.body); } catch { body = response.body; }
    return { status: response.statusCode, body: body as JsonBody, headers: response.headers };
  };

  const setup = await call('POST', '/api/auth/setup', { payload: { password: 'cloud-participant-2026' } });
  assert.equal(setup.status, 200);
  const cookie = `mylubaobao_access=${/mylubaobao_access=([a-f0-9]+)/.exec(String(setup.headers['set-cookie'] ?? ''))?.[1]}`;
  const current = await call('GET', '/api/meetings/current', { cookie });
  let meeting = current.body;
  const command = async (action: string) => {
    const response = await call('POST', `/api/meetings/${meeting.id}/commands`, {
      cookie, payload: { action, expectedRevision: meeting.revision, requestId: randomUUID() },
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    meeting = response.body;
  };
  await command('start');
  const opened = await call('POST', `/api/meetings/${meeting.id}/interaction/public-entry`, {
    cookie, payload: { sharecode: 'CLOUDERR1' },
  });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const invite = new URL(opened.body.entry.url as string).hash.slice(1);
  const joined = await call('POST', '/api/participant/join', { payload: { invite } });
  const token = joined.body.token as string;
  assert.ok(token, JSON.stringify(joined.body));

  // 业务拒绝 1：未向手机分享实录 → 404 + 原始中文提示（此前被改成 INVALID_REQUEST「请求格式无效。」）。
  const transcript = await call('GET', '/api/participant/transcript', { token });
  assert.equal(transcript.status, 404);
  assert.equal(transcript.body.code, 'TRANSCRIPT_UNAVAILABLE');
  assert.equal(transcript.body.message, '本场暂未向手机分享会议实录。');

  // 业务拒绝 2：未绑定学生档案 → 404 + 原始提示（需已加入身份，命中 requireIdentity 之后的业务分支）。
  const profile = await call('GET', '/api/participant/student-profile', { token });
  assert.equal(profile.status, 404);
  assert.equal(profile.body.code, 'PROFILE_UNAVAILABLE');
  assert.equal(profile.body.message, '暂无学生档案。');

  // 真正的请求格式问题（非法 JSON）仍走通用 400 文案。
  const malformed = await call('POST', '/api/participant/danmaku', {
    token, rawBody: '{bad json', contentType: 'application/json',
  });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.code, 'INVALID_REQUEST');
  assert.equal(malformed.body.message, '请求格式无效。');
});
