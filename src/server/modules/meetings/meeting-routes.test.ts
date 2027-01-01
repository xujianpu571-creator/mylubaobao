import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import Fastify from 'fastify';
import { defaultLayout } from '../../../contracts/layout.ts';
import type { MeetingSnapshot } from '../../../contracts/meeting.ts';
import { createMeetingArchiveService } from '../archives/meeting-archive-service.ts';
import { createAssetStore } from '../assets/asset-store.ts';
import { createInteractionStore } from '../interactions/interaction-store.ts';
import { registerMeetingRoutes } from './meeting-routes.ts';
import { createMeetingStore } from './meeting-service.ts';

test('meeting command routes accept a full layout and reject malformed and stale requests', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify({ bodyLimit: 4096 });
  t.after(async () => {
    await app.close();
    db.close();
  });
  registerMeetingRoutes(app, createMeetingStore(db, () => false), createMeetingArchiveService(createAssetStore(db, undefined)));
  const current = (await app.inject('/api/meetings/current')).json();
  const url = '/api/meetings/' + current.id + '/commands';
  const layout = defaultLayout('display');
  layout.background.color = '#000000';
  layout.nodes.find(node => node.id === 'title')!.text = '会'.repeat(1500);
  const payload = {
    requestId: 'layout-1', expectedRevision: current.revision, action: 'replace-layout', surface: 'display', layout,
  };
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) > 4096);

  const invalid = await app.inject({ method: 'POST', url, payload: { ...payload, hiddenField: 'forbidden' } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().code, 'INVALID_REQUEST');
  const saved = await app.inject({ method: 'POST', url, payload });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().layouts.display.background.color, '#000000');
  const retry = await app.inject({ method: 'POST', url, payload: {
    surface: payload.surface, layout: payload.layout, expectedRevision: payload.expectedRevision,
    action: payload.action, requestId: payload.requestId,
  } });
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.json().revision, saved.json().revision);
  const stale = await app.inject({ method: 'POST', url, payload: { ...payload, requestId: 'layout-2' } });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, 'REVISION_CONFLICT');
  assert.equal(typeof stale.json().requestId, 'string');
  assert.deepEqual((await app.inject('/api/meetings')).json(), []);
  assert.equal((await app.inject('/api/meetings/' + current.id)).json().revision, saved.json().revision);
});

test('director commands validate scene and page while existing layouts keep working', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });
  registerMeetingRoutes(app, createMeetingStore(db, () => false), createMeetingArchiveService(createAssetStore(db, undefined)));
  let current = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const url = '/api/meetings/' + current.id + '/commands';
  const command = async (payload: object) => app.inject({ method: 'POST', url,
    payload: { requestId: randomUUID(), expectedRevision: current.revision, ...payload } });
  const started = await command({ action: 'start' });
  assert.equal(started.statusCode, 200, started.body);
  current = started.json();
  for (const scene of ['course', 'interaction', 'summary', 'work', 'layout']) {
    const response = await command({ action: 'set-stage-scene', scene });
    assert.equal(response.statusCode, 200, response.body);
    current = response.json();
    assert.equal(current.stageScene, scene);
  }
  assert.equal((await command({ action: 'set-stage-scene', scene: 'custom' })).statusCode, 400);
  assert.equal((await command({ action: 'set-stage-scene', scene: 'layout', extra: 1 })).statusCode, 400);
  assert.equal((await command({ action: 'set-stage-scene', scene: 'break' })).statusCode, 409, '未下课不可切课间休息画面');
  for (const page of [1, 3]) {
    const response = await command({ action: 'course-page', page });
    assert.equal(response.statusCode, 200, response.body);
    current = response.json();
    assert.equal(current.coursePage.page, page);
  }
  for (const page of [0, -1, 1.5, '3', 100_001, null]) {
    assert.equal((await command({ action: 'course-page', page })).statusCode, 400, String(page));
  }
  const paused = await command({ action: 'pause' });
  assert.equal(paused.statusCode, 200, paused.body);
  current = paused.json();
  assert.equal(current.stageScene, 'break', '下课自动进入课间休息画面');
  const breakCourse = await command({ action: 'set-stage-scene', scene: 'course' });
  assert.equal(breakCourse.statusCode, 200, breakCourse.body);
  current = breakCourse.json();
  assert.equal(current.stageScene, 'course', '课间可切到课件画面');
  const breakBack = await command({ action: 'set-stage-scene', scene: 'break' });
  assert.equal(breakBack.statusCode, 200, breakBack.body);
  current = breakBack.json();
  const resumed = await command({ action: 'resume' });
  assert.equal(resumed.statusCode, 200, resumed.body);
  current = resumed.json();
  assert.equal(current.stageScene, 'layout', '继续上课恢复进课间前的档位');
  const ended = await command({ action: 'end' });
  assert.equal(ended.statusCode, 200, ended.body);
  current = ended.json();
  assert.equal(current.stageScene, 'summary');
  // 结束态仍可切换画面档位（作业/画布/课件/互动）；其余非生命周期命令仍被拒绝。
  const endedWork = await command({ action: 'set-stage-scene', scene: 'work' });
  assert.equal(endedWork.statusCode, 200, endedWork.body);
  current = endedWork.json();
  assert.equal(current.stageScene, 'work');
  assert.equal((await command({ action: 'course-page', page: 2 })).statusCode, 409);
});

