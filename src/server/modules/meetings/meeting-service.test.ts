import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { dynamicTextIds, isCanvasLayout, resizeCanvas } from '../../../contracts/layout.ts';
import { type MeetingCommand, type MeetingSnapshot } from '../../../contracts/meeting.ts';
import { createMeetingStore } from './meeting-service.ts';

type Store = ReturnType<typeof createMeetingStore>;
type CommandInput<T = MeetingCommand> = T extends MeetingCommand ? Omit<T, 'requestId' | 'expectedRevision'> : never;

function open(t: TestContext, assetExists: Parameters<typeof createMeetingStore>[1] = () => false) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let time = 1_000;
  return { db, store: createMeetingStore(db, assetExists, () => time), advance: (ms: number) => { time += ms; } };
}

function apply(store: Store, meeting: MeetingSnapshot, input: CommandInput, requestId = randomUUID()) {
  return store.applyCommand(meeting.id, { ...input, expectedRevision: meeting.revision, requestId });
}

test('old meetings and saved command responses drop the retired phone questions layer without moving existing layers', (t) => {
  const { db, store } = open(t);
  const draft = store.getCurrent();
  const requestId = randomUUID();
  const metadata = { action: 'update-metadata', topic: '旧会议', speaker: '' } as const;
  const updated = apply(store, draft, metadata, requestId);
  const legacyLayouts = {
    display: resizeCanvas(updated.layouts.display, 720, 480, 'custom'),
    mobile: updated.layouts.mobile,
  };
  // 模拟旧数据：节点仍带已下线的 phone-questions，当前契约校验会判为非法。
  const retiredNode = { id: 'phone-questions', enabled: false,
    rect: { x: 0, y: 0, width: 100, height: 100 }, text: '',
    style: { family: 'system', size: 28, color: '#242923', bold: false, shadow: false, underline: false, spacing: 0 },
    options: {} };
  for (const layout of Object.values(legacyLayouts)) {
    if (!layout.nodes.some(node => String(node.id) === 'phone-questions')) layout.nodes.push(retiredNode as never);
  }
  assert.equal(isCanvasLayout(legacyLayouts.display, 'display'), false);
  const legacyState = JSON.stringify({ ...updated, layouts: legacyLayouts });
  db.prepare('UPDATE meetings SET state = ? WHERE id = ?').run(legacyState, updated.id);
  db.prepare('UPDATE meeting_command_requests SET result = ? WHERE request_id = ?').run(legacyState, requestId);

  const loaded = store.getCurrent();
  const replayed = apply(store, draft, metadata, requestId);
  for (const surface of ['display', 'mobile'] as const) {
    const layout = loaded.layouts[surface];
    assert.equal(isCanvasLayout(layout, surface), true);
    assert.equal(layout.nodes.some(node => String(node.id) === 'phone-questions'), false);
    assert.deepEqual(replayed.layouts[surface], layout);
  }
});

test('repeating end or exit reuses the result and leaves one archive and one new draft', (t) => {
  const { store } = open(t);
  const original = store.getCurrent();
  const metadata = apply(store, original, { action: 'update-metadata', topic: '例会', speaker: '讲师' });
  const running = apply(store, metadata, { action: 'start' });
  const endId = randomUUID();
  const ended = apply(store, running, { action: 'end' }, endId);
  const repeatedEnd = apply(store, running, { action: 'end' }, endId);
  assert.equal(ended.revision, running.revision + 1);
  assert.equal(repeatedEnd.revision, ended.revision);
  assert.equal(repeatedEnd.endedAt, ended.endedAt);
  assert.equal(repeatedEnd.archiveStatus, 'partial');

  const exitId = randomUUID();
  const next = apply(store, ended, { action: 'exit' }, exitId);
  const repeatedExit = apply(store, ended, { action: 'exit' }, exitId);
  assert.equal(repeatedExit.id, next.id);
  assert.equal(store.getCurrent().id, next.id);
  assert.notEqual(next.id, original.id);
  assert.equal(next.phase, 'draft');
  assert.equal(next.topic, '');
  assert.equal(next.speaker, '');
  assert.equal(next.archiveStatus, 'none');
  assert.deepEqual(next.countdown, {
    durationMs: 900_000, remainingMs: 900_000, deadlineAt: null, resumeOnContinue: false, overtimeSince: null,
    breakDurationMs: 600_000, breakRemainingMs: 600_000, breakDeadlineAt: null,
  });
  assert.deepEqual(store.listMeetings().map(({ id, topic }) => ({ id, topic })), [{ id: original.id, topic: '例会' }]);
});

test('the archive is readable after end and deletable only after exit', (t) => {
  const { store } = open(t);
  const draft = store.getCurrent();
  assert.throws(() => store.readArchive(draft.id), { code: 'INVALID_TRANSITION', statusCode: 409 });
  const running = apply(store, draft, { action: 'start' });
  assert.throws(() => store.deleteArchive(running.id), { code: 'INVALID_TRANSITION', statusCode: 409 });

  const ended = apply(store, running, { action: 'end' });
  const [listed] = store.listMeetings();
  const { canDelete: listedCanDelete, ...listedSummary } = listed;
  assert.equal(listedCanDelete, false, '列表卡片直接带上当前课程不可删除标记');
  assert.deepEqual(store.readArchive(ended.id), {
    meeting: listedSummary, canDelete: false, layouts: ended.layouts,
  });
  assert.throws(() => store.deleteArchive(ended.id), { code: 'CURRENT_MEETING', statusCode: 409 });
  assert.deepEqual(store.getCurrent(), ended);

  const next = apply(store, ended, { action: 'exit' });
  assert.equal(store.readArchive(ended.id).canDelete, true);
  assert.equal(store.listMeetings()[0].canDelete, true, '归档后列表卡片可删除');
  store.deleteArchive(ended.id);
  assert.throws(() => store.readArchive(ended.id), { code: 'NOT_FOUND', statusCode: 404 });
  assert.throws(() => store.deleteArchive(ended.id), { code: 'NOT_FOUND', statusCode: 404 });
  assert.deepEqual(store.listMeetings(), []);
  assert.deepEqual(store.getCurrent(), next);
});

