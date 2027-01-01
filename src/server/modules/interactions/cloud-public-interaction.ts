import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { CaptionState, CaptionTranscript, ParticipantCaptions } from '../../../contracts/captions.ts';
import {
  botDefaultName, type DanmakuSpeeds, type InteractionEntry, type InteractionEntrySnapshot, type InteractionMetrics, type ParticipantBotState,
  type ParticipantCourse, type ParticipantFrequentQuestionPage, type ParticipantMinutesVersion, type ParticipantSidebarStyle,
  type ParticipantStageCourse, type ParticipantStudentOption, type ParticipantStudentProfile, type ParticipantTranscriptPage, type PublicInteractionMeeting,
} from '../../../contracts/interaction.ts';
import type { LearnerSubmission } from '../../../contracts/learner.ts';
import type { NodeOptions, Surface } from '../../../contracts/layout.ts';
import type { createPdfPreview } from '../../adapters/pdf/pdf-preview.ts';
import type { createWordPreview } from '../../adapters/word/word-preview.ts';
import type { createAssetStore } from '../assets/asset-store.ts';
import type { InteractionBotHooks } from './interaction-bot.ts';
import { InteractionError, type createInteractionStore } from './interaction-store.ts';
import {
  collectOnlineParticipants, createParticipantCore, createParticipantInvitation, protectParticipantReply, readFields,
  storePersistence, type Participant, type ParticipantInvitation,
} from './participant-core.ts';
import {
  participantAdminJs, participantClassworkJs, participantCaptionsJs, participantCourseJs, participantCss,
  participantHtml, participantJs, participantLearnerJs, participantQuestionnaireJs, participantStudyCourseJs,
} from './participant-page.ts';
import { registerStudentCourseRoutes, resolveStageCourse } from './student-course-routes.ts';
import { registerParticipantQuestionnaireRoutes } from '../questionnaires/questionnaire-participant.ts';
import type { QuestionnaireStore } from '../questionnaires/questionnaire-store.ts';

type Store = ReturnType<typeof createInteractionStore>;

type ParticipantLayout = {
  appearance: { backgroundColor: string; backgroundId: string | null; inputStyle: NonNullable<NodeOptions['inputStyle']> };
  frequentSidebar: ParticipantSidebarStyle | null;
  studentProfileSidebar: ParticipantSidebarStyle | null;
  minutesSidebar: ParticipantSidebarStyle | null;
  transcriptSidebar: ParticipantSidebarStyle | null;
  learnerSidebar: ParticipantSidebarStyle | null;
  captionsEnabled: boolean;
  displayCourseId: string | null;
  coursePage?: number;
  mobileCourseId: string | null;
};

