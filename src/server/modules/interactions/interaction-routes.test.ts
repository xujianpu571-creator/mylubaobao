import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, unlink } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { avatarForStudentId } from '../../../contracts/avatars.ts';
import type { MeetingSnapshot } from '../../../contracts/meeting.ts';
import { createApp } from '../../app.ts';

test('LAN video grants project one current host publisher and revoke stale publication', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mylubaobao-video-follow-test-'));
  const address = '127.0.0.1';
  let now = 0;
  const app = createApp({ databasePath: join(dir, 'app.sqlite'), interactionNow: () => now,
    interactionBindings: () => [{ name: 'test', address, netmask: '255.255.255.255' }] });
  t.after(async () => { try { await app.close(); } finally { await rm(dir, { recursive: true, force: true }); } });
  let current = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const commands = '/api/meetings/' + current.id + '/commands';
  const base = '/api/meetings/' + current.id + '/interaction';
  async function host(method: 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, status = 200) {
    const response = await app.inject({ method, url, payload });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  }
  async function command(fields: object) {
    current = await host('POST', commands, { ...fields, requestId: randomUUID(), expectedRevision: current.revision });
  }
  function atom(type: string, value: string) {
    const content = Buffer.from(value);
    const result = Buffer.alloc(8 + content.length);
    result.writeUInt32BE(result.length, 0);
    result.write(type, 4);
    content.copy(result, 8);
    return result;
  }
  const mp4 = Buffer.concat([atom('ftyp', 'isom0000'), atom('moov', 'meta'), atom('mdat', 'video')]);
  const webm = Buffer.from('1a45dfa3874282847765626d185380678c1654ae6b81001f43b6758100', 'hex');
  async function upload(name: string, kind: string, data: Buffer) {
    const response = await app.inject({ method: 'POST', url: '/api/assets?purpose=course', payload: data, headers: {
      'Content-Type': 'application/octet-stream', 'X-Asset-Name': name, 'X-Asset-Type': kind,
    } });
    assert.equal(response.statusCode, 201, response.body);
    return response.json().id as string;
  }
  const video = await upload('scene.mp4', 'video/mp4', mp4);
  const webVideo = await upload('scene.webm', 'video/webm', webm);
  const text = await upload('text.txt', 'text/plain', Buffer.from('text'));
  const display = { ...current.layouts.display, courseQueue: [video, webVideo, text], activeCourseId: video };
  const select = (assetId: string) => command({ action: 'replace-layout', surface: 'display', layout: { ...display, activeCourseId: assetId } });
  await command({ action: 'start' });
  await select(video);
  let { entry } = await host('POST', base + '/entry', { address });
  let token = '';
  const phone = (path: string, bearer = token, method = 'GET', body?: object) =>
    fetch(new URL(path, entry.url), {
      method, headers: { Connection: 'close', ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(2_000),
    });
  const joinVideo = async () => {
    const response = await phone('/api/participant/join', '', 'POST', { invite: new URL(entry.url).hash.slice(1) });
    assert.equal(response.status, 200);
    token = (await response.json()).token;
  };
  await joinVideo();
  const state = async () => {
    const response = await phone('/api/participant/state');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Content-Security-Policy') ?? '', /(?:^|;)\s*media-src blob:/);
    assert.match(response.headers.get('Content-Security-Policy') ?? '', /(?:^|;)\s*frame-src 'self'/);
    return response.json();
  };
  const follow = (enabled: boolean) => host('PATCH', base + '/course-follow', { entryVersion: entry.qrVersion, enabled });
  const sourceId = randomUUID();
  const competing = randomUUID();
  let grantId = randomUUID();
  const sample = (changes: object = {}) => ({
    entryVersion: entry.qrVersion, assetId: video, grantId, sourceId, sequence: 1, position: 2.5, playing: true, release: false, ...changes,
  });
  const publish = (changes: object = {}, status = 200) => host('PATCH', base + '/video-playback', sample(changes), status);
  const videoPath = (grantId: string) => '/api/participant/course/' + grantId;

  assert.equal((await publish({}, 404)).code, 'COURSE_UNAVAILABLE');
  assert.equal(Object.hasOwn(await state(), 'videoPlayback'), false);
  const enabled = await follow(true);
  const initial = await state();
  assert.equal(enabled.videoGrantId, initial.course.id);
  grantId = initial.course.id;
  assert.deepEqual(initial.course, { id: initial.course.id, name: 'scene.mp4', kind: 'video' });
  assert.notEqual(initial.course.id, video);
  assert.deepEqual(initial.videoPlayback, { position: 0, playing: false });
  assert.equal((await phone(videoPath(initial.course.id), '')).status, 401);
  const download = await phone(videoPath(initial.course.id));
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('Cache-Control'), 'no-store');
  assert.equal(download.headers.get('Content-Type'), 'video/mp4');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), mp4);
  assert.equal((await phone(base + '/video-playback', token, 'PATCH', sample())).status, 404);
  assert.equal((await app.inject({ method: 'PATCH', url: base + '/video-playback', headers: { Origin: 'https://example.invalid' },
    payload: sample() })).statusCode, 403);
  for (const invalid of [
    { position: -1 }, { position: 1e8 }, { position: '1' }, { sequence: 0 }, { sourceId: 'old' }, { grantId: 'old' }, { extra: 1 },
  ]) {
    assert.equal((await publish(invalid, 400)).code, 'INVALID_VIDEO_PLAYBACK');
  }
  assert.equal((await publish({ entryVersion: randomUUID() }, 409)).code, 'INTERACTION_ENTRY_CHANGED');
  assert.equal((await publish({ assetId: text }, 404)).code, 'COURSE_UNAVAILABLE');
  assert.deepEqual(await publish(), { accepted: true });
  now = 1_500;
  assert.deepEqual((await state()).videoPlayback, { position: 4, playing: true });
  assert.equal((await publish({}, 409)).code, 'VIDEO_PLAYBACK_STALE');
  assert.equal((await publish({ sourceId: competing }, 409)).code, 'VIDEO_PLAYBACK_OWNED');
  await command({ action: 'pause' });
  await publish({ sequence: 2, position: 15, playing: false });
  now = 2_000;
  assert.deepEqual((await state()).videoPlayback, { position: 15, playing: false });
  await publish({ sequence: 3, position: 15, playing: true });
  now = 11_000;
  assert.deepEqual((await state()).videoPlayback, { position: 23, playing: false });
  await publish({ sourceId: competing, position: 25 });
  assert.equal((await publish({ sequence: 4 }, 409)).code, 'VIDEO_PLAYBACK_STALE');
  await publish({ sourceId: competing, sequence: 2, position: 25.75, release: true, playing: false });
  now += 3_000;
  assert.deepEqual((await state()).videoPlayback, { position: 25.75, playing: false });
  assert.equal((await publish({ sourceId: competing, sequence: 3 }, 409)).code, 'VIDEO_PLAYBACK_STALE');
  const closeFirst = randomUUID();
  await publish({ sourceId: closeFirst, sequence: 2, release: true, playing: false });
  assert.equal((await publish({ sourceId: closeFirst, sequence: 1 }, 409)).code, 'VIDEO_PLAYBACK_STALE');

  const switching = randomUUID();
  await publish({ sourceId: switching });
  await select(text);
  assert.equal(Object.hasOwn((await app.inject(base + '/entry')).json(), 'videoGrantId'), false);
  assert.equal(Object.hasOwn(await state(), 'videoPlayback'), false);
  assert.equal((await phone(videoPath(initial.course.id))).status, 404);
  await select(video);
  const rotated = await state();
  assert.notEqual(rotated.course.id, initial.course.id);
  assert.deepEqual(rotated.videoPlayback, { position: 0, playing: false });
  assert.equal((await app.inject(base + '/entry')).json().videoGrantId, rotated.course.id);
  assert.equal((await publish({ sourceId: randomUUID() }, 404)).code, 'COURSE_UNAVAILABLE');
  grantId = rotated.course.id;
  assert.equal((await publish({ sourceId: switching, sequence: 2 }, 409)).code, 'VIDEO_PLAYBACK_STALE');
  const lastPublisher = randomUUID();
  await publish({ sourceId: lastPublisher });
  assert.equal(Object.hasOwn(await follow(false), 'videoGrantId'), false);
  assert.equal(Object.hasOwn(await state(), 'videoPlayback'), false);
  const reenabled = await follow(true);
  assert.notEqual(reenabled.videoGrantId, rotated.course.id);
  assert.equal((await publish({ sourceId: randomUUID() }, 404)).code, 'COURSE_UNAVAILABLE');
  grantId = reenabled.videoGrantId;
  assert.equal((await publish({ sourceId: lastPublisher, sequence: 2 }, 409)).code, 'VIDEO_PLAYBACK_STALE');
  assert.equal((await phone(videoPath(rotated.course.id))).status, 404);
  await select(webVideo);
  assert.equal((await publish({}, 404)).code, 'COURSE_UNAVAILABLE');
  const webState = await state();
  assert.deepEqual(webState.course, { id: webState.course.id, name: 'scene.webm', kind: 'video' });
  assert.deepEqual(webState.videoPlayback, { position: 0, playing: false });
  const webDownload = await phone(videoPath(webState.course.id));
  assert.equal(webDownload.headers.get('Content-Type'), 'video/webm');
  assert.deepEqual(Buffer.from(await webDownload.arrayBuffer()), webm);
  const oldVersion = entry.qrVersion;
  await host('DELETE', base + '/entry');
  ({ entry } = await host('POST', base + '/entry', { address }));
  await joinVideo();
  await follow(true);
  // 关闭再开启沿用同一二维码版本：老配置版本仍然有效，播放状态从 0 重新计时。
  assert.equal(entry.qrVersion, oldVersion);
  assert.deepEqual((await state()).videoPlayback, { position: 0, playing: false });
});