test('LAN caption visibility follows the current mobile layout independently of the display', (t) => {
  const { store } = open(t);
  const initial = store.getCurrent();
  const withCaptions = (layout: MeetingSnapshot['layouts']['mobile']) => ({
    ...layout, nodes: layout.nodes.map(node => node.id === 'captions' ? { ...node, enabled: true } : node),
  });
  assert.equal(store.participantView(initial.id).captionsEnabled, false);
  const display = apply(store, initial, { action: 'replace-layout', surface: 'display', layout: withCaptions(initial.layouts.display) });
  assert.equal(store.participantView(display.id).captionsEnabled, false);
  const mobile = apply(store, display, { action: 'replace-layout', surface: 'mobile', layout: withCaptions(initial.layouts.mobile) });
  assert.equal(store.participantView(mobile.id).captionsEnabled, true);
  const removed = apply(store, mobile, { action: 'replace-layout', surface: 'mobile', layout: initial.layouts.mobile });
  assert.equal(store.participantView(removed.id).captionsEnabled, false);
});

test('phone minutes and transcript menus use separate switches on the current mobile sidebar', (t) => {
  const { store } = open(t);
  const draft = store.getCurrent();
  const original = draft.layouts.mobile;
  assert.equal(store.participantView(draft.id).minutesSidebar, null);
  assert.equal(store.participantView(draft.id).transcriptSidebar, null);
  const withSidebar: typeof original = {
    ...original,
    nodes: original.nodes.map(node => node.id === 'mobile-sidebar'
      ? { ...node, enabled: true, options: { ...node.options, sidebarStyle: 'cards', menu: ['minutes', 'transcript', 'questions'] } } : node),
  };
  const visible = apply(store, draft, { action: 'replace-layout', surface: 'mobile', layout: withSidebar });
  assert.equal(store.participantView(visible.id).minutesSidebar, 'cards');
  assert.equal(store.participantView(visible.id).transcriptSidebar, 'cards');
  const withoutMinutes: typeof original = {
    ...withSidebar,
    nodes: withSidebar.nodes.map(node => node.id === 'mobile-sidebar'
      ? { ...node, options: { ...node.options, menu: ['transcript', 'questions'] } } : node),
  };
  const removed = apply(store, visible, { action: 'replace-layout', surface: 'mobile', layout: withoutMinutes });
  assert.equal(store.participantView(removed.id).minutesSidebar, null);
  assert.equal(store.participantView(removed.id).transcriptSidebar, 'cards');
  assert.equal(store.participantView(removed.id).frequentSidebar, 'cards');
  const withoutTranscript: typeof original = {
    ...withSidebar,
    nodes: withSidebar.nodes.map(node => node.id === 'mobile-sidebar'
      ? { ...node, options: { ...node.options, menu: ['minutes'] } } : node),
  };
  const minutesOnly = apply(store, removed, { action: 'replace-layout', surface: 'mobile', layout: withoutTranscript });
  assert.equal(store.participantView(minutesOnly.id).minutesSidebar, 'cards');
  assert.equal(store.participantView(minutesOnly.id).transcriptSidebar, null);
});

test('archive deletion preserves other meetings and layout references and clears stale command results', (t) => {
  const { store } = open(t, (id, purpose) => id === `${purpose}-one`);
  const draft = store.getCurrent();
  const layout = {
    ...draft.layouts.display,
    background: { ...draft.layouts.display.background, assetId: 'background-one' },
    courseQueue: ['course-one'], activeCourseId: 'course-one',
  };
  const first = apply(store, draft, { action: 'replace-layout', surface: 'display', layout });
  const firstStart = apply(store, first, { action: 'start' });
  const firstEndId = randomUUID();
  const firstEnd = apply(store, firstStart, { action: 'end' }, firstEndId);
  const firstExitId = randomUUID();
  const second = apply(store, firstEnd, { action: 'exit' }, firstExitId);
  const secondStartId = randomUUID();
  const secondStart = apply(store, second, { action: 'start' }, secondStartId);
  const secondEnd = apply(store, secondStart, { action: 'end' });
  const current = apply(store, secondEnd, { action: 'exit' });
  assert.equal(apply(store, firstEnd, { action: 'exit' }, firstExitId).id, second.id);

  store.deleteArchive(second.id);

  assert.throws(() => store.getMeeting(second.id), { code: 'NOT_FOUND' });
  assert.throws(() => apply(store, second, { action: 'start' }, secondStartId), { code: 'NOT_FOUND' });
  assert.throws(() => apply(store, firstEnd, { action: 'exit' }, firstExitId), { code: 'REVISION_CONFLICT' });
  assert.deepEqual(apply(store, firstStart, { action: 'end' }, firstEndId), firstEnd);
  assert.deepEqual(store.listMeetings().map(({ id }) => id), [first.id]);
  assert.deepEqual(store.readArchive(first.id).layouts.display, layout);
  assert.deepEqual(store.getCurrent(), current);
  assert.deepEqual(current.layouts.display, { ...layout, courseQueue: [], activeCourseId: null });
});

test('exit clears the inherited course queue for the next course while keeping layout, modules and background', (t) => {
  const { store } = open(t, (id, purpose) =>
    (id === 'course-one' && purpose === 'course') || (id === 'background-one' && purpose === 'background'));
  const draft = store.getCurrent();
  const display = structuredClone(draft.layouts.display);
  display.background.assetId = 'background-one';
  display.courseQueue = ['course-one'];
  display.activeCourseId = 'course-one';
  const edited = apply(store, draft, { action: 'replace-layout', surface: 'display', layout: display });
  const started = apply(store, edited, { action: 'start' });
  const next = apply(store, started, { action: 'exit' });

  assert.equal(next.phase, 'draft');
  assert.equal(next.layouts.display.background.assetId, 'background-one');
  assert.deepEqual(next.layouts.display.courseQueue, []);
  assert.equal(next.layouts.display.activeCourseId, null);
  assert.deepEqual(next.layouts.display.nodes.map(node => [node.id, node.enabled]),
    display.nodes.map(node => [node.id, node.enabled]));
  assert.deepEqual(store.readArchive(started.id).layouts.display, display, '归档的上一场仍保留自己的课件');
});