/** 云端手机端共享视图：全部由主 app 已有读取函数提供，与本机 lan-interaction 同构。 */
export type CloudShareView = {
  layout: (meetingId: string) => ParticipantLayout;
  readCaptions?: (meetingId: string) => CaptionState;
  readMinutes?: (meetingId: string) => ParticipantMinutesVersion | null;
  readTranscript?: (meetingId: string, afterEndMs: number, limit: number) => CaptionTranscript;
  readStudentProfile?: (studentId: string) => ParticipantStudentProfile | null;
  studentRoster?: () => ParticipantStudentOption[];
  resolveStudent?: (studentId: string) => ParticipantStudentOption | null;
  isAdmin?: (studentId: string) => boolean;
  bindStudent?: (participantId: string, studentId: string) => void;
  /** 释放某台手机的学生绑定（管理员手动释放或旧设备超时接管时清理云端绑定映射）。 */
  unbindStudent?: (participantId: string) => void;
  frequentQuestions: (meetingId: string, offset: number) => { groups: Array<{ text: string; participantCount: number }>; hasMore: boolean };
  danmakuSpeeds: (meetingId: string) => DanmakuSpeeds;
  boundStudent: (participantId: string) => string | undefined;
  classworkStatus: (participantId: string) => unknown;
  classwork?: (meetingId: string) => {
    status: (participantId: string) => unknown;
    list: (participantId: string, page: number) => unknown;
    submit: (participantId: string, clientSubmissionId: unknown, title: unknown, body: unknown, publicationId?: unknown) => unknown;
    enabled: () => boolean;
    setEnabled: (enabled: boolean) => void;
    bindDirect: (participantId: string, studentId: string, options?: { occupy?: boolean }) => string;
    release?: (participantId: string, studentId?: string) => void;
    boundStudentId: (participantId: string) => string | null;
    publish: (title: unknown, instructions: unknown) => unknown;
    withdraw: (publicationId: unknown) => void;
    publication: () => unknown;
    publications?: () => unknown[];
  };
  learner?: {
    read: (studentId: string) => { record: LearnerSubmission | null; canEdit: boolean };
    profile: (studentId: string) => ParticipantStudentProfile | null;
    save: (studentId: string, submission: LearnerSubmission) => LearnerSubmission;
  };
  course: (meetingId: string, surface: Surface, layout: ParticipantLayout) => ParticipantCourse | null;
  /** 电脑端左栏课件（讲台当前课件）读取所需的本机资产与 PDF/Word 渲染器；缺省时不提供桌面课件。 */
  courseAssets?: Pick<ReturnType<typeof createAssetStore>, 'getMetadata' | 'openContent'>;
  renderPdfPage?: ReturnType<typeof createPdfPreview>['render'];
  renderWordPage?: ReturnType<typeof createWordPreview>['render'];
  /** AI 学伴旁路（与局域网入口同一实现）。 */
  bot?: InteractionBotHooks;
  /** 问卷调查（管理与手机端共用同一份存储）。 */
  questionnaire?: QuestionnaireStore;
};

type CloudClasswork = NonNullable<CloudShareView['classwork']> extends (...args: never[]) => infer R ? R : never;
type ActiveEntry = {
  invitation: ParticipantInvitation & {
    transcriptShared: boolean;
    learnerEnabled: boolean;
    courseSurface?: Surface;
  };
  entry: InteractionEntry;
  classwork?: CloudClasswork;
};

const maxQuestionsPerWindow = 10;
const questionWindowMs = 10_000;
const onlineWindowMs = 30_000;
const transcriptPageSize = 50;
const publicHtml = participantHtml.toString('utf8').replace('<html ', '<html data-participant-scope="public" ');

function readCursor(value: unknown, invalidMessage: string) {
  const cursor = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(cursor)) throw new InteractionError(400, 'INVALID_SEQUENCE', invalidMessage);
  return cursor;
}

/**
 * 云端单端口沙箱的公网参与者入口。
 * 与本机第二端口实现同构：core + extendState + 共享读取 API 都注册到主应用，
 * 页面挂 /p（hash 携带邀请码）。主持人共享开关通过 setEntryOption 写在同一 invitation 上，
 * 使手机端 state 与主持人设置始终读同一份状态。
 */