test('LAN course following exposes only current display course through a revocable opaque grant', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mylubaobao-follow-test-'));
  const address = '127.0.0.1';
  const app = createApp({ databasePath: join(dir, 'app.sqlite'),
    interactionBindings: () => [{ name: 'test', address, netmask: '255.255.255.255' }] });
  t.after(async () => { try { await app.close(); } finally { await rm(dir, { recursive: true, force: true }); } });
  let current = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const meeting = '/api/meetings/' + current.id;
  const entryPath = meeting + '/interaction/entry';
  const followPath = meeting + '/interaction/course-follow';
  async function command(fields: object) {
    const response = await app.inject({ method: 'POST', url: meeting + '/commands', payload: {
      ...fields, requestId: randomUUID(), expectedRevision: current.revision,
    } });
    assert.equal(response.statusCode, 200, response.body);
    current = response.json<MeetingSnapshot>();
  }
  async function upload(name: string) {
    const response = await app.inject({ method: 'POST', url: '/api/assets?purpose=course', payload: Buffer.from(name), headers: {
      'Content-Type': 'application/octet-stream', 'X-Asset-Name': name + '.txt', 'X-Asset-Type': 'text/plain',
    } });
    assert.equal(response.statusCode, 201, response.body);
    return response.json().id as string;
  }
  const first = await upload('first');
  const second = await upload('second');
  const phoneOnly = await upload('phone-only');
  const display = structuredClone(current.layouts.display);
  const mobile = { ...current.layouts.mobile, courseQueue: [phoneOnly], activeCourseId: phoneOnly };
  const displayCourse = display.nodes.find(node => node.id === 'course');
  assert.ok(displayCourse);
  displayCourse.enabled = true;
  display.courseQueue = [first, second];
  const select = async (id: string) => {
    display.activeCourseId = id;
    await command({ action: 'replace-layout', surface: 'display', layout: display });
  };
  await command({ action: 'replace-layout', surface: 'mobile', layout: mobile });
  await select(first);
  await command({ action: 'start' });
  const open = async () => {
    const response = await app.inject({ method: 'POST', url: entryPath, payload: { address } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const opened = await open();
  const { entry } = opened;
  const joinPhone = async (url: string) => {
    const response = await fetch(new URL('/api/participant/join', url), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invite: new URL(url).hash.slice(1) }), signal: AbortSignal.timeout(2_000),
    });
    assert.equal(response.status, 200);
    return (await response.json()).token as string;
  };
  const token = await joinPhone(entry.url);
  const read = (path: string, bearer = token, url = entry.url) => fetch(new URL('/api/participant/' + path, url), {
    headers: { Connection: 'close', ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}) }, signal: AbortSignal.timeout(2_000),
  });
  const state = async () => {
    const response = await read('state');
    assert.equal(response.status, 200);
    return response.json();
  };
  async function toggle(enabled: boolean, version = entry.qrVersion, status = 200) {
    const response = await app.inject({ method: 'PATCH', url: followPath, payload: { enabled, entryVersion: version } });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  }
  assert.equal(opened.courseFollowing, false);
  assert.equal(Object.hasOwn(await state(), 'course'), false);
  assert.equal((await read('course/' + first)).status, 404);
  assert.equal((await app.inject({ method: 'PATCH', url: followPath, payload: { enabled: true } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PATCH', url: followPath, payload: { enabled: true, entryVersion: entry.qrVersion },
    headers: { Origin: 'https://example.invalid' } })).statusCode, 403);
  assert.equal((await toggle(true)).courseFollowing, true);
  const firstCourse = (await state()).course;
  assert.match(firstCourse.id, /^[0-9a-f-]{36}$/);
  assert.notEqual(firstCourse.id, first);
  assert.deepEqual(firstCourse, { id: firstCourse.id, name: 'first.txt', kind: 'text' });
  assert.equal((await read('course/' + firstCourse.id, '')).status, 401);
  for (const rawId of [first, second, phoneOnly]) assert.equal((await read('course/' + rawId)).status, 404);
  const firstBody = await read('course/' + firstCourse.id);
  assert.equal(firstBody.status, 200);
  assert.equal(firstBody.headers.get('Cache-Control'), 'no-store');
  assert.match(firstBody.headers.get('Content-Type') ?? '', /^text\/plain/);
  assert.equal(await firstBody.text(), 'first');

  await select(second);
  await select(first);
  assert.equal((await read('course/' + firstCourse.id)).status, 404);
  const returned = (await state()).course;
  assert.notEqual(returned.id, firstCourse.id);
  await command({ action: 'pause' });
  const pausedCourse = await read('course/' + returned.id);
  assert.equal(pausedCourse.status, 200);
  assert.equal(await pausedCourse.text(), 'first');
  assert.equal((await toggle(false)).courseFollowing, false);
  assert.equal(Object.hasOwn(await state(), 'course'), false);
  await toggle(true);
  assert.equal((await read('course/' + returned.id)).status, 404);
  const reopened = (await state()).course;
  displayCourse.enabled = false;
  await select(first);
  assert.equal((await state()).course, null);
  assert.equal((await read('course/' + reopened.id)).status, 404);
  displayCourse.enabled = true;
  await select(first);
  const restored = (await state()).course;
  assert.notEqual(restored.id, reopened.id);
  await unlink(join(dir, 'assets', first));
  assert.equal((await read('course/' + restored.id)).status, 404);
  assert.equal((await state()).course, null);

  assert.equal((await app.inject({ method: 'DELETE', url: entryPath })).statusCode, 200);
  const replacement = await open();
  assert.equal(replacement.courseFollowing, false);
  // 二维码版本沿用：老配置版本仍可写，老 token 也仍是同一参与者。
  await toggle(true, entry.qrVersion);
  assert.equal((await read('course/' + restored.id, token, replacement.entry.url)).status, 404);
  await select(second);
  await toggle(true, replacement.entry.qrVersion);
  const replacementToken = await joinPhone(replacement.entry.url);
  const nextState = await (await read('state', replacementToken, replacement.entry.url)).json();
  assert.equal(nextState.course.name, 'second.txt');
  await command({ action: 'end' });
  const afterEnd = await read('course/' + nextState.course.id, replacementToken, replacement.entry.url).catch((error: unknown) => {
    assert.equal((error as Error).message, 'fetch failed');
    return undefined;
  });
  if (afterEnd) assert.equal(afterEnd.status, 410);
  assert.deepEqual((await app.inject(entryPath)).json(), { entry: null, metrics: null, raiseEnabled: true });
});