test('legacy exit-created draft with inherited course queue is cleaned on read', (t) => {
  const { db, store } = open(t);
  const draft = store.getCurrent();
  const legacy = structuredClone(draft);
  legacy.layouts.display.courseQueue = ['old-ppt', 'old-doc'];
  legacy.layouts.display.activeCourseId = 'old-ppt';
  legacy.layouts.mobile.courseQueue = ['old-ppt'];
  legacy.layouts.mobile.activeCourseId = 'old-ppt';
  db.prepare('UPDATE meetings SET state = ? WHERE id = ?').run(JSON.stringify(legacy), draft.id);

  const loaded = store.getCurrent();
  assert.equal(loaded.revision, 1);
  assert.deepEqual(loaded.layouts.display.courseQueue, []);
  assert.equal(loaded.layouts.display.activeCourseId, null);
  assert.deepEqual(loaded.layouts.mobile.courseQueue, []);
  assert.equal(loaded.layouts.mobile.activeCourseId, null);
  assert.deepEqual(loaded.layouts.display.nodes, draft.layouts.display.nodes, '排版与模块保留');
});

test('exit during a meeting ends the old scene once and retains only reusable layout', (t) => {
  const { store } = open(t);
  const started = apply(store, store.getCurrent(), { action: 'start' });
  const source = dynamicTextIds[0];
  store.writeDynamicContent(started.id, source, { text: '现场内容', revision: 1 });
  const edited = apply(store, started, { action: 'set-display-override', surface: 'display', module: source, text: '展示稿' });
  const next = apply(store, edited, { action: 'exit' });

  assert.deepEqual(next.layouts, edited.layouts);
  assert.deepEqual(next.dynamicContent, {});
  assert.deepEqual(next.displayOverrides, { display: {}, mobile: {} });
  const previous = store.getMeeting(started.id);
  assert.equal(previous.phase, 'ended');
  assert.deepEqual(previous.dynamicContent[source], { text: '现场内容', revision: 1 });
  assert.equal(previous.displayOverrides.display[source]?.text, '展示稿');
});

test('stale commands and reuse of a request ID with different content are rejected', (t) => {
  const { store } = open(t);
  const draft = store.getCurrent();
  const id = randomUUID();
  const metadata = apply(store, draft, { action: 'update-metadata', topic: '上半场', speaker: '' }, id);
  assert.throws(() => apply(store, draft, { action: 'start' }), { code: 'REVISION_CONFLICT' });
  assert.throws(() => apply(store, draft, { action: 'update-metadata', topic: '下半场', speaker: '' }, id), { code: 'REQUEST_ID_REUSED' });
  assert.throws(() => apply(store, metadata, { action: 'resume' }), { code: 'INVALID_TRANSITION' });
  assert.equal(store.getCurrent().topic, '上半场');
});

test('starting a configured meeting auto-starts the countdown without a separate command', (t) => {
  const { store, advance } = open(t);
  const configured = apply(store, store.getCurrent(), { action: 'countdown', operation: 'configure', durationMs: 600_000 });
  assert.equal(configured.countdown.deadlineAt, null);
  const running = apply(store, configured, { action: 'start' });
  assert.equal(running.phase, 'running');
  assert.equal(running.countdown.deadlineAt, 601_000);
  assert.equal(running.countdown.remainingMs, 600_000);
  advance(5_000);
  assert.equal(store.getCurrent().countdown.remainingMs, 595_000);
});

test('countdown cannot start on its own before the meeting begins', (t) => {
  const { store } = open(t);
  const draft = store.getCurrent();
  // 现场踩到过：会议还没开始，倒计时先单独跑起来，时间线与会议对不上。
  assert.throws(() => apply(store, draft, { action: 'countdown', operation: 'start' }),
    { code: 'INVALID_TRANSITION' });
  const configured = apply(store, draft, { action: 'countdown', operation: 'configure', durationMs: 600_000 });
  assert.equal(configured.countdown.deadlineAt, null);
  assert.equal(configured.countdown.remainingMs, 600_000);
});

test('starting a meeting always aligns the countdown to the meeting start', (t) => {
  const { store, advance } = open(t);
  const draft = store.getCurrent();
  // 配置已完成、但会议迟迟没开始：倒计时既不能跑，也不能在开始会议时缩水。
  apply(store, draft, { action: 'countdown', operation: 'configure', durationMs: 900_000 });
  advance(120_000);
  const current = store.getCurrent();
  const running = apply(store, current, { action: 'start' });
  assert.equal(running.countdown.deadlineAt, 1_000 + 120_000 + 900_000);
  assert.equal(running.countdown.remainingMs, 900_000);
});

test('resetting a running countdown restarts it from the full duration', (t) => {
  const { store, advance } = open(t);
  const running = apply(store, store.getCurrent(), { action: 'start' });
  const configured = apply(store, running, { action: 'countdown', operation: 'configure', durationMs: 60_000 });
  advance(20_000);
  const reset = apply(store, configured, { action: 'countdown', operation: 'reset' });
  assert.equal(reset.countdown.remainingMs, 60_000);
  // 会议仍在进行：重新计时必须继续走，而不是把倒计时停掉。
  assert.equal(reset.countdown.deadlineAt, 1_000 + 20_000 + 60_000);
  advance(10_000);
  assert.equal(store.getCurrent().countdown.remainingMs, 50_000);
});

