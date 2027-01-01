import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type DatabaseSync } from 'node:sqlite';
import { isMeetingLifecycleAction, meetingLifecycleActions } from '../../../contracts/actions.ts';
import { mergeCoursePage } from '../../../contracts/course-page.ts';
import type { ParticipantAppearance, ParticipantSidebarStyle } from '../../../contracts/interaction.ts';
import { defaultLayout, dynamicTextIds, ensureLayoutNodes, upgradeLegacyTypography, type CanvasLayout, type DynamicTextId, type Surface } from '../../../contracts/layout.ts';
import type { MeetingArchiveRecord } from '../../../contracts/meeting-archive.ts';
import {
  breakCountdownLimits, countdownLimits, type CoursePlaybackState, type MeetingArchiveSummary, type MeetingCommand,
  type MeetingSnapshot, type MeetingSummary, type StageScene,
} from '../../../contracts/meeting.ts';

type MeetingState = Omit<MeetingSnapshot, 'serverTime'> & {
  /** 进入课间前所在的画面档位；继续上课时恢复。 */
  sceneBeforeBreak?: StageScene;
};
type Countdown = MeetingState['countdown'];
type SourceContent = NonNullable<MeetingState['dynamicContent'][DynamicTextId]>;
type AssetExists = (id: string, purpose: 'background' | 'course') => boolean;
type PhaseTransition = (id: string, phase: 'running' | 'paused' | 'ended', at: number) => void;

export class MeetingStoreError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function freshCountdown(durationMs: number = countdownLimits.default,
  breakDurationMs: number = breakCountdownLimits.default): Countdown {
  return {
    durationMs, remainingMs: durationMs, deadlineAt: null, resumeOnContinue: false, overtimeSince: null,
    breakDurationMs, breakRemainingMs: breakDurationMs, breakDeadlineAt: null,
  };
}

function freshPlayback(assetId: string | null = null): CoursePlaybackState {
  return { assetId, playing: false, positionMs: 0, updatedAt: 0, resumeOnContinue: false, revision: 0 };
}

/** 播放位置（毫秒）：playing 时按服务端时钟从 updatedAt 推进。 */
function playbackPosition(playback: CoursePlaybackState, time: number) {
  return playback.playing ? playback.positionMs + Math.max(0, time - playback.updatedAt) : playback.positionMs;
}

/** 把播放状态对齐到给定课件：停止并归零，递增 revision 让两端重新对齐。 */
function resetPlayback(playback: CoursePlaybackState, assetId: string | null, time: number): CoursePlaybackState {
  return { assetId, playing: false, positionMs: 0, updatedAt: time, resumeOnContinue: false, revision: playback.revision + 1 };
}

/** 冻结当前播放位置：课间（resumeOnContinue=true）继续上课续播，结束态不再续播。 */
function freezePlayback(playback: CoursePlaybackState, time: number, resumeOnContinue: boolean): CoursePlaybackState {
  if (!playback.playing && !playback.resumeOnContinue) return playback;
  return {
    ...playback,
    playing: false,
    positionMs: playbackPosition(playback, time),
    updatedAt: time,
    resumeOnContinue: resumeOnContinue && playback.playing,
    revision: playback.revision + 1,
  };
}

function resumePlayback(playback: CoursePlaybackState, time: number): CoursePlaybackState {
  if (!playback.resumeOnContinue) return playback;
  return { ...playback, playing: true, updatedAt: time, resumeOnContinue: false, revision: playback.revision + 1 };
}

/** 新课程沿用排版、模块开关、文字样式与背景，但清空上一场课件队列与当前课件。 */
function clearCourseSelection(layout: CanvasLayout): CanvasLayout {
  return layout.courseQueue.length || layout.activeCourseId !== null
    ? { ...layout, courseQueue: [], activeCourseId: null }
    : layout;
}

function draftMeeting(previous?: MeetingState): MeetingState {
  return {
    id: randomUUID(),
    revision: 1,
    phase: 'draft',
    topic: '',
    speaker: '',
    startedAt: null,
    endedAt: null,
    archiveStatus: 'none',
    layouts: previous
      ? { display: clearCourseSelection(previous.layouts.display), mobile: clearCourseSelection(previous.layouts.mobile) }
      : { display: defaultLayout('display'), mobile: defaultLayout('mobile') },
    displayOverrides: { display: {}, mobile: {} },
    dynamicContent: {},
    stageScene: 'layout',
    coursePage: { page: 1, revision: 0 },
    coursePlayback: freshPlayback(),
    countdown: freshCountdown(),
  };
}