test('the student profile only exposes the bound student’s name and class regardless of sidebar menu', async (t) => {
  const address = '127.0.0.1';
  const app = createApp({ databasePath: ':memory:',
    interactionBindings: () => [{ name: 'test', address, netmask: '255.255.255.255' }] });
  t.after(() => app.close());
  const initial = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  let meeting = initial;
  const path = '/api/meetings/' + initial.id + '/interaction';
  async function host(method: 'POST' | 'PATCH', url: string, payload: object, status = 200) {
    const response = await app.inject({ method, url, payload });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  }
  async function command(action: object) {
    meeting = await host('POST', '/api/meetings/' + meeting.id + '/commands', {
      ...action, requestId: randomUUID(), expectedRevision: meeting.revision,
    });
  }
  async function sidebar(enabled: boolean, profile: boolean, style: 'icons' | 'text' | 'cards' = 'icons') {
    const layout = structuredClone(meeting.layouts.mobile);
    const node = layout.nodes.find(item => item.id === 'mobile-sidebar');
    assert.ok(node);
    node.enabled = enabled;
    node.options = { sidebarStyle: style, menu: profile ? ['questions', 'student-profile'] : ['questions'] };
    await command({ action: 'replace-layout', surface: 'mobile', layout });
  }
  const createStudent = (className: string) => host('POST', '/api/students', {
    requestId: randomUUID(), values: { 姓名: '同名学生', 班级: className, 备注: '私人备注', 手机: '私人扩展列' },
  }, 201);
  const one = await createStudent('一班');
  const two = await createStudent('二班');
  await command({ action: 'start' });
  const { entry } = await host('POST', path + '/entry', { address });
  const profilePath = '/api/participant/student-profile';
  const config = path + '/classwork';
  async function participant(url: string, token?: string, payload?: object, status = 200, method?: 'GET' | 'POST' | 'PUT') {
    const response = await fetch(new URL(url, entry.url), {
      method: method ?? (payload === undefined ? 'GET' : 'POST'),
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(2_000),
    });
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  }
  const join = () => participant('/api/participant/join', undefined, { invite: new URL(entry.url).hash.slice(1) });
  const first = (await join()).token;
  const second = (await join()).token;
  const anonymous = (await join()).token;
  const state = (token: string) => participant('/api/participant/state', token);
  await host('PATCH', config, { enabled: true, entryVersion: entry.qrVersion });
  for (const [studentId, token] of [[one.id, first], [two.id, second]]) {
    await participant('/api/participant/student', token, { studentId }, 200, 'PUT');
  }
  assert.equal((await state(first)).studentProfileSidebar, null);
  await sidebar(false, true);
  assert.equal((await state(first)).studentProfileSidebar, null);
  // 姓名班级不再依赖侧栏菜单勾选：侧栏关闭、菜单移除后绑定学生仍可读。
  assert.deepEqual(await participant(profilePath, first), { name: '同名学生', className: '一班', avatar: avatarForStudentId(one.id) });
  await sidebar(true, true, 'cards');
  assert.equal((await state(first)).studentProfileSidebar, 'cards');
  assert.equal((await state(anonymous)).studentProfileSidebar, null);
  await participant(profilePath, anonymous, undefined, 404);
  await participant(profilePath, undefined, undefined, 401);
  assert.deepEqual(await participant(profilePath + '?studentId=' + two.id, first), { name: '同名学生', className: '一班', avatar: avatarForStudentId(one.id) });
  assert.deepEqual(await participant(profilePath, second), { name: '同名学生', className: '二班', avatar: avatarForStudentId(two.id) });
  assert.doesNotMatch(JSON.stringify(await state(first)), /私人备注|私人扩展列/);
  await participant(profilePath, first, { name: '试图更正' }, 404);
  await command({ action: 'pause' });
  await host('PATCH', config, { enabled: false, entryVersion: entry.qrVersion });
  assert.deepEqual(await participant(profilePath, first), { name: '同名学生', className: '一班', avatar: avatarForStudentId(one.id) });
  await host('PATCH', '/api/students/' + one.id, { expectedRevision: one.revision, values: { 班级: '新班' } });
  assert.deepEqual(await participant(profilePath, first), { name: '同名学生', className: '新班', avatar: avatarForStudentId(one.id) });
  await sidebar(true, false);
  assert.equal((await state(first)).studentProfileSidebar, null);
  // 菜单里取消 student-profile 也不影响已绑定学生的姓名班级读取。
  assert.deepEqual(await participant(profilePath, first), { name: '同名学生', className: '新班', avatar: avatarForStudentId(one.id) });
  await command({ action: 'end' });
  await command({ action: 'exit' });
  // 会后只读保留：入口在新会议开启或主持人停止前仍存活（写入已被 ended 拦截）。
  const afterEnd = await fetch(new URL(profilePath, entry.url), { signal: AbortSignal.timeout(2_000) });
  assert.ok(afterEnd.status >= 400);
});