test('the server freezes and resumes an active countdown on meeting pause', (t) => {
  const { store, advance } = open(t);
  const running = apply(store, store.getCurrent(), { action: 'start' });
  // 进行中改时长立即按新时长重新计时，无需再单独启动。
  const ticking = apply(store, running, { action: 'countdown', operation: 'configure', durationMs: 60_000 });
  assert.equal(ticking.countdown.deadlineAt, 61_000);
  assert.equal(ticking.countdown.remainingMs, 60_000);
  advance(3_000);
  const paused = apply(store, ticking, { action: 'pause' });
  assert.equal(paused.countdown.deadlineAt, null);
  assert.equal(paused.countdown.remainingMs, 57_000);
  assert.equal(paused.countdown.resumeOnContinue, true);
  advance(7_000);
  assert.equal(store.getCurrent().countdown.remainingMs, 57_000);
  const resumed = apply(store, paused, { action: 'resume' });
  assert.equal(resumed.id, running.id);
  assert.equal(resumed.countdown.deadlineAt, 68_000);
  advance(57_000);
  assert.equal(store.getCurrent().countdown.remainingMs, 0);
  assert.equal(store.getCurrent().countdown.deadlineAt, null);
});

test('countdown records a single overtime anchor once it reaches zero', (t) => {
  const { store, advance } = open(t);
  const running = apply(store, store.getCurrent(), { action: 'start' });
  const ticking = apply(store, running, { action: 'countdown', operation: 'configure', durationMs: 10_000 });
  assert.equal(ticking.countdown.overtimeSince, null);
  assert.equal(ticking.countdown.deadlineAt, 11_000);
  advance(12_000);
  const ended = store.getCurrent();
  assert.equal(ended.countdown.remainingMs, 0);
  assert.equal(ended.countdown.deadlineAt, null);
  assert.equal(ended.countdown.overtimeSince, 11_000);
  advance(30_000);
  assert.equal(store.getCurrent().countdown.overtimeSince, 11_000);
  const reset = apply(store, ended, { action: 'countdown', operation: 'reset' });
  assert.equal(reset.countdown.overtimeSince, null);
});

test('manual text stays visible while newer source content persists independently', (t) => {
  const { store } = open(t);
  const draft = store.getCurrent();
  const source = dynamicTextIds[0];
  store.writeDynamicContent(draft.id, source, { text: '实时一', revision: 1 });
  const edited = apply(store, draft, { action: 'set-display-override', surface: 'display', module: source, text: '人工稿' });
  store.writeDynamicContent(draft.id, source, { text: '实时二', revision: 2 });
  store.writeDynamicContent(draft.id, source, { text: '迟到的旧消息', revision: 1 });
  const afterSource = store.getCurrent();
  assert.deepEqual(afterSource.displayOverrides.display[source], { text: '人工稿', sourceVersion: 1 });
  assert.deepEqual(afterSource.dynamicContent[source], { text: '实时二', revision: 2 });
  assert.equal(afterSource.displayOverrides.mobile[source], undefined);
  const restored = apply(store, edited, { action: 'set-display-override', surface: 'display', module: source, text: null });
  assert.equal(restored.displayOverrides.display[source], undefined);
  assert.deepEqual(restored.dynamicContent[source], { text: '实时二', revision: 2 });
});

test('layouts with asset references persist across restart and carry into the next course without saving content', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'mylubaobao-meeting-'));
  const path = join(directory, 'meetings.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const imageId = randomUUID();
  const available = (id: string, purpose: 'background' | 'course') => id === imageId && purpose === 'background';
  const firstDb = new DatabaseSync(path);
  let meetingId: string;
  const source = dynamicTextIds[0];
  try {
    const first = createMeetingStore(firstDb, available);
    const initial = first.getCurrent();
    meetingId = initial.id;
    const display = structuredClone(initial.layouts.display);
    const mobile = structuredClone(initial.layouts.mobile);
    display.background.assetId = imageId;
    const withImage = apply(first, initial, { action: 'replace-layout', surface: 'display', layout: display });
    mobile.background.color = '#123456';
    apply(first, withImage, { action: 'replace-layout', surface: 'mobile', layout: mobile });
    first.writeDynamicContent(initial.id, source, { text: '首场资料', revision: 1 });
    apply(first, first.getCurrent(), { action: 'set-display-override', surface: 'display', module: source, text: '手工显示' });
  } finally {
    firstDb.close();
  }

  const secondDb = new DatabaseSync(path);
  try {
    const second = createMeetingStore(secondDb, available);
    const loaded = second.getCurrent();
    assert.equal(loaded.id, meetingId);
    assert.equal(loaded.layouts.display.background.assetId, imageId);
    assert.equal(loaded.layouts.mobile.background.color, '#123456');

    const next = apply(second, loaded, { action: 'exit' });
    assert.equal(next.layouts.display.background.assetId, imageId);
    assert.equal(next.layouts.mobile.background.color, '#123456');
    assert.deepEqual(next.displayOverrides, { display: {}, mobile: {} });
    assert.deepEqual(next.dynamicContent, {});
  } finally {
    secondDb.close();
  }
});

test('a missing file leaves the previous layout and revision intact', (t) => {
  const { store } = open(t);
  const draft = store.getCurrent();
  const layout = structuredClone(draft.layouts.display);
  layout.background.assetId = randomUUID();
  assert.throws(() => apply(store, draft, { action: 'replace-layout', surface: 'display', layout }), { code: 'MISSING_ASSET' });
  const current = store.getCurrent();
  assert.equal(current.revision, draft.revision);
  assert.deepEqual(current.layouts, draft.layouts);
});

