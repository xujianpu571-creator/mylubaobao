import { registerStudentCourseRoutes, resolveStageCourse } from './student-course-routes.ts';
import { randomUUID } from 'node:crypto';
import type { ReadStream } from 'node:fs';
import { createServer as createNetServer, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { addAbortSignal } from 'node:stream';
import Fastify, { type FastifyRequest } from 'fastify';
import type { Asset } from '../../../contracts/assets.ts';
import type { CaptionState, CaptionTranscript, ParticipantCaptions } from '../../../contracts/captions.ts';
import {
  botDefaultName, type DanmakuMessage, type DanmakuSpeeds, type InteractionEntry, type InteractionEntrySnapshot,
  type InteractionInterface, type InteractionMetrics, type ParticipantAppearance, type ParticipantBotState, type ParticipantCourse,
  type ParticipantFrequentQuestionPage, type ParticipantFrequentReflectionPage, type ParticipantMinutesSidebar,
  type ParticipantMinutesVersion,
  type ParticipantSidebarStyle, type ParticipantStudentOption, type ParticipantStudentProfile, type ParticipantTranscriptPage,
  type PdfPageResult, type PdfPageSelection, type PublicInteractionMeeting, type VideoPlaybackSample,
} from '../../../contracts/interaction.ts';
import { defaultLayout, type Surface } from '../../../contracts/layout.ts';
import type { LearnerSubmission, ParticipantLearnerProfile } from '../../../contracts/learner.ts';
import type { createPdfPreview } from '../../adapters/pdf/pdf-preview.ts';
import type { createWordPreview } from '../../adapters/word/word-preview.ts';
import { AssignmentError } from '../assignments/assignment-store.ts';
import type { createClassworkSession } from '../assignments/classwork-session.ts';
import { LearnerError, type createLearnerStore } from '../assignments/learner-store.ts';
import { wordFormat } from '../assets/asset-formats.ts';
import type { createAssetStore } from '../assets/asset-store.ts';
import { createDanmakuQueue } from './danmaku-queue.ts';
import type { InteractionBotHooks } from './interaction-bot.ts';
import { InteractionError, type createInteractionStore } from './interaction-store.ts';
import {
  closedEntry, collectOnlineParticipants, createParticipantCore, createParticipantInvitation, participantError, participantUuid,
  protectParticipantReply, readFields, readParticipantMessage, registerParticipantPage, storePersistence,
  type ParticipantInvitation,
} from './participant-core.ts';
import { createVideoPlayback } from './video-playback.ts';
import { registerParticipantQuestionnaireRoutes } from '../questionnaires/questionnaire-participant.ts';
import type { QuestionnaireStore } from '../questionnaires/questionnaire-store.ts';

type Store = ReturnType<typeof createInteractionStore>;
export interface LanBinding extends InteractionInterface {
  netmask: string;
}

type SendDanmaku = (participantId: string, clientMessageId: string, text: string, phase: PublicInteractionMeeting['phase']) => DanmakuMessage;
type BackgroundAssets = Pick<ReturnType<typeof createAssetStore>, 'getMetadata' | 'openContent'>;
type RenderPdfPage = ReturnType<typeof createPdfPreview>['render'];
type RenderWordPage = ReturnType<typeof createWordPreview>['render'];
type CourseView = {
  backgroundAssets?: BackgroundAssets;
  renderPdfPage?: RenderPdfPage;
  renderWordPage?: RenderWordPage;
};
type PageSharing = {
  page: number;
  revision: number;
  version: number;
  pageController: AbortController;
  lastWrite?: { sourceId: string; sequence: number; baseVersion: number };
  pending?: { sourceId: string; sequence: number; controller: AbortController };
};
type CourseGrant = { assetId: string; course: ParticipantCourse; controller: AbortController; pages?: PageSharing };
type Classwork = ReturnType<typeof createClassworkSession>;
type Learner = Pick<ReturnType<typeof createLearnerStore>, 'read' | 'save'>;
type ParticipantLayout = {
  appearance: ParticipantAppearance;
  frequentSidebar: ParticipantSidebarStyle | null;
  studentProfileSidebar: ParticipantSidebarStyle | null;
  captionsEnabled?: boolean;
  minutesSidebar?: ParticipantSidebarStyle | null;
  transcriptSidebar?: ParticipantSidebarStyle | null;
  learnerSidebar?: ParticipantSidebarStyle | null;
  displayCourseId?: string | null;
  coursePage?: number;
  mobileCourseId?: string | null;
};
type ReadStudentProfile = (studentId: string) => ParticipantStudentProfile | null;
type LiveCaptions = Pick<CaptionState, 'status' | 'revision' | 'partial' | 'final'>;
type Presentation = CourseView & {
  danmakuSpeeds?: (meetingId: string) => DanmakuSpeeds;
  layout?: (meetingId: string) => ParticipantLayout;
  classwork?: (meetingId: string) => Classwork;
  questionnaire?: QuestionnaireStore;
  studentRoster?: () => ParticipantStudentOption[];
  isAdmin?: (studentId: string) => boolean;
  resolveStudent?: (studentId: string) => ParticipantStudentOption | null;
  readStudentProfile?: ReadStudentProfile;
  readCaptions?: (meetingId: string) => LiveCaptions;
  readMinutes?: (meetingId: string) => ParticipantMinutesVersion | null;
  readTranscript?: (meetingId: string, afterEndMs: number, limit: number) => CaptionTranscript;
  learner?: Learner;
  /** AI 学伴旁路（欢迎 / 回复 / 阶段变化 / 参与者状态）；未接入时手机端只读到停用状态。 */
  bot?: InteractionBotHooks;
};
type ParticipantView = CourseView & {
  bot?: InteractionBotHooks;
  sendDanmaku: SendDanmaku;
  layout: () => ParticipantLayout;
  classwork?: Classwork;
  questionnaire?: QuestionnaireStore;
  studentRoster?: () => ParticipantStudentOption[];
  isAdmin?: (studentId: string) => boolean;
  resolveStudent?: (studentId: string) => ParticipantStudentOption | null;
  readStudentProfile?: ReadStudentProfile;
  readCaptions?: () => LiveCaptions;
  readMinutes?: () => ParticipantMinutesVersion | null;
  readTranscript?: (afterEndMs: number, limit: number) => CaptionTranscript;
  learner?: Learner;
};
type Invitation = ParticipantInvitation & {
  host: string;
  closed: boolean;
  transcriptShared: boolean;
  learnerEnabled: boolean;
  courseSurface?: Surface;
  courseGrant?: CourseGrant;
  videoPlayback: ReturnType<typeof createVideoPlayback>;
};
type Active = { invitation: Invitation; entry: InteractionEntry; server: ReturnType<typeof createParticipantServer>; classwork?: Classwork };
const onlineWindowMs = 30_000;
const transcriptPageSize = 50;
const backgroundMimes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const defaultParticipantLayout: ParticipantLayout = {
  appearance: { backgroundColor: defaultLayout('mobile').background.color, backgroundId: null, inputStyle: 'rounded' },
  frequentSidebar: null,
  studentProfileSidebar: null,
};

function isBackgroundImage(asset: Asset | undefined) {
  return asset?.available && asset.kind === 'image' && backgroundMimes.has(asset.mime);
}

function courseKind(asset: Asset | undefined, view: CourseView): ParticipantCourse['kind'] | undefined {
  if (!asset?.available || asset.purpose !== 'course') return undefined;
  if (isBackgroundImage(asset)) return 'image';
  if (asset.kind === 'text' && asset.mime === 'text/plain') return 'text';
  if (view.renderPdfPage && asset.kind === 'pdf' && asset.mime === 'application/pdf') return 'pdf';
  if (view.renderWordPage && wordFormat(asset)) return 'word';
  if (asset.kind === 'video' && (asset.mime === 'video/mp4' || asset.mime === 'video/webm')) return 'video';
}

function isPagedCourse(kind: ParticipantCourse['kind']) {
  return kind === 'pdf' || kind === 'word';
}

function renderCoursePage(view: CourseView, content: NonNullable<Awaited<ReturnType<BackgroundAssets['openContent']>>>,
  page: number, signal: AbortSignal) {
  const { asset, file } = content;
  if (asset.kind === 'pdf' && view.renderPdfPage) return view.renderPdfPage(file, page, signal);
  const format = wordFormat(asset);
  if (format && view.renderWordPage) return view.renderWordPage(file, format, page, signal);
  courseUnavailable();
}

function revokeCourse(invitation: Invitation) {
  const previous = invitation.courseGrant;
  if (!previous) return;
  invitation.courseGrant = undefined;
  invitation.videoPlayback.reset();
  previous.controller.abort();
}

function observeCourse(invitation: Invitation, layout: ParticipantLayout | undefined, view: CourseView) {
  const currentId = invitation.courseSurface === 'display' ? layout?.displayCourseId
    : invitation.courseSurface === 'mobile' ? layout?.mobileCourseId : undefined;
  if (invitation.courseGrant && invitation.courseGrant.assetId !== currentId) revokeCourse(invitation);
  if (!currentId) return undefined;
  const asset = view.backgroundAssets?.getMetadata(currentId);
  const kind = courseKind(asset, view);
  if (!asset || !kind) {
    revokeCourse(invitation);
    return undefined;
  }
  if (invitation.courseGrant?.course.kind === kind) return invitation.courseGrant;
  revokeCourse(invitation);
  const grant: CourseGrant = {
    assetId: asset.id, course: { id: randomUUID(), name: asset.name, kind }, controller: new AbortController(),
    ...(isPagedCourse(kind) ? { pages: { page: 1, revision: 0, version: 0, pageController: new AbortController() } } : {}),
  };
  invitation.courseGrant = grant;
  return grant;
}

function courseUnavailable(): never {
  throw new InteractionError(404, 'COURSE_UNAVAILABLE', '本场当前课件不可查看。');
}

function parseCoursePage(value: unknown) {
  const page = typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(page)) throw new InteractionError(400, 'INVALID_PAGE', '课件页码无效。');
  return page;
}