test('retired scheme routes are gone and countdown commands validate both durations', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });
  const store = createMeetingStore(db, () => false, () => 1_000);
  registerMeetingRoutes(app, store, createMeetingArchiveService(createAssetStore(db, undefined)));
  const current = () => app.inject('/api/meetings/current').then(response => response.json<MeetingSnapshot>());
  const first = await current();
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
  const command = (payload: object) => post(`/api/meetings/${first.id}/commands`, {
    requestId: randomUUID(), expectedRevision: first.revision, ...payload,
  });

  assert.equal((await app.inject({ method: 'GET', url: '/api/schemes' })).statusCode, 404);
  assert.equal((await post('/api/schemes', {
    meetingId: first.id, expectedMeetingRevision: first.revision, name: '旧方案',
  })).statusCode, 404);
  assert.equal((await command({ action: 'apply-scheme', schemeId: randomUUID() })).statusCode, 400);
  const configured = await command({
    action: 'countdown', operation: 'configure', durationMs: 1_200_000, breakDurationMs: 180_000,
  });
  assert.equal(configured.statusCode, 200, configured.body);
  assert.equal(configured.json().countdown.durationMs, 1_200_000);
  assert.equal(configured.json().countdown.breakDurationMs, 180_000);
  for (const invalid of [0, 30_000, 59_999, 7_200_001, 1.5, '120000', null]) {
    const response = await command({ action: 'countdown', operation: 'configure', breakDurationMs: invalid });
    assert.equal(response.statusCode, 400, String(invalid));
    assert.equal(response.json().code, 'INVALID_REQUEST');
  }
  assert.equal((await command({ action: 'countdown', operation: 'configure' })).statusCode, 400);
});