function restoreLayout(layout: CanvasLayout, surface: Surface): CanvasLayout {
  // 旧快照曾包含已下线的「手机提问」节点；读取时移除，使布局回归当前契约。
  const restored = Array.isArray(layout.nodes) && layout.nodes.some(node => String(node?.id) === 'phone-questions')
    ? { ...layout, nodes: layout.nodes.filter(node => String(node?.id) !== 'phone-questions') } : layout;
  // 旧布局缺少后上线的模块（如在线同学）时按默认关闭补齐；已有关闭/开启状态保持不动。
  const completed = ensureLayoutNodes(restored, surface);
  // 旧默认 28px/无字重的文字在投影上偏小偏细，读取时统一升级到新版默认；已自定的样式保持不动。
  return upgradeLegacyTypography(completed);
}

function visibleCourseId(layout: CanvasLayout) {
  return layout.nodes.some(node => node.id === 'course' && node.enabled) ? layout.activeCourseId : null;
}

function parseState(value: string): MeetingState {
  const state = JSON.parse(value) as MeetingState;
  const { display, mobile } = state.layouts;
  state.layouts = { display: restoreLayout(display, 'display'), mobile: restoreLayout(mobile, 'mobile') };
  // 旧快照没有导播字段：默认完整画布、第 1 页。
  const scenes: readonly StageScene[] = ['layout', 'course', 'interaction', 'summary', 'work', 'break'];
  if (!scenes.includes(state.stageScene)) state.stageScene = 'layout';
  // 旧的「课间只剩整屏浮层」快照：paused 且停在非课间档的视为用户已选的课间画面，保留；否则清理无效原档。
  if (state.sceneBeforeBreak !== undefined && !scenes.includes(state.sceneBeforeBreak)) delete state.sceneBeforeBreak;
  if (!state.coursePage || !Number.isSafeInteger(state.coursePage.page) || state.coursePage.page < 1 ||
      !Number.isSafeInteger(state.coursePage.revision) || state.coursePage.revision < 0) {
    state.coursePage = { page: 1, revision: 0 };
  } else {
    if (state.coursePage.count !== undefined &&
        (!Number.isSafeInteger(state.coursePage.count) || state.coursePage.count < 1 || state.coursePage.count > 100_000)) {
      delete state.coursePage.count;
    }
    const validStep = (value: unknown): value is number =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100_000;
    if (state.coursePage.steps !== undefined && !validStep(state.coursePage.steps)) delete state.coursePage.steps;
    if (state.coursePage.step !== undefined && !validStep(state.coursePage.step)) delete state.coursePage.step;
    if (state.coursePage.steps !== undefined && state.coursePage.step !== undefined &&
        state.coursePage.step > state.coursePage.steps) state.coursePage.step = state.coursePage.steps;
    if (state.coursePage.landing !== undefined && state.coursePage.landing !== 'terminal') delete state.coursePage.landing;
  }
  // 旧快照没有共享播放状态：回填空状态，首次播放时再写入。
  const playback = state.coursePlayback as Partial<CoursePlaybackState> | undefined;
  if (!playback || typeof playback !== 'object'
      || (playback.assetId !== null && typeof playback.assetId !== 'string')
      || typeof playback.playing !== 'boolean'
      || typeof playback.positionMs !== 'number' || !Number.isFinite(playback.positionMs) || playback.positionMs < 0
      || typeof playback.updatedAt !== 'number' || !Number.isFinite(playback.updatedAt)
      || typeof playback.resumeOnContinue !== 'boolean'
      || typeof playback.revision !== 'number' || !Number.isSafeInteger(playback.revision) || playback.revision < 0) {
    state.coursePlayback = freshPlayback();
  }
  // 课间/结束不存在「正在播放」：旧版本在课间误写入的 playing=true 读取时归位为暂停且不再自动续播。
  if ((state.phase === 'paused' || state.phase === 'ended') && state.coursePlayback.playing) {
    state.coursePlayback = { ...state.coursePlayback, playing: false, resumeOnContinue: false };
  }
  // 旧版「开始新课程」整份继承上一场 layouts：revision 仍为 1 的未上课草稿没有经过任何用户编辑，
  // 读取时清掉继承的课件队列与当前课件，避免线上/本机已存的旧草稿进入时还显示上一场课件。
  if (state.phase === 'draft' && state.revision === 1) {
    state.layouts = {
      display: clearCourseSelection(state.layouts.display),
      mobile: clearCourseSelection(state.layouts.mobile),
    };
  }
  // 已下线的演示方案字段不再读取；旧快照里残留的引用在读取时清掉。
  delete (state as { schemeId?: unknown }).schemeId;
  // 旧快照没有课间倒计时：回填默认配置（10 分钟），不处于课间。
  const countdown = state.countdown as Partial<Countdown> | undefined;
  if (countdown && typeof countdown === 'object') {
    if (typeof countdown.breakDurationMs !== 'number' || !Number.isFinite(countdown.breakDurationMs)) {
      countdown.breakDurationMs = breakCountdownLimits.default;
    }
    if (typeof countdown.breakRemainingMs !== 'number' || !Number.isFinite(countdown.breakRemainingMs)) {
      countdown.breakRemainingMs = countdown.breakDurationMs;
    }
    if (countdown.breakDeadlineAt === undefined) countdown.breakDeadlineAt = null;
  }
  return state;
}