function coursePageChanged(): never {
  throw new InteractionError(409, 'PDF_PAGE_CHANGED', '当前课件页码已更新，请刷新后重试。');
}

function privateIpv4(address: string) {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

export function currentLanBindings(): LanBinding[] {
  const bindings = new Map<string, LanBinding>();
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const address of entries ?? []) {
      if (address.family === 'IPv4' && !address.internal && privateIpv4(address.address) && isIPv4(address.netmask)) {
        bindings.set(address.address, { name, address: address.address, netmask: address.netmask });
      }
    }
  }
  return [...bindings.values()];
}

function numericIpv4(address: string) {
  return address.split('.').reduce((result, value) => (result << 8) | Number(value), 0);
}

export function sameSubnet(source: string, { address, netmask }: LanBinding) {
  const ip = source.replace(/^::ffff:/, '');
  if (!isIPv4(ip)) return false;
  const mask = numericIpv4(netmask);
  return (numericIpv4(ip) & mask) === (numericIpv4(address) & mask);
}

function readCursor(value: unknown, invalidMessage: string) {
  const cursor = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(cursor)) throw new InteractionError(400, 'INVALID_SEQUENCE', invalidMessage);
  return cursor;
}

function publicLearner({ values: { learned, acquired, reflection }, revision, updatedAt }: LearnerSubmission): LearnerSubmission {
  return { values: { learned, acquired, reflection }, revision, updatedAt };
}

// 端口探测：先把上次用过的端口试一遍，避免重开入口时端口变化导致二维码失效。
function canListen(host: string, port: number) {
  return new Promise<boolean>(resolve => {
    const probe = createNetServer();
    const settle = (ok: boolean) => { probe.removeAllListeners(); probe.close(() => resolve(ok)); };
    probe.once('error', () => settle(false));
    probe.once('listening', () => settle(true));
    probe.listen({ host, port });
  });
}