test('lifecycle HTTP commands preserve their parameter, phase, revision and replay behavior', async t => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });
  const transitions: string[] = [];
  const store = createMeetingStore(db, () => false, () => 1_000, (id, phase) => {
    assert.equal(db.isTransaction, true);
    transitions.push(`${id}:${phase}`);
  });
  registerMeetingRoutes(app, store, createMeetingArchiveService(createAssetStore(db, undefined)));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const current = await (await fetch(origin + '/api/meetings/current')).json() as MeetingSnapshot;
  const command = (meeting: MeetingSnapshot, action: string, requestId: string, extra?: object) => fetch(`${origin}/api/meetings/${meeting.id}/commands`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, requestId, expectedRevision: meeting.revision, ...extra }),
    signal: AbortSignal.timeout(2_000),
  });
  async function error(request: Promise<Response>, status: number, code: string) {
    const response = await request;
    assert.equal(response.status, status);
    assert.equal((await response.json()).code, code);
  }
  async function state(request: Promise<Response>, phase: MeetingSnapshot['phase']) {
    const response = await request;
    const result = await response.json() as MeetingSnapshot;
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.phase, phase);
    return result;
  }

  for (const action of ['start', 'pause', 'resume', 'end', 'exit']) {
    await error(command(current, action, `bad-${action}`, { confirmed: true }), 400, 'INVALID_REQUEST');
  }
  await error(command(current, 'meeting.start', 'dotted'), 400, 'INVALID_REQUEST');
  await error(command(current, 'pause', 'before-start'), 409, 'INVALID_TRANSITION');
  const running = await state(command(current, 'start', 'start'), 'running');
  await error(command(running, 'start', 'again'), 409, 'INVALID_TRANSITION');
  await error(command(current, 'pause', 'stale'), 409, 'REVISION_CONFLICT');
  await error(command(running, 'pause', 'start'), 409, 'REQUEST_ID_REUSED');
  assert.deepEqual(await state(command(current, 'start', 'start'), 'running'), running);

  const paused = await state(command(running, 'pause', 'pause'), 'paused');
  const resumed = await state(command(paused, 'resume', 'resume'), 'running');
  const ended = await state(command(resumed, 'end', 'end'), 'ended');
  await error(command(ended, 'end', 'after-end'), 409, 'INVALID_TRANSITION');
  const next = await state(command(ended, 'exit', 'exit'), 'draft');
  assert.notEqual(next.id, current.id);
  assert.deepEqual(await state(command(ended, 'exit', 'exit'), 'draft'), next);
  assert.deepEqual(transitions, ['running', 'paused', 'running', 'ended'].map(phase => `${current.id}:${phase}`));

  const nextRunning = await state(command(next, 'start', 'next-start'), 'running');
  const newDraft = await state(command(nextRunning, 'exit', 'direct-exit'), 'draft');
  assert.deepEqual(await state(command(nextRunning, 'exit', 'direct-exit'), 'draft'), newDraft);
  assert.deepEqual(transitions.slice(-2), [`${next.id}:running`, `${next.id}:ended`]);
  const untouchedDraft = await state(command(newDraft, 'exit', 'draft-exit'), 'draft');
  assert.notEqual(untouchedDraft.id, newDraft.id);
});

test('ending a meeting settles captions before starting its final minutes and draft exit never starts minutes', async t => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });
  const events: string[] = [];
  registerMeetingRoutes(app, createMeetingStore(db, () => false), createMeetingArchiveService(createAssetStore(db, undefined)), {
    async finishCaptions(id: string) {
      await new Promise<void>(resolve => setImmediate(resolve));
      events.push(id + ':captions');
    },
    onEnded(id: string) { events.push(id + ':minutes'); },
  });
  async function command(meeting: MeetingSnapshot, action: string) {
    const response = await app.inject({ method: 'POST', url: '/api/meetings/' + meeting.id + '/commands', payload: {
      requestId: action, expectedRevision: meeting.revision, action,
    } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<MeetingSnapshot>();
  }
  const first = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const second = await command(first, 'exit');
  assert.deepEqual(events, []);
  const running = await command(second, 'start');
  const paused = await command(running, 'pause');
  assert.deepEqual(events, [second.id + ':captions']);
  const resumed = await command(paused, 'resume');
  await command(resumed, 'exit');
  assert.deepEqual(events, [second.id + ':captions', second.id + ':captions', second.id + ':minutes']);
  assert.equal((await app.inject('/api/meetings/' + second.id + '/materials')).statusCode, 200);
  assert.equal(events.at(-1), second.id + ':captions');
});

test('export reports a missing archive deleted while captions are settling', async t => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });
  const store = createMeetingStore(db, () => false);
  const questions = createInteractionStore(db);
  const archives = createMeetingArchiveService(createAssetStore(db, undefined), undefined, undefined, undefined,
    questions.archiveQuestions);
  const draft = store.getCurrent();
  const running = store.applyCommand(draft.id, { action: 'start', requestId: 'start', expectedRevision: draft.revision });
  store.applyCommand(running.id, { action: 'exit', requestId: 'exit', expectedRevision: running.revision });

  let markSettling!: () => void;
  let markSettled!: () => void;
  const settling = new Promise<void>(resolve => { markSettling = resolve; });
  const settled = new Promise<void>(resolve => { markSettled = resolve; });
  registerMeetingRoutes(app, store, archives, {
    finishCaptions() {
      markSettling();
      return settled;
    },
  });
  const download = Promise.resolve(app.inject('/api/meetings/' + draft.id + '/export'));
  try {
    assert.equal(await Promise.race([settling, download]), undefined);
    store.deleteArchive(draft.id);
  } finally {
    markSettled();
  }
  const response = await download;
  assert.equal(response.statusCode, 404, response.body);
  const error = response.json();
  assert.equal(error.code, 'NOT_FOUND');
  assert.ok(error.requestId);
});

