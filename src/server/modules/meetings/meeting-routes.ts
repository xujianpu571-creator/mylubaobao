import { randomUUID } from 'node:crypto';
import { type FastifyInstance, type FastifyReply } from 'fastify';
import { isMeetingLifecycleAction } from '../../../contracts/actions.ts';
import { mergeCoursePage } from '../../../contracts/course-page.ts';
import { isCanvasLayout, isDynamicTextId, layoutLimits, type Surface } from '../../../contracts/layout.ts';
import { breakCountdownLimits, countdownLimits, type MeetingCommand } from '../../../contracts/meeting.ts';
import type { createMeetingArchiveService } from '../archives/meeting-archive-service.ts';
import { InteractionError } from '../interactions/interaction-store.ts';
import { MeetingStoreError, type createMeetingStore } from './meeting-service.ts';

type Store = ReturnType<typeof createMeetingStore>;
type Archives = ReturnType<typeof createMeetingArchiveService>;
type MeetingParams = { Params: { id: string } };
type MeetingRouteEffects = {
  onLayoutSaved?: (meetingId: string) => void;
  finishCaptions?: (meetingId: string) => Promise<void>;
  onEnded?: (meetingId: string) => void;
  onArchiveDeleted?: (meetingId: string) => void;
};

const baseCommandKeys = ['requestId', 'expectedRevision', 'action'];
const metadataLength = 120;
const commandBodyLimit = 256 * 1024;
/** 单个课件播放位置的合理上限（24 小时），拦住异常超大数值。 */
const playbackLimitMs = 24 * 3600_000;

function validPlayback(body: Record<string, unknown>): body is Record<string, unknown> & {
  assetId: string; playing: boolean; positionMs: number;
} {
  return id(body.assetId) && typeof body.playing === 'boolean' &&
    typeof body.positionMs === 'number' && Number.isFinite(body.positionMs) &&
    body.positionMs >= 0 && body.positionMs <= playbackLimitMs;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnly(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).every(key => keys.includes(key));
}

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

function pageNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 100_000;
}

/** 页内动画步数：0 起的批次数，允许 0（无动画页）。 */
function stepNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100_000;
}

function validCursor(body: Record<string, unknown>): boolean {
  if (!pageNumber(body.page)) return false;
  if (body.step !== undefined && !stepNumber(body.step)) return false;
  if (body.steps !== undefined && !stepNumber(body.steps)) return false;
  if (body.count !== undefined && !pageNumber(body.count)) return false;
  if (body.landing !== undefined && body.landing !== 'terminal') return false;
  if (typeof body.step === 'number' && typeof body.steps === 'number' && body.step > body.steps) return false;
  return true;
}

function surface(value: unknown): value is Surface {
  return value === 'display' || value === 'mobile';
}

function isMeetingCommand(body: unknown): body is MeetingCommand {
  if (!record(body) || !id(body.requestId) || !revision(body.expectedRevision)) return false;

  const allows = (...keys: string[]) => hasOnly(body, [...baseCommandKeys, ...keys]);
  if (isMeetingLifecycleAction(body.action)) return allows();
  switch (body.action) {
    case 'update-metadata':
      return allows('topic', 'speaker') && text(body.topic, metadataLength) && text(body.speaker, metadataLength);
    case 'replace-layout':
      return allows('surface', 'layout') && surface(body.surface) && isCanvasLayout(body.layout, body.surface);
    case 'select-course':
      return allows('assetId') && id(body.assetId);
    case 'remove-course':
    case 'remove-ppt-course':
      return allows('assetId') && id(body.assetId);
    case 'set-display-override':
      return allows('surface', 'module', 'text') && surface(body.surface) && isDynamicTextId(body.module) &&
        (body.text === null || text(body.text, layoutLimits.textLength));
    case 'countdown':
      if (body.operation === 'configure') {
        const duration = body.durationMs;
        const rest = body.breakDurationMs;
        return allows('operation', 'durationMs', 'breakDurationMs') && (duration !== undefined || rest !== undefined) &&
          (duration === undefined || (revision(duration) && duration >= countdownLimits.min && duration <= countdownLimits.max)) &&
          (rest === undefined || (revision(rest) && rest >= breakCountdownLimits.min && rest <= breakCountdownLimits.max));
      }
      return allows('operation') && (body.operation === 'start' || body.operation === 'pause' || body.operation === 'reset');
    case 'set-stage-scene':
      return allows('scene') && (body.scene === 'layout' || body.scene === 'course' ||
        body.scene === 'interaction' || body.scene === 'summary' || body.scene === 'work' ||
        body.scene === 'break');
    case 'course-page':
      return allows('page', 'step', 'steps', 'landing', 'count') && validCursor(body);
    case 'course-playback':
      return allows('assetId', 'playing', 'positionMs') && id(body.assetId) && typeof body.playing === 'boolean' &&
        typeof body.positionMs === 'number' && Number.isFinite(body.positionMs) &&
        body.positionMs >= 0 && body.positionMs <= playbackLimitMs;
    default:
      return false;
  }
}