test('missing references can be removed one at a time while newly added unknown references are rejected', (t) => {
  const available = new Set(['background-one', 'course-one', 'course-two']);
  const { store } = open(t, id => available.has(id));
  const draft = store.getCurrent();
  const display = structuredClone(draft.layouts.display);
  display.background.assetId = 'background-one';
  display.courseQueue = ['course-one', 'course-two'];
  display.activeCourseId = 'course-one';
  const edited = apply(store, draft, { action: 'replace-layout', surface: 'display', layout: display });
  available.clear();

  const withoutBackground = { ...display, background: { ...display.background, assetId: null } };
  const first = apply(store, edited, { action: 'replace-layout', surface: 'display', layout: withoutBackground });
  const oneCourse = { ...withoutBackground, courseQueue: ['course-two'], activeCourseId: 'course-two' };
  const second = apply(store, first, { action: 'replace-layout', surface: 'display', layout: oneCourse });
  assert.deepEqual(second.layouts.display.courseQueue, ['course-two']);
  assert.throws(() => apply(store, second, {
    action: 'replace-layout', surface: 'display', layout: { ...oneCourse, courseQueue: ['course-two', 'unknown'] },
  }), { code: 'MISSING_ASSET' });
  assert.equal(store.getCurrent().revision, second.revision);
});

test('控台画面预设与课件页码：切换生效、退场复位，换课件回到第 1 页', (t) => {
  const courseId = randomUUID();
  const { store } = open(t, (id, purpose) => id === courseId && purpose === 'course');
  const draft = store.getCurrent();
  assert.equal(draft.stageScene, 'layout');
  assert.deepEqual(draft.coursePage, { page: 1, revision: 0 });
  const running = apply(store, draft, { action: 'start' });
  const courseScene = apply(store, running, { action: 'set-stage-scene', scene: 'course' });
  assert.equal(courseScene.stageScene, 'course');
  const interactive = apply(store, courseScene, { action: 'set-stage-scene', scene: 'interaction' });
  assert.equal(interactive.stageScene, 'interaction');
  const summary = apply(store, interactive, { action: 'set-stage-scene', scene: 'summary' });
  assert.equal(summary.stageScene, 'summary');
  const paged = apply(store, summary, { action: 'course-page', page: 3 });
  assert.deepEqual(paged.coursePage, { page: 3, revision: 1 });
  const same = apply(store, paged, { action: 'course-page', page: 3 });
  assert.deepEqual(same.coursePage, { page: 3, revision: 1 }, '同页不递增版本');
  const next = apply(store, same, { action: 'course-page', page: 4 });
  assert.deepEqual(next.coursePage, { page: 4, revision: 2 });

  // 切换课件（activeCourseId 变化）把页码复位到第 1 页并递增页码版本。
  const layout = structuredClone(next.layouts.display);
  layout.courseQueue = [courseId];
  layout.activeCourseId = courseId;
  const switched = apply(store, next, { action: 'replace-layout', surface: 'display', layout });
  assert.deepEqual(switched.coursePage, { page: 1, revision: 3 });
  // 仅改其它模块不重置页码。
  const page2 = apply(store, switched, { action: 'course-page', page: 2 });
  const sameCourse = structuredClone(page2.layouts.display);
  sameCourse.nodes.find(node => node.id === 'questions')!.enabled = true;
  const toggled = apply(store, page2, { action: 'replace-layout', surface: 'display', layout: sameCourse });
  assert.deepEqual(toggled.coursePage, { page: 2, revision: 4 });

  // 结束统一停在纪要分栏（无论结束前在哪一档）；结束态仍可切换画面档位；退出进入全新会议时复位。
  const work = apply(store, toggled, { action: 'set-stage-scene', scene: 'work' });
  assert.equal(work.stageScene, 'work');
  const ended = apply(store, work, { action: 'end' });
  assert.equal(ended.stageScene, 'summary');
  const endedWork = apply(store, ended, { action: 'set-stage-scene', scene: 'work' });
  assert.equal(endedWork.stageScene, 'work');
  const exited = apply(store, endedWork, { action: 'exit' });
  assert.equal(exited.stageScene, 'layout');
  assert.deepEqual(exited.coursePage, { page: 1, revision: 0 });
});

test('H5 滚动分屏总页数：随页码上报写入，控台翻页保留，切课件复位，旧快照非法值清理', (t) => {
  const courseId = randomUUID();
  const { db, store } = open(t, id => id === courseId);
  const draft = store.getCurrent();
  assert.deepEqual(draft.coursePage, { page: 1, revision: 0 });
  const paged = apply(store, draft, { action: 'course-page', page: 2, count: 9 });
  assert.deepEqual(paged.coursePage, { page: 2, revision: 1, count: 9 });
  // 只改页码：沿用已上报的总屏数，不算变化。
  const moved = apply(store, paged, { action: 'course-page', page: 3 });
  assert.deepEqual(moved.coursePage, { page: 3, revision: 2, count: 9 });
  // 仅总屏数变化（讲台窗口尺寸变化）：也要递增 revision，让讲台/控台重新对齐。
  const resized = apply(store, moved, { action: 'course-page', page: 3, count: 11 });
  assert.deepEqual(resized.coursePage, { page: 3, revision: 3, count: 11 });
  const same = apply(store, resized, { action: 'course-page', page: 3, count: 11 });
  assert.deepEqual(same.coursePage, { page: 3, revision: 3, count: 11 }, '页码与总屏数都相同不递增版本');
  // 切换课件（activeCourseId 变化）页码复位并清掉旧的总屏数。
  const layout = structuredClone(same.layouts.display);
  layout.courseQueue = [courseId];
  layout.activeCourseId = courseId;
  const switched = apply(store, same, { action: 'replace-layout', surface: 'display', layout });
  assert.deepEqual(switched.coursePage, { page: 1, revision: 4 });
  // 旧快照 / 脏数据里的非法 count 读取时剔除，其余字段保留。
  const dirty = JSON.stringify({ ...draft, coursePage: { page: 2, revision: 5, count: 0 } });
  db.prepare('UPDATE meetings SET state = ? WHERE id = ?').run(dirty, draft.id);
  assert.deepEqual(store.getCurrent().coursePage, { page: 2, revision: 5 });
});