function readState(value: unknown): MeetingState | undefined {
  return typeof value === 'string' ? parseState(value) : undefined;
}

function countdownAt(countdown: Countdown, now: number): Countdown {
  let next = countdown;
  if (next.deadlineAt !== null) {
    const remainingMs = Math.max(0, next.deadlineAt - now);
    if (remainingMs > 0) next = { ...next, remainingMs };
    // 到点：记录超时起点（仅一次）；deadlineAt 仍按原语义清空，pause/resume/start 逻辑不变。
    else next = { ...next, remainingMs: 0, deadlineAt: null, overtimeSince: next.overtimeSince ?? next.deadlineAt };
  }
  if (next.breakDeadlineAt !== null) {
    const breakRemainingMs = Math.max(0, next.breakDeadlineAt - now);
    // 课间到点只停在 0 并清空截止时刻，不记超时、不自动开始上课。
    if (breakRemainingMs > 0) next = { ...next, breakRemainingMs };
    else next = { ...next, breakRemainingMs: 0, breakDeadlineAt: null };
  }
  return next;
}

function stopCountdown(countdown: Countdown, resumeOnContinue = false, breakDeadlineAt: number | null = null): Countdown {
  return { ...countdown, deadlineAt: null, resumeOnContinue, breakDeadlineAt };
}

function finish(state: MeetingState, now: number): MeetingState {
  const rest = { ...state };
  delete rest.sceneBeforeBreak;
  return {
    ...rest,
    phase: 'ended',
    endedAt: now,
    archiveStatus: 'partial',
    // 结束即停在纪要与作业分栏；结束态仍可切换其它画面档位。
    stageScene: 'summary',
    coursePlayback: freezePlayback(state.coursePlayback, now, false),
    countdown: stopCountdown(state.countdown),
  };
}

function invalidTransition(message: string): never {
  throw new MeetingStoreError(409, 'INVALID_TRANSITION', message);
}

/**
 * 高频播控命令只改自身的页码/播放状态，不推进会议主 revision。
 * 讲台翻页、滚动分屏与播放上报每秒都在发，若每次推进 revision，控台的整份布局写入会不停撞 409。
 */
const revisionNeutralActions: ReadonlySet<MeetingCommand['action']> = new Set(['course-page', 'course-playback']);

function requirePhase(state: MeetingState, ...phases: MeetingState['phase'][]) {
  if (!phases.includes(state.phase)) invalidTransition('当前会议状态不支持此操作。');
}