test('未选课件时兼容旧的 { page } 上报，按当前 revision 复用 course-page 并校验阶段', async t => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });
  registerMeetingRoutes(app, createMeetingStore(db, () => false), createMeetingArchiveService(createAssetStore(db, undefined)));
  let current = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const url = '/api/meetings/' + current.id + '/course-page';
  const patch = (payload: unknown) => app.inject({ method: 'PATCH', url, payload: payload as object });

  const first = await patch({ page: 4 });
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(first.json().coursePage, { page: 4, revision: 1 });
  current = first.json();
  const same = await patch({ page: 4 });
  assert.equal(same.statusCode, 200, same.body);
  assert.deepEqual(same.json().coursePage, { page: 4, revision: 1 }, '同页不递增 revision');
  const next = await patch({ page: 2 });
  assert.equal(next.statusCode, 200, next.body);
  assert.deepEqual(next.json().coursePage, { page: 2, revision: 2 });
  current = next.json();
  for (const payload of [{ page: 0 }, { page: -1 }, { page: 1.5 }, { page: '3' }, { page: null }, {}, { page: 2, extra: 1 }, { page: 100_001 }]) {
    const response = await patch(payload);
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.equal(response.json().code, 'INVALID_REQUEST');
  }
  const wrongMeeting = await app.inject({ method: 'PATCH', url: '/api/meetings/' + randomUUID() + '/course-page', payload: { page: 3 } });
  assert.equal(wrongMeeting.statusCode, 409);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/meetings/bad id/course-page', payload: { page: 3 } })).statusCode, 400);
  const command = (action: string, requestId: string) => app.inject({ method: 'POST',
    url: '/api/meetings/' + current.id + '/commands', payload: { requestId, expectedRevision: current.revision, action } });
  const started = await command('start', 'start-1');
  assert.equal(started.statusCode, 200, started.body);
  current = started.json();
  const ended = await command('end', 'end-1');
  assert.equal(ended.statusCode, 200, ended.body);
  const afterEnd = await patch({ page: 3 });
  assert.equal(afterEnd.statusCode, 409);
});

test('讲台翻页上报可附带总屏数 count：仅讲台上报写入，控台命令保留既有总页数', async t => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });
  registerMeetingRoutes(app, createMeetingStore(db, () => false), createMeetingArchiveService(createAssetStore(db, undefined)));
  let current = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const url = '/api/meetings/' + current.id + '/course-page';
  const patch = (payload: unknown) => app.inject({ method: 'PATCH', url, payload: payload as object });

  const first = await patch({ page: 2, count: 9 });
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(first.json().coursePage, { page: 2, revision: 1, count: 9 });
  // 只报页码：保留已上报的总屏数，不递增 revision。
  const pageOnly = await patch({ page: 3 });
  assert.equal(pageOnly.statusCode, 200, pageOnly.body);
  assert.deepEqual(pageOnly.json().coursePage, { page: 3, revision: 2, count: 9 });
  // 窗口尺寸变化导致总屏数变化：即使页码不变也递增 revision（讲台/控台据此重排）。
  const resized = await patch({ page: 3, count: 11 });
  assert.equal(resized.statusCode, 200, resized.body);
  assert.deepEqual(resized.json().coursePage, { page: 3, revision: 3, count: 11 });
  for (const payload of [{ page: 2, count: 0 }, { page: 2, count: -1 }, { page: 2, count: 1.5 },
    { page: 2, count: '9' }, { page: 2, count: null }, { page: 2, count: 100_001 }]) {
    const response = await patch(payload);
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
  }
  // 控台发 course-page 命令只带 page：保留讲台上报的 count。
  current = resized.json();
  const command = await app.inject({ method: 'POST', url: '/api/meetings/' + current.id + '/commands',
    payload: { requestId: 'page-1', expectedRevision: current.revision, action: 'course-page', page: 5 } });
  assert.equal(command.statusCode, 200, command.body);
  assert.deepEqual(command.json().coursePage, { page: 5, revision: 4, count: 11 });
});