test('phone binds an imported student once and reuses the binding in state', async (t) => {
  const address = '127.0.0.1';
  const app = createApp({ databasePath: ':memory:',
    interactionBindings: () => [{ name: 'test', address, netmask: '255.255.255.255' }] });
  t.after(() => app.close());
  let meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const path = '/api/meetings/' + meeting.id + '/interaction';
  async function host(method: 'POST', url: string, payload?: object, status = 200) {
    const response = await app.inject({ method, url, payload });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  }
  async function command(action: 'start') {
    meeting = await host('POST', '/api/meetings/' + meeting.id + '/commands', {
      action, requestId: randomUUID(), expectedRevision: meeting.revision,
    });
  }
  await command('start');
  const student = await host('POST', '/api/students', {
    requestId: randomUUID(), values: { 姓名: '张学生', 班级: '一班' },
  }, 201);
  const { entry } = await host('POST', path + '/entry', { address });
  async function phone(method: 'GET' | 'POST' | 'PUT', url: string, token?: string, payload?: object, status = 200) {
    const response = await fetch(new URL(url, entry.url), {
      method,
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(2_000),
    });
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  }
  const token = (await phone('POST', '/api/participant/join', undefined,
    { invite: new URL(entry.url).hash.slice(1) })).token;
  const roster = await phone('GET', '/api/participant/students', token);
  assert.deepEqual(roster.students.map((item: { name: string }) => item.name), ['张学生']);
  const before = await phone('GET', '/api/participant/state', token);
  assert.equal(before.student, null);
  const bound = await phone('PUT', '/api/participant/student', token, { studentId: student.id });
  assert.deepEqual(bound.student, { id: student.id, name: '张学生', className: '一班', avatar: avatarForStudentId(student.id) });
  const after = await phone('GET', '/api/participant/state', token);
  assert.equal(after.student.id, student.id);
  assert.deepEqual(after.profile, { name: '张学生', className: '一班' });
  assert.equal(after.classwork.bound, true);
  // 绑定学生提问：头像快照按学生 id 固定，实时流同样带出。
  const boundQuestion = await phone('POST', '/api/participant/questions', token, {
    clientMessageId: randomUUID(), text: '绑定学生提问如何安排？',
  });
  assert.equal(boundQuestion.authorName, '张学生');
  assert.equal(boundQuestion.authorAvatar, avatarForStudentId(student.id));
  const liveAfterBound = await phone('GET', '/api/participant/state', token);
  assert.equal(liveAfterBound.live.items.find((item: { id: string }) => item.id === boundQuestion.id)?.authorAvatar,
    avatarForStudentId(student.id));
  // 未绑定学生：按参与者 id 分配稳定头像，两次读取一致。
  const guest = (await phone('POST', '/api/participant/join', undefined,
    { invite: new URL(entry.url).hash.slice(1) })).token;
  const guestQuestion = await phone('POST', '/api/participant/questions', guest, {
    clientMessageId: randomUUID(), text: '未绑定同学提问怎么办？',
  });
  assert.match(guestQuestion.authorAvatar, /^student-[1-8]$/);
  const guestState = await phone('GET', '/api/participant/state', guest);
  assert.equal(guestState.live.items.find((item: { id: string }) => item.id === guestQuestion.id)?.authorAvatar,
    guestQuestion.authorAvatar);
  const other = (await phone('POST', '/api/participant/join', undefined,
    { invite: new URL(entry.url).hash.slice(1) })).token;
  // 后登录生效：新手机选择同一档案直接顶掉旧手机，旧手机回到未选本人。
  const taken = await phone('PUT', '/api/participant/student', other, { studentId: student.id });
  assert.equal(taken.student.id, student.id);
  assert.equal((await phone('GET', '/api/participant/state', other)).student.id, student.id);
  assert.equal((await phone('GET', '/api/participant/state', token)).student, null);
  // 控台手动释放该学生：当前绑定手机回到未选本人状态，其他手机即可重新选择本人。
  const released = await host('POST', path + '/students/release', { studentId: student.id });
  assert.deepEqual(released, { released: 1 });
  assert.equal((await phone('GET', '/api/participant/state', other)).student, null);
  const rebound = await phone('PUT', '/api/participant/student', token, { studentId: student.id });
  assert.equal(rebound.student.id, student.id);
});