test('课件共享播放：播放/暂停/定位按快照广播，课间冻结续播，切课件与结束复位', (t) => {
  const courseId = randomUUID();
  const otherId = randomUUID();
  const { store, advance } = open(t, id => id === courseId || id === otherId);
  let state = store.getCurrent();
  assert.deepEqual(state.coursePlayback,
    { assetId: null, playing: false, positionMs: 0, updatedAt: 0, resumeOnContinue: false, revision: 0 });
  state = apply(store, state, { action: 'start' });
  const layout = structuredClone(state.layouts.display);
  layout.courseQueue = [courseId, otherId];
  layout.activeCourseId = courseId;
  state = apply(store, state, { action: 'replace-layout', surface: 'display', layout });
  assert.equal(state.coursePlayback.assetId, courseId);
  assert.equal(state.coursePlayback.playing, false);
  assert.equal(state.coursePlayback.revision, 1);

  // 非当前课件拒绝写入。
  assert.throws(() => apply(store, state, { action: 'course-playback', assetId: otherId, playing: true, positionMs: 0 }),
    { code: 'COURSE_CHANGED' });

  advance(500);
  const playing = apply(store, state, { action: 'course-playback', assetId: courseId, playing: true, positionMs: 1200 });
  assert.deepEqual(playing.coursePlayback,
    { assetId: courseId, playing: true, positionMs: 1200, updatedAt: 1500, resumeOnContinue: false, revision: 2 });

  // 课间（pause）冻结位置并记住原播放状态，继续上课自动续播。
  advance(2_000);
  const paused = apply(store, playing, { action: 'pause' });
  assert.deepEqual(paused.coursePlayback,
    { assetId: courseId, playing: false, positionMs: 3200, updatedAt: 3500, resumeOnContinue: true, revision: 3 });

  // 课间冻结期间拒绝播放指令（防止把 playing 写回 true，继续上课时自动播放），过期暂停指令不改写冻结状态。
  assert.throws(() => apply(store, paused, { action: 'course-playback', assetId: courseId, playing: true, positionMs: 3200 }),
    { code: 'INVALID_TRANSITION' });
  const stalePause = apply(store, paused, { action: 'course-playback', assetId: courseId, playing: false, positionMs: 999 });
  assert.deepEqual(stalePause.coursePlayback, paused.coursePlayback);
  advance(5_000);
  const resumed = apply(store, store.getCurrent(), { action: 'resume' });
  assert.deepEqual(resumed.coursePlayback,
    { assetId: courseId, playing: true, positionMs: 3200, updatedAt: 8500, resumeOnContinue: false, revision: 4 });

  // 已暂停时下课：不再自动续播。
  const stopped = apply(store, resumed, { action: 'course-playback', assetId: courseId, playing: false, positionMs: 4000 });
  assert.equal(stopped.coursePlayback.resumeOnContinue, false);
  const rested = apply(store, stopped, { action: 'pause' });
  assert.equal(rested.coursePlayback.playing, false);
  assert.equal(rested.coursePlayback.resumeOnContinue, false);
  assert.equal(rested.coursePlayback.positionMs, 4000);
  const back = apply(store, rested, { action: 'resume' });
  assert.equal(back.coursePlayback.playing, false);

  // 切换当前课件：播放状态对齐到新课件并归零。
  const nextLayout = structuredClone(back.layouts.display);
  nextLayout.activeCourseId = otherId;
  const switched = apply(store, back, { action: 'replace-layout', surface: 'display', layout: nextLayout });
  assert.equal(switched.coursePlayback.assetId, otherId);
  assert.equal(switched.coursePlayback.playing, false);
  assert.equal(switched.coursePlayback.positionMs, 0);
  assert.equal(switched.coursePlayback.revision, back.coursePlayback.revision + 1);

  // 播放中结束：冻结在当前位置，不再续播，结束态拒绝播控命令。
  advance(100);
  const playing2 = apply(store, switched, { action: 'course-playback', assetId: otherId, playing: true, positionMs: 500 });
  advance(1_500);
  const ended = apply(store, playing2, { action: 'end' });
  assert.equal(ended.coursePlayback.playing, false);
  assert.equal(ended.coursePlayback.positionMs, 2000);
  assert.equal(ended.coursePlayback.resumeOnContinue, false);
  assert.throws(() => apply(store, ended, { action: 'course-playback', assetId: otherId, playing: true, positionMs: 0 }),
    { code: 'INVALID_TRANSITION' });
});

test('旧快照没有课件播放状态时回填空状态；课间残留的 playing=true 读取时归位为暂停', (t) => {
  const { db, store } = open(t);
  const draft = store.getCurrent();
  const legacy = { ...draft } as Record<string, unknown>;
  delete legacy.coursePlayback;
  delete legacy.serverTime;
  db.prepare('UPDATE meetings SET state = ? WHERE id = ?').run(JSON.stringify(legacy), draft.id);
  assert.deepEqual(store.getCurrent().coursePlayback,
    { assetId: null, playing: false, positionMs: 0, updatedAt: 0, resumeOnContinue: false, revision: 0 });

  const courseId = randomUUID();
  const withCourse = open(t, id => id === courseId);
  let state = withCourse.store.getCurrent();
  state = apply(withCourse.store, state, { action: 'start' });
  const layout = structuredClone(state.layouts.display);
  layout.courseQueue = [courseId];
  layout.activeCourseId = courseId;
  state = apply(withCourse.store, state, { action: 'replace-layout', surface: 'display', layout });
  // 模拟旧版本在课间误写入的 playing=true。
  const polluted = JSON.parse(JSON.stringify(state)) as Record<string, unknown>;
  polluted.phase = 'paused';
  polluted.coursePlayback = { assetId: courseId, playing: true, positionMs: 1200, updatedAt: 1500, resumeOnContinue: false, revision: 3 };
  delete polluted.serverTime;
  withCourse.db.prepare('UPDATE meetings SET state = ? WHERE id = ?').run(JSON.stringify(polluted), state.id);
  const read = withCourse.store.getCurrent();
  assert.deepEqual(read.coursePlayback,
    { assetId: courseId, playing: false, positionMs: 1200, updatedAt: 1500, resumeOnContinue: false, revision: 3 });
  const resumed = apply(withCourse.store, read, { action: 'resume' });
  assert.equal(resumed.coursePlayback.playing, false, '继续上课不自动播放被误写入的播放态');
});