function changeCountdown(state: MeetingState, command: Extract<MeetingCommand, { action: 'countdown' }>, now: number): Countdown {
  const { countdown } = state;
  switch (command.operation) {
    case 'configure': {
      // 支持改上课时长、课间时长或同时改：进行中改上课时长立即重启课堂计时；
      // 课间（paused）改课间时长按新时长重启本次课间；未开始只更新配置值。
      const nextDuration = command.durationMs ?? countdown.durationMs;
      const nextBreak = command.breakDurationMs ?? countdown.breakDurationMs;
      if (state.phase === 'running') {
        return {
          ...countdown,
          durationMs: nextDuration,
          breakDurationMs: nextBreak,
          ...(command.durationMs !== undefined
            ? { remainingMs: nextDuration, deadlineAt: now + nextDuration, overtimeSince: null } : {}),
          ...(command.breakDurationMs !== undefined ? { breakRemainingMs: nextBreak } : {}),
        };
      }
      if (state.phase === 'paused') {
        return {
          ...countdown,
          durationMs: nextDuration,
          breakDurationMs: nextBreak,
          ...(command.durationMs !== undefined ? { remainingMs: nextDuration } : {}),
          ...(command.breakDurationMs !== undefined
            ? { breakRemainingMs: nextBreak, breakDeadlineAt: now + nextBreak } : {}),
        };
      }
      return freshCountdown(nextDuration, nextBreak);
    }
    case 'start': {
      // 倒计时不再单独启动：起点只能是「开始会议」。这里仅保留进行中的重新计时入口。
      if (state.phase !== 'running') invalidTransition('倒计时随会议开始，无需单独启动。');
      if (countdown.deadlineAt !== null) invalidTransition('倒计时正在运行。');
      const remainingMs = countdown.remainingMs || countdown.durationMs;
      return { ...countdown, remainingMs, deadlineAt: now + remainingMs, overtimeSince: null, resumeOnContinue: false };
    }
    case 'pause':
      if (state.phase !== 'running') invalidTransition('会议未在进行中。');
      return stopCountdown(countdown);
    case 'reset': {
      if (state.phase === 'paused') {
        // 课间重置：把课间倒计时恢复到完整课间时长并重新起算。
        return { ...countdown, breakRemainingMs: countdown.breakDurationMs, breakDeadlineAt: now + countdown.breakDurationMs };
      }
      const fresh = freshCountdown(countdown.durationMs, countdown.breakDurationMs);
      // 进行中重置＝从此刻按完整时长重新计时；未开始只是把数值恢复到配置时长。
      return state.phase === 'running' ? { ...fresh, deadlineAt: now + countdown.durationMs } : fresh;
    }
  }
}