export function createCloudPublicInteraction(store: Store, app: FastifyInstance, origin: string,
  now = () => performance.now(), shareCode?: () => string | undefined, view?: CloudShareView) {
  let active: ActiveEntry | undefined;
  let shuttingDown = false;
  const questionsByParticipant = new WeakMap<object, number[]>();

  function requireRunning() {
    if (shuttingDown) throw new InteractionError(503, 'PUBLIC_INTERACTION_UNAVAILABLE', '服务正在关闭，公网入口无法开启。');
  }

  function limitQuestion(participant: object) {
    const at = now();
    const recent = questionsByParticipant.get(participant)?.filter(time => at - time < questionWindowMs) ?? [];
    if (recent.length >= maxQuestionsPerWindow) {
      throw new InteractionError(429, 'PARTICIPANT_QUESTION_RATE', '提问过于频繁，请稍后重试。');
    }
    return () => {
      recent.push(at);
      questionsByParticipant.set(participant, recent);
    };
  }

  function openMeeting(meetingId: string) {
    try { return store.publicMeeting(meetingId); }
    catch (error) {
      if (!(error instanceof InteractionError) || error.statusCode !== 410) throw error;
      return null;
    }
  }

  function revoke() {
    active?.invitation.identities.clear();
    active = undefined;
  }

  function current(): ActiveEntry {
    if (!active) throw new InteractionError(410, 'INTERACTION_CLOSED', '本场加入入口已关闭或失效。');
    return active;
  }

  function entry(meetingId: string) {
    return active?.invitation.meetingId === meetingId && openMeeting(meetingId) ? active.entry : null;
  }

  function snapshot(meetingId: string): InteractionEntrySnapshot & { origin: string } {
    const entryValue = entry(meetingId);
    if (!entryValue || !active) {
      return { entry: null, metrics: null, publicEntryOpen: false, origin, raiseEnabled: store.raiseEnabled(meetingId) };
    }
    const { transcriptShared, learnerEnabled, courseSurface } = active.invitation;
    const observedAt = now();
    const metrics: InteractionMetrics = { online: 0, interacting: 0, submitted: store.submittedCount(meetingId) };
    for (const identity of active.invitation.identities.values()) {
      if (observedAt - identity.lastSeenAt >= onlineWindowMs) continue;
      metrics.online += 1;
      if (identity.hasInteracted) metrics.interacting += 1;
    }
    const onlineParticipants = collectOnlineParticipants(active.invitation.identities, observedAt, onlineWindowMs,
      view?.resolveStudent, store.interactionActivity(meetingId));
    if (onlineParticipants.length) metrics.onlineParticipants = onlineParticipants;
    return {
      entry: entryValue, publicEntryOpen: true, metrics, origin,
      transcriptShared, learnerEnabled, raiseEnabled: store.raiseEnabled(meetingId),
      ...(courseSurface ? { courseSurface, courseFollowing: courseSurface === 'display' } : {}),
    };
  }

  function verifyVersion(entryVersion?: string) {
    if (entryVersion !== undefined && entryVersion !== current().entry.qrVersion) {
      throw new InteractionError(409, 'INTERACTION_ENTRY_CHANGED', '本场入口已更换，请重新读取。');
    }
  }

  function setOption(_meetingId: string, entryVersion: string | undefined,
    key: 'transcriptShared' | 'learnerEnabled', enabled: boolean): InteractionEntrySnapshot {
    verifyVersion(entryVersion);
    current().invitation[key] = enabled;
    return snapshot(current().invitation.meetingId);
  }

  function setCourseSurface(_meetingId: string, entryVersion: string | undefined, surface: Surface | undefined): InteractionEntrySnapshot {
    verifyVersion(entryVersion);
    current().invitation.courseSurface = surface;
    return snapshot(current().invitation.meetingId);
  }

  let requireIdentity: (request: FastifyRequest) => Participant = () => {
    throw new InteractionError(410, 'INTERACTION_CLOSED', '入口尚未就绪。');
  };

  function extendState(state: { meeting: PublicInteractionMeeting; questions: ReturnType<Store['ownQuestions']> }, participant: Participant) {
    if (!view || !active) return state;
    const meetingId = active.invitation.meetingId;
    const layout = view.layout(meetingId);
    const studentId = view.boundStudent(participant.id);
    // 纪要与成文总结对已加入手机始终可读，无共享开关；style 缺省时给出默认样式。
    const minutes = view.readMinutes ? view.readMinutes(meetingId) : undefined;
    const minutesStyle = layout.minutesSidebar ?? 'icons';
    const captions = layout.captionsEnabled && view.readCaptions ? view.readCaptions(meetingId) : undefined;
    const learnerAvailable = active.invitation.learnerEnabled && !!studentId && !!view.learner;
    // 学习生入口只由后台开关 + 已绑定学生决定；侧栏样式不再作为二次门槛。
    const course = active.invitation.courseSurface ? view.course(meetingId, active.invitation.courseSurface, layout) : null;
    const stageCourse: ParticipantStageCourse | null = view.courseAssets
      ? resolveStageCourse(layout, view.courseAssets, { pdf: !!view.renderPdfPage, word: !!view.renderWordPage })
      : null;
    const transcriptShared = active.invitation.transcriptShared && layout.transcriptSidebar;
    const classwork = active && view.classwork ? view.classwork(meetingId) : undefined;
    const boundForQuestionnaire = active && view.classwork ? view.classwork(meetingId).boundStudentId(participant.id) : null;
    const bot: ParticipantBotState = view.bot
      ? view.bot.participantState(meetingId, participant.id)
      : { enabled: false, name: botDefaultName, replyEnabled: false, welcome: null };
    const base = {
      ...state,
      bot,
      live: store.liveFeed(meetingId, participant.id),
      // 管理员身份由服务端按已绑定学生实时判定，前端只读展示。
      isAdmin: !!studentId && !!view.isAdmin?.(studentId),
      appearance: layout.appearance,
      frequentSidebar: layout.frequentSidebar,
      classwork: classwork ? classwork.status(participant.id) : view.classworkStatus(participant.id),
      questionnaire: view.questionnaire
        ? view.questionnaire.participantState(meetingId, participant.id, boundForQuestionnaire ?? null) : null,
      studentProfileSidebar: studentId && view.readStudentProfile ? layout.studentProfileSidebar : null,
      ...(captions && captions.status !== 'error' ? { captionsEnabled: true } : {}),
      ...(minutes !== undefined ? { minutesSidebar: { style: minutesStyle, revision: minutes?.revision ?? null } } : {}),
      ...(transcriptShared ? { transcriptSidebar: layout.transcriptSidebar } : {}),
      ...(learnerAvailable ? { learnerProfile: true } : {}),
      ...(learnerAvailable && layout.learnerSidebar ? { learnerSidebar: true } : {}),
      ...(course ? { course } : {}),
      stageCourse,
      ...(course?.kind === 'video' ? { videoPlayback: { position: 0, playing: false } } : {}),
    };
    return base;
  }

  function register() {
    app.addHook('onRequest', async (request, reply) => {
      const pathname = request.url.split('?')[0] ?? '';
      if (pathname === '/p' || pathname.startsWith('/api/participant/') || pathname.startsWith('/participant') || pathname.startsWith('/avatars/')) {
        protectParticipantReply(reply);
      }
    });
    app.get('/p', (_request, reply) => reply.type('text/html; charset=utf-8').send(publicHtml));
    app.get('/participant.css', (_request, reply) => reply.type('text/css; charset=utf-8').send(participantCss));
    app.get('/participant.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantJs));
    app.get('/participant-classwork.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantClassworkJs));
    app.get('/participant-questionnaire.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantQuestionnaireJs));
    app.get('/participant-captions.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantCaptionsJs));
    app.get('/participant-learner.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantLearnerJs));
    app.get('/participant-course.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantCourseJs));
    app.get('/participant-study-course.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantStudyCourseJs));
    app.get('/participant-admin.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantAdminJs));

    const core = createParticipantCore(store, () => active?.invitation, now, view?.studentRoster ? {
      roster: view.studentRoster,
      has: studentId => (view.resolveStudent?.(studentId) ?? view.studentRoster?.().find(student => student.id === studentId)) != null,
      ...(view.resolveStudent ? { resolve: view.resolveStudent } : {}),
      ...(view.isAdmin ? { isAdmin: view.isAdmin } : {}),
      onBind: (participantId, studentId) => {
        // 管理员同样绑定到作业会话（能收作业卡、查看与提交），但不占用学生作业名额。
        view.bindStudent?.(participantId, studentId);
        if (active) {
          try {
            view.classwork?.(active.invitation.meetingId).bindDirect(participantId, studentId, { occupy: !view.isAdmin?.(studentId) });
          } catch { /* 同一学生已被其他手机会话占用：身份仍绑定，作业按未绑定处理 */ }
        }
      },
      release: (participantId, studentId) => {
        view?.unbindStudent?.(participantId);
        if (active) {
          try { view?.classwork?.(active.invitation.meetingId).release?.(participantId, studentId); } catch { /* 忽略释放失败 */ }
        }
      },
    } : undefined, storePersistence(store, 'public', () => active?.invitation.meetingId));
    core.register(app, {
      capacityMessage: '本次公网入口已达到临时加入上限。',
      beforeQuestionInsert: limitQuestion,
      afterQuestion: (participant, question) => {
        if (active) view?.bot?.onQuestionSubmitted(active.invitation.meetingId, question, participant.profile?.name);
      },
      afterIdentify: participant => {
        if (active) view?.bot?.onParticipantIdentified(active.invitation.meetingId, participant.id, participant.profile?.name ?? '');
      },
      extendState: view ? extendState : undefined,
      realtimeSignature: view ? meetingId => {
        const layout = view.layout(meetingId);
        const phase = store.visibleReadMeeting(meetingId).phase;
        const captionsRevision = view.readCaptions?.(meetingId).revision ?? 0;
        const minutesRevision = view.readMinutes?.(meetingId)?.revision ?? 0;
        const { appearance, frequentSidebar, studentProfileSidebar, captionsEnabled, learnerSidebar,
          minutesSidebar, transcriptSidebar, mobileCourseId, displayCourseId, coursePage } = layout;
        // 随堂作业的发布/撤回/开关也纳入实时签名：发布后立即推送手机，而不是等下一轮 5 秒轮询。
        const classwork = view.classwork?.(meetingId);
        const classworkSignature = classwork
          ? `${classwork.enabled() ? 1 : 0}:${(classwork.publications?.() ?? []).map(item => (item as { id?: string }).id ?? '').join(',')}`
          : '';
        const questionnaireSignature = view.questionnaire?.signature(meetingId) ?? '';
        return `${phase}|${captionsEnabled}|${captionsRevision}|${minutesRevision}|${classworkSignature}|${questionnaireSignature}|` +
          `${displayCourseId ?? ''}|${coursePage ?? 1}|` +
          JSON.stringify([appearance, frequentSidebar, studentProfileSidebar, learnerSidebar, minutesSidebar, transcriptSidebar, mobileCourseId]);
      } : undefined,
      realtimeCaptions: view ? () => {
        const meetingId = active?.invitation.meetingId;
        if (!meetingId || !view.layout(meetingId).captionsEnabled || !view.readCaptions) return null;
        const { revision, partial, final } = view.readCaptions(meetingId);
        return { revision, partial: partial?.text ?? null, final: final?.text ?? null };
      } : undefined,
    });
    requireIdentity = core.requireIdentity;

    if (!view) return;
    if (view.courseAssets) {
      registerStudentCourseRoutes(app, {
        authenticate: request => { requireIdentity(request); },
        current: () => active ? view.layout(active.invitation.meetingId) : undefined,
        assets: view.courseAssets,
        pdf: view.renderPdfPage,
        word: view.renderWordPage,
      });
    }
    app.get('/api/participant/captions', (request): ParticipantCaptions => {
      requireIdentity(request);
      const layout = view.layout(current().invitation.meetingId);
      if (!layout.captionsEnabled || !view.readCaptions) {
        throw new InteractionError(404, 'CAPTIONS_UNAVAILABLE', '本场未开启手机实时字幕。');
      }
      const state = view.readCaptions(current().invitation.meetingId);
      return { revision: state.revision, partial: state.partial?.text ?? null, final: state.final?.text ?? null };
    });
    app.get('/api/participant/minutes', (request): { version: ParticipantMinutesVersion | null } => {
      requireIdentity(request);
      const meetingId = current().invitation.meetingId;
      // 会后只读：已加入的手机在会议结束后仍可读取纪要与成文总结。
      store.visibleReadMeeting(meetingId);
      const version = view.readMinutes?.(meetingId);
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
      const meetingId = current().invitation.meetingId;
      const layout = view.layout(meetingId);
      if (!current().invitation.transcriptShared || !layout.transcriptSidebar || !view.readTranscript) {
        throw new InteractionError(404, 'TRANSCRIPT_UNAVAILABLE', '本场暂未向手机分享会议实录。');
      }
      const after = readCursor(request.query.after ?? '0', '会议实录分页位置无效。');
      const result = view.readTranscript(meetingId, after, transcriptPageSize + 1);
      const segments = result.segments.slice(0, transcriptPageSize).map(({ text, startMs, endMs }) => ({ text, startMs, endMs }));
      return {
        segments,
        nextAfterMs: result.segments.length > transcriptPageSize ? segments.at(-1)?.endMs ?? null : result.incomplete ? null : null,
        incomplete: result.incomplete,
      };
    });
    app.get('/api/participant/student-profile', (request): ParticipantStudentProfile => {
      const participant = requireIdentity(request);
      const studentId = view.boundStudent(participant.id);
      const profile = studentId ? view.readStudentProfile?.(studentId) : undefined;
      if (!profile) throw new InteractionError(404, 'PROFILE_UNAVAILABLE', '暂无学生档案。');
      return profile;
    });
    app.get<{ Querystring: { offset?: unknown } }>('/api/participant/frequent-questions', (request): ParticipantFrequentQuestionPage => {
      const participant = requireIdentity(request);
      const offset = readCursor(request.query.offset ?? '0', '高频问题分页位置无效。');
      // 与局域网入口一致：返回代表问题 id、本人点赞态与提问者真名，手机端才能点赞并显示署名。
      const { groups, hasMore } = store.frequentQuestionsForParticipant(current().invitation.meetingId, participant.id, offset);
      return {
        groups: groups.map(({ text, participantCount, questionId, voted, authorName, authorAvatar, bot }) => ({
          text, participantCount, ...(questionId ? { questionId } : {}),
          ...(authorName ? { authorName } : {}), ...(authorAvatar ? { authorAvatar } : {}), voted: !!voted,
          ...(bot ? { bot: true as const } : {}),
        })),
        hasMore,
      };
    });
    app.post('/api/participant/danmaku', { bodyLimit: 4096 }, (request) => {
      const participant = requireIdentity(request);
      const { clientMessageId, text } = (request.body ?? {}) as { clientMessageId?: unknown; text?: unknown };
      if (typeof clientMessageId !== 'string' || typeof text !== 'string') {
        throw new InteractionError(400, 'INVALID_REQUEST', '弹幕内容无效。');
      }
      const phase = openMeeting(current().invitation.meetingId)?.phase;
      if (phase === 'paused') throw new InteractionError(409, 'INTERACTION_PAUSED', '课间休息中，上课后再发送弹幕。');
      if (phase !== 'running') throw new InteractionError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
      participant.lastSeenAt = now();
      participant.hasInteracted = true;
      return { accepted: true, clientMessageId, text };
    });

    if (view.questionnaire) {
      registerParticipantQuestionnaireRoutes(app, {
        store: view.questionnaire,
        meetingId: () => current().invitation.meetingId,
        phase: () => openMeeting(current().invitation.meetingId)?.phase ?? 'ended',
        authenticate: request => {
          const participant = requireIdentity(request);
          const meetingId = current().invitation.meetingId;
          const bound = view.classwork?.(meetingId)?.boundStudentId(participant.id) ?? null;
          const student = bound ? view.resolveStudent?.(bound) ?? null : null;
          return {
            participantId: participant.id,
            studentId: bound,
            name: student?.name ?? participant.profile?.name ?? '',
            className: student?.className ?? participant.profile?.className ?? '',
          };
        },
      });
    }

    if (view?.classwork) {
      const getSession = () => {
        const meetingId = current().invitation.meetingId;
        const classwork = view.classwork!(meetingId);
        return { classwork, phase: openMeeting(meetingId)?.phase };
      };
      const requireWrite = (request: FastifyRequest) => {
        const participant = requireIdentity(request);
        // 课间休息不接收作业提交；结束后同样拒绝。
        const { classwork, phase } = getSession();
        if (phase === 'paused') throw new InteractionError(409, 'INTERACTION_PAUSED', '课间休息中，上课后再提交。');
        if (phase !== 'running') throw new InteractionError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
        return { participant, classwork };
      };
      const requireAdmin = (request: FastifyRequest) => {
        const participant = requireIdentity(request);
        const { classwork, phase } = getSession();
        if (phase === 'paused') throw new InteractionError(409, 'INTERACTION_PAUSED', '课间休息中，上课后再操作。');
        if (phase !== 'running') throw new InteractionError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
        if (!participant.studentId || !view.isAdmin?.(participant.studentId)) {
          throw new InteractionError(403, 'ADMIN_REQUIRED', '仅管理员可发布作业卡。');
        }
        return classwork;
      };
      app.get<{ Querystring: { page?: unknown } }>('/api/participant/classwork', (request) => {
        const participant = requireIdentity(request);
        const value = request.query.page ?? '1';
        const page = typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : 0;
        if (!Number.isSafeInteger(page) || page < 1) throw new InteractionError(400, 'INVALID_REQUEST', '作业页码无效。');
        return getSession().classwork.list(participant.id, page);
      });
      app.post('/api/participant/classwork', { bodyLimit: 32 * 1024 }, (request) => {
        const { participant, classwork } = requireWrite(request);
        const fields = ['clientSubmissionId', 'title', 'body'];
        const body = request.body as Record<string, unknown> | null;
        if (body && typeof body === 'object' && Object.hasOwn(body, 'publicationId')) fields.push('publicationId');
        const parsed = readFields(body, fields, '请检查作业提交字段。');
        const { clientSubmissionId, title, body: text, publicationId } = parsed;
        if (typeof clientSubmissionId !== 'string' || typeof title !== 'string' || typeof text !== 'string') {
          throw new InteractionError(400, 'INVALID_REQUEST', '作业提交字段无效。');
        }
        return classwork.submit(participant.id, clientSubmissionId, title, text, publicationId);
      });
      app.post('/api/participant/classwork/publication', { bodyLimit: 32 * 1024 }, (request) => {
        const classwork = requireAdmin(request);
        const { title, instructions } = readFields(request.body, ['title', 'instructions'], '请检查作业题目和要求。');
        if (typeof title !== 'string' || typeof instructions !== 'string' || !title.trim() || !instructions.trim()) {
          throw new InteractionError(400, 'INVALID_REQUEST', '请填写作业题目和要求。');
        }
        if (!classwork.enabled()) classwork.setEnabled(true);
        classwork.publish(title, instructions);
        return { publication: classwork.publication() ?? null, publications: classwork.publications?.() ?? [] };
      });
      app.delete('/api/participant/classwork/publication', (request) => {
        const classwork = requireAdmin(request);
        const { publicationId } = readFields(request.body, ['publicationId'], '请检查作业题目编号。');
        if (typeof publicationId !== 'string') throw new InteractionError(400, 'INVALID_REQUEST', '作业题目编号无效。');
        classwork.withdraw(publicationId);
        return { publication: classwork.publication() ?? null, publications: classwork.publications?.() ?? [] };
      });
    }
  }

  // 必须在 Fastify ready 之前注册路由：构造阶段即注册，邀请通过 active 闭包动态读取。
  register();

  return {
    entry,
    snapshot,
    // 控台随堂作业（GET/PATCH/POST/DELETE）与手机端共用同一份 cloudClasswork 会话：
    // 必须先开启公网入口并携带当前入口版本，入口关闭/换版即拒绝。
    classwork(meetingId: string, entryVersion?: string) {
      if (!view?.classwork) throw new InteractionError(410, 'INTERACTION_CLOSED', '本场加入入口已关闭或失效。');
      if (active?.invitation.meetingId !== meetingId || !entry(meetingId)) {
        throw new InteractionError(410, 'INTERACTION_CLOSED', '本场加入入口已关闭或失效。');
      }
      verifyVersion(entryVersion);
      return view.classwork(meetingId);
    },
    setTranscriptShare: (id: string, version: string | undefined, enabled: boolean) => setOption(id, version, 'transcriptShared', enabled),
    setLearnerEnabled: (id: string, version: string | undefined, enabled: boolean) => setOption(id, version, 'learnerEnabled', enabled),
    setRaiseEnabled: (_id: string, version: string | undefined, enabled: boolean) => {
      verifyVersion(version);
      const meetingId = current().invitation.meetingId;
      store.setRaiseEnabled(meetingId, enabled);
      return snapshot(meetingId);
    },
    setCourseFollowing: (id: string, version: string | undefined, enabled: boolean) => setCourseSurface(id, version, enabled ? 'display' : undefined),
    setMobileCourseSharing: (id: string, version: string | undefined, enabled: boolean) => setCourseSurface(id, version, enabled ? 'mobile' : undefined),

    /** 管理员手动释放某学生的登录绑定：当前绑定该档案的设备全部回到未选本人状态。 */
    releaseStudent(studentId: string) {
      const current = active?.invitation;
      if (!current) return 0;
      let released = 0;
      for (const [tokenDigest, participant] of current.identities) {
        if (participant.studentId !== studentId) continue;
        view?.unbindStudent?.(participant.id);
        try { view?.classwork?.(current.meetingId).release?.(participant.id, studentId); } catch { /* 忽略释放失败 */ }
        participant.studentId = undefined;
        participant.profile = undefined;
        store.saveIdentity('public', current.meetingId, { tokenDigest, participantId: participant.id });
        released += 1;
      }
      return released;
    },

    start(meetingId: string, requestedCode?: string): Promise<InteractionEntry> {
      requireRunning();
      store.publicMeeting(meetingId);
      if (active?.invitation.meetingId === meetingId) return Promise.resolve(active.entry);
      revoke();
      store.publicMeeting(meetingId);
      const code = requestedCode ?? shareCode?.();
      const ticket = code ? `?sharecode=${encodeURIComponent(code)}` : '';
      // 未主动关闭入口时复用持久化凭证：重启/重进后二维码不变、手机 token 继续有效。
      const saved = store.loadEntry('public', meetingId);
      const reusable = !!saved && saved.location === origin && (code ? saved.url.includes(ticket) : saved.url.includes('/p'));
      const invite = reusable ? saved.invite : undefined;
      const { invite: activeInvite, invitation } = createParticipantInvitation(meetingId, invite);
      // 进程启动自动恢复时还没有 sharecode 请求上下文，沿用已保存的完整链接（保留 sharecode 票据）。
      const url = reusable && !code ? saved.url : `${origin}/p${ticket}#${activeInvite}`;
      const created: InteractionEntry = {
        address: new URL(origin).hostname, url,
        qrVersion: reusable ? saved.qrVersion : randomUUID(),
      };
      active = {
        invitation: { ...invitation, transcriptShared: false, learnerEnabled: true },
        entry: created,
      };
      // 恢复持久化身份到内存：在线统计与点赞/列表等按 participantId 的读取需要同一份映射。
      // 学生绑定同样重建（学生身份 + 随堂作业绑定），否则进程重启/重新发布后已加入手机的
      // 作业状态会退回「未绑定」，作业列表与新作业提醒都不显示。
      const classwork = view?.classwork?.(meetingId);
      for (const identity of store.loadIdentities('public', meetingId)) {
        active.invitation.identities.set(identity.tokenDigest, {
          id: identity.participantId, lastSeenAt: now(), hasInteracted: false,
          ...(identity.profile ? { profile: identity.profile } : {}),
          ...(identity.studentId ? { studentId: identity.studentId } : {}),
        });
        if (!identity.studentId) continue;
        view?.bindStudent?.(identity.participantId, identity.studentId);
        try {
          classwork?.bindDirect(identity.participantId, identity.studentId, { occupy: !view?.isAdmin?.(identity.studentId) });
        } catch { /* 重复/已占用的历史绑定不阻断入口恢复 */ }
      }
      store.saveEntry('public', meetingId, { invite: activeInvite, qrVersion: created.qrVersion, url, location: origin });
      return Promise.resolve(created);
    },

    stop(meetingId: string) {
      // 关闭公网入口同样只停止接入：邀请码、二维码版本与参会身份留在库里，
      // 重新打开后同一批手机凭既有 token 自动回来，不必重新扫码。
      // open=0 用于区分「主持人主动关闭」与「进程重启」：主动关闭后重启不会自动恢复入口。
      if (active?.invitation.meetingId === meetingId) revoke();
      store.setEntryOpen('public', meetingId, false);
      return Promise.resolve();
    },

    /** 仅在会议档案被删除时调用：作废入口并清空参会身份。 */
    forgetMeeting(meetingId: string) {
      if (active?.invitation.meetingId === meetingId) revoke();
      store.closeEntry('public', meetingId);
      return Promise.resolve();
    },

    closeEnded(meetingId: string) {
      // 会后保留入口为只读：已加入手机仍可读纪要与总结；写入由 store.publicMeeting 在 ended 阶段拒绝。
      void meetingId;
      return Promise.resolve();
    },

    refreshCourse() { /* 云端课件由 state 读取时动态计算，无需预取 */ },
    playback() { return null; },
    syncDanmakuPhase() { /* 云端弹幕仅透传 */ },

    shutdown() {
      shuttingDown = true;
      revoke();
      return Promise.resolve();
    },
  };
}