test('作业画面档的上一堂课：取当前课程之前最近一场已归档会议', (t) => {
  const { store, advance } = open(t);
  assert.equal(store.readPreviousArchive(), undefined);
  const first = store.getCurrent();
  let state = apply(store, first, { action: 'start' });
  advance(1_000);
  state = apply(store, state, { action: 'end' });
  assert.equal(store.readPreviousArchive(), undefined, '当前已结束会议不算上一堂课');
  advance(1_000);
  state = apply(store, state, { action: 'exit' });
  assert.equal(store.readPreviousArchive()?.id, first.id);

  const second = store.getCurrent();
  state = apply(store, second, { action: 'start' });
  advance(1_000);
  state = apply(store, state, { action: 'end' });
  assert.equal(store.readPreviousArchive()?.id, first.id, '第二堂结束中上一堂仍是第一堂');
  advance(1_000);
  apply(store, state, { action: 'exit' });
  assert.equal(store.readPreviousArchive()?.id, second.id, '新课程开始后上一堂切到第二堂');
});

test('旧快照缺少导播字段时按完整画布、第 1 页读取', (t) => {
  const { db, store } = open(t);
  const draft = store.getCurrent();
  const legacy = { ...draft } as Record<string, unknown>;
  delete legacy.stageScene;
  delete legacy.coursePage;
  db.prepare('UPDATE meetings SET state = ? WHERE id = ?').run(JSON.stringify(legacy), draft.id);
  const loaded = store.getCurrent();
  assert.equal(loaded.stageScene, 'layout');
  assert.deepEqual(loaded.coursePage, { page: 1, revision: 0 });
});

test('pausing starts a break countdown that stops at zero without resuming class', (t) => {
  const { store, advance } = open(t);
  const configured = apply(store, store.getCurrent(), { action: 'countdown', operation: 'configure', breakDurationMs: 120_000 });
  assert.equal(configured.countdown.breakDurationMs, 120_000);
  assert.equal(configured.countdown.breakRemainingMs, 120_000);
  const running = apply(store, configured, { action: 'start' });
  assert.equal(running.countdown.breakDeadlineAt, null);
  advance(10_000);
  const paused = apply(store, running, { action: 'pause' });
  assert.equal(paused.countdown.breakRemainingMs, 120_000);
  assert.equal(paused.countdown.breakDeadlineAt, 131_000);
  advance(70_000);
  const midway = store.getCurrent();
  assert.equal(midway.countdown.breakRemainingMs, 50_000);
  assert.equal(midway.countdown.breakDeadlineAt, 131_000);
  advance(60_000);
  const breakOver = store.getCurrent();
  assert.equal(breakOver.phase, 'paused');
  assert.equal(breakOver.countdown.breakRemainingMs, 0);
  assert.equal(breakOver.countdown.breakDeadlineAt, null);
  assert.equal(breakOver.countdown.overtimeSince, null);
});

test('课间休息画面档：下课自动切 break，课间可切其它档，继续上课回原档', (t) => {
  const { store } = open(t);
  const draft = store.getCurrent();
  assert.throws(() => apply(store, draft, { action: 'set-stage-scene', scene: 'break' }), { code: 'INVALID_TRANSITION' });
  const running = apply(store, draft, { action: 'start' });
  const course = apply(store, running, { action: 'set-stage-scene', scene: 'course' });
  assert.throws(() => apply(store, course, { action: 'set-stage-scene', scene: 'break' }), { code: 'INVALID_TRANSITION' });
  const paused = apply(store, course, { action: 'pause' });
  assert.equal(paused.phase, 'paused');
  assert.equal(paused.stageScene, 'break');
  // 课间切到互动查看，再点回课间休息。
  const interaction = apply(store, paused, { action: 'set-stage-scene', scene: 'interaction' });
  assert.equal(interaction.stageScene, 'interaction');
  const backBreak = apply(store, interaction, { action: 'set-stage-scene', scene: 'break' });
  assert.equal(backBreak.stageScene, 'break');
  // 仍停在 break 时继续上课 → 回到进课间前的课件档。
  const resumed = apply(store, backBreak, { action: 'resume' });
  assert.equal(resumed.phase, 'running');
  assert.equal(resumed.stageScene, 'course');
  // 课间已切到其它档位并继续上课 → 保持用户选择。
  const paused2 = apply(store, resumed, { action: 'pause' });
  const work = apply(store, paused2, { action: 'set-stage-scene', scene: 'work' });
  const resumed2 = apply(store, work, { action: 'resume' });
  assert.equal(resumed2.stageScene, 'work');
});

test('resuming continues the frozen class countdown and clears the break timer', (t) => {
  const { store, advance } = open(t);
  const running = apply(store, store.getCurrent(), { action: 'start' });
  advance(15_000);
  const paused = apply(store, running, { action: 'pause' });
  assert.equal(paused.countdown.remainingMs, 885_000);
  assert.equal(paused.countdown.resumeOnContinue, true);
  advance(45_000);
  const resumed = apply(store, paused, { action: 'resume' });
  assert.equal(resumed.countdown.deadlineAt, 61_000 + 885_000);
  assert.equal(resumed.countdown.breakDeadlineAt, null);
  assert.equal(resumed.countdown.breakRemainingMs, 0);
  assert.equal(resumed.countdown.resumeOnContinue, false);
  advance(885_000);
  assert.equal(store.getCurrent().countdown.remainingMs, 0);
  assert.equal(store.getCurrent().countdown.overtimeSince, 946_000);
});