function fingerprint(command: MeetingCommand) {
  // JSON object key order is irrelevant to a retry, while array order is significant.
  const canonical = JSON.stringify(command, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const fields = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(fields).sort().map(key => [key, fields[key]]));
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function asSummary(state: MeetingState): MeetingSummary {
  const { id, topic, speaker, phase, startedAt, endedAt, archiveStatus } = state;
  return { id, topic, speaker, phase, startedAt, endedAt, archiveStatus };
}

export function createMeetingStore(
  db: DatabaseSync,
  assetExists: AssetExists,
  now = Date.now,
  onPhase?: PhaseTransition,
  readDisplayContent: Partial<Record<DynamicTextId, (meetingId: string) => SourceContent | undefined>> = {},
  removeCourseFromList?: (id: string) => boolean,
  onStateChange?: (meetingId: string) => void,
) {
  const migration = readFileSync(new URL('../../db/migrations/002-meetings.sql', import.meta.url), 'utf8');
  transaction(db, () => db.exec(migration));

  const getCurrentRow = db.prepare('SELECT state FROM meetings WHERE is_current = 1');
  const getMeetingRow = db.prepare('SELECT state, is_current FROM meetings WHERE id = ?');
  const getPhase = db.prepare(`
    SELECT json_extract(state, '$.phase') AS phase FROM meetings WHERE id = ?
      AND (is_current = 1 OR json_extract(state, '$.phase') = 'ended')
  `);
  const insertMeeting = db.prepare('INSERT INTO meetings (id, is_current, state) VALUES (?, 1, ?)');
  const updateMeeting = db.prepare('UPDATE meetings SET state = ? WHERE id = ?');
  const releaseCurrent = db.prepare('UPDATE meetings SET is_current = 0 WHERE id = ?');
  const archivedMeetings = `FROM meetings WHERE json_extract(state, '$.phase') = 'ended'
    ORDER BY json_extract(state, '$.endedAt') DESC, rowid DESC
  `;
  const listArchived = db.prepare(`SELECT state, is_current AS isCurrent ${archivedMeetings}`);
  const latestArchived = db.prepare(`
    SELECT id, json_extract(state, '$.topic') AS topic, json_extract(state, '$.speaker') AS speaker,
      json_extract(state, '$.startedAt') AS startedAt, json_extract(state, '$.endedAt') AS endedAt
    ${archivedMeetings} LIMIT 1
  `);
  const previousArchived = db.prepare(`
    SELECT id, json_extract(state, '$.topic') AS topic, json_extract(state, '$.speaker') AS speaker,
      json_extract(state, '$.startedAt') AS startedAt, json_extract(state, '$.endedAt') AS endedAt
    FROM meetings WHERE is_current = 0 AND json_extract(state, '$.phase') = 'ended'
    ORDER BY json_extract(state, '$.endedAt') DESC, rowid DESC LIMIT 1
  `);
  const getRequest = db.prepare('SELECT fingerprint, result FROM meeting_command_requests WHERE meeting_id = ? AND request_id = ?');
  const insertRequest = db.prepare('INSERT INTO meeting_command_requests (meeting_id, request_id, fingerprint, result) VALUES (?, ?, ?, ?)');
  const deleteArchiveRequests = db.prepare(`
    DELETE FROM meeting_command_requests WHERE meeting_id = ? OR json_extract(result, '$.id') = ?
  `);
  const deleteMeeting = db.prepare('DELETE FROM meetings WHERE id = ?');

  function displaySource(state: MeetingState, module: DynamicTextId) {
    return readDisplayContent[module]?.(state.id) ?? state.dynamicContent[module];
  }

  function present(state: MeetingState, time: number): MeetingSnapshot {
    // 统一契约：所有已注册读取器的动态模块都按同一路径注入快照。
    // 未注册的模块（学生档案/作业/学习生等参与者个人数据）无大屏聚合语义，保持空态。
    const dynamicContent = { ...state.dynamicContent };
    for (const module of dynamicTextIds) {
      const source = readDisplayContent[module] ? displaySource(state, module) : undefined;
      if (source) dynamicContent[module] = source;
    }
    return {
      ...state,
      dynamicContent,
      countdown: countdownAt(state.countdown, time),
      serverTime: time,
    };
  }

  function requireCurrent(id: string, expectedRevision?: number): MeetingState {
    const row = getMeetingRow.get(id);
    const state = readState(row?.state);
    if (!state) throw new MeetingStoreError(404, 'NOT_FOUND', '找不到这场会议。');
    if (row?.is_current !== 1 || (expectedRevision !== undefined && state.revision !== expectedRevision)) {
      throw new MeetingStoreError(409, 'REVISION_CONFLICT', '会议状态已更新，请刷新后重试。');
    }
    return state;
  }

  function requireArchive(id: string) {
    const row = getMeetingRow.get(id);
    const state = readState(row?.state);
    if (!state) throw new MeetingStoreError(404, 'NOT_FOUND', '找不到这场会议。');
    if (state.phase !== 'ended') invalidTransition('会议结束后才能查阅或删除档案。');
    return { state, canDelete: row?.is_current === 0 };
  }

  function storeMeeting(state: MeetingState) {
    updateMeeting.run(JSON.stringify(state), state.id);
    onStateChange?.(state.id);
  }

  function createDraft(previous?: MeetingState) {
    const state = draftMeeting(previous);
    insertMeeting.run(state.id, JSON.stringify(state));
    onStateChange?.(state.id);
    return state;
  }

  function validateAssets(layout: CanvasLayout, previous?: CanvasLayout) {
    const backgroundId = layout.background.assetId;
    const previousCourses = new Set(previous?.courseQueue);
    if ((backgroundId && backgroundId !== previous?.background.assetId && !assetExists(backgroundId, 'background')) ||
        layout.courseQueue.some(id => !previousCourses.has(id) && !assetExists(id, 'course'))) {
      throw new MeetingStoreError(409, 'MISSING_ASSET', '图片或课件资源已缺失，请重新上传或移除引用。');
    }
  }

  function detachCourse(layout: CanvasLayout, id: string): CanvasLayout {
    if (!layout.courseQueue.includes(id)) return layout;
    const courseQueue = layout.courseQueue.filter(courseId => courseId !== id);
    const activeCourseId = layout.activeCourseId === id
      ? courseQueue.find(courseId => assetExists(courseId, 'course')) ?? courseQueue[0] ?? null
      : layout.activeCourseId;
    return { ...layout, courseQueue, activeCourseId };
  }

  function changeMeeting(state: MeetingState, command: MeetingCommand, time: number): MeetingState {
    switch (command.action) {
      case 'start': {
        // 「开始会议」是倒计时的唯一起点：会议时间线从这一刻起算，不设单独的倒计时启动。
        // 剩余时间为 0（上一场用完或刚重置过）时按完整时长重新起算，避免开完会倒计时不动。
        const { countdown } = state;
        const remainingMs = countdown.remainingMs > 0 ? countdown.remainingMs : countdown.durationMs;
        return {
          ...state,
          phase: 'running',
          startedAt: time,
          countdown: { ...countdown, remainingMs, deadlineAt: time + remainingMs, overtimeSince: null, resumeOnContinue: false,
            breakRemainingMs: countdown.breakDurationMs, breakDeadlineAt: null },
        };
      }
      case 'pause':
        // 下课：课堂计时冻结，按课间时长开始课间倒计时，讲台自动切到「课间休息」档并记住原档位。
        return {
          ...state,
          phase: 'paused',
          stageScene: 'break',
          sceneBeforeBreak: state.stageScene === 'break' ? state.sceneBeforeBreak : state.stageScene,
          // 课间冻结课件播放位置，继续上课时自动续播。
          coursePlayback: freezePlayback(state.coursePlayback, time, true),
          countdown: {
            ...stopCountdown(state.countdown, state.countdown.deadlineAt !== null,
              time + state.countdown.breakDurationMs),
            breakRemainingMs: state.countdown.breakDurationMs,
          },
        };
      case 'resume': {
        const sceneBeforeBreak = state.sceneBeforeBreak;
        const rest = { ...state };
        delete rest.sceneBeforeBreak;
        return {
          ...rest,
          phase: 'running',
          // 课间切过其它档位则保持；仍停在课间休息档时恢复进课间前的档位。
          ...(state.stageScene === 'break' ? { stageScene: sceneBeforeBreak ?? 'layout' } : {}),
          coursePlayback: resumePlayback(state.coursePlayback, time),
          countdown: {
            ...state.countdown,
            deadlineAt: state.countdown.resumeOnContinue ? time + state.countdown.remainingMs : null,
            resumeOnContinue: false,
            breakRemainingMs: 0,
            breakDeadlineAt: null,
          },
        };
      }
      case 'end':
        return finish(state, time);
      case 'exit':
        if (state.phase === 'running' || state.phase === 'paused') {
          storeMeeting(finish(state, time));
          onPhase?.(state.id, 'ended', time);
        }
        releaseCurrent.run(state.id);
        onStateChange?.(state.id);
        return createDraft(state);
      case 'update-metadata':
        return { ...state, topic: command.topic.trim(), speaker: command.speaker.trim() };
      case 'countdown':
        return { ...state, countdown: changeCountdown(state, command, time) };
      case 'replace-layout': {
        validateAssets(command.layout, state.layouts[command.surface]);
        const courseChanged = command.surface === 'display' &&
          state.layouts.display.activeCourseId !== command.layout.activeCourseId;
        return {
          ...state,
          layouts: { ...state.layouts, [command.surface]: command.layout },
          ...(courseChanged ? {
            coursePage: { page: 1, revision: state.coursePage.revision + 1 },
            coursePlayback: resetPlayback(state.coursePlayback, command.layout.activeCourseId, time),
          } : {}),
        };
      }
      case 'set-stage-scene':
        if (command.scene === 'break' && state.phase !== 'paused') {
          invalidTransition('只有课间休息时可以切到课间休息画面。');
        }
        return { ...state, stageScene: command.scene };
      case 'course-page':
        // 共享游标（页 + 动画步）：count 只由讲台（H5 滚动分屏）上报，控台的命令不带 count 时保留既有总屏数。
        return { ...state, coursePage: mergeCoursePage(state.coursePage, command) };
      case 'course-playback': {
        const activeCourseId = state.layouts.display.activeCourseId;
        if (!activeCourseId || activeCourseId !== command.assetId) {
          throw new MeetingStoreError(409, 'COURSE_CHANGED', '当前课件已切换，请重新操作。');
        }
        // 课间冻结期间不接受播放指令：拒绝把 playing 写回 true（否则继续上课会自动播放），
        // 过期的暂停指令也不改写冻结位置与「继续上课续播」标记。
        if (state.phase === 'paused') {
          if (command.playing) {
            throw new MeetingStoreError(409, 'INVALID_TRANSITION', '课间休息中不能播放课件。');
          }
          return state;
        }
        const positionMs = Number.isFinite(command.positionMs) ? Math.max(0, Math.round(command.positionMs)) : 0;
        return {
          ...state,
          coursePlayback: {
            assetId: command.assetId,
            playing: command.playing,
            positionMs,
            updatedAt: time,
            resumeOnContinue: false,
            revision: state.coursePlayback.revision + 1,
          },
        };
      }
      case 'select-course': {
        // 原子切课件：只改当前课件、队列与课件模块开关，不复用整份 replace-layout，避免覆盖同时进行的排版修改。
        const { display, mobile } = state.layouts;
        if (!display.courseQueue.includes(command.assetId) && !assetExists(command.assetId, 'course')) {
          throw new MeetingStoreError(409, 'MISSING_ASSET', '图片或课件资源已缺失，请重新上传或移除引用。');
        }
        const courseQueue = display.courseQueue.includes(command.assetId)
          ? display.courseQueue : [...display.courseQueue, command.assetId];
        const nextDisplay: CanvasLayout = {
          ...display,
          courseQueue,
          activeCourseId: command.assetId,
          nodes: display.nodes.map(node => node.id === 'course' ? { ...node, enabled: true } : node),
        };
        const courseChanged = display.activeCourseId !== command.assetId;
        return {
          ...state,
          layouts: { display: nextDisplay, mobile },
          ...(courseChanged ? {
            coursePage: { page: 1, revision: state.coursePage.revision + 1 },
            coursePlayback: resetPlayback(state.coursePlayback, command.assetId, time),
          } : {}),
        };
      }
      case 'remove-course':
      case 'remove-ppt-course': {
        const { assetId } = command;
        if (!removeCourseFromList?.(assetId)) throw new MeetingStoreError(404, 'ASSET_NOT_FOUND', '找不到可移除的课件。');
        const { display, mobile } = state.layouts;
        const nextDisplay = detachCourse(display, assetId);
        return {
          ...state,
          layouts: { display: nextDisplay, mobile: detachCourse(mobile, assetId) },
          ...(nextDisplay.activeCourseId !== display.activeCourseId
            ? {
              coursePage: { page: 1, revision: state.coursePage.revision + 1 },
              coursePlayback: resetPlayback(state.coursePlayback, nextDisplay.activeCourseId, time),
            } : {}),
        };
      }
      case 'set-display-override': {
        const overrides = { ...state.displayOverrides[command.surface] };
        if (command.text === null) delete overrides[command.module];
        else {
          const source = displaySource(state, command.module);
          overrides[command.module] = {
            text: command.text,
            sourceVersion: source?.revision ?? null,
          };
        }
        return { ...state, displayOverrides: { ...state.displayOverrides, [command.surface]: overrides } };
      }
    }
  }

  return {
    readSkillOverview() {
      const state = readState(getCurrentRow.get()?.state);
      if (!state) return null;
      const { id, topic, speaker, phase, countdown } = state;
      return { meetingId: id, output: { topic, speaker, phase, remainingMs: countdownAt(countdown, now()).remainingMs } };
    },

    participantView(id: string): {
      appearance: ParticipantAppearance;
      frequentSidebar: ParticipantSidebarStyle | null;
      studentProfileSidebar: ParticipantSidebarStyle | null;
      minutesSidebar: ParticipantSidebarStyle | null;
      transcriptSidebar: ParticipantSidebarStyle | null;
      learnerSidebar: ParticipantSidebarStyle | null;
      captionsEnabled: boolean;
      displayCourseId: string | null;
      mobileCourseId: string | null;
    } {
      const { display, mobile } = requireCurrent(id).layouts;
      const { background, nodes } = mobile;
      const sidebar = nodes.find(node => node.id === 'mobile-sidebar');
      const menu = sidebar?.enabled ? sidebar.options.menu : undefined;
      const style = sidebar?.options.sidebarStyle ?? 'icons';
      return {
        appearance: {
          backgroundColor: background.color,
          backgroundId: background.assetId,
          inputStyle: nodes.find(node => node.id === 'mobile-input')?.options.inputStyle ?? 'rounded',
        },
        frequentSidebar: menu?.includes('questions') ? style : null,
        studentProfileSidebar: menu?.includes('student-profile') ? style : null,
        minutesSidebar: menu?.includes('minutes') ? style : null,
        transcriptSidebar: menu?.includes('transcript') ? style : null,
        learnerSidebar: menu?.includes('learner') ? style : null,
        captionsEnabled: nodes.some(node => node.id === 'captions' && node.enabled),
        displayCourseId: visibleCourseId(display),
        mobileCourseId: visibleCourseId(mobile),
      };
    },

    danmakuSpeeds(id: string) {
      const { display, mobile } = requireCurrent(id).layouts;
      return {
        display: display.nodes.find(node => node.id === 'danmaku')?.options.speed ?? 'normal',
        mobile: mobile.nodes.find(node => node.id === 'danmaku')?.options.speed ?? 'normal',
      };
    },

    getCurrent(): MeetingSnapshot {
      const read = () => readState(getCurrentRow.get()?.state);
      const state = read() ?? transaction(db, () => read() ?? createDraft());
      return present(state, now());
    },

    getMeeting(id: string): MeetingSnapshot {
      const row = getMeetingRow.get(id);
      const state = readState(row?.state);
      if (!state || (row?.is_current !== 1 && state.phase !== 'ended')) {
        throw new MeetingStoreError(404, 'NOT_FOUND', '找不到这场会议。');
      }
      return present(state, now());
    },

    readPhase(id: string): MeetingState['phase'] | undefined {
      return getPhase.get(id)?.phase as MeetingState['phase'] | undefined;
    },

    listMeetings(): MeetingArchiveSummary[] {
      return (listArchived.all() as unknown as Array<{ state: string; isCurrent: number }>).map(row => ({
        ...asSummary(JSON.parse(row.state) as MeetingState),
        canDelete: row.isCurrent === 0,
      }));
    },

    readLatestArchive() {
      return latestArchived.get() as Pick<MeetingSummary, 'id' | 'topic' | 'speaker' | 'startedAt' | 'endedAt'> | undefined;
    },

    /** 上一堂课：排在当前课程之前最近一场已归档（非当前）的已结束会议；没有则 undefined。 */
    readPreviousArchive() {
      return previousArchived.get() as Pick<MeetingSummary, 'id' | 'topic' | 'speaker' | 'startedAt' | 'endedAt'> | undefined;
    },

    readArchive(id: string): MeetingArchiveRecord {
      const { state, canDelete } = requireArchive(id);
      return { meeting: asSummary(state), canDelete, layouts: state.layouts };
    },

    deleteArchive(id: string): void {
      transaction(db, () => {
        if (!requireArchive(id).canDelete) {
          throw new MeetingStoreError(409, 'CURRENT_MEETING', '请先退出这场会议，再删除档案。');
        }
        // A preceding meeting's exit response can also contain this meeting.
        deleteArchiveRequests.run(id, id);
        deleteMeeting.run(id);
      });
    },

    applyCommand(id: string, command: MeetingCommand): MeetingSnapshot {
      const digest = fingerprint(command);
      return transaction(db, () => {
        const time = now();
        const stored = getRequest.get(id, command.requestId);
        if (stored) {
          if (stored.fingerprint !== digest) {
            throw new MeetingStoreError(409, 'REQUEST_ID_REUSED', '请求 ID 已用于其他操作，请重新发起。');
          }
          return present(parseState(stored.result as string), time);
        }

        const current = requireCurrent(id, command.expectedRevision);
        const phases = isMeetingLifecycleAction(command.action)
          ? meetingLifecycleActions[command.action].phases
          // 结束态仍可切换讲台画面档位（默认停在纪要分栏，可切作业/画布/课件/互动）；其余非生命周期命令仍拒绝。
          : command.action === 'set-stage-scene'
            ? ['draft', 'running', 'paused', 'ended'] as const
            : ['draft', 'running', 'paused'] as const;
        requirePhase(current, ...phases);
        const state = {
          ...current,
          countdown: countdownAt(current.countdown, time),
          revision: current.revision + (revisionNeutralActions.has(command.action) ? 0 : 1),
        };
        const result = changeMeeting(state, command, time);
        if (result.id === id) {
          storeMeeting(result);
          if (result.phase !== state.phase && result.phase !== 'draft') onPhase?.(id, result.phase, time);
        }

        insertRequest.run(id, command.requestId, digest, JSON.stringify(result));
        return present(result, time);
      });
    },

    writeDynamicContent(id: string, module: DynamicTextId, content: SourceContent): MeetingSnapshot {
      return transaction(db, () => {
        const state = requireCurrent(id);
        requirePhase(state, 'draft', 'running', 'paused');
        const previous = state.dynamicContent[module];
        if (!previous || content.revision > previous.revision) {
          // Source revisions advance independently of layout and meeting commands.
          state.dynamicContent[module] = content;
          storeMeeting(state);
        }
        return present(state, now());
      });
    },
  };
}