function invalid(message: string): never {
  throw new MeetingStoreError(400, 'INVALID_REQUEST', message);
}

async function respond(reply: FastifyReply, work: () => unknown) {
  reply.header('Cache-Control', 'no-store');
  try {
    return reply.send(await work());
  } catch (error) {
    if (!(error instanceof MeetingStoreError || error instanceof InteractionError)) throw error;
    return reply.code(error.statusCode).send({
      code: error.code,
      message: error.message,
      retryable: error instanceof InteractionError && error.statusCode >= 500,
      requestId: reply.request.id,
    });
  }
}

export function registerMeetingRoutes(app: FastifyInstance, store: Store, archives: Archives,
  { onLayoutSaved, finishCaptions, onEnded, onArchiveDeleted }: MeetingRouteEffects = {}) {
  app.get('/api/meetings/current', (_request, reply) => respond(reply, store.getCurrent));
  // 作业画面档的「上一堂课」来源：当前课程之前最近一场已归档会议（无则 204/undefined 序列化为 null）。
  app.get('/api/meetings/previous', (_request, reply) => respond(reply, () => store.readPreviousArchive() ?? null));
  app.get('/api/meetings', (_request, reply) => respond(reply, store.listMeetings));
  app.get<MeetingParams>('/api/meetings/:id', (request, reply) => respond(reply, () => {
    if (!id(request.params.id)) invalid('会议 ID 格式无效。');
    return store.getMeeting(request.params.id);
  }));
  app.get<MeetingParams>('/api/meetings/:id/materials', (request, reply) => respond(reply, async () => {
    if (!id(request.params.id)) invalid('会议 ID 格式无效。');
    const archive = store.readArchive(request.params.id);
    await finishCaptions?.(request.params.id);
    return archives.describe(archive);
  }));
  app.route<MeetingParams>({
    method: ['GET', 'HEAD'],
    url: '/api/meetings/:id/export',
    exposeHeadRoute: false,
    handler: (request, reply) => respond(reply, async () => {
      if (!id(request.params.id)) invalid('会议 ID 格式无效。');
      // Only settle ended meetings, then recheck in case the archive was deleted while waiting.
      store.readArchive(request.params.id);
      await finishCaptions?.(request.params.id);
      const archive = store.readArchive(request.params.id);
      const detail = archives.describe(archive, { includePlaybackTimeline: false });
      if (request.method === 'HEAD') {
        archives.checkExport(detail);
        reply.type('application/zip');
        return;
      }

      const stream = archives.exportZip(detail);
      const safeTopic = detail.meeting.topic.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069\\/:*?"<>|]/gu, '-').trim();
      const topic = Array.from(safeTopic).slice(0, 58).join('') || '未命名会议';
      const fileName = encodeURIComponent(Buffer.from(topic + '-会议资料.zip').toString())
        .replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
      reply.type('application/zip').header('Content-Disposition', `attachment; filename="meeting.zip"; filename*=UTF-8''${fileName}`);
      return stream;
    }),
  });
  app.delete<MeetingParams>('/api/meetings/:id', (request, reply) => respond(reply, async () => {
    if (!id(request.params.id)) invalid('会议 ID 格式无效。');
    if (finishCaptions && store.readArchive(request.params.id).canDelete) await finishCaptions(request.params.id);
    store.deleteArchive(request.params.id);
    onArchiveDeleted?.(request.params.id);
    reply.code(204);
  }));
  // 讲台端翻页上报共享游标：兼容旧的 { page } / { page, count }（未选课件时），
  // 选定课件后同时校验课件 ID 与页码版本，换课件（包括 A → B → A）后旧请求不能覆盖新画面。
  // 以当前 revision 复用 course-page 命令，讲台因此不必持有整份会议命令权限。
  app.patch<MeetingParams>('/api/meetings/:id/course-page', (request, reply) => respond(reply, () => {
    if (!id(request.params.id)) invalid('会议 ID 格式无效。');
    const body = request.body;
    if (!record(body) || !hasOnly(body, ['page', 'step', 'steps', 'landing', 'count', 'assetId', 'expectedPageRevision']) ||
        !validCursor(body) ||
        (body.assetId !== undefined && !id(body.assetId)) ||
        (body.expectedPageRevision !== undefined && body.expectedPageRevision !== 0 &&
          !revision(body.expectedPageRevision))) invalid('课件页码无效。');
    const current = store.getCurrent();
    if (current.id !== request.params.id) throw new MeetingStoreError(409, 'REVISION_CONFLICT', '会议状态已更新，请刷新后重试。');
    const active = current.layouts.display.activeCourseId;
    if ((body.assetId ?? null) !== active || (active && body.expectedPageRevision !== current.coursePage.revision)) {
      throw new MeetingStoreError(409, 'COURSE_CHANGED', '课件或页码已更新。');
    }
    // 回显（页、步、总步数、落点、总屏数都未变）不推进页码版本；同页但步数/总屏数变化仍需写入。
    const cursor = {
      page: body.page as number,
      ...(body.step === undefined ? {} : { step: body.step as number }),
      ...(body.steps === undefined ? {} : { steps: body.steps as number }),
      ...(body.landing === undefined ? {} : { landing: body.landing as 'terminal' }),
      ...(body.count === undefined ? {} : { count: body.count as number }),
    };
    const merged = mergeCoursePage(current.coursePage, cursor);
    if (current.phase !== 'ended' && merged.revision === current.coursePage.revision) return current;
    return store.applyCommand(request.params.id, {
      action: 'course-page', ...cursor,
      requestId: randomUUID(), expectedRevision: current.revision,
    });
  }));
  // 讲台端音视频播控上报：只接受 { assetId, playing, positionMs }，以当前 revision 复用 course-playback 命令，
  // 讲台因此不必持有整份会议命令权限。控台走 POST /commands 队列。
  app.patch<MeetingParams>('/api/meetings/:id/course-playback', (request, reply) => respond(reply, () => {
    if (!id(request.params.id)) invalid('会议 ID 格式无效。');
    const body = request.body;
    if (!record(body) || !hasOnly(body, ['assetId', 'playing', 'positionMs']) || !validPlayback(body)) {
      invalid('课件播放状态无效。');
    }
    const current = store.getCurrent();
    if (current.id !== request.params.id) throw new MeetingStoreError(409, 'REVISION_CONFLICT', '会议状态已更新，请刷新后重试。');
    return store.applyCommand(request.params.id, {
      action: 'course-playback', assetId: body.assetId, playing: body.playing,
      positionMs: body.positionMs, requestId: randomUUID(), expectedRevision: current.revision,
    });
  }));
  app.post<MeetingParams>('/api/meetings/:id/commands', { bodyLimit: commandBodyLimit }, (request, reply) => respond(reply, async () => {
    if (!id(request.params.id) || !isMeetingCommand(request.body)) invalid('会议命令内容无效。');
    const result = store.applyCommand(request.params.id, request.body);
    if (request.body.action === 'replace-layout' || request.body.action === 'remove-course' ||
      request.body.action === 'remove-ppt-course') onLayoutSaved?.(result.id);
    if (request.body.action === 'pause' || request.body.action === 'end' || request.body.action === 'exit') {
      const phase = store.readPhase(request.params.id);
      if (phase === 'paused' || phase === 'ended') await finishCaptions?.(request.params.id);
      if (phase === 'ended' && request.body.action !== 'pause') onEnded?.(request.params.id);
    }
    return result;
  }));
}