test('configuring the break duration restarts the break countdown and reset during break restores its full duration', (t) => {
  const { store, advance } = open(t);
  const running = apply(store, store.getCurrent(), { action: 'start' });
  advance(5_000);
  const paused = apply(store, running, { action: 'pause' });
  advance(60_000);
  const reconfigured = apply(store, paused, { action: 'countdown', operation: 'configure', breakDurationMs: 300_000 });
  assert.equal(reconfigured.phase, 'paused');
  assert.equal(reconfigured.countdown.breakDurationMs, 300_000);
  assert.equal(reconfigured.countdown.breakRemainingMs, 300_000);
  assert.equal(reconfigured.countdown.breakDeadlineAt, 366_000);
  assert.equal(reconfigured.countdown.remainingMs, 895_000);
  advance(120_000);
  const reset = apply(store, reconfigured, { action: 'countdown', operation: 'reset' });
  assert.equal(reset.countdown.breakRemainingMs, 300_000);
  assert.equal(reset.countdown.breakDeadlineAt, 486_000);
  assert.equal(reset.countdown.deadlineAt, null);
  assert.equal(reset.countdown.remainingMs, 895_000);
});

test('configuring break duration while running keeps the class timer and ending clears the break deadline', (t) => {
  const { store, advance } = open(t);
  const running = apply(store, store.getCurrent(), { action: 'start' });
  advance(10_000);
  const configured = apply(store, running, { action: 'countdown', operation: 'configure', breakDurationMs: 240_000 });
  assert.equal(configured.countdown.deadlineAt, 901_000);
  assert.equal(configured.countdown.remainingMs, 890_000);
  assert.equal(configured.countdown.breakDurationMs, 240_000);
  assert.equal(configured.countdown.breakRemainingMs, 240_000);
  advance(5_000);
  const paused = apply(store, configured, { action: 'pause' });
  assert.equal(paused.countdown.breakDeadlineAt, 256_000);
  assert.equal(paused.countdown.breakRemainingMs, 240_000);
  const ended = apply(store, paused, { action: 'end' });
  assert.equal(ended.countdown.breakDeadlineAt, null);
  assert.equal(ended.countdown.deadlineAt, null);
});

test('legacy snapshots without break fields default to a ten minute break and drop retired scheme ids', (t) => {
  const { db, store } = open(t);
  const draft = store.getCurrent();
  const legacy = { ...draft } as Record<string, unknown>;
  const legacyCountdown = { ...draft.countdown } as Record<string, unknown>;
  delete legacyCountdown.breakDurationMs;
  delete legacyCountdown.breakRemainingMs;
  delete legacyCountdown.breakDeadlineAt;
  legacy.countdown = legacyCountdown;
  legacy.schemeId = 'retired-scheme';
  db.prepare('UPDATE meetings SET state = ? WHERE id = ?').run(JSON.stringify(legacy), draft.id);
  const loaded = store.getCurrent() as MeetingSnapshot & { schemeId?: string };
  assert.equal(loaded.schemeId, undefined);
  assert.equal(loaded.countdown.breakDurationMs, 600_000);
  assert.equal(loaded.countdown.breakRemainingMs, 600_000);
  assert.equal(loaded.countdown.breakDeadlineAt, null);
});

test('高频翻页与播控不推进会议主 revision，原子切课件只改当前课件并复位页码/播放', (t) => {
  const courseId = randomUUID();
  const otherId = randomUUID();
  const { store } = open(t, id => id === courseId || id === otherId);
  const state = apply(store, store.getCurrent(), { action: 'start' });
  const baseRevision = state.revision;
  const paged = apply(store, state, { action: 'course-page', page: 4 });
  assert.equal(paged.revision, baseRevision, '翻页不推进主 revision');
  assert.equal(paged.coursePage.page, 4);

  // 原子切课件：只补队列、设为当前并打开课件模块，页码复位、共享播放对齐到新课件。
  const selected = apply(store, paged, { action: 'select-course', assetId: courseId });
  assert.equal(selected.revision, baseRevision + 1);
  assert.equal(selected.layouts.display.activeCourseId, courseId);
  assert.ok(selected.layouts.display.courseQueue.includes(courseId));
  assert.equal(selected.layouts.display.nodes.find(node => node.id === 'course')!.enabled, true);
  assert.deepEqual(selected.coursePage, { page: 1, revision: paged.coursePage.revision + 1 });
  assert.equal(selected.coursePlayback.assetId, courseId);
  assert.equal(selected.coursePlayback.playing, false);

  // 播放上报同样不推进主 revision，且不因翻页产生的旧 revision 被拒。
  const playing = apply(store, selected, { action: 'course-playback', assetId: courseId, playing: true, positionMs: 800 });
  assert.equal(playing.revision, selected.revision);
  assert.equal(playing.coursePlayback.playing, true);
  assert.equal(playing.coursePlayback.revision, selected.coursePlayback.revision + 1);

  // 再用旧版本发真正的写命令才会 409。
  assert.throws(() => apply(store, state, { action: 'select-course', assetId: otherId }), { code: 'REVISION_CONFLICT' });

  const paged2 = apply(store, playing, { action: 'course-page', page: 3 });
  const switched = apply(store, paged2, { action: 'select-course', assetId: otherId });
  assert.equal(switched.layouts.display.activeCourseId, otherId);
  assert.deepEqual(switched.layouts.display.courseQueue, [courseId, otherId]);
  assert.deepEqual(switched.coursePage, { page: 1, revision: paged2.coursePage.revision + 1 });
  assert.equal(switched.coursePlayback.assetId, otherId);
  assert.equal(switched.coursePlayback.playing, false);
  assert.equal(switched.coursePlayback.revision, paged2.coursePlayback.revision + 1);

  // 重复选当前课件不改页码与播放；不存在的课件被拒。
  const again = apply(store, switched, { action: 'select-course', assetId: otherId });
  assert.deepEqual(again.coursePage, switched.coursePage);
  assert.equal(again.coursePlayback.revision, switched.coursePlayback.revision);
  assert.throws(() => apply(store, again, { action: 'select-course', assetId: randomUUID() }), { code: 'MISSING_ASSET' });
});