test('共享游标 step/steps/landing：同页步进递增 revision、换页清步数、落点指令由讲台回报清除', async t => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });
  registerMeetingRoutes(app, createMeetingStore(db, () => false), createMeetingArchiveService(createAssetStore(db, undefined)));
  let current = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const url = '/api/meetings/' + current.id + '/course-page';
  const patch = (payload: unknown) => app.inject({ method: 'PATCH', url, payload: payload as object });

  const first = await patch({ page: 2, step: 2, steps: 4 });
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(first.json().coursePage, { page: 2, revision: 1, step: 2, steps: 4 });
  const echo = await patch({ page: 2, step: 2, steps: 4 });
  assert.deepEqual(echo.json().coursePage, { page: 2, revision: 1, step: 2, steps: 4 }, '同步游标回显不递增 revision');
  const moreSteps = await patch({ page: 2, steps: 5 });
  assert.equal(moreSteps.statusCode, 200, moreSteps.body);
  assert.deepEqual(moreSteps.json().coursePage, { page: 2, revision: 2, step: 2, steps: 5 }, '同页只给 steps 时保留 step');
  const nextPage = await patch({ page: 3 });
  assert.deepEqual(nextPage.json().coursePage, { page: 3, revision: 3 }, '换页清空上页步数');
  for (const payload of [{ page: 2, step: -1 }, { page: 2, step: 1.5 }, { page: 2, step: '1' }, { page: 2, step: null },
    { page: 2, steps: -1 }, { page: 2, steps: '3' }, { page: 2, step: 4, steps: 2 }, { page: 2, landing: 'start' },
    { page: 2, landing: 'terminal', step: null }, { page: 2, step: 1, extra: 1 }]) {
    const response = await patch(payload);
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
  }

  current = nextPage.json();
  const send = (payload: Record<string, unknown>, requestId: string) => app.inject({ method: 'POST',
    url: '/api/meetings/' + current.id + '/commands',
    payload: { requestId, expectedRevision: current.revision, action: 'course-page', ...payload } });
  const stepCommand = await send({ page: 3, step: 1, steps: 2 }, 'step-1');
  assert.equal(stepCommand.statusCode, 200, stepCommand.body);
  assert.deepEqual(stepCommand.json().coursePage, { page: 3, revision: 4, step: 1, steps: 2 });
  current = stepCommand.json();
  const landingCommand = await send({ page: 5, landing: 'terminal' }, 'landing-1');
  assert.equal(landingCommand.statusCode, 200, landingCommand.body);
  assert.deepEqual(landingCommand.json().coursePage, { page: 5, revision: 5, landing: 'terminal' });
  // 讲台落终态后回报具体步数：清掉 landing。
  const settled = await patch({ page: 5, step: 3, steps: 3 });
  assert.equal(settled.statusCode, 200, settled.body);
  assert.deepEqual(settled.json().coursePage, { page: 5, revision: 6, step: 3, steps: 3 });
});

test('讲台翻页绑定课件和页码版本，回显不占会议版本，切回同一课件也拒收旧翻页', async t => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  t.after(async () => { await app.close(); db.close(); });
  registerMeetingRoutes(app, createMeetingStore(db, () => true), createMeetingArchiveService(createAssetStore(db, undefined)));
  const get = async () => (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const a = randomUUID(), b = randomUUID();
  const select = async (activeCourseId: string) => {
    const current = await get();
    const layout = { ...current.layouts.display, courseQueue: [a, b], activeCourseId };
    const result = await app.inject({ method: 'POST', url: '/api/meetings/' + current.id + '/commands',
      payload: { requestId: randomUUID(), expectedRevision: current.revision, action: 'replace-layout', surface: 'display', layout } });
    assert.equal(result.statusCode, 200, result.body);
    return result.json<MeetingSnapshot>();
  };
  const first = await select(a);
  const patch = (payload: object) => app.inject({ method: 'PATCH', url: '/api/meetings/' + first.id + '/course-page', payload });
  const initial = { assetId: a, expectedPageRevision: first.coursePage.revision, page: 1 };
  const echo = await patch(initial);
  assert.equal(echo.statusCode, 200, echo.body);
  assert.equal(echo.json().revision, first.revision);
  assert.equal((await patch({ ...initial, expectedPageRevision: -1 })).statusCode, 400);
  assert.equal((await patch({ ...initial, page: 2 })).statusCode, 200);
  assert.equal((await patch(initial)).statusCode, 409);
  const second = await select(b);
  assert.equal((await patch({ ...initial, expectedPageRevision: second.coursePage.revision, page: 3 })).statusCode, 409);
  assert.equal((await patch({ page: 3 })).statusCode, 409);
  const again = await select(a);
  assert.equal((await patch({ ...initial, page: 3 })).statusCode, 409);
  assert.deepEqual((await get()).coursePage, again.coursePage);
  assert.equal(again.coursePage.page, 1);
});