function createParticipantServer(binding: LanBinding, invitation: Invitation, store: Store, now: () => number, view: ParticipantView) {
  const app = Fastify({ bodyLimit: 4096, forceCloseConnections: true, logger: false });
  const { meetingId: id } = invitation;
  const core = createParticipantCore(store, () => invitation.closed ? undefined : invitation, now, view.studentRoster ? {
    roster: view.studentRoster,
    has: studentId => view.readStudentProfile?.(studentId) !== null && view.readStudentProfile?.(studentId) !== undefined,
    ...(view.resolveStudent ? { resolve: view.resolveStudent } : {}),
    ...(view.isAdmin ? { isAdmin: view.isAdmin } : {}),
    // 管理员与普通学生同样绑定身份（能收到作业卡并查看），但不占用学生作业名额，避免抢档案。
    onBind: (participantId, studentId) => {
      const occupy = !view.isAdmin?.(studentId);
      return view.classwork?.bindDirect(participantId, studentId, { occupy });
    },
    release: (participantId, studentId) => { view.classwork?.release(participantId, studentId); },
  } : undefined, storePersistence(store, 'lan', () => id, { rememberIp: true }));
  const { meeting, requireIdentity } = core;

  function sharedMinutes(style: ParticipantSidebarStyle | null | undefined) {
    // 纪要与成文总结对已加入手机始终可读，无共享开关；style 缺省时给出默认样式。
    if (!view.readMinutes) return null;
    return { style: style ?? 'icons', version: view.readMinutes() };
  }

  function sharedTranscript(style: ParticipantSidebarStyle | null | undefined) {
    if (!invitation.transcriptShared || !style || !view.readTranscript) return null;
    return { style, read: view.readTranscript };
  }

  function requireLearner(request: FastifyRequest) {
    const identity = requireIdentity(request);
    const { phase } = meeting();
    const learner = view.learner;
    // 学习生入口只由主持人后台开关 + 已绑定学生决定。放映方案的手机侧栏菜单
    // 是否勾选学习生只影响样式，不再作为二次门槛（否则后台开了手机端仍显示未开放）。
    if (!learner || !invitation.learnerEnabled) {
      throw new InteractionError(404, 'LEARNER_UNAVAILABLE', '本场未开放学习生入口。');
    }
    const studentId = view.classwork?.boundStudentId(identity.id);
    if (!studentId) throw new InteractionError(403, 'LEARNER_UNBOUND', '请先从名单选择学生档案。');
    return { learner, studentId, phase };
  }

  app.addHook('onRequest', async (request, reply) => {
    protectParticipantReply(reply);
    const { origin } = request.headers;
    if (!invitation.host || request.headers.host !== invitation.host || !sameSubnet(request.ip, binding) ||
        (origin !== undefined && origin !== 'http://' + invitation.host)) {
      return reply.code(403).send({ code: 'FORBIDDEN', message: '请使用本场局域网加入地址。' });
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AssignmentError || error instanceof LearnerError) {
      return reply.code(error.statusCode).send({ code: error.code, message: error.message });
    }
    return participantError(error, reply);
  });

  registerParticipantPage(app, 'lan');
  registerStudentCourseRoutes(app, { authenticate: request => { requireIdentity(request); meeting(); },
    current: view.layout, assets: view.backgroundAssets, pdf: view.renderPdfPage, word: view.renderWordPage });
  core.register(app, {
    capacityMessage: '本次局域网入口已达到临时加入上限。',
    afterQuestion: (participant, question) => {
      view.bot?.onQuestionSubmitted(id, question, participant.profile?.name);
    },
    afterIdentify: participant => {
      view.bot?.onParticipantIdentified(id, participant.id, participant.profile?.name ?? '');
    },
    realtimeSignature(meetingId) {
      const layout = view.layout();
      const phase = store.visibleReadMeeting(meetingId).phase;
      const captionsRevision = view.readCaptions?.().revision ?? 0;
      const minutesRevision = view.readMinutes?.()?.revision ?? 0;
      const { appearance, frequentSidebar, studentProfileSidebar, captionsEnabled, learnerSidebar,
        minutesSidebar, transcriptSidebar, mobileCourseId, displayCourseId, coursePage } = layout;
      const questionnaireSignature = view.questionnaire?.signature(meetingId) ?? '';
      return `${phase}|${captionsEnabled}|${captionsRevision}|${minutesRevision}|${invitation.learnerEnabled}|${questionnaireSignature}|` +
        `${displayCourseId ?? ''}|${coursePage ?? 1}|` +
        JSON.stringify([appearance, frequentSidebar, studentProfileSidebar, learnerSidebar, minutesSidebar, transcriptSidebar, mobileCourseId]);
    },
    realtimeCaptions() {
      if (!view.layout().captionsEnabled || !view.readCaptions) return null;
      const { revision, partial, final } = view.readCaptions();
      return { revision, partial: partial?.text ?? null, final: final?.text ?? null };
    },
    extendState(state, identity) {
      const layout = view.layout();
      const { appearance, frequentSidebar, studentProfileSidebar, captionsEnabled, learnerSidebar,
        minutesSidebar: minutesStyle, transcriptSidebar: transcriptStyle } = layout;
      const minutes = sharedMinutes(minutesStyle);
      const transcript = sharedTranscript(transcriptStyle);
      const studentId = view.classwork?.boundStudentId(identity.id);
      // 学习生表单是否可填只看后台开关 + 学生绑定；侧栏菜单样式只影响呈现，不作为门槛。
      const learnerAvailable = invitation.learnerEnabled && !!view.learner && !!studentId;
      const minutesSidebar: ParticipantMinutesSidebar | undefined = minutes
        ? { style: minutes.style, revision: minutes.version?.revision ?? null } : undefined;
      const background = appearance.backgroundId ? view.backgroundAssets?.getMetadata(appearance.backgroundId) : undefined;
      const sharedCourse = observeCourse(invitation, layout, view);
      const course = invitation.courseSurface ? sharedCourse?.course ?? null : undefined;
      const bot: ParticipantBotState = view.bot
        ? view.bot.participantState(id, identity.id)
        : { enabled: false, name: botDefaultName, replyEnabled: false, welcome: null };
      const base = {
        ...state,
        bot,
        live: store.liveFeed(id, identity.id),
        // 管理员身份由服务端按已绑定学生实时判定，前端只读展示、不作为鉴权依据。
        isAdmin: !!state.student?.admin,
        appearance: isBackgroundImage(background) ? appearance : { ...appearance, backgroundId: null },
        frequentSidebar,
        classwork: view.classwork?.status(identity.id) ?? null,
        questionnaire: view.questionnaire ? view.questionnaire.participantState(id, identity.id, studentId ?? null) : null,
        studentProfileSidebar: view.readStudentProfile && studentId ? studentProfileSidebar : null,
        ...(captionsEnabled && view.readCaptions ? { captionsEnabled: true } : {}),
        ...(minutesSidebar ? { minutesSidebar } : {}),
        ...(transcript ? { transcriptSidebar: transcript.style } : {}),
        ...(learnerAvailable ? { learnerProfile: true } : {}),
        ...(learnerAvailable && learnerSidebar ? { learnerSidebar } : {}),
        ...(course !== undefined ? { course } : {}),
        // 电脑端左栏只读镜像讲台当前课件（不依赖手机课件共享开关）；非课件/无课件为 null。
        stageCourse: resolveStageCourse(layout, view.backgroundAssets, { pdf: !!view.renderPdfPage, word: !!view.renderWordPage }),
        ...(course?.kind === 'video' ? { videoPlayback: invitation.videoPlayback.read() } : {}),
        ...(sharedCourse?.pages ? { pdfPage: sharedCourse.pages.page, pdfPageRevision: sharedCourse.pages.revision } : {}),
      };
      return base;
    },
  });

  app.get('/api/participant/captions', (request): ParticipantCaptions => {
    requireIdentity(request);
    meeting();
    if (!view.layout().captionsEnabled || !view.readCaptions) {
      throw new InteractionError(404, 'CAPTIONS_UNAVAILABLE', '本场未开启手机实时字幕。');
    }
    const { revision, partial, final } = view.readCaptions();
    return { revision, partial: partial?.text ?? null, final: final?.text ?? null };
  });

  app.get('/api/participant/minutes', (request): { version: ParticipantMinutesVersion | null } => {
    requireIdentity(request);
    // 会后只读：已加入的手机在会议结束后仍可读取纪要与成文总结。
    store.visibleReadMeeting(invitation.meetingId);
    const version = view.readMinutes?.();
    if (!version) return { version: null };
    const { text, updatedAt, revision, summary, phases } = version;
    // 会中阶段纪要与大屏同源（readVersion 已附上 phases），不再只下发一行增量 text；
    // 成文总结与会中阶段同时存在时都下发给手机端渲染。
    return { version: {
      text, updatedAt, revision,
      ...(summary ? { summary } : {}),
      ...(phases?.length ? { phases } : {}),
    } };
  });

  app.get<{ Querystring: { after?: unknown } }>('/api/participant/transcript', (request): ParticipantTranscriptPage => {
    requireIdentity(request);
    meeting();
    const transcript = sharedTranscript(view.layout().transcriptSidebar);
    if (!transcript) throw new InteractionError(404, 'TRANSCRIPT_UNAVAILABLE', '本场暂未向手机分享会议实录。');
    const after = readCursor(request.query.after ?? '0', '会议实录分页位置无效。');
    const { segments, incomplete } = transcript.read(after, transcriptPageSize + 1);
    const page = segments.slice(0, transcriptPageSize);
    return {
      segments: page.map(({ startMs, endMs, text }) => ({ startMs, endMs, text })),
      nextAfterMs: segments.length > transcriptPageSize ? page[transcriptPageSize - 1].endMs : null,
      incomplete,
    };
  });

  app.get('/api/participant/student-profile', (request): ParticipantStudentProfile => {
    const identity = requireIdentity(request);
    meeting();
    const studentId = view.classwork?.boundStudentId(identity.id);
    // 我的档案姓名班级只看学生绑定，不再依赖放映方案的侧栏菜单勾选项。
    const profile = studentId ? view.readStudentProfile?.(studentId) : null;
    if (!profile) throw new InteractionError(404, 'STUDENT_PROFILE_UNAVAILABLE', '本场学生档案暂不可查看。');
    return profile;
  });

  app.get('/api/participant/learner/profile', (request): ParticipantLearnerProfile => {
    const { learner, studentId, phase } = requireLearner(request);
    const record = learner.read(id, studentId);
    // 课间休息只读：学习生作业只在点名上课中（running）可编辑。
    return { record: record ? publicLearner(record) : null, canEdit: phase === 'running' };
  });

  app.put('/api/participant/learner/profile', { bodyLimit: 32 * 1024 }, (request): LearnerSubmission => {
    const { learner, studentId, phase } = requireLearner(request);
    if (phase === 'paused') {
      throw new InteractionError(409, 'INTERACTION_PAUSED', '课间休息中，上课后再保存。');
    }
    if (phase !== 'running') {
      throw new InteractionError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
    }
    return publicLearner(learner.save(id, studentId, request.body));
  });

  app.get('/api/participant/learner', (request): { record: LearnerSubmission | null } => {
    const { learner, studentId } = requireLearner(request);
    const record = learner.read(id, studentId);
    return { record: record ? publicLearner(record) : null };
  });

  const classwork = view.classwork;
  if (classwork) {
    const path = '/api/participant/classwork';
    const requireClassworkWrite = (request: FastifyRequest) => {
      const identity = requireIdentity(request);
      // 课间休息不接收作业提交；结束后同样拒绝。
      const { phase } = meeting();
      if (phase === 'paused') throw new InteractionError(409, 'INTERACTION_PAUSED', '课间休息中，上课后再提交。');
      if (phase !== 'running') throw new InteractionError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
      return identity.id;
    };
    app.get<{ Querystring: { page?: unknown } }>(path, (request) => {
      const identity = requireIdentity(request);
      meeting();
      const value = request.query.page ?? '1';
      const page = typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : 0;
      return classwork.list(identity.id, page);
    });
    app.post(path, { bodyLimit: 32 * 1024 }, (request) => {
      const participantId = requireClassworkWrite(request);
      const fields = ['clientSubmissionId', 'title', 'body'];
      if (request.body && typeof request.body === 'object' && Object.hasOwn(request.body, 'publicationId')) fields.push('publicationId');
      const { clientSubmissionId, title, body, publicationId } = readFields(request.body, fields, '请检查作业提交字段。');
      return classwork.submit(participantId, clientSubmissionId, title, body, publicationId);
    });

    // 管理员用同一个扫码身份发布作业卡。角色由服务端按已绑定学生实时判定，
    // 前端传来的 isAdmin 一律不采信；管理员跳过 classwork 学生绑定，故走 identity.studentId。
    const requireAdmin = (request: FastifyRequest) => {
      const identity = requireIdentity(request);
      const current = meeting();
      // 课间休息不接收发布/撤回：只有上课中（running）可写。
      if (current.phase === 'paused') {
        throw new InteractionError(409, 'INTERACTION_PAUSED', '课间休息中，上课后再操作。');
      }
      if (current.phase !== 'running') {
        throw new InteractionError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
      }
      if (!identity.studentId || !view.isAdmin?.(identity.studentId)) {
        throw new InteractionError(403, 'ADMIN_REQUIRED', '仅管理员可发布作业卡。');
      }
      return identity.id;
    };
    app.get(path + '/publication', (request) => {
      requireAdmin(request);
      const publications = classwork.publications();
      return { publication: publications[0] ?? null, publications };
    });
    app.post(path + '/publication', { bodyLimit: 32 * 1024 }, (request) => {
      requireAdmin(request);
      const { title, instructions } = readFields(request.body, ['title', 'instructions'], '请检查作业题目和要求。');
      if (typeof title !== 'string' || typeof instructions !== 'string' || !title.trim() || !instructions.trim()) {
        throw new InteractionError(400, 'INVALID_REQUEST', '请填写作业题目和要求。');
      }
      // 管理员发布即视为开放本场随堂作业，确保学生手机端能收到题目要求。
      if (!classwork.enabled()) classwork.setEnabled(true);
      classwork.publish(title, instructions);
      const publications = classwork.publications();
      return { publication: publications[0] ?? null, publications };
    });
    app.delete(path + '/publication', (request) => {
      requireAdmin(request);
      const { publicationId } = readFields(request.body, ['publicationId'], '请检查作业题目编号。');
      if (typeof publicationId !== 'string') throw new InteractionError(400, 'INVALID_REQUEST', '作业题目编号无效。');
      classwork.withdraw(publicationId);
      const publications = classwork.publications();
      return { publication: publications[0] ?? null, publications };
    });
  }

  if (view.questionnaire) {
    registerParticipantQuestionnaireRoutes(app, {
      store: view.questionnaire,
      meetingId: () => id,
      phase: () => meeting().phase,
      authenticate: request => {
        const identity = requireIdentity(request);
        const studentId = view.classwork
          ? view.classwork.boundStudentId(identity.id)
          : identity.studentId ?? null;
        const student = studentId ? view.resolveStudent?.(studentId) ?? null : null;
        return {
          participantId: identity.id,
          studentId,
          name: student?.name ?? identity.profile?.name ?? '',
          className: student?.className ?? identity.profile?.className ?? '',
        };
      },
    });
  }

  app.get<{ Querystring: { offset?: unknown } }>('/api/participant/frequent-questions', (request): ParticipantFrequentQuestionPage => {
    const participant = requireIdentity(request);
    meeting();
    // 提问点赞是与大屏互动的核心能力，首屏常驻可用，不再受侧栏样式开关控制
    // （与纪要首屏常驻的处理一致）。公网匿名入口走 cloud-public-interaction，仍不提供点赞。
    const offset = readCursor(request.query.offset ?? '0', '高频问题分页位置无效。');
    const { groups, hasMore } = store.frequentQuestionsForParticipant(id, participant.id, offset);
    return {
      groups: groups.map(({ text, participantCount, questionId, voted, authorName, authorAvatar, bot }) => ({
        text, participantCount, ...(questionId ? { questionId } : {}),
        ...(authorName ? { authorName } : {}), ...(authorAvatar ? { authorAvatar } : {}), voted: !!voted,
        ...(bot ? { bot: true as const } : {}),
      })),
      hasMore,
    };
  });

  app.get<{ Querystring: { offset?: unknown } }>('/api/participant/frequent-reflections', (request): ParticipantFrequentReflectionPage => {
    const participant = requireIdentity(request);
    meeting();
    const offset = readCursor(request.query.offset ?? '0', '热门心得分页位置无效。');
    return store.frequentReflectionsForParticipant(id, participant.id, offset);
  });

  function backgroundUnavailable(): never {
    throw new InteractionError(404, 'BACKGROUND_UNAVAILABLE', '本场手机背景图不可用。');
  }

  function requireCurrentBackground(request: FastifyRequest, assetId: string) {
    requireIdentity(request);
    meeting();
    if (!participantUuid.test(assetId) || view.layout().appearance.backgroundId !== assetId) backgroundUnavailable();
  }

  app.get<{ Params: { assetId: string } }>('/api/participant/background/:assetId', { exposeHeadRoute: false }, async (request, reply) => {
    const { assetId } = request.params;
    requireCurrentBackground(request, assetId);
    const content = await view.backgroundAssets?.openContent(assetId);
    let stream: ReadStream | undefined;
    try {
      requireCurrentBackground(request, assetId);
      if (!content || !isBackgroundImage(content.asset)) backgroundUnavailable();
      const { asset, file } = content;
      if (reply.raw.destroyed) {
        await file.close();
        return reply;
      }
      stream = file.createReadStream();
      return reply.type(asset.mime).header('Content-Length', asset.size).send(stream);
    } catch (error) {
      stream?.destroy();
      await content?.file.close();
      throw error;
    }
  });

  function requireCurrentCourse(request: FastifyRequest, grantId: string) {
    requireIdentity(request);
    meeting();
    if (!invitation.courseSurface || !participantUuid.test(grantId)) courseUnavailable();
    const grant = observeCourse(invitation, view.layout(), view);
    if (!grant || grant.course.id !== grantId) courseUnavailable();
    return grant;
  }

  app.get<{ Params: { grantId: string }; Querystring: { page?: unknown } }>(
    '/api/participant/course/:grantId', { exposeHeadRoute: false }, async (request, reply) => {
      const { grantId } = request.params;
      const grant = requireCurrentCourse(request, grantId);
      const page = request.query.page === undefined ? grant.pages?.page ?? 1 : parseCoursePage(request.query.page);
      const pageSignal = grant.pages?.pageController.signal;
      const checkPage = () => {
        if (grant.pages && (grant.pages.page !== page || pageSignal?.aborted)) coursePageChanged();
      };
      checkPage();
      const disconnect = new AbortController();
      const abort = () => disconnect.abort();
      const cleanup = () => reply.raw.off('close', abort);
      const signal = AbortSignal.any([disconnect.signal, grant.controller.signal, ...(pageSignal ? [pageSignal] : [])]);
      reply.raw.once('close', abort);
      let content: Awaited<ReturnType<BackgroundAssets['openContent']>>;
      let stream: ReadStream | undefined;
      try {
        content = await view.backgroundAssets?.openContent(grant.assetId);
        if (reply.raw.destroyed || disconnect.signal.aborted) return reply;
        requireCurrentCourse(request, grantId);
        checkPage();
        if (!content || courseKind(content.asset, view) !== grant.course.kind) courseUnavailable();
        if (isPagedCourse(grant.course.kind)) {
          const { png, pageCount } = await renderCoursePage(view, content, page, signal);
          if (reply.raw.destroyed || disconnect.signal.aborted) return reply;
          requireCurrentCourse(request, grantId);
          checkPage();
          return reply.type('image/png').header('X-Pdf-Pages', pageCount).send(png);
        }
        const { file, asset } = content;
        stream = file.createReadStream();
        stream.once('close', cleanup);
        addAbortSignal(signal, stream);
        return reply.type(grant.course.kind === 'text' ? 'text/plain; charset=utf-8' : asset.mime)
          .header('Content-Length', asset.size).send(stream);
      } catch (error) {
        stream?.destroy();
        if (reply.raw.destroyed || disconnect.signal.aborted) return reply;
        requireCurrentCourse(request, grantId);
        checkPage();
        throw error;
      } finally {
        if (!stream) {
          cleanup();
          await content?.file.close();
        }
      }
    },
  );

  app.post('/api/participant/danmaku', (request) => {
    const identity = requireIdentity(request);
    const { clientMessageId, text } = readParticipantMessage(request);
    const message = view.sendDanmaku(identity.id, clientMessageId, text, meeting().phase);
    identity.lastSeenAt = now();
    return message;
  });
  return app;
}