test('phone classwork is enabled by the host and scoped to the bound student and live entry', async (t) => {
  const address = '127.0.0.1';
  const app = createApp({ databasePath: ':memory:',
    interactionBindings: () => [{ name: 'test', address, netmask: '255.255.255.255' }] });
  t.after(() => app.close());
  let meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const path = '/api/meetings/' + meeting.id + '/interaction';
  const config = path + '/classwork';
  const submissionPath = '/api/participant/classwork';
  async function host(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, status = 200) {
    const response = await app.inject({ method, url, payload });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  }
  async function command(action: 'start' | 'pause' | 'resume' | 'end' | 'exit') {
    meeting = await host('POST', '/api/meetings/' + meeting.id + '/commands', {
      action, requestId: randomUUID(), expectedRevision: meeting.revision,
    });
  }
  const student = (className: string) => host('POST', '/api/students', {
    requestId: randomUUID(), values: { 姓名: '合成学生', 班级: className, 备注: '主持端备注' },
  }, 201);
  const first = await student('甲班');
  const second = await student('乙班');
  await command('start');
  let { entry } = await host('POST', path + '/entry', { address });
  const option = (enabled: boolean) => ({ enabled, entryVersion: entry.qrVersion });
  async function phone(url: string, { payload, token, origin, status = 200, method }: {
    payload?: object; token?: string; origin?: string; status?: number; method?: 'GET' | 'POST' | 'PUT';
  } = {}) {
    const response = await fetch(new URL(url, entry.url), {
      method: method ?? (payload ? 'POST' : 'GET'),
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
        ...(origin ? { Origin: origin } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(2_000),
    });
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  }
  const join = () => phone('/api/participant/join', { payload: { invite: new URL(entry.url).hash.slice(1) } });
  const bind = (token: string, studentId: string, status = 200) =>
    phone('/api/participant/student', { payload: { studentId }, token, status, method: 'PUT' });
  const state = (token: string) => phone('/api/participant/state', { token });
  const one = (await join()).token;
  const two = (await join()).token;
  // 随堂作业默认开启；本用例验证手动 gating，先显式关闭回到初始前提。
  assert.deepEqual(await host('PATCH', config, option(false)), { enabled: false, publications: [] });
  assert.deepEqual(await host('GET', config), { enabled: false, publications: [] });
  assert.equal((await state(one)).classwork, null);
  assert.equal((await phone(submissionPath, { token: one, status: 404 })).code, 'CLASSWORK_DISABLED');
  assert.deepEqual(await host('PATCH', config, option(true)), { enabled: true, publications: [] });
  assert.deepEqual((await state(one)).classwork, { bound: false, publications: [], submittedPublicationIds: [] });
  assert.equal((await phone(submissionPath, { status: 401 })).code, 'INTERACTION_UNAUTHORIZED');
  assert.equal((await phone(submissionPath, { token: one, status: 403 })).code, 'CLASSWORK_UNBOUND');
  await bind(one, first.id);
  // 后登录生效：two 选择同一档案直接顶掉 one（one 回到未选本人），one 重新选择本人后继续后续流程。
  await bind(two, first.id);
  assert.equal((await state(one)).student, null);
  await bind(one, first.id);
  const payload = { clientSubmissionId: randomUUID(), title: '手机作业', body: '  原始第一行\n下一行  ' };
  await phone(submissionPath, { token: one, payload, origin: 'https://wrong.example', status: 403 });
  await phone(submissionPath, { token: one, payload: { ...payload, studentId: second.id }, status: 400 });
  await phone(submissionPath, { token: one, payload: { ...payload, submittedAt: 1 }, status: 400 });
  await phone(config, { token: one, status: 404 });
  const earlier = Date.now();
  const receipt = await phone(submissionPath, { token: one, payload });
  assert.deepEqual(Object.keys(receipt), ['id']);
  assert.deepEqual(await phone(submissionPath, { token: one, payload }), receipt);
  const archive = await host('GET', '/api/assignments/' + receipt.id);
  assert.equal(archive.studentId, first.id);
  assert.equal(archive.meetingId, meeting.id);
  assert.ok(archive.submittedAt >= earlier && archive.submittedAt <= Date.now());
  await host('POST', '/api/assignments', { requestId: randomUUID(), studentId: first.id, meetingId: meeting.id,
    title: '仅主持端记录', body: '主持端文本', submittedAt: Date.now() }, 201);
  const expected = [{ id: receipt.id, title: payload.title, body: payload.body, submittedAt: archive.submittedAt }];
  assert.deepEqual((await phone(submissionPath, { token: one })).records, expected);
  await command('pause');
  // 课间休息只读：绑定保留、作业记录可读，但提交与幂等重试都返回 409 课间提示；恢复上课后可继续。
  await bind(two, second.id);
  assert.equal((await phone(submissionPath, { token: one, payload, status: 409 })).code, 'INTERACTION_PAUSED');
  assert.deepEqual((await phone(submissionPath, { token: one })).records, expected);
  assert.deepEqual((await phone(submissionPath, { token: two })).records, []);
  await command('resume');
  assert.notEqual((await phone(submissionPath, { token: two, payload })).id, receipt.id);
  await host('PATCH', config, option(false));
  assert.equal((await state(one)).classwork, null);
  await phone(submissionPath, { token: one, status: 404 });
  await host('PATCH', config, option(true));
  assert.deepEqual((await state(one)).classwork, { bound: true, publications: [], submittedPublicationIds: [] });

  const previous = option(true);
  await host('DELETE', path + '/entry');
  ({ entry } = await host('POST', path + '/entry', { address }));
  // 关闭再开启沿用同一入口：老配置版本仍然有效，老 token 也不会被踢出。
  await host('PATCH', config, previous);
  assert.deepEqual(await host('GET', config), { enabled: true, publications: [] });
  assert.deepEqual((await phone(submissionPath, { token: one })).records, expected);
  await host('PATCH', config, option(true));
  const rejoined = (await join()).token;
  // 绑定随身份一起恢复；后登录生效：新手机选择同一档案直接顶掉老手机，作业记录随学生档案保留。
  await bind(rejoined, first.id);
  assert.equal((await state(one)).student, null);
  assert.deepEqual((await phone(submissionPath, { token: rejoined })).records, expected);
  await command('end');
  await host('GET', config, undefined, 410);
  await command('exit');
  assert.equal((await host('GET', '/api/assignments')).total, 3);
});

test('the LAN listener gates anonymous questions, isolates admin routes and closes with its meeting', async (t) => {
  const address = '127.0.0.1';
  let now = 10_000;
  const app = createApp({ databasePath: ':memory:', interactionNow: () => now,
    interactionBindings: () => [{ name: 'test', address, netmask: '255.255.255.255' }] });
  t.after(() => app.close());
  let current = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const interaction = () => `/api/meetings/${current.id}/interaction`;
  const entryPath = () => interaction() + '/entry';
  const metrics = async () => (await app.inject(entryPath())).json().metrics;
  const command = async (action: 'start' | 'pause' | 'resume' | 'end' | 'exit') => {
    const response = await app.inject({ method: 'POST', url: `/api/meetings/${current.id}/commands`,
      payload: { action, requestId: randomUUID(), expectedRevision: current.revision } });
    assert.equal(response.statusCode, 200, response.body);
    current = response.json<MeetingSnapshot>();
  };
  const startEntry = (headers?: Record<string, string>) => app.inject({ method: 'POST', url: entryPath(), payload: { address }, headers });
  assert.deepEqual((await app.inject('/api/interaction/interfaces')).json(), { interfaces: [{ name: 'test', address }] });
  // 会议开始前即可开启入口用于配置，开启后关闭，继续验证会议开始后的完整流程。
  assert.equal((await startEntry()).statusCode, 200);
  assert.equal((await app.inject({ method: 'DELETE', url: entryPath() })).statusCode, 200);
  await command('start');
  assert.equal((await startEntry({ origin: 'https://example.invalid' })).statusCode, 403);
  assert.deepEqual((await app.inject(entryPath())).json(), { entry: null, metrics: null, raiseEnabled: true });
  const opened = await startEntry();
  assert.equal(opened.statusCode, 200, opened.body);
  assert.deepEqual((await startEntry()).json(), opened.json());
  assert.deepEqual(opened.json().metrics, { online: 0, interacting: 0, submitted: 0 });
  const { url, qrVersion } = opened.json().entry;
  const joinUrl = new URL(url);
  assert.match(qrVersion, /^[0-9a-f-]{36}$/);
  assert.notEqual(qrVersion, joinUrl.hash.slice(1));
  const qrPath = interaction() + '/qr?version=';
  const qr = await app.inject(qrPath + qrVersion);
  assert.match(qr.headers['content-type'] as string, /^image\/svg\+xml/);
  assert.equal(qr.headers['cache-control'], 'no-store');
  assert.doesNotMatch(qr.body, new RegExp(joinUrl.hash.slice(1)));

  const publicGet = (path: string, headers?: Record<string, string>) =>
    fetch(joinUrl.origin + path, { headers, signal: AbortSignal.timeout(2_000) });
  const post = (path: string, body: object, token?: string) => fetch(joinUrl.origin + path, {
    method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(2_000),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
  });
  const join = () => post('/api/participant/join', { invite: joinUrl.hash.slice(1) });
  const state = (token: string) => publicGet('/api/participant/state', { Authorization: 'Bearer ' + token });

  const page = await publicGet('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.match(page.headers.get('content-security-policy') ?? '', /script-src 'self' 'wasm-unsafe-eval'/);
  assert.match(await page.text(), /<textarea[^>]*id="question"[^>]*aria-label="提问或分享心得"/);
  for (const path of [
    '/api/settings/preferences', '/api/meetings/current', '/api/students', '/api/conversations',
    '/api/skills', '/api/skill-runs', '/api/assignments', '/api/assignments/options', entryPath(),
  ]) {
    const blocked = await publicGet(path);
    assert.equal(blocked.status, 404);
    await blocked.text();
  }
  assert.equal((await publicGet('/', { Origin: 'http://wrong.example' })).status, 403);
  const forgedHost = await new Promise<number | undefined>((resolve, reject) => {
    get(joinUrl.origin, { headers: { Host: 'wrong.example' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(forgedHost, 403);
  assert.equal((await post('/api/participant/join', { invite: 'z'.repeat(24) })).status, 410);
  assert.equal((await publicGet('/api/participant/state')).status, 401);
  const first = await (await join()).json();
  const second = await (await join()).json();
  assert.notEqual(first.token, second.token);
  assert.deepEqual(Object.keys(first.meeting).sort(), ['id', 'phase', 'speaker', 'topic']);
  assert.deepEqual(await metrics(), { online: 2, interacting: 0, submitted: 0 });
  const question = { clientMessageId: randomUUID(), text: '  原始的问题怎么解决？\n第二行  ' };
  const sent = await post('/api/participant/questions', question, first.token);
  assert.equal(sent.status, 200);
  const stored = await sent.json();
  assert.equal(stored.text, question.text);
  assert.deepEqual((await (await state(first.token)).json()).questions, [stored]);
  assert.deepEqual((await (await state(second.token)).json()).questions, []);
  assert.deepEqual(await metrics(), { online: 2, interacting: 1, submitted: 0 });

  await command('pause');
  now = 30_000;
  assert.equal((await (await state(second.token)).json()).meeting.phase, 'paused');
  now = 39_999;
  assert.deepEqual(await metrics(), { online: 2, interacting: 1, submitted: 0 });
  now = 40_000;
  assert.deepEqual(await metrics(), { online: 1, interacting: 0, submitted: 0 });
  const next = { clientMessageId: randomUUID(), text: '继续后提交的问题怎么处理？' };
  // 课间休息不接收提问：新提问与幂等重试都返回 409 课间提示，状态仍可读为课间休息。
  const pausedQuestion = await post('/api/participant/questions', next, first.token);
  assert.equal(pausedQuestion.status, 409);
  assert.equal((await pausedQuestion.json()).code, 'INTERACTION_PAUSED');
  assert.equal((await post('/api/participant/questions', question, first.token)).status, 409);
  assert.equal((await (await state(first.token)).json()).meeting.phase, 'paused');
  await command('resume');
  const accepted = await (await post('/api/participant/questions', next, first.token)).json();
  const questionsPath = interaction() + '/questions';
  assert.deepEqual((await app.inject(questionsPath)).json(), { questions: [stored, accepted], hasMore: false });
  assert.deepEqual((await app.inject(questionsPath + '?after=1')).json(), { questions: [accepted], hasMore: false });
  assert.equal((await app.inject(questionsPath + '?after=-1')).statusCode, 400);

  assert.equal((await app.inject({ method: 'DELETE', url: entryPath() })).statusCode, 200);
  assert.equal(await metrics(), null);
  await assert.rejects(publicGet('/'), /fetch failed/);
  const nextEntry = (await startEntry()).json().entry;
  // 关闭再开启沿用同一邀请码与二维码版本：老手机仍然在场，不需要重新扫码。
  assert.deepEqual(await metrics(), { online: 2, interacting: 0, submitted: 0 });
  const reopened = new URL(nextEntry.url);
  assert.equal(reopened.hash, joinUrl.hash);
  assert.equal(nextEntry.qrVersion, qrVersion);
  assert.equal((await app.inject(qrPath + qrVersion)).statusCode, 200);
  assert.equal((await fetch(reopened.origin + '/api/participant/state', { headers: { Authorization: 'Bearer ' + first.token } })).status, 200);
  await command('end');
  assert.deepEqual((await app.inject(entryPath())).json(), { entry: null, metrics: null, raiseEnabled: true });
  assert.equal((await app.inject(interaction() + '/qr')).statusCode, 404);
  // 会后只读：手机页仍可访问，但已加入 token 只能读取，写入被拒。
  assert.equal((await fetch(reopened.origin + '/', { signal: AbortSignal.timeout(2_000) })).status, 200);
  await command('exit');
  assert.deepEqual((await app.inject(interaction() + '/questions')).json(), { questions: [], hasMore: false });
  assert.deepEqual((await app.inject(questionsPath)).json(), { questions: [stored, accepted], hasMore: false });
});

test('frequent questions keep original sources on the host and publish the question feed to resident phones', async (t) => {
  const address = '127.0.0.1';
  const app = createApp({ databasePath: ':memory:', interactionBindings: () => [{ name: 'test', address, netmask: '255.255.255.255' }] });
  t.after(() => app.close());
  const readCurrent = async () => (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  let current = await readCurrent();
  const meetingPath = '/api/meetings/' + current.id;
  const frequentPath = meetingPath + '/interaction/frequent';
  const command = async (action: object) => {
    const response = await app.inject({ method: 'POST', url: meetingPath + '/commands', payload: {
      requestId: randomUUID(), expectedRevision: current.revision, ...action,
    } });
    assert.equal(response.statusCode, 200, response.body);
    current = response.json<MeetingSnapshot>();
    return current;
  };
  assert.deepEqual((await app.inject(frequentPath)).json(), { groups: [], hasMore: false, revision: 0 });
  await command({ action: 'start' });
  const { entry } = (await app.inject({ method: 'POST', url: meetingPath + '/interaction/entry', payload: { address } })).json();
  const url = new URL(entry.url);
  const post = async (path: string, body: object, token?: string) => {
    const response = await fetch(url.origin + '/api/participant/' + path, {
      method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(2_000),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const join = () => post('join', { invite: url.hash.slice(1) });
  const [first, second, third] = await Promise.all([join(), join(), join()]);
  const ask = (token: string, text: string) => post('questions', { clientMessageId: randomUUID(), text }, token);
  const participant = (path: string, token?: string, origin?: string) => fetch(url.origin + '/api/participant/' + path, {
    signal: AbortSignal.timeout(2_000), headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(origin ? { Origin: origin } : {}) },
  });
  const sidebar = async () => (await (await participant('state', first.token)).json()).frequentSidebar;
  const publicRanking = 'frequent-questions';
  const publicStatus = async (path: string, token?: string, origin?: string) => {
    const response = await participant(path, token, origin);
    await response.text();
    return response.status;
  };

  const source = await ask(first.token, '　怎样开始？ ');
  const duplicate = await ask(first.token, '怎样开始？');
  // 默认展示：单人提问也会出现在大屏；手机高频列表仍要求 ≥2 人。
  assert.deepEqual((await readCurrent()).dynamicContent.questions, { revision: 2, text: '怎样开始？（1 人）' });
  const corroboration = await ask(second.token, '\t怎样开始？\n');
  assert.deepEqual((await app.inject(frequentPath)).json(), {
    groups: [{ firstSequence: 1, text: '怎样开始？', participantCount: 2 }], hasMore: false, revision: 3,
  });
  // 手机提问流首屏常驻：不依赖侧栏样式开关，始终可点赞同步大屏（鉴权/分页隔离仍生效）。
  assert.equal((await participant(publicRanking, first.token)).status, 200);
  assert.equal((await app.inject(frequentPath + '/2/sources')).statusCode, 404);
  assert.equal((await app.inject(frequentPath + '?offset=-1')).statusCode, 400);
  assert.deepEqual((await app.inject(frequentPath + '/1/sources')).json(), {
    questions: [source, duplicate, corroboration], hasMore: false,
  });
  assert.deepEqual((await readCurrent()).dynamicContent.questions, { revision: 3, text: '怎样开始？（2 人）' });
  // 控台置顶/隐藏：置顶不改文本，隐藏后大屏为空，恢复全部回到默认展示。
  const directorPath = meetingPath + '/interaction/director';
  const pinned = await app.inject({ method: 'PUT', url: directorPath, payload: { pinned: [source.id], hidden: [] } });
  assert.equal(pinned.statusCode, 200, pinned.body);
  assert.deepEqual(pinned.json(), { pinned: [source.id], hidden: [], revision: 4 });
  assert.deepEqual((await readCurrent()).dynamicContent.questions, { revision: 4, text: '怎样开始？（2 人）' });
  const feed = (await app.inject({ method: 'GET', url: meetingPath + '/interaction/feed' })).json();
  assert.deepEqual(feed.questions.map((question: { text: string }) => question.text.trim()), ['怎样开始？', '怎样开始？', '怎样开始？']);
  assert.deepEqual(feed.reflections, []);
  assert.deepEqual(feed.pinned, [source.id]);
  assert.equal(feed.questions.every((question: { groupId: string }) => question.groupId === source.id), true);
  const displayFeed = (await app.inject({ method: 'GET', url: meetingPath + '/interaction/display' })).json();
  assert.deepEqual(displayFeed.questions.map((item: Record<string, unknown>) => [item.text, item.participantCount, item.pinned]),
    [['怎样开始？', 2, true]]);
  const hidden = await app.inject({ method: 'PUT', url: directorPath, payload: { pinned: [], hidden: [source.id] } });
  assert.equal(hidden.statusCode, 200, hidden.body);
  assert.equal(hidden.json().revision, 5);
  assert.equal((await readCurrent()).dynamicContent.questions, undefined);
  assert.deepEqual((await app.inject({ method: 'GET', url: meetingPath + '/interaction/display' })).json().questions, []);
  const restored = await app.inject({ method: 'PUT', url: directorPath, payload: { pinned: [], hidden: [] } });
  assert.equal(restored.json().revision, 6);
  assert.deepEqual((await readCurrent()).dynamicContent.questions, { revision: 6, text: '怎样开始？（2 人）' });
  assert.equal((await app.inject({ method: 'PUT', url: directorPath, payload: { pinned: 'bad', hidden: [] } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: directorPath, payload: { pinned: [source.id], hidden: [source.id] } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: directorPath, payload: { pinned: [randomUUID()], hidden: [] } })).statusCode, 404);

  const display = current.layouts.display;
  display.nodes.find(node => node.id === 'questions')!.enabled = true;
  await command({ action: 'replace-layout', surface: 'display', layout: display });
  assert.equal(await sidebar(), null);
  assert.equal(await publicStatus(publicRanking, first.token), 200);
  const setSidebar = (enabled: boolean, questions: boolean, sidebarStyle: 'icons' | 'text' | 'cards') => {
    const layout = current.layouts.mobile;
    const node = layout.nodes.find(node => node.id === 'mobile-sidebar')!;
    node.enabled = enabled;
    node.options = { sidebarStyle, menu: questions ? ['questions', 'transcript'] : ['transcript'] };
    return command({ action: 'replace-layout', surface: 'mobile', layout });
  };
  await setSidebar(true, false, 'cards');
  assert.equal(await sidebar(), null);
  assert.equal(await publicStatus(publicRanking, first.token), 200);
  await setSidebar(true, true, 'text');
  assert.equal(await sidebar(), 'text');
  assert.equal(await publicStatus(publicRanking), 401);
  assert.equal(await publicStatus(publicRanking, first.token, 'http://elsewhere.invalid'), 403);
  assert.equal(await publicStatus(publicRanking + '?offset=-1', first.token), 400);
  assert.equal(await publicStatus(publicRanking + '/1/sources', first.token), 404);
  const visible = await participant(publicRanking, first.token);
  assert.equal(visible.status, 200);
  assert.equal(visible.headers.get('cache-control'), 'no-store');
  const visibleBody = await visible.json();
  assert.equal(visibleBody.hasMore, false);
  assert.equal(visibleBody.groups.length, 1);
  assert.match(visibleBody.groups[0].authorAvatar, /^student-[1-8]$/, '手机高频问题带出提问者头像快照');
  const visibleGroup = { ...visibleBody.groups[0] } as Record<string, unknown>;
  delete visibleGroup.authorAvatar;
  assert.deepEqual(visibleGroup, { text: '怎样开始？', participantCount: 2, questionId: source.id, voted: false });
  assert.deepEqual(await (await participant(publicRanking + '?offset=1', second.token)).json(), { groups: [], hasMore: false });
  await setSidebar(true, true, 'cards');
  assert.equal(await sidebar(), 'cards');
  await setSidebar(false, true, 'icons');
  assert.equal(await sidebar(), null);
  assert.equal(await publicStatus(publicRanking, first.token), 200);
  await setSidebar(true, true, 'icons');
  assert.equal(await sidebar(), 'icons');
  await command({ action: 'pause' });
  assert.equal(await publicStatus(publicRanking, first.token), 200);
  await command({ action: 'resume' });

  await command({ action: 'set-display-override', surface: 'display', module: 'questions', text: '主持人备注' });
  assert.deepEqual(current.displayOverrides.display.questions, { text: '主持人备注', sourceVersion: 6 });
  await ask(third.token, '怎样开始？');
  const latest = await readCurrent();
  assert.deepEqual(latest.displayOverrides.display.questions, { text: '主持人备注', sourceVersion: 6 });
  assert.deepEqual(latest.dynamicContent.questions, { revision: 7, text: '怎样开始？（3 人）' });
  await command({ action: 'set-display-override', surface: 'display', module: 'questions', text: null });
  assert.equal(current.displayOverrides.display.questions, undefined);
  assert.deepEqual(current.dynamicContent.questions, latest.dynamicContent.questions);

  const inaccessible = await fetch(url.origin + frequentPath, { signal: AbortSignal.timeout(2_000) });
  assert.equal(inaccessible.status, 404);
  await inaccessible.text();
  await command({ action: 'exit' });
  assert.equal(current.dynamicContent.questions, undefined);
  assert.deepEqual((await app.inject(meetingPath)).json().dynamicContent.questions, latest.dynamicContent.questions);
  assert.equal((await app.inject(frequentPath)).json().groups[0].participantCount, 3);
});

test('mobile danmaku follows the current meeting, pause state and independent surface speeds', async (t) => {
  const address = '127.0.0.1';
  let now = 1_000;
  const app = createApp({ databasePath: ':memory:', interactionNow: () => now,
    interactionBindings: () => [{ name: 'test', address, netmask: '255.255.255.255' }] });
  t.after(() => app.close());
  let current = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const meetingPath = '/api/meetings/' + current.id;
  const interaction = meetingPath + '/interaction';
  const playback = async (surface: 'display' | 'mobile') => {
    const response = await app.inject(interaction + '/danmaku?surface=' + surface);
    assert.equal(response.statusCode, 200, response.body);
    return response.json().playback;
  };
  const command = async (action: object) => {
    const response = await app.inject({ method: 'POST', url: meetingPath + '/commands', payload: {
      requestId: randomUUID(), expectedRevision: current.revision, ...action,
    } });
    assert.equal(response.statusCode, 200, response.body);
    current = response.json<MeetingSnapshot>();
  };
  assert.equal(await playback('display'), null);
  for (const [surface, speed] of [['display', 'fast'], ['mobile', 'slow']] as const) {
    const layout = current.layouts[surface];
    layout.nodes.find(node => node.id === 'danmaku')!.options.speed = speed;
    await command({ action: 'replace-layout', surface, layout });
  }
  await command({ action: 'start' });
  const entryPath = interaction + '/entry';
  const opened = await app.inject({ method: 'POST', url: entryPath, payload: { address } });
  assert.equal(opened.statusCode, 200, opened.body);
  const url = new URL(opened.json().entry.url);
  const post = (path: string, body: object, token?: string) => fetch(url.origin + '/api/participant/' + path, {
    method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(2_000),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
  });
  const join = async () => (await (await post('join', { invite: url.hash.slice(1) })).json()).token as string;
  const [first, second] = await Promise.all([join(), join()]);
  const original = { clientMessageId: randomUUID(), text: '<b>第一条</b>' };
  const next = { clientMessageId: randomUUID(), text: '第二条' };
  assert.equal((await post('danmaku', original)).status, 401);
  assert.equal((await post('danmaku', { ...original, text: '弹'.repeat(81) }, first)).status, 400);
  const firstResponse = await post('danmaku', original, first);
  assert.equal(firstResponse.status, 200);
  const firstMessage = await firstResponse.json();
  assert.deepEqual(firstMessage, { sequence: 1, text: original.text });
  assert.equal((await post('danmaku', next, first)).status, 429);
  const secondResponse = await post('danmaku', next, second);
  assert.equal(secondResponse.status, 200);
  const secondMessage = await secondResponse.json();
  assert.deepEqual(secondMessage, { sequence: 2, text: next.text });
  assert.deepEqual((await app.inject(entryPath)).json().metrics, { online: 2, interacting: 0, submitted: 0 });
  assert.deepEqual((await app.inject(interaction + '/questions')).json().questions, []);
  assert.equal((await app.inject(interaction + '/danmaku?surface=other')).statusCode, 400);
  assert.equal((await fetch(url.origin + interaction + '/danmaku?surface=display')).status, 404);

  now = 5_000;
  assert.deepEqual(await playback('display'), { message: firstMessage, durationMs: 8_000, elapsedMs: 4_000, paused: false });
  assert.deepEqual(await playback('mobile'), { message: firstMessage, durationMs: 22_000, elapsedMs: 4_000, paused: false });
  await command({ action: 'pause' });
  now = 10_000;
  assert.deepEqual(await playback('display'), { message: firstMessage, durationMs: 8_000, elapsedMs: 4_000, paused: true });
  // 课间休息不接收新弹幕：播放继续冻结，发送与幂等重试都返回 409 课间提示。
  const pausedResponse = await post('danmaku', { clientMessageId: randomUUID(), text: '暂停时' }, first);
  assert.equal(pausedResponse.status, 409);
  assert.equal((await pausedResponse.json()).code, 'INTERACTION_PAUSED');
  assert.equal((await post('danmaku', original, first)).status, 409);
  await command({ action: 'resume' });
  now = 14_000;
  assert.deepEqual(await playback('display'), { message: secondMessage, durationMs: 8_000, elapsedMs: 0, paused: false });
  assert.deepEqual(await playback('mobile'), { message: firstMessage, durationMs: 22_000, elapsedMs: 8_000, paused: false });
  // 恢复上课后可继续发送，按序排在已有弹幕之后。
  const afterResume = await post('danmaku', { clientMessageId: randomUUID(), text: '恢复后' }, first);
  assert.equal(afterResume.status, 200);
  assert.equal((await afterResume.json()).sequence, 3);
  assert.equal((await app.inject({ method: 'DELETE', url: entryPath })).statusCode, 200);
  assert.deepEqual((await playback('display')).message, secondMessage);
  const slower = current.layouts.display;
  slower.nodes.find(node => node.id === 'danmaku')!.options.speed = 'slow';
  await command({ action: 'replace-layout', surface: 'display', layout: slower });
  now = 23_000;
  assert.deepEqual(await playback('display'), { message: secondMessage, durationMs: 22_000, elapsedMs: 9_000, paused: false });
  await command({ action: 'end' });
  assert.equal(await playback('display'), null);
  await command({ action: 'exit' });
  assert.equal(await playback('mobile'), null);
  const nextScene = await app.inject('/api/meetings/' + current.id + '/interaction/danmaku?surface=display');
  assert.deepEqual(nextScene.json(), { playback: null });
});

test('only current participants can read their mobile appearance and its selected background', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mylubaobao-mobile-'));
  const address = '127.0.0.1';
  const app = createApp({ databasePath: join(dir, 'test.sqlite'),
    interactionBindings: () => [{ name: 'test', address, netmask: '255.255.255.255' }] });
  t.after(async () => {
    try { await app.close(); } finally { await rm(dir, { recursive: true, force: true }); }
  });

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
  const upload = async (name: string) => {
    const response = await app.inject({ method: 'POST', url: '/api/assets?purpose=background', payload: png,
      headers: { 'Content-Type': 'application/octet-stream', 'X-Asset-Name': name, 'X-Asset-Type': 'image/png' } });
    assert.equal(response.statusCode, 201, response.body);
    return response.json().id as string;
  };
  const background = await upload('mobile.png');
  const replacement = await upload('mobile-next.png');
  const displayOnly = await upload('display-only.png');
  let current = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const entryPath = () => `/api/meetings/${current.id}/interaction/entry`;
  const command = async (action: object) => {
    const response = await app.inject({ method: 'POST', url: `/api/meetings/${current.id}/commands`, payload: {
      requestId: randomUUID(), expectedRevision: current.revision, ...action,
    } });
    assert.equal(response.statusCode, 200, response.body);
    current = response.json<MeetingSnapshot>();
  };
  const open = async () => {
    const response = await app.inject({ method: 'POST', url: entryPath(), payload: { address } });
    assert.equal(response.statusCode, 200, response.body);
    return new URL(response.json().entry.url);
  };
  const request = (entry: URL, path: string, token?: string, init?: RequestInit) => fetch(entry.origin + '/api/participant/' + path, {
    signal: AbortSignal.timeout(2_000), ...init, headers: { ...init?.headers, ...(token ? { Authorization: 'Bearer ' + token } : {}) },
  });
  const joinEntry = async (entry: URL) => {
    const response = await request(entry, 'join', undefined, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ invite: entry.hash.slice(1) }) });
    assert.equal(response.status, 200);
    return (await response.json()).token as string;
  };
  const setMobile = async (backgroundId: string | null, color: string, inputStyle: 'pill' | 'underline') => {
    const layout = current.layouts.mobile;
    layout.background = { color, assetId: backgroundId };
    layout.nodes.find(node => node.id === 'mobile-input')!.options.inputStyle = inputStyle;
    await command({ action: 'replace-layout', surface: 'mobile', layout });
  };
  const display = current.layouts.display;
  display.background = { color: '#aabbcc', assetId: displayOnly };
  await command({ action: 'replace-layout', surface: 'display', layout: display });
  await setMobile(background, '#335566', 'pill');
  await command({ action: 'start' });
  const entry = await open();
  const token = await joinEntry(entry);
  const state = async () => (await (await request(entry, 'state', token)).json());
  const image = (id: string, identity?: string) => request(entry, 'background/' + id, identity);
  assert.deepEqual((await state()).appearance, { backgroundColor: '#335566', backgroundId: background, inputStyle: 'pill' });
  assert.deepEqual(Object.keys((await state()).meeting).sort(), ['id', 'phase', 'speaker', 'topic']);
  assert.equal((await image(background)).status, 401);
  assert.equal((await image(displayOnly, token)).status, 404);
  assert.equal((await image(replacement, token)).status, 404);
  const content = await image(background, token);
  assert.equal(content.status, 200);
  assert.equal(content.headers.get('content-type'), 'image/png');
  assert.equal(content.headers.get('cache-control'), 'no-store');
  assert.equal(content.headers.get('x-content-type-options'), 'nosniff');
  assert.match(content.headers.get('content-security-policy') ?? '', /img-src 'self' blob:/);
  assert.deepEqual(Buffer.from(await content.arrayBuffer()), png);
  assert.equal((await request(entry, 'background/' + background, token, { headers: { Origin: 'http://elsewhere.invalid' } })).status, 403);

  await command({ action: 'pause' });
  await setMobile(replacement, '#884422', 'underline');
  assert.deepEqual((await state()).appearance, { backgroundColor: '#884422', backgroundId: replacement, inputStyle: 'underline' });
  assert.equal((await image(background, token)).status, 404);
  assert.equal((await image(replacement, token)).status, 200);
  await unlink(join(dir, 'assets', background));
  assert.equal((await image(background, token)).status, 404);
  assert.equal((await image(replacement, token)).status, 200);
  assert.deepEqual((await state()).appearance, { backgroundColor: '#884422', backgroundId: replacement, inputStyle: 'underline' });
  await setMobile(null, '#f0f0f0', 'underline');
  assert.deepEqual((await state()).appearance, { backgroundColor: '#f0f0f0', backgroundId: null, inputStyle: 'underline' });

  await command({ action: 'exit' });
  // 会后入口保留只读至新会议开启；主持人开启新入口时旧监听被替换。
  await command({ action: 'start' });
  await setMobile(replacement, '#884422', 'underline');
  const nextEntry = await open();
  await assert.rejects(fetch(entry.origin, { signal: AbortSignal.timeout(2_000) }), /fetch failed/);
  assert.equal((await request(nextEntry, 'background/' + replacement, token)).status, 401);
  assert.equal((await request(nextEntry, 'background/' + replacement, await joinEntry(nextEntry))).status, 200);
});