test('讲台播控上报接口：仅接受 { assetId, playing, positionMs }，按当前课件校验', async t => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });
  registerMeetingRoutes(app, createMeetingStore(db, () => true), createMeetingArchiveService(createAssetStore(db, undefined)));
  let current = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const courseId = randomUUID();
  const layout = structuredClone(current.layouts.display);
  layout.courseQueue = [courseId];
  layout.activeCourseId = courseId;
  const switched = await app.inject({ method: 'POST', url: '/api/meetings/' + current.id + '/commands',
    payload: { requestId: randomUUID(), expectedRevision: current.revision, action: 'replace-layout', surface: 'display', layout } });
  assert.equal(switched.statusCode, 200, switched.body);
  current = switched.json();
  const url = '/api/meetings/' + current.id + '/course-playback';
  const patch = (payload: unknown) => app.inject({ method: 'PATCH', url, payload: payload as object });

  const started = await patch({ assetId: courseId, playing: true, positionMs: 1500 });
  assert.equal(started.statusCode, 200, started.body);
  assert.equal(started.json().coursePlayback.playing, true);
  assert.equal(started.json().coursePlayback.positionMs, 1500);
  assert.equal(started.json().coursePlayback.assetId, courseId);
  const paused = await patch({ assetId: courseId, playing: false, positionMs: 1500 });
  assert.equal(paused.statusCode, 200, paused.body);
  assert.equal(paused.json().coursePlayback.playing, false);
  const wrongCourse = await patch({ assetId: randomUUID(), playing: true, positionMs: 0 });
  assert.equal(wrongCourse.statusCode, 409);
  assert.equal(wrongCourse.json().code, 'COURSE_CHANGED');
  for (const payload of [
    { assetId: courseId, playing: true }, { assetId: courseId, playing: 'yes', positionMs: 0 },
    { assetId: courseId, playing: true, positionMs: -1 }, { assetId: courseId, playing: true, positionMs: '0' },
    { assetId: courseId, playing: true, positionMs: 0, extra: 1 }, { playing: true, positionMs: 0 },
    { assetId: 'bad id', playing: true, positionMs: 0 },
    { assetId: courseId, playing: true, positionMs: 24 * 3600_000 + 1 }, {},
  ]) {
    const response = await patch(payload);
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.equal(response.json().code, 'INVALID_REQUEST');
  }
  const wrongMeeting = await app.inject({ method: 'PATCH', url: '/api/meetings/' + randomUUID() + '/course-playback',
    payload: { assetId: courseId, playing: true, positionMs: 0 } });
  assert.equal(wrongMeeting.statusCode, 409);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/meetings/bad id/course-playback',
    payload: { assetId: courseId, playing: true, positionMs: 0 } })).statusCode, 400);

  // 课间（paused）拒绝播放指令，避免把 playing 写回 true 导致继续上课自动播放；过期暂停指令不改写冻结状态。
  let currentRevision = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>().revision;
  for (const action of ['start', 'pause'] as const) {
    const step = await app.inject({ method: 'POST', url: '/api/meetings/' + current.id + '/commands',
      payload: { requestId: randomUUID(), expectedRevision: currentRevision, action } });
    assert.equal(step.statusCode, 200, step.body);
    currentRevision = step.json().revision;
  }
  const duringBreak = await patch({ assetId: courseId, playing: true, positionMs: 1500 });
  assert.equal(duringBreak.statusCode, 409);
  assert.equal(duringBreak.json().code, 'INVALID_TRANSITION');
  const stalePause = await patch({ assetId: courseId, playing: false, positionMs: 1500 });
  assert.equal(stalePause.statusCode, 200, stalePause.body);
  assert.equal(stalePause.json().coursePlayback.playing, false);
});