export function createLanInteraction(
  store: Store,
  bindings = currentLanBindings,
  now: () => number = () => performance.now(),
  presentation: Presentation = {},
) {
  let active: Active | undefined;
  let pending = Promise.resolve();
  const danmaku = createDanmakuQueue(now);
  const danmakuSpeeds = presentation.danmakuSpeeds ?? (() => ({ display: 'normal', mobile: 'normal' }));

  function serialize<T>(operation: () => Promise<T>) {
    const result = pending.then(operation);
    pending = result.then(() => {}, () => {});
    return result;
  }

  async function closeActive() {
    const previous = active;
    if (!previous) return;
    active = undefined;
    previous.invitation.closed = true;
    previous.invitation.identities.clear();
    revokeCourse(previous.invitation);
    await previous.server.close();
  }

  function openMeeting(id: string) {
    try {
      return store.publicMeeting(id);
    } catch (error) {
      if (!(error instanceof InteractionError) || error.statusCode !== 410) throw error;
      return null;
    }
  }

  function activeEntry(meetingId: string) {
    return active?.invitation.meetingId === meetingId && openMeeting(meetingId) ? active : undefined;
  }

  function currentCourse(current: Active) {
    const { invitation } = current;
    if (!invitation.courseSurface) return undefined;
    return observeCourse(invitation, presentation.layout?.(invitation.meetingId), presentation);
  }

  function verifyEntryVersion(current: Active, entryVersion?: string) {
    if (entryVersion !== undefined && entryVersion !== current.entry.qrVersion) {
      throw new InteractionError(409, 'INTERACTION_ENTRY_CHANGED', '本场局域网入口已更换，请重新读取。');
    }
  }

  function snapshot(meetingId: string): InteractionEntrySnapshot {
    const current = activeEntry(meetingId);
    if (!current) return { entry: null, metrics: null, raiseEnabled: store.raiseEnabled(meetingId) };
    const observedAt = now();
    const metrics: InteractionMetrics = { online: 0, interacting: 0, submitted: store.submittedCount(meetingId) };
    for (const identity of current.invitation.identities.values()) {
      if (observedAt - identity.lastSeenAt >= onlineWindowMs) continue;
      metrics.online += 1;
      if (identity.hasInteracted) metrics.interacting += 1;
    }
    const onlineParticipants = collectOnlineParticipants(current.invitation.identities, observedAt, onlineWindowMs,
      presentation.resolveStudent, store.interactionActivity(meetingId));
    if (onlineParticipants.length) metrics.onlineParticipants = onlineParticipants;
    const { transcriptShared, learnerEnabled, courseSurface } = current.invitation;
    const grant = currentCourse(current);
    const course = grant?.course;
    return { entry: current.entry, metrics, transcriptShared, learnerEnabled,
      raiseEnabled: store.raiseEnabled(meetingId),
      courseFollowing: courseSurface === 'display',
      ...(courseSurface ? { courseSurface } : {}),
      ...(course?.kind === 'video' ? { videoGrantId: course.id } : {}),
      ...(grant?.pages ? {
        pdfGrantId: grant.course.id,
        pdfAssetId: grant.assetId,
        pdfPage: grant.pages.page,
        pdfPageRevision: grant.pages.revision,
        pdfWriteVersion: grant.pages.version,
      } : {}),
    };
  }

  function setEntryOption(meetingId: string, entryVersion: string,
    field: 'transcriptShared' | 'learnerEnabled', enabled: boolean) {
    const current = activeEntry(meetingId);
    if (!current) closedEntry();
    verifyEntryVersion(current, entryVersion);
    current.invitation[field] = enabled;
    return snapshot(meetingId);
  }

  /** 举手提问开关持久化在 store（重启保留），入口仍校验当前 qrVersion。 */
  function applyRaiseSetting(meetingId: string, entryVersion: string, enabled: boolean) {
    const current = activeEntry(meetingId);
    if (!current) closedEntry();
    verifyEntryVersion(current, entryVersion);
    store.setRaiseEnabled(meetingId, enabled);
    return snapshot(meetingId);
  }

  function setCourseSharing(meetingId: string, entryVersion: string, surface: Surface, enabled: boolean) {
    const current = activeEntry(meetingId);
    if (!current) closedEntry();
    verifyEntryVersion(current, entryVersion);
    const { invitation } = current;
    const currentSurface = invitation.courseSurface;
    const nextSurface = enabled ? surface : currentSurface === surface ? undefined : currentSurface;
    if (currentSurface !== nextSurface) {
      invitation.courseSurface = nextSurface;
      revokeCourse(invitation);
    }
    return snapshot(meetingId);
  }

  return {
    interfaces: () => bindings().map(({ name, address }) => ({ name, address })),

    classwork(meetingId: string, entryVersion?: string) {
      const current = activeEntry(meetingId);
      if (!current?.classwork) closedEntry();
      verifyEntryVersion(current, entryVersion);
      return current.classwork;
    },

    entry(meetingId: string): InteractionEntry | null {
      return activeEntry(meetingId)?.entry ?? null;
    },

    snapshot,

    setTranscriptShare(meetingId: string, entryVersion: string, enabled: boolean): InteractionEntrySnapshot {
      return setEntryOption(meetingId, entryVersion, 'transcriptShared', enabled);
    },

    setLearnerEnabled(meetingId: string, entryVersion: string, enabled: boolean): InteractionEntrySnapshot {
      return setEntryOption(meetingId, entryVersion, 'learnerEnabled', enabled);
    },

    setRaiseEnabled(meetingId: string, entryVersion: string, enabled: boolean): InteractionEntrySnapshot {
      return applyRaiseSetting(meetingId, entryVersion, enabled);
    },

    setCourseFollowing(meetingId: string, entryVersion: string, enabled: boolean): InteractionEntrySnapshot {
      return setCourseSharing(meetingId, entryVersion, 'display', enabled);
    },

    setMobileCourseSharing(meetingId: string, entryVersion: string, enabled: boolean): InteractionEntrySnapshot {
      return setCourseSharing(meetingId, entryVersion, 'mobile', enabled);
    },

    refreshCourse(meetingId: string) {
      const current = activeEntry(meetingId);
      if (current) currentCourse(current);
    },

    publishVideoPlayback(meetingId: string, sample: VideoPlaybackSample) {
      const current = activeEntry(meetingId);
      if (!current) closedEntry();
      verifyEntryVersion(current, sample.entryVersion);
      const grant = currentCourse(current);
      if (grant?.course.kind !== 'video' || grant.assetId !== sample.assetId || grant.course.id !== sample.grantId) courseUnavailable();
      current.invitation.videoPlayback.publish(sample);
      return { accepted: true } as const;
    },

    // PDF and Word share the existing page synchronization endpoint.
    async publishPdfPage(meetingId: string, selection: PdfPageSelection, disconnect: AbortSignal): Promise<PdfPageResult> {
      const { entryVersion, assetId, grantId, page, expectedVersion, sourceId, sequence } = selection;
      function requireGrant() {
        const current = activeEntry(meetingId);
        if (!current) closedEntry();
        verifyEntryVersion(current, entryVersion);
        const grant = currentCourse(current);
        if (!grant?.pages || grant.assetId !== assetId || grant.course.id !== grantId) courseUnavailable();
        return { grant, pages: grant.pages };
      }
      const { grant, pages } = requireGrant();
      const isWord = grant.course.kind === 'word';
      function requireConnected() {
        if (disconnect.aborted) throw new InteractionError(499, 'PDF_PAGE_CANCELLED', `${isWord ? 'Word' : 'PDF'} 页码更新已取消。`);
      }
      requireConnected();
      const { lastWrite, pending } = pages;
      const sameSource = lastWrite?.sourceId === sourceId;
      if ((sameSource && sequence <= lastWrite.sequence) || (pending?.sourceId === sourceId && sequence <= pending.sequence)) {
        coursePageChanged();
      }
      // Rapid changes can share an older base while this preview's own confirmations are in flight.
      const continuesOwnWrites = sameSource && expectedVersion >= lastWrite.baseVersion && (!pending || pending.sourceId === sourceId);
      if (expectedVersion > pages.version || (expectedVersion < pages.version && !continuesOwnWrites)) coursePageChanged();

      pending?.controller.abort();
      const update = { sourceId, sequence, controller: new AbortController() };
      pages.pending = update;
      const signal = AbortSignal.any([grant.controller.signal, update.controller.signal, disconnect]);
      function requireCurrentUpdate() {
        requireGrant();
        if (update.controller.signal.aborted) coursePageChanged();
        requireConnected();
      }
      let content: Awaited<ReturnType<BackgroundAssets['openContent']>>;
      try {
        requireCurrentUpdate();
        if (page !== pages.page) {
          content = await presentation.backgroundAssets?.openContent(assetId);
          requireCurrentUpdate();
          if (!content || courseKind(content.asset, presentation) !== grant.course.kind) courseUnavailable();
          const { pageCount } = await renderCoursePage(presentation, content, page, signal);
          requireCurrentUpdate();
          if (page > pageCount) {
            throw new InteractionError(404, isWord ? 'WORD_PREVIEW_PAGE_NOT_FOUND' : 'PDF_PREVIEW_PAGE_NOT_FOUND',
              `该 ${isWord ? 'Word' : 'PDF'} 页码不存在。`);
          }
          pages.pageController.abort();
          pages.pageController = new AbortController();
          pages.page = page;
          pages.revision += 1;
        }
        pages.lastWrite = { sourceId, sequence, baseVersion: sameSource ? lastWrite.baseVersion : pages.version };
        pages.version += 1;
        return { page: pages.page, revision: pages.revision, version: pages.version };
      } catch (error) {
        requireCurrentUpdate();
        throw error;
      } finally {
        if (pages.pending === update) pages.pending = undefined;
        await content?.file.close();
      }
    },

    playback(meetingId: string, surface: Surface) {
      const current = openMeeting(meetingId);
      if (!current) return null;
      danmaku.transition(meetingId, current.phase === 'draft' ? 'ended' : current.phase);
      return danmaku.read(meetingId, surface, danmakuSpeeds(meetingId));
    },

    syncDanmakuPhase(meetingId: string) {
      const phase = openMeeting(meetingId)?.phase;
      danmaku.transition(meetingId, phase === 'draft' || !phase ? 'ended' : phase);
    },

    /** 学伴 / 欢迎系统弹幕：只在讲台授课中进入队列（独立 2s 节流）；未开始 / 课间 / 结束返回 false。 */
    sendSystemDanmaku(meetingId: string, text: string, kind: 'reply' | 'welcome'): boolean {
      const meeting = openMeeting(meetingId);
      if (!meeting || meeting.phase !== 'running') return false;
      danmaku.transition(meetingId, 'running');
      return danmaku.enqueueSystem(meetingId, text, kind);
    },

    start(meetingId: string, address: string) {
      return serialize(async () => {
        store.publicMeeting(meetingId);
        if (active?.invitation.meetingId === meetingId) {
          if (active.entry.address === address) return active.entry;
          throw new InteractionError(409, 'INTERACTION_ALREADY_OPEN', '请先关闭本场入口，再切换局域网地址。');
        }
        const binding = bindings().find(candidate => candidate.address === address);
        if (!binding) throw new InteractionError(400, 'INTERACTION_ADDRESS', '请选择当前主机可用的局域网地址。');
        await closeActive();
        // 未主动关闭入口时复用持久化 invite 与 qrVersion：重启后二维码稳定、手机 token 有效。
        const saved = store.loadEntry('lan', meetingId);
        const reusable = saved && saved.location === address;
        const { invite, invitation: participantInvitation } = createParticipantInvitation(meetingId, reusable ? saved.invite : undefined);
        const invitation: Invitation = {
          ...participantInvitation, host: '', closed: false,
          transcriptShared: false, learnerEnabled: true,
          videoPlayback: createVideoPlayback(now),
        };
        const classwork = presentation.classwork?.(meetingId);
        const { readCaptions, readMinutes, readTranscript } = presentation;
        const server = createParticipantServer(binding, invitation, store, now, {
          layout: () => presentation.layout?.(meetingId) ?? defaultParticipantLayout,
          backgroundAssets: presentation.backgroundAssets,
          classwork,
          questionnaire: presentation.questionnaire,
          studentRoster: presentation.studentRoster,
          isAdmin: presentation.isAdmin,
          resolveStudent: presentation.resolveStudent,
          learner: presentation.learner,
          renderPdfPage: presentation.renderPdfPage,
          renderWordPage: presentation.renderWordPage,
          bot: presentation.bot,
          readStudentProfile: presentation.readStudentProfile,
          readCaptions: readCaptions ? () => readCaptions(meetingId) : undefined,
          readMinutes: readMinutes ? () => readMinutes(meetingId) : undefined,
          readTranscript: readTranscript ? (after, limit) => readTranscript(meetingId, after, limit) : undefined,
          sendDanmaku(participantId, clientMessageId, text, phase) {
            danmaku.transition(meetingId, phase === 'draft' ? 'ended' : phase);
            return danmaku.submit(meetingId, participantId, clientMessageId, text, danmakuSpeeds(meetingId));
          },
        });
        // 端口沿用上次入口：手机上的旧链接带着 host:port，换端口就等于换地址、必须重扫。
        const previousPort = reusable ? Number(new URL(saved.url).port) : 0;
        const port = Number.isInteger(previousPort) && previousPort > 0 && await canListen(address, previousPort)
          ? previousPort : 0;
        let listenerAddress: string;
        try {
          listenerAddress = await server.listen({ host: address, port });
        } catch {
          await server.close();
          throw new InteractionError(503, 'INTERACTION_LISTEN_FAILED', '无法在所选地址开启入口，请检查网络后重试。');
        }
        try {
          store.publicMeeting(meetingId);
        } catch (error) {
          await server.close();
          throw error;
        }
        invitation.host = new URL(listenerAddress).host;
        const url = listenerAddress + '/p#' + invite;
        const entry = { address, url, qrVersion: reusable ? saved.qrVersion : randomUUID() };
        active = { invitation, entry, server, classwork };
        // 恢复持久化身份到内存（在线统计与按 participantId 的读取需要同一份映射）。
        for (const identity of store.loadIdentities('lan', meetingId)) {
          invitation.identities.set(identity.tokenDigest, {
            id: identity.participantId, lastSeenAt: now(), hasInteracted: false,
            ...(identity.profile ? { profile: identity.profile } : {}),
            ...(identity.studentId ? { studentId: identity.studentId } : {}),
          });
          // 随堂作业绑定挂在当前入口的内存会话上：重开入口后补回绑定，
          // 已选过学生档案的手机不会忽然变成「未绑定」再让用户重选一次。
          if (identity.studentId) {
            try {
              const occupy = !presentation.isAdmin?.(identity.studentId);
              classwork?.bindDirect(identity.participantId, identity.studentId, { occupy });
            }
            catch { /* 学生已被其他手机占用时保持未绑定，等用户重新选择 */ }
          }
        }
        store.saveEntry('lan', meetingId, { invite, qrVersion: entry.qrVersion, url, location: address });
        return entry;
      });
    },

    stop(meetingId: string) {
      return serialize(async () => {
        // 关闭互动只是停止接入，不作废入口：持久化的邀请码、二维码版本与手机身份全部保留，
        // 重新打开后同一批手机凭既有 token 直接回来，不必重新扫码。
        if (active?.invitation.meetingId === meetingId) await closeActive();
      });
    },

    /** 仅在会议档案被删除时调用：真正作废入口并清空参会身份，避免凭证长期堆积。 */
    forgetMeeting(meetingId: string) {
      return serialize(async () => {
        if (active?.invitation.meetingId === meetingId) await closeActive();
        store.closeEntry('lan', meetingId);
      });
    },

    closeEnded(meetingId: string) {
      // 会后保留入口为只读：已加入手机仍可读纪要与总结；所有写入路由由 publicMeeting 在 ended 阶段拒绝。
      // 入口在新会议 start() 或主持人 stop() 时才真正关闭。
      void meetingId;
      return Promise.resolve();
    },

    /** 管理员手动释放某学生的登录绑定：当前绑定该档案的设备全部回到未选本人状态。 */
    releaseStudent(meetingId: string, studentId: string) {
      const current = activeEntry(meetingId);
      if (!current) return 0;
      let released = 0;
      for (const [tokenDigest, participant] of current.invitation.identities) {
        if (participant.studentId !== studentId) continue;
        current.classwork?.release(participant.id, studentId);
        participant.studentId = undefined;
        participant.profile = undefined;
        store.saveIdentity('lan', meetingId, { tokenDigest, participantId: participant.id });
        released += 1;
      }
      return released;
    },

    shutdown: () => serialize(closeActive),
  };
}
