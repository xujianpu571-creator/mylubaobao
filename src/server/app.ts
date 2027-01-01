import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { parseDocument } from 'yaml';
import {
  modelIntegrationPending, qianwenBaseUrl, qianwenCredentialRef, qianwenDefaultModelId,
} from '../contracts/model-configuration.ts';
import { paneWidths, type AppPreferences } from '../contracts/settings.ts';
import { participantCourseKind } from '../contracts/assets.ts';
import {
  buildInstantSummary, isConclusionText, minutesSectionLabels,
  type MeetingMinutesVersion, type MinutesEvidence, type MinutesLiveStatus, type MinutesPoint, type MinutesView, type MinutesSectionId,
} from '../contracts/meeting-minutes.ts';
import { openPreferences } from './db/preferences.ts';
import { createNativeCaptionAdapter } from './adapters/asr/native-caption-adapter.ts';
import { openQwenCaption } from './adapters/asr/qwen-caption-adapter.ts';
import { createRealtimeCaptionOpener } from './adapters/asr/realtime-caption-adapter.ts';
import { createPdfPreview, PdfPreviewError } from './adapters/pdf/pdf-preview.ts';
import { createCloudPdfPreview } from './adapters/pdf/cloud-pdf-preview.ts';
import { createPdfPreviewWithFallback } from './adapters/pdf/pdf-preview-fallback.ts';
import { createWordPreview, WordPreviewError } from './adapters/word/word-preview.ts';
import { createCloudWordPreview } from './adapters/word/cloud-word-preview.ts';
import { registerChatRoutes } from './modules/agent/chat-routes.ts';
import { createChatService } from './modules/agent/chat-service.ts';
import { createChatStore } from './modules/agent/chat-store.ts';
import { ChatModelError, streamQianwenChat, validateQianwenChatProvider } from './modules/agent/local-chat-model.ts';
import { createMeetingHarnessReply, type RunMeetingHarness } from './modules/agent/meeting-harness-chat.ts';
import { registerAgentVoiceRoutes } from './modules/agent/voice-routes.ts';
import { AgentVoiceError, createAgentVoiceSession } from './modules/agent/voice-session.ts';
import { registerAgentVoiceSpeechRoutes } from './modules/agent/voice-speech-routes.ts';
import { synthesizeTingting } from './adapters/tts/tingting-tts.ts';
import { synthesizeTokenPlan } from './adapters/tts/token-plan-tts.ts';
import { openChunkedCaption } from './adapters/asr/chunked-caption-adapter.ts';
import { createMeetingArchiveService } from './modules/archives/meeting-archive-service.ts';
import { createAssetStore } from './modules/assets/asset-store.ts';
import { registerAssetRoutes } from './modules/assets/asset-routes.ts';
import { registerAssignmentRoutes } from './modules/assignments/assignment-routes.ts';
import { aiCapabilities } from '../contracts/ai-capabilities.ts';
import { registerQuestionnaireRoutes } from './modules/questionnaires/questionnaire-routes.ts';
import { createQuestionnaireStore } from './modules/questionnaires/questionnaire-store.ts';
import { createQuestionnaireDraftService } from './modules/questionnaires/questionnaire-ai.ts';
import { createAssignmentStore } from './modules/assignments/assignment-store.ts';
import { createClassworkSession } from './modules/assignments/classwork-session.ts';
import { createLearnerStore } from './modules/assignments/learner-store.ts';
import { registerCaptionRoutes } from './modules/captions/caption-routes.ts';
import { CaptionError, createCaptionService } from './modules/captions/caption-service.ts';
import { createCaptionCorrector } from './modules/captions/caption-correction.ts';
import { createModelCorrectionPropose } from './modules/captions/transcript-corrector.ts';
import { createCaptionSettings, registerCaptionSettingsRoutes } from './modules/captions/caption-settings.ts';
import { createStudentStore } from './modules/imports/student-import-service.ts';
import { createCloudStudentOcr } from './adapters/ocr/cloud-student-ocr.ts';
import { registerStudentRoutes } from './modules/imports/student-routes.ts';
import { registerInteractionRoutes } from './modules/interactions/interaction-routes.ts';
import { createInteractionBot, type InteractionBotApi, type InteractionBotHooks } from './modules/interactions/interaction-bot.ts';
import { createModelRouter } from './modules/agent/model-router.ts';
import { assessmentTiming, resolveModelRouting, type ModelRouting } from '../contracts/model-routing.ts';
import { resolveBotLimits, type BotLimits } from '../contracts/interaction.ts';
import { createQuestionAssessor } from './modules/interactions/question-assessment.ts';
import { createInteractionStore, InteractionError } from './modules/interactions/interaction-store.ts';
import { createLanInteraction, type LanBinding } from './modules/interactions/lan-interaction.ts';
import { createPublicInteraction, type PublicInteractionConfig } from './modules/interactions/public-interaction.ts';
import { createVoiceWakeService, voiceWakeAliases, type VoiceWakeService } from './modules/interactions/voice-wake-service.ts';
import { createCloudPublicInteraction, type CloudShareView } from './modules/interactions/cloud-public-interaction.ts';
import { createEventStore } from './modules/event/event-store.ts';
import { createEventReflectionService } from './modules/event/event-reflection-service.ts';
import { registerEventRoutes } from './modules/event/event-routes.ts';
import { createMeetingStore } from './modules/meetings/meeting-service.ts';
import { registerMeetingRoutes } from './modules/meetings/meeting-routes.ts';
import { createLayoutSchemeStore } from './modules/meetings/layout-scheme-store.ts';
import { registerLayoutSchemeRoutes } from './modules/meetings/layout-scheme-routes.ts';
import { mascotAvatar, participantAvatar } from './modules/interactions/participant-page.ts';
import { registerMinutesRoutes } from './modules/minutes/minutes-routes.ts';
import { createMinutesService } from './modules/minutes/minutes-service.ts';
import { registerRealtimeRoutes } from './modules/realtime/realtime-routes.ts';
import type { RealtimeHub } from './modules/realtime/realtime-hub.ts';
import { registerMinutesSpeechRoutes } from './modules/minutes/minutes-speech-routes.ts';
import { registerRecordingRoutes } from './modules/recordings/recording-routes.ts';
import { createRecordingStore, RecordingError } from './modules/recordings/recording-store.ts';
import { createProviderStore } from './modules/settings/provider-store.ts';
import { createMeteredCredential, createQianwenCredential, createStreamingCaptionCredential } from './modules/settings/qianwen-credential.ts';
import { registerInstalledSkillRoutes } from './modules/skills/installed-skill-routes.ts';
import { createInstalledSkillStore } from './modules/skills/installed-skill-store.ts';
import { createLatestMeetingMaterialsReader } from './modules/skills/read-latest-meeting-materials.ts';
import { registerSkillRoutes } from './modules/skills/skill-routes.ts';
import { createSkillRunner } from './modules/skills/skill-runner.ts';
import { AdminAuthError, type createLocalAdminAuth } from './modules/auth/local-admin-auth.ts';
import { createStageCaptureTokens, createStagePairLimiter, normalizeStageCode, openStagePairing, stageAllowedRoute,
  stageCaptureRoute, stageCookieName, stageMaxAgeSeconds, stagePairPath, stageResumePath } from './modules/auth/stage-pairing.ts';
import { openStaffAccounts, StaffAccountError, staffAllowedRoute, staffCookieName,
  staffMaxAgeSeconds } from './modules/auth/staff-accounts.ts';

type LocalAdminAuth = ReturnType<typeof createLocalAdminAuth>;

interface AppOptions {
  databasePath: string;
  distDirectory?: string;
  assetDirectory?: string;
  wordConverterPath?: string;
  qianwenApiKey?: string;
  streamingCaptionApiKey?: string;
  /** 千问按量 Key（sk- / sk-ws-，非 sk-sp-）：未配置时按量通道不可用，全部走 Token Plan。 */
  meteredApiKey?: string;
  /** 模型路由配置（默认取 contracts/model-routing.ts 默认值，可注入测试或环境变量解析结果）。 */
  routing?: ModelRouting;
  /** 鲁宝宝运行期上限（默认 botLimits，可注入环境变量解析结果）。 */
  botLimits?: BotLimits;
  interactionBindings?: () => LanBinding[];
  interactionNow?: () => number;
  publicInteraction?: PublicInteractionConfig;
  qwenCaptionOpen?: typeof openQwenCaption;
  realtimeCaptionOpen?: ReturnType<typeof createRealtimeCaptionOpener>;
  chunkedCaptionOpen?: typeof openChunkedCaption;
  qianwenChatStream?: typeof streamQianwenChat;
  meetingHarness?: RunMeetingHarness;
  cloudMode?: boolean;
  adminAuth?: LocalAdminAuth;
  allowedHost?: string;
  // 完全公开模式：云端不做访问口令校验，任何人打开链接即可进入。
  // 仅跳过口令闸门，仍保留同源 Origin 校验与云端能力。
  publicAccess?: boolean;
}

const preferencesPath = '/api/settings/preferences';
const loginPath = '/api/auth/login';
const logoutPath = '/api/auth/logout';
const sessionPath = '/api/auth/session';
const setupPath = '/api/auth/setup';
const passwordPath = '/api/auth/password';
const healthPath = '/api/healthz';
const authCookie = 'mylubaobao_access';
const sessionMaxAge = 7 * 24 * 60 * 60;

function minutesClock(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
}

/**
 * 读取会议的讲者与主题，供逐字稿纠错使用。
 * 纠错是增强项：会议元数据读不到时返回空词表，绝不能让定稿链路因此失败。
 */
function meetingWordlist(store: { getMeeting(id: string): { topic: string; speaker: string } }, id: string) {
  try {
    const { topic, speaker } = store.getMeeting(id);
    return { topic, speaker };
  } catch {
    return { topic: '', speaker: '' };
  }
}

function toMinutesPoint(item: MinutesEvidence): MinutesPoint {
  return { text: item.text, section: item.section ?? 'discussion', at: minutesClock(item.startMs) };
}

/** 从已生成的纪要证据派生画布结构化视图；金句只取含明确结论词的决议，无结论则不出金句。 */
function buildMinutesView(version: MeetingMinutesVersion, pending = false): MinutesView | undefined {
  const phases = version.phases?.length ? version.phases : undefined;
  if (!version.evidence?.length && !phases) return undefined;
  const points = (version.evidence ?? []).map(toMinutesPoint);
  const highlights = points
    .filter(point => point.section === 'decision' && isConclusionText(point.text))
    .slice(0, 1);
  const narrative = buildInstantSummary(version);
  return {
    highlights, points, source: 'generated',
    ...(narrative ? { narrative } : {}), ...(phases ? { phases } : {}), ...(pending ? { pending } : {}),
  };
}

// 未显式配置转换器时自动探测本机常见安装位置：装完 LibreOffice 即生效，不必改环境变量。
function detectWordConverter(configured: string | undefined): string | undefined {
  if (configured) return configured;
  for (const path of [
    '/Applications/LibreOffice.app/Contents/MacOS/soffice',
    '/opt/homebrew/bin/soffice',
    '/usr/local/bin/soffice',
  ]) {
    try {
      if (existsSync(path)) return path;
    } catch { /* 权限不足时继续探测下一个位置 */ }
  }
  return undefined;
}

function sessionToken(secret: Buffer) {
  return createHash('sha256').update(secret).update('mylubaobao-session').digest('hex');
}

function signedSession(value: string | undefined, secret: Buffer) {
  if (!value || value.length !== 64 || !/^[0-9a-f]{64}$/.test(value)) return false;
  return timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(sessionToken(secret), 'hex'));
}

function sessionCookieValue(request: FastifyRequest) {
  const cookies = request.headers.cookie?.split(';') ?? [];
  return cookies.map(part => part.trim()).find(part => part.startsWith(authCookie + '='))?.slice(authCookie.length + 1) || undefined;
}

function sessionFromRequest(request: FastifyRequest, secret: Buffer) {
  return signedSession(sessionCookieValue(request), secret);
}

function stageCookieToken(request: FastifyRequest) {
  const cookies = request.headers.cookie?.split(';') ?? [];
  const value = cookies.map(part => part.trim()).find(part => part.startsWith(stageCookieName + '='))?.slice(stageCookieName.length + 1);
  return value || undefined;
}

/** 讲台标签页显式携带的令牌（sessionStorage，经 X-Stage-Token 头发送）：不依赖共享 Cookie。 */
function stageHeaderToken(request: FastifyRequest) {
  const value = request.headers['x-stage-token'];
  return typeof value === 'string' && value ? value : undefined;
}

/** 讲台令牌：优先显式请求头，其次 Cookie（独立设备/资源请求）。 */
function stageTokenFromRequest(request: FastifyRequest) {
  return stageHeaderToken(request) ?? stageCookieToken(request);
}

function staffTokenFromRequest(request: FastifyRequest) {
  const cookies = request.headers.cookie?.split(';') ?? [];
  const value = cookies.map(part => part.trim()).find(part => part.startsWith(staffCookieName + '='))?.slice(staffCookieName.length + 1);
  return value || undefined;
}

function forwardedHttps(request: FastifyRequest) {
  const forwarded = request.headers['x-forwarded-proto'];
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return value?.split(',')[0]?.trim().toLowerCase() === 'https';
}

function isAllowedCloudOrigin(origin: string, host: string, allowedHost?: string) {
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:') return false;
    // 反代可能把 Host 头改写为内部地址，此时不能再用 Host 判断同源。
    // 配置了 allowedHost 时以公网域名为唯一权威；未配置时才回退到 Host 比较。
    if (allowedHost) return url.host.toLowerCase() === allowedHost;
    return url.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

function validWidth(value: unknown, { min, max }: { min: number; max: number }) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

const preferenceValidators = {
  theme: (value) => value === 'light' || value === 'dark',
  inspectorWidth: (value) => validWidth(value, paneWidths.inspector),
  sidebarWidth: (value) => validWidth(value, paneWidths.sidebar),
  sidebarCollapsed: (value) => typeof value === 'boolean',
} satisfies Record<keyof AppPreferences, (value: unknown) => boolean>;

function validPatch(value: unknown): value is Partial<AppPreferences> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([key, entry]) => (
    Object.hasOwn(preferenceValidators, key) && preferenceValidators[key as keyof AppPreferences](entry)
  ));
}

function sendError(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({
    code,
    message,
    retryable: status >= 500,
    requestId: reply.request.id,
  });
}

function notFound(reply: FastifyReply) {
  return sendError(reply, 404, 'NOT_FOUND', '找不到请求的资源。');
}

// 静态资源若不带缓存头，每次硬刷都会整包重下（线上主包近 900 kB）。
// 入口 HTML 必须每次回源校验，构建产物文件名带 hash 才可长缓存。
const pageCacheControl = 'no-cache';
const assetCacheControl = 'public, max-age=31536000, immutable';

// 发布网关只压了 text/css，text/javascript 会原样送出（实测线上主包 892 kB 裸传，
// 弱网下要几分钟才出首屏）。这里自己压，不依赖网关策略；产物文件名带 hash，
// 同一文件的压缩结果按「路径+字节数」缓存，进程生命周期内只算一次。
const compressedAssets = new Map<string, Buffer>();
const compressedCacheLimit = 8;
const compressibleType = /^(?:text\/css|text\/javascript|application\/javascript)/;

function compressAsset(file: string, bytes: Buffer) {
  const key = `${file}:${bytes.byteLength}`;
  const hit = compressedAssets.get(key);
  if (hit) return hit;
  const body = gzipSync(bytes, { level: 9 });
  if (compressedAssets.size >= compressedCacheLimit) compressedAssets.clear();
  compressedAssets.set(key, body);
  return body;
}

async function sendFile(reply: FastifyReply, file: string, contentType: string, cacheControl?: string, acceptEncoding?: string) {
  try {
    const bytes = await readFile(file);
    if (cacheControl) reply.header('Cache-Control', cacheControl);
    const shouldCompress = acceptEncoding !== undefined && /\bgzip\b/.test(acceptEncoding) &&
      compressibleType.test(contentType) && bytes.byteLength >= 1024;
    if (!shouldCompress) return reply.type(contentType).send(bytes);
    reply.header('Content-Encoding', 'gzip').header('Vary', 'Accept-Encoding');
    return reply.type(contentType).send(compressAsset(file, bytes));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return notFound(reply);
    throw error;
  }
}

export function createApp({ databasePath, distDirectory, assetDirectory, wordConverterPath, qianwenApiKey, streamingCaptionApiKey, meteredApiKey, routing, botLimits, interactionBindings, interactionNow,
  publicInteraction: publicConfig, qwenCaptionOpen = openQwenCaption, realtimeCaptionOpen = createRealtimeCaptionOpener(), chunkedCaptionOpen = openChunkedCaption, qianwenChatStream = streamQianwenChat,
  meetingHarness, cloudMode = false, adminAuth, allowedHost, publicAccess = false }: AppOptions) {
  const app = Fastify({ bodyLimit: 4096, logger: { level: 'error' } });
  // 发布平台网关要求每条请求带 sharecode（或 __wb_rsc Cookie）。首次带 sharecode 打开页面的请求
  // 会被网关放行并下发 Cookie，这里记住该票据，供公网入口链接与二维码透传，保证新设备扫码可进入。
  let cloudShareCode: string | undefined;
  // 云端与本地统一：管理员密码登录、人员账号（教务组/主讲人）与讲台配对码。
  // 完全公开模式（publicAccess）才关闭全部校验，其余仍保留同源 Origin 校验。
  const authRequired = adminAuth !== undefined && publicAccess !== true;
  const authActive = authRequired;
  const localAccounts = authRequired;
  // 管理员的会话密钥在首次设密与改密时轮换，必须每次请求实时读取，不能启动时缓存。
  const currentAuthSecret = () => (authRequired ? adminAuth?.secret() ?? null : null);
  const allowedCloudHost = allowedHost?.trim().toLowerCase() || undefined;
  const preferences = openPreferences(databasePath);
  const db = new DatabaseSync(databasePath);
  // 讲台配对：控台生成 6 位码，另一台设备只换取「仅讲台」会话，不拿管理员口令。
  const stagePairing = openStagePairing(db);
  const stageCaptureTokens = createStageCaptureTokens();
  const stagePairLimiter = createStagePairLimiter();
  const staffAccounts = openStaffAccounts(db);
  const staffLoginLimiter = createStagePairLimiter();
  const adminLoginLimiter = createStagePairLimiter();
  // 讲台同一时刻只允许开启一个窗口/设备：讲台页打开时认领租约（后认领者生效）、心跳续约、关闭释放。
  const stageLease: { clientId: string | null } = { clientId: null };
  try {
    db.exec('PRAGMA busy_timeout = 1000');
    const assets = createAssetStore(db, assetDirectory ?? (databasePath === ':memory:' ? undefined : join(dirname(databasePath), 'assets')));
    const layoutSchemes = createLayoutSchemeStore(db);
    // 语音唤醒鲁宝宝：复用字幕流做唤醒检测，构造晚于字幕服务（通过 ref 注入拦截回调）。
    const voiceWakeRef: { service?: VoiceWakeService } = {};
    // 会议状态写入点直接唤醒实时推送；枢纽在下方注册后赋值，避免任何 60ms 全量快照采样。
    let realtimeHub: RealtimeHub | null = null;
    const meetings = createMeetingStore(db, assets.exists, Date.now, (id, phase, at) => {
      recordings.transition(id, phase, at);
      queueMicrotask(() => {
        try {
          interaction.syncDanmakuPhase(id);
        } catch (error) {
          app.log.error({ err: error }, '无法更新本场弹幕状态。');
        }
        // 学伴旁路：课间 / 结束时中止在途生成与排队任务（不写结果、不造假回复）。
        try {
          botRef.api?.onPhaseChanged(id, phase);
        } catch (error) {
          app.log.error({ err: error }, '无法更新学伴状态。');
        }
        // 阶段纪要：暂停时收束当前阶段，继续时恢复节奏；结束交给定稿流程收尾。
        try {
          minutes.phaseChanged(id, phase);
        } catch (error) {
          app.log.error({ err: error }, '无法更新阶段纪要状态。');
        }
        // 语音唤醒：只在上课中生效；课间/结束清掉收集态与提示。
        try {
          voiceWakeRef.service?.phaseChanged(id, phase);
        } catch (error) {
          app.log.error({ err: error }, '无法更新语音唤醒状态。');
        }
        if (phase === 'ended') {
          void interaction.closeEnded(id).catch(() => app.log.error('无法关闭本场局域网入口。'));
          void publicInteraction.closeEnded(id).catch(() => app.log.error('无法关闭本场公网入口。'));
        }
      });
    }, {
      questions: id => questions.frequentDisplay(id),
      minutes: id => {
        // 课中整理状态：进行中 / 自动重试中 / 失败原因 / 已定稿字数，供画布空态与失败提示如实展示。
        const liveStatusOf = (meetingId: string): MinutesLiveStatus | undefined => {
          const diag = minutes.diagnostics(meetingId);
          const nowMs = Date.now();
          if (diag.checking) {
            return {
              state: diag.draftInFlight ? 'drafting' : 'finalizing',
              captionChars: diag.captionChars, openChars: diag.openChars,
            };
          }
          if (diag.lastError) {
            const retrying = (diag.nextCheckAt ?? 0) > nowMs;
            return {
              state: retrying ? 'retrying' : 'error',
              lastError: diag.lastError,
              captionChars: diag.captionChars, openChars: diag.openChars,
              ...(diag.nextCheckAt ? { retryAt: diag.nextCheckAt } : {}),
            };
          }
          // 静默看门狗：采音仍在持续出帧但 60 秒没有新定稿字幕，如实提示检查麦克风/识别服务。
          if (meetings.readPhase(meetingId) === 'running') {
            const health = captions.audioHealth(meetingId);
            if (health?.framesFlowing && health.sinceFinalMs >= 60_000) {
              return {
                state: 'silent', silentSeconds: Math.floor(health.sinceFinalMs / 1_000),
                captionChars: diag.captionChars, openChars: diag.openChars,
              };
            }
          }
          // 当前窗口被模型判定无新信息：旧总结保留，但界面如实标注，不假装“刚刚更新”。
          if (diag.draftWindowNoop) {
            return { state: 'noop', captionChars: diag.captionChars, openChars: diag.openChars };
          }
          return { state: 'idle', captionChars: diag.captionChars, openChars: diag.openChars };
        };
        const phase = meetings.readPhase(id);
        const segments = captions.transcript(id)?.segments ?? [];
        const partial = captions.readPartial(id)?.text ?? '';
        // 兼容旧调用：纯文本仍然拼好，渲染层没有点位时用它切句兜底。
        const liveText = (segments.slice(-12).map(segment => segment.text).join('') + partial).trim();
        // 底部单行直播感：最近一句定稿字幕 + 当前未定稿片段（若有），不再把逐字流水时间轴搬上屏。
        const liveLine = ((segments.at(-1)?.text ?? '') + (partial.trim() && !(segments.at(-1)?.text ?? '').includes(partial.trim()) ? partial : '')).trim();
        const version = minutes.readVersion(id);
        const phases = minutes.readPhases(id);
        const draft = minutes.readDraft(id);
        // 课中与结束共用同一份「课堂纪要」结构：版本里已有渐进眉题（标题/导语/要点）与阶段时随实时视图一起下发。
        const narrative = version ? buildInstantSummary(version) : undefined;
        if (phase === 'running' || phase === 'paused') {
          // 会中 / 课间：正式阶段 + 当前实时草稿 + 渐进眉题；阶段未生成前保留逐字兜底，不出现空白或假条目。
          const liveStatus = liveStatusOf(id);
          const stream = minutes.liveStream(id);
          if (phases.length || draft || liveLine || liveText || phase === 'running') {
            return {
              text: liveText, revision: 0,
              minutesView: {
                highlights: [], points: [], source: 'live',
                ...(phases.length ? { phases } : {}),
                ...(draft ? { draft } : {}),
                ...(phase === 'running' && liveLine ? { liveText: liveLine } : {}),
                ...(narrative ? { narrative } : {}),
                ...(stream ? { stream } : {}),
                ...(minutes.phasePending(id) ? { pending: true } : {}),
                ...(liveStatus ? { liveStatus } : {}),
              },
            };
          }
        }
        if (version) {
          // 有结构化分区时按"分区标题 + 要点"渲染；扁平 text 作兜底。
          const display = version.sections?.length
            ? version.sections.map(section =>
                [minutesSectionLabels[section.id], ...section.items.map(item => '  ' + item)].join('\n')).join('\n')
            : version.text;
          // 成文总结逐行落库期间用内存标记通知前端把轮询压到毫秒级：
          // status 要到收口才变 final，只靠它会让每行多等一整个轮询周期。
          const minutesView = buildMinutesView(version, minutes.summaryPending(id)) ?? (display.trim() ? {
            highlights: [],
            points: display.split('\n').map(line => line.trim()).filter(Boolean).slice(0, 12)
              .map(line => ({ text: line, section: 'discussion' as MinutesSectionId, at: '' })),
          } : undefined);
          return { text: display, revision: version.revision, ...(minutesView ? { minutesView } : {}) };
        }
        const finalLiveStatus = phase === 'paused' ? liveStatusOf(id) : undefined;
        const finalStream = minutes.liveStream(id);
        return liveText || finalLiveStatus ? { text: liveText, revision: 0, minutesView: {
          highlights: [], points: [], source: 'live',
          ...(narrative ? { narrative } : {}),
          ...(finalStream ? { stream: finalStream } : {}),
          ...(minutes.phasePending(id) ? { pending: true } : {}),
          ...(finalLiveStatus ? { liveStatus: finalLiveStatus } : {}),
        } } : undefined;
      },
    }, assets.removeCourseFromList, id => realtimeHub?.touch(id, 'session'));
    const recordings = createRecordingStore(db);
    const nativeCaptions = createNativeCaptionAdapter();
    const agentVoice = createAgentVoiceSession({
      openNative: nativeCaptions.open,
      assertCanStart: () => {
        if (recordings.hasAudioOwner() || captions.hasAudioOwner()) {
          throw new AgentVoiceError(409, 'MEETING_AUDIO_IN_USE', '会议正在使用麦克风，请先在会议页关闭录音和实时字幕。');
        }
      },
    });
    const voiceAudioInUse = '本机语音正在使用麦克风，请先结束语音指令。';
    const qianwenCredential = createQianwenCredential(databasePath, qianwenApiKey);
    const streamingCaptionCredential = createStreamingCaptionCredential(databasePath, streamingCaptionApiKey);
    const meteredCredential = createMeteredCredential(databasePath, meteredApiKey);
    // 任一千问 Key 可用即视为可调用（按量 Key 单独存在时鲁宝宝/评估仍可用）。
    const anyQianwenCredential = () => qianwenCredential.read() ?? meteredCredential.read();
    const botLimitsResolved = botLimits ?? resolveBotLimits();
    const modelRouter = createModelRouter({
      readCredential: kind => kind === 'token-plan' ? qianwenCredential.read() : meteredCredential.read(),
      stream: qianwenChatStream,
      routing: routing ?? resolveModelRouting(),
      log: (event, detail) => { app.log.info(detail, event); },
    });
    const questionnaireDrafts = createQuestionnaireDraftService({
      stream: (messages, signal) => modelRouter.stream('questionnaire.draft', messages, signal, { maxTokens: 2048 }),
      available: () => modelRouter.available('questionnaire.draft'),
      model: aiCapabilities.questionnaire.model,
      log: (event, detail) => { app.log.info(detail, event); },
    });
    // 只读观测接口（默认管理员会话才能访问，教务组 / 讲台会话 403）：压测与现场排查看路由、并发、429、降级。
    app.get('/api/model-routing/stats', (_request, reply) =>
      reply.header('Cache-Control', 'no-store').send(modelRouter.snapshot()));
    const providers = createProviderStore(db, qianwenCredential.read);
    const captionSettings = createCaptionSettings(db, cloudMode ? 'qwen' : 'native');
    // 定稿纠错：规则层永远可用（当前词表按会议取讲者姓名），语义层仅在已配置模型时启用。
    // 语义层缺席不会报错，只是退回规则层——缺 Key 的机器也能正常录字幕。
    const captionCorrector = createCaptionCorrector({
      propose: createModelCorrectionPropose({
        listProviders: () => providers.list().providers,
        stream: qianwenChatStream,
        readCredential: qianwenCredential.read,
        readMeetingContext: meetingId => meetingWordlist(meetings, meetingId),
      }),
    });
    const captions = createCaptionService(db, {
      readMeeting: meetings.getMeeting, recordingStatus: recordings.status,
      onFinalized: id => { minutes.captionFinalized(id); botRef.api?.onCaptionFinalized(id); },
      onPartial: id => minutes.captionPartial(id),
      suppressPartial: (id, partial) => voiceWakeRef.service?.suppressPartial(id, partial.text) ?? false,
      suppressFinal: (id, text) => voiceWakeRef.service?.suppressFinal(id, text) ?? false,
      corrector: captionCorrector,
      correctionContext: meetingId => {
        // 纠错词表：讲者 + 主题 + 本场名单姓名（≥2 字）。讲者与姓名既是热词（规则层同音近似替换），
        // 也是保护词（语义层不得改写）；主题传给语义层做消歧。名单读取失败时退化为仅讲者。
        const { topic, speaker } = meetingWordlist(meetings, meetingId);
        const words: string[] = [];
        const add = (value: string | undefined) => {
          const word = typeof value === 'string' ? value.trim() : '';
          if (word.length >= 2 && !words.includes(word)) words.push(word);
        };
        add(speaker);
        try {
          const first = students.list(1, 'current');
          const nameKey = first.fieldRoles.name;
          for (const student of first.students) add(student.values?.[nameKey]);
          for (let page = 2; page <= 4 && (page - 1) * first.pageSize < first.total; page += 1) {
            const next = students.list(page, 'current');
            for (const student of next.students) add(student.values?.[nameKey]);
          }
        } catch { /* 名单未就绪或读取失败不影响纠错 */ }
        return {
          ...(topic.trim() ? { topic } : {}),
          ...(words.length ? { hotwords: words, protectedTerms: words } : {}),
        };
      },
      recognizer: (meetingId: string) => {
        const { source } = captionSettings.readPreferences();
        if (source === 'native') return { source, open: nativeCaptions.open };
        const apiKey = qianwenCredential.read();
        if (!apiKey) throw new CaptionError(409, 'CAPTION_QWEN_CREDENTIAL', '请在「设置 → 模型」保存千问通用 API Key。');
        // Token Plan 的 sk-sp- Key 走 qwen-audio-3.0-realtime-plus 实时转写（秒出字），
        // 打不开时自动回退同一 Key 的 2.5 秒分块 HTTP，不要求用户换 Key。
        // 配了按量 Key（sk-ws-/sk-）时仍优先用原来的流式 ASR 模型。
        const streamingKey = streamingCaptionCredential.read();
        if (apiKey.startsWith('sk-sp-')) {
          // 热词按场构造：唤醒词及别名权重 50（超级热词），讲者/主题权重 5；每次启动/重建连接都会重新送入。
          const vocabulary: Record<string, number> = {};
          for (const alias of voiceWakeAliases) vocabulary[alias] = 50;
          const { topic, speaker } = meetingWordlist(meetings, meetingId);
          for (const word of [speaker, topic]) {
            const clean = word.trim();
            if (clean.length >= 2 && clean.length <= 12) vocabulary[clean] = 5;
          }
          return {
            source,
            open: async (onResult, onError, signal) => {
              try {
                return await realtimeCaptionOpen({ apiKey, vocabulary }, onResult, onError, signal);
              } catch (error) {
                if (signal.aborted) throw error;
                return chunkedCaptionOpen({ apiKey }, onResult, onError, signal);
              }
            },
          };
        }
        const opener = streamingKey ? qwenCaptionOpen : chunkedCaptionOpen;
        const captionKey = streamingKey ?? apiKey;
        return {
          source,
          writeTimeoutMs: streamingKey ? 20_000 : undefined,
          heartbeat: !!streamingKey,
          open: (onResult, onError, signal) => opener({ apiKey: captionKey }, onResult, onError, signal),
        };
      },
      assertCanStart: () => {
        if (agentVoice.active()) throw new CaptionError(409, 'AGENT_AUDIO_IN_USE', voiceAudioInUse);
      },
    });
    const questions = createInteractionStore(db);
    const eventStore = createEventStore(db);
    const eventAudienceQuestions = (id: string) => {
      const groups = questions.frequentQuestions(id, 0).groups;
      const support = new Map(groups.flatMap(group =>
        group.questionId ? [[group.questionId, group.participantCount] as const] : []));
      const collected: Array<{ id: string; text: string; participantCount: number }> = [];
      let after = 0;
      for (let page = 0; page < 20; page++) {
        const batch = questions.list(id, after);
        for (const question of batch.questions) {
          collected.push({ id: question.id, text: question.text, participantCount: support.get(question.id) ?? 1 });
        }
        if (!batch.hasMore || !batch.questions.length) break;
        after = batch.questions[batch.questions.length - 1]!.sequence;
      }
      return collected;
    };
    const students = createStudentStore(db);
    const assignments = createAssignmentStore(db, students.fieldRoles);
    const questionnaires = createQuestionnaireStore(db, { roster: () => students.participantRoster() });
    const learner = createLearnerStore(db, Date.now, students.fieldRoles);
    // 云端沙箱会在重发布或重启时重建并清空 SQLite。若不自动补齐默认千问配置，
    // 空库下前端 canSendChat 无可用模型，对话/纪要/字幕会全部提示「请在设置→模型连接千问」，
    // 用户登进去等于不可用。仅在配置为空时写入，绝不覆盖用户自己保存的配置。
    if (cloudMode && qianwenCredential.read() && providers.list().providers.length === 0) {
      // 自愈只做增强，绝不能因配置写入失败而中断服务启动（否则冷启动时直接 502）。
      try {
        providers.save('3f1a9c20-7b4d-4e58-9a06-2c8d5b1e7f40', {
          expectedRevision: null,
          configuration: {
            name: '千问 AI 平台（云端默认）',
            protocol: 'openai-compatible',
            baseUrl: qianwenBaseUrl,
            modelId: qianwenDefaultModelId,
            credentialRef: qianwenCredentialRef,
            capabilities: ['chat'],
          },
        });
      } catch (error) {
        console.error('云端默认千问配置初始化失败，服务继续启动：', error instanceof Error ? error.message : error);
      }
    }
    // AI 学伴：入口侧只拿到钩子（晚绑定，避免 lan 与 bot 构造循环）；模型与凭据留在服务端。
    const botRef: { api: InteractionBotApi | undefined } = { api: undefined };
    // 语音唤醒鲁宝宝：订阅字幕流（通过字幕服务的 suppress 回调），命中唤醒词后解析白名单指令并复用回复管线。
    voiceWakeRef.service = createVoiceWakeService({
      readMeeting: id => {
        const phase = meetings.readPhase(id);
        return phase ? { phase } : null;
      },
      readQuestions: id => {
        const all = [];
        let after = 0;
        try {
          for (let page = 0; page < 20; page += 1) {
            const batch = questions.list(id, after);
            all.push(...batch.questions);
            if (!batch.hasMore || !batch.questions.length) break;
            after = batch.questions[batch.questions.length - 1]!.sequence;
          }
        } catch { /* 读取失败按空名单处理，不调用模型 */ }
        return all;
      },
      readRaises: id => questions.listRaises(id),
      latestOwnQuestion: (id, participantId) => questions.latestOwnQuestion(id, participantId),
      questionOwner: (id, questionId) => questions.questionOwner(id, questionId),
      answeredRaise: (id, participantId) => questions.answeredRaise(id, participantId),
      replyToQuestion: (id, questionId) => botRef.api
        ? botRef.api.replyToQuestion(id, questionId, { trigger: 'voice' })
        : Promise.reject(new Error('AI 学伴暂不可用。')),
      log: (event, detail) => { app.log.info(detail, event); },
    });
    const minutes = createMinutesService(db, {
      readMeeting: id => {
        const phase = meetings.readPhase(id);
        return phase ? { phase } : null;
      },
      readCaptions: captions.readFinalized,
      readLatestCaptions: captions.readLatest,
      readPartial: captions.readPartial,
      getProvider: providers.get,
      stream: modelRouter.streamFor('minutes'),
      summaryStream: modelRouter.streamFor('minutes'),
      readCredential: qianwenCredential.read,
      // 阶段结论落库后立刻交给鲁宝宝做阶段小结（直接取结论，不再单独调用模型）。
      onPhase: (id, phase) => { botRef.api?.onMinutesPhase(id, phase); },
      log: (event, detail) => { app.log.info(detail, event); },
      correctionStats: meetingId => captionCorrector.stats(meetingId),
      // 课堂锚点：主题与讲者帮助模型区分课堂内容与离题闲聊（P1-1）。
      readMeetingContext: id => {
        try {
          const snapshot = meetings.getMeeting(id);
          return snapshot.topic || snapshot.speaker ? { topic: snapshot.topic, speaker: snapshot.speaker } : null;
        } catch { return null; }
      },
    });
    // 云端沙箱无 Swift/PDFKit，改用纯 JS 的 pdfjs + 预编译 canvas 渲染，返回结构一致。
    // 本机 Swift 渲染器因沙箱/工具链不可用时自动降级到云端 pdfjs，不再每次请求等 2 秒失败。
    const pdfPreview = cloudMode
      ? createCloudPdfPreview()
      : createPdfPreviewWithFallback(createPdfPreview(), createCloudPdfPreview(),
        (event, detail) => app.log.warn(detail, event));
    const converter = detectWordConverter(wordConverterPath);
    const wordPreview = createWordPreview({ executable: converter, renderPdfPage: pdfPreview.render });
    // 没有 LibreOffice 时一律用纯 JS 渲染器兜底：Word 课件至少能翻页看全内容，
    // 不再返回 503 让整份课件变成不可用的死文件。降级时页面底部标注「简化预览」。
    // 传了 aspect（讲台课件选框比例）时也必须走纯 JS 重排：LibreOffice 只能输出固定 A4。
    const fallbackWordPreview = createCloudWordPreview(cloudMode ? {} : { footer: '简化预览 · 未安装 Word 排版引擎，表格线与图片不显示' });
    const useConvertedWord = !!converter && !cloudMode;
    const renderWordPage = (file: Parameters<typeof wordPreview.render>[0], format: Parameters<typeof wordPreview.render>[1],
      page: number, signal: AbortSignal, aspect?: number) => useConvertedWord && aspect === undefined
      ? wordPreview.render(file, format, page, signal)
      : fallbackWordPreview.render(file, format, page, signal, aspect);
    // 两条路径都注册预览路由：精准转换优先，纯 JS 兜底，永不出现「路由不存在 / 组件缺失」。
    const wordPreviewAvailable = true;
    const botHooks: InteractionBotHooks = {
      onQuestionSubmitted: (meetingId, question, authorName) => botRef.api?.onQuestionSubmitted(meetingId, question, authorName),
      onParticipantIdentified: (meetingId, participantId, name) => botRef.api?.onParticipantIdentified(meetingId, participantId, name),
      onMinutesPhase: (meetingId, phase) => botRef.api?.onMinutesPhase(meetingId, phase),
      onPhaseChanged: (meetingId, phase) => botRef.api?.onPhaseChanged(meetingId, phase),
      onCaptionFinalized: meetingId => botRef.api?.onCaptionFinalized(meetingId),
      participantState: (meetingId, participantId) => botRef.api?.participantState(meetingId, participantId)
        ?? { enabled: false, name: '鲁宝宝', replyEnabled: false, welcome: null },
    };
    const interaction = createLanInteraction(questions, interactionBindings, interactionNow, {
      bot: botHooks,
      danmakuSpeeds: meetings.danmakuSpeeds,
      layout: id => ({ ...meetings.participantView(id), coursePage: meetings.getCurrent().coursePage.page }),
      backgroundAssets: assets,
      classwork: meetingId => createClassworkSession({ meetingId, assignments }),
      questionnaire: questionnaires,
      studentRoster: students.participantRoster,
      isAdmin: students.isAdmin,
      resolveStudent: students.resolveParticipantStudent,
      readStudentProfile: students.readParticipantProfile,
      readCaptions: captions.status,
      readMinutes: minutes.readVersion,
      readTranscript: captions.readFinalized,
      learner,
      async renderPdfPage(file, page, signal) {
        try {
          return await pdfPreview.render(file, page, signal);
        } catch (error) {
          if (error instanceof PdfPreviewError) throw new InteractionError(error.statusCode, error.code, error.message);
          throw error;
        }
      },
      renderWordPage: wordPreviewAvailable ? async (file, format, page, signal) => {
        try {
          return await renderWordPage(file, format, page, signal);
        } catch (error) {
          if (error instanceof WordPreviewError) throw new InteractionError(error.statusCode, error.code, error.message);
          throw error;
        }
      } : undefined,
    });
    botRef.api = createInteractionBot({
      store: questions,
      limits: botLimitsResolved,
      stream: modelRouter.streamFor('bot.reply'),
      readCredential: anyQianwenCredential,
      readCaptions: captions.readFinalized,
      readLatestCaptions: captions.readLatest,
      log: (event, detail) => { app.log.info(detail, event); },
      publishDanmaku: (meetingId, text, kind) => interaction.sendSystemDanmaku(meetingId, text, kind),
      // 鲁宝宝回答课堂信息类问题的依据：会议信息（主题/演讲人/进度）+ 课堂纪要（阶段/草稿/成文总结）。
      readMeetingInfo: meetingId => {
        try {
          const current = meetings.getMeeting(meetingId);
          return { topic: current.topic, speaker: current.speaker, phase: current.phase, startedAt: current.startedAt, endedAt: current.endedAt };
        } catch { return null; }
      },
      readMinutesContext: meetingId => {
        try {
          const version = minutes.readVersion(meetingId);
          const draft = minutes.readDraft(meetingId);
          const summary = version?.summary;
          return {
            phases: minutes.readPhases(meetingId),
            ...(draft ? { draft: { title: draft.title, conclusion: draft.conclusion, points: draft.points, ...(draft.quote ? { quote: draft.quote } : {}) } } : {}),
            ...(summary ? { summary: {
              ...(summary.title ? { title: summary.title } : {}),
              ...(summary.standfirst ? { standfirst: summary.standfirst } : {}),
              ...(summary.overview ? { overview: summary.overview } : {}),
              ...(summary.keyPoints?.length ? { keyPoints: summary.keyPoints } : {}),
              ...(summary.actions?.length ? { actions: summary.actions } : {}),
              ...(summary.openQuestions?.length ? { openQuestions: summary.openQuestions } : {}),
            } } : {}),
          };
        } catch { return null; }
      },
    });
    // 高频问题语义评估（异步批量、可降级）：无 Key 跳过；失败记 failed 并在大屏退回规则行为。
    const questionAssessor = createQuestionAssessor({
      store: questions,
      stream: modelRouter.streamFor('assessment'),
      readCredential: anyQianwenCredential,
      intervalMs: assessmentTiming.intervalMs,
      batchSize: assessmentTiming.batchSize,
      log: (event, detail) => app.log.info(detail, event),
    });
    // 云端单端口沙箱：公网参与者入口挂在主应用的 /p，不再起本机第二端口。
    const cloudOrigin = cloudMode && allowedCloudHost ? `https://${allowedCloudHost}` : undefined;
    const cloudStudentBindings = new Map<string, string>();
    const cloudClassworkSessions = new Map<string, ReturnType<typeof createClassworkSession>>();
    const cloudClasswork = (meetingId: string) => {
      let session = cloudClassworkSessions.get(meetingId);
      if (!session) {
        session = createClassworkSession({ meetingId, assignments });
        cloudClassworkSessions.set(meetingId, session);
      }
      return session;
    };
    const cloudShareView: CloudShareView | undefined = cloudMode ? {
      layout: id => ({ ...meetings.participantView(id), coursePage: meetings.getCurrent().coursePage.page }),
      bot: botHooks,
      // 电脑端左栏课件镜像：与局域网入口共用同一份 PDF/Word 渲染与错误映射。
      courseAssets: assets,
      async renderPdfPage(file, page, signal) {
        try {
          return await pdfPreview.render(file, page, signal);
        } catch (error) {
          if (error instanceof PdfPreviewError) throw new InteractionError(error.statusCode, error.code, error.message);
          throw error;
        }
      },
      renderWordPage: wordPreviewAvailable ? async (file, format, page, signal) => {
        try {
          return await renderWordPage(file, format, page, signal);
        } catch (error) {
          if (error instanceof WordPreviewError) throw new InteractionError(error.statusCode, error.code, error.message);
          throw error;
        }
      } : undefined,
      readCaptions: captions.status,
      readMinutes: minutes.readVersion,
      readTranscript: captions.readFinalized,
      readStudentProfile: students.readParticipantProfile,
      studentRoster: students.participantRoster,
      resolveStudent: students.resolveParticipantStudent,
      isAdmin: students.isAdmin,
      bindStudent: (participantId, studentId) => { cloudStudentBindings.set(participantId, studentId); },
      unbindStudent: participantId => { cloudStudentBindings.delete(participantId); },
      frequentQuestions: questions.frequentQuestions,
      danmakuSpeeds: meetings.danmakuSpeeds,
      boundStudent: participantId => cloudStudentBindings.get(participantId),
      // extendState 优先用 classwork session 读取真实作业状态；此字段仅作类型占位。
      classworkStatus: () => null,
      classwork: cloudClasswork,
      questionnaire: questionnaires,
      course: (_meetingId, surface, layout) => {
        const id = surface === 'display' ? layout.displayCourseId : layout.mobileCourseId;
        if (!id) return null;
        const asset = assets.getMetadata(id);
        if (!asset?.available || asset.purpose !== 'course') return null;
        const kind = participantCourseKind(asset.kind);
        return kind ? { id: asset.id, name: asset.name, kind } : null;
      },
    } : undefined;
    const publicInteraction = cloudMode
      ? createCloudPublicInteraction(questions, app, cloudOrigin ?? `https://${allowedCloudHost ?? 'localhost'}`, undefined, () => cloudShareCode, cloudShareView)
      : createPublicInteraction(questions, publicConfig);
    // 云端进程重启（含重新发布）后自动恢复当前会议的公网入口：主持人未主动关闭时，
    // 复用已保存的邀请码/二维码版本并重建手机的学生与随堂作业绑定。
    if (cloudMode) {
      try {
        const currentMeeting = meetings.getCurrent();
        if (currentMeeting.phase !== 'ended' && questions.isEntryOpen('public', currentMeeting.id)) {
          void (publicInteraction as ReturnType<typeof createCloudPublicInteraction>).start(currentMeeting.id)
            .catch(error => app.log.error(error, '无法恢复公网互动入口。'));
        }
      } catch { /* 无当前会议时无需恢复 */ }
    }
    const chats = createChatStore(db, Date.now, true);
    const installed = createInstalledSkillStore(db, source => {
      const document = parseDocument(source, { strict: true, uniqueKeys: true });
      if (document.errors.length || document.warnings.length) throw new Error('Invalid Skill frontmatter');
      return document.toJS({ maxAliasCount: 0 });
    });
    const skillRunner = createSkillRunner(db, meetings.readSkillOverview, () => {
      const archive = meetings.readLatestArchive();
      if (!archive) return null;
      const { id, ...meeting } = archive;
      return { meetingId: id, output: {
        ...meeting,
        recording: recordings.archiveAvailability(id),
        transcript: captions.archiveAvailability(id),
        minutes: minutes.archiveAvailability(id),
      } };
    });
    const harnessReply = meetingHarness && createMeetingHarnessReply(meetingHarness, skillRunner, qianwenCredential.read, {
      installed,
      record: chats.recordWorkshopActivity,
      readArchive: createLatestMeetingMaterialsReader({
        readLatestArchive: meetings.readLatestArchive,
        readVersion: minutes.readVersion,
        readFinalized: captions.readFinalized,
      }),
    });
    const chatService = createChatService(chats, providers,
      (provider, messages, signal, options) => qianwenChatStream(provider, messages, signal,
        { ...options, credential: qianwenCredential.read() }),
      provider => {
        if (provider.baseUrl !== qianwenBaseUrl) {
          throw new ChatModelError(503, modelIntegrationPending.code, modelIntegrationPending.message);
        }
        validateQianwenChatProvider(provider, qianwenCredential.read());
      }, harnessReply);
    app.register(async (scope) => {
      registerAssetRoutes(scope, assets, pdfPreview.render, renderWordPage, {
        ...(databasePath === ':memory:' ? {} : { previewCacheDir: join(dirname(databasePath), 'preview-cache') }),
      });
    });
    // 云端沙箱无 Swift Vision，名单图片 OCR 改用千问视觉模型。
    const ocrKey = cloudMode ? qianwenCredential.read() : undefined;
    app.register(async (scope) => {
      registerStudentRoutes(scope, students, ocrKey ? createCloudStudentOcr(ocrKey) : undefined);
    });
    app.register(async (scope) => {
      registerRecordingRoutes(scope, recordings, meetings, (id, ownerId) => {
        if (agentVoice.active()) throw new RecordingError(409, 'AGENT_AUDIO_IN_USE', voiceAudioInUse);
        try { captions.assertAudioOwner(id, ownerId); }
        catch (error) {
          if (error instanceof CaptionError) throw new RecordingError(error.statusCode, error.code, error.message);
          throw error;
        }
      });
      registerCaptionRoutes(scope, captions);
    });
    registerAssignmentRoutes(app, assignments, learner);
    registerQuestionnaireRoutes(app, questionnaires, questionnaireDrafts, {
      meetingExists: id => {
        try { meetings.getMeeting(id); return true; } catch { return false; }
      },
    });
    const archives = createMeetingArchiveService(assets, recordings, captions.transcript, minutes.status, questions.archiveQuestions);
    registerLayoutSchemeRoutes(app, layoutSchemes);
    registerMeetingRoutes(app, meetings, archives, {
      onLayoutSaved: id => {
        try {
          interaction.refreshCourse(id);
        } catch (error) {
          app.log.error({ err: error }, '无法更新本场课件跟随状态。');
        }
        try {
          // Apply the saved speeds to both tracks even when no canvas is polling.
          interaction.playback(id, 'display');
        } catch (error) {
          app.log.error({ err: error }, '无法更新本场弹幕速度。');
        }
      },
      finishCaptions: captions.finishMeeting,
      onEnded: minutes.finishMeeting,
      onArchiveDeleted: id => {
        minutes.forgetMeeting(id);
        voiceWakeRef.service?.forgetMeeting(id);
        // 会议档案被真正删除时才清算互动入口与参会身份：平时关闭入口只是停止接入，
        // 身份必须留着，手机刷新/重进才能回到同一档案。
        interaction.forgetMeeting(id);
        publicInteraction.forgetMeeting(id);
      },
    });
    registerMinutesRoutes(app, minutes, meetings.readPhase, captions.finishMeeting);
    registerInteractionRoutes(app, questions, interaction, publicInteraction,
      cloudMode ? publicInteraction as unknown as Parameters<typeof registerInteractionRoutes>[4] : undefined,
      botRef.api, voiceWakeRef.service);
    realtimeHub = registerRealtimeRoutes(app, {
      snapshot: id => {
        try { const current = meetings.getCurrent(); return current.id === id ? current : null; } catch { return null; }
      },
      captions: id => captions.status(id),
      display: id => {
        const base = questions.display(id);
        const voiceCommand = voiceWakeRef.service?.display(id);
        return voiceCommand ? { ...base, voiceCommand } : base;
      },
      danmaku: id => ({ display: interaction.playback(id, 'display'), mobile: interaction.playback(id, 'mobile') }),
      minutes: id => minutes.status(id),
      signatures: id => {
        const caption = captions.status(id);
        const display = questions.display(id);
        const voiceCommand = voiceWakeRef.service?.display(id) ?? null;
        const displayTrack = interaction.playback(id, 'display');
        const mobileTrack = interaction.playback(id, 'mobile');
        const track = (value: typeof displayTrack) => `${value?.message.sequence ?? ''}:${value?.paused ?? ''}`;
        return {
          captions: `${caption.revision}|${caption.status}|${caption.error ?? ''}`,
          interaction: `${display.revision}|${JSON.stringify(voiceCommand)}`,
          danmaku: `${track(displayTrack)}|${track(mobileTrack)}`,
          minutes: minutes.signature(id),
        };
      },
    });
    const eventReflection = createEventReflectionService({
      getProvider: () => providers.list().providers.find(provider =>
        provider.credentialStatus === 'available' && provider.capabilities.includes('chat')),
      stream: qianwenChatStream,
      readCredential: qianwenCredential.read,
    });
    registerEventRoutes(app, eventStore, eventReflection, {
      readMeeting: id => {
        const meeting = meetings.getMeeting(id);
        return meeting ? { topic: meeting.topic, speaker: meeting.speaker, phase: meeting.phase } : null;
      },
      readFinalized: captions.readFinalized,
      frequentQuestions: (id, offset) => questions.frequentQuestions(id, offset),
      audienceQuestions: eventAudienceQuestions,
    });
    registerCaptionSettingsRoutes(app, captionSettings, captions.hasAudioOwner, qianwenCredential.status);
    registerChatRoutes(app, chats, chatService);
    registerAgentVoiceRoutes(app, agentVoice);
    // Token Plan 单 Key 用云端语音合成；本机与按量 Key 保持婷婷语音。
    const activeKey = qianwenCredential.read();
    const speechSynthesizer = activeKey?.startsWith('sk-sp-')
      ? (text: string, signal: AbortSignal) => synthesizeTokenPlan(text, activeKey, signal)
      : synthesizeTingting;
    registerAgentVoiceSpeechRoutes(app, agentVoice.signal, speechSynthesizer);
    registerMinutesSpeechRoutes(app, speechSynthesizer);
    registerInstalledSkillRoutes(app, installed);
    registerSkillRoutes(app, skillRunner, installed.meetingQueryEnabled);
    app.get('/api/student-entry', (_request, reply) => {
      const id = meetings.getCurrent().id;
      const entry = cloudMode ? publicInteraction.entry(id) : interaction.entry(id);
      return reply.header('Cache-Control', 'no-store').send({ url: entry?.url ?? null });
    });
    // 讲台配对（管理员侧，由全局鉴权钩子挡掉讲台会话）：生成/轮换、撤销、查看当前配对码。
    app.get('/api/stage/pairing', (_request, reply) => {
      const meeting = meetings.getCurrent();
      return reply.header('Cache-Control', 'no-store').send(stagePairing.status(meeting.id, meeting.phase));
    });
    app.post('/api/stage/pairing', (_request, reply) => {
      const meeting = meetings.getCurrent();
      if (meeting.phase === 'ended') return sendError(reply, 409, 'MEETING_ENDED', '本场会议已结束，不能再配对讲台。');
      return reply.header('Cache-Control', 'no-store').send(stagePairing.create(meeting.id, Date.now()));
    });
    app.delete('/api/stage/pairing', (_request, reply) => {
      stagePairing.revoke(meetings.getCurrent().id);
      return reply.header('Cache-Control', 'no-store').send({ ok: true });
    });
    // 常驻人员账号管理：仅管理员会话可到达（教务组/主讲人与讲台会话都被全局钩子挡在 403）。
    if (localAccounts) {
      const staffFailure = (reply: FastifyReply, error: unknown) => {
        if (error instanceof StaffAccountError) return sendError(reply, error.status, error.code, error.message);
        throw error;
      };
      app.get('/api/staff-accounts', (_request, reply) =>
        reply.header('Cache-Control', 'no-store').send(staffAccounts.list()));
      app.post('/api/staff-accounts', (request, reply) => {
        const body = request.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return sendError(reply, 400, 'INVALID_STAFF_INPUT', '人员账号信息格式无效。');
        }
        try {
          const account = staffAccounts.create(body as { name?: unknown; username?: unknown; password?: unknown; role?: unknown });
          return reply.code(201).header('Cache-Control', 'no-store').send(account);
        } catch (error) {
          return staffFailure(reply, error);
        }
      });
      app.patch<{ Params: { id: string } }>('/api/staff-accounts/:id', (request, reply) => {
        const body = request.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return sendError(reply, 400, 'INVALID_STAFF_PATCH', '请提供要修改的启用状态或密码。');
        }
        if (Object.keys(body).some(key => key !== 'enabled' && key !== 'password')) {
          return sendError(reply, 400, 'INVALID_STAFF_PATCH', '只支持修改启用状态或重置密码。');
        }
        try {
          const account = staffAccounts.update(request.params.id, body as { enabled?: unknown; password?: unknown });
          return reply.header('Cache-Control', 'no-store').send(account);
        } catch (error) {
          return staffFailure(reply, error);
        }
      });
      app.delete<{ Params: { id: string } }>('/api/staff-accounts/:id', (request, reply) => {
        try {
          staffAccounts.remove(request.params.id);
          return reply.code(204).send();
        } catch (error) {
          return staffFailure(reply, error);
        }
      });
    }
    app.addHook('preClose', async () => publicInteraction.shutdown());
    app.addHook('preClose', async () => chatService.shutdown());
    app.addHook('preClose', () => minutes.shutdown());
    app.addHook('preClose', () => botRef.api?.shutdown());
    app.addHook('preClose', () => questionAssessor.shutdown());
    app.addHook('preClose', () => questionnaireDrafts.shutdown());
    app.addHook('preClose', () => modelRouter.shutdown());
    app.addHook('preClose', () => voiceWakeRef.service?.shutdown());
    app.addHook('preClose', async () => {
      try {
        await interaction.shutdown();
      } finally {
        try { await wordPreview.close(); } finally { await pdfPreview.close(); }
      }
    });
    app.addHook('preClose', async () => {
      agentVoice.shutdown();
      captions.shutdown();
      await nativeCaptions.close();
    });
  } catch (error) {
    db.close();
    preferences.close();
    throw error;
  }
  app.addHook('onClose', async () => {
    db.close();
    preferences.close();
  });

  app.addHook('onRequest', async (request, reply) => {
    const host = request.headers.host ?? '';
    const { origin } = request.headers;
    reply.header('X-Content-Type-Options', 'nosniff');
    if (!cloudMode) {
      // 本机模式：仅允许本机地址访问。
      if (!/^(localhost|127\.0\.0\.1)(?::\d{1,5})?$/i.test(host) ||
          (origin !== undefined && origin !== `http://${host}`)) {
        return sendError(reply, 403, 'FORBIDDEN', '请通过工作台的本地地址访问。');
      }
    } else {
      // 云端：同源校验用 Host；配置了 allowedHost 时额外校验，防止反代把 Host 改写为内部地址后仍放行外部来源。
      // 即使完全公开也保留同源校验，避免跨站请求伪造与资源盗用。
      if (origin !== undefined && !isAllowedCloudOrigin(origin, host, allowedCloudHost)) {
        return sendError(reply, 403, 'FORBIDDEN', '请求来源无效。');
      }
      // 记住发布平台网关下发的分享码票据。onRequest 阶段 query 尚未解析，直接从原始 URL 取。
      // 分享码会随重新发布变化，因此每次合法请求都更新，保证入口链接始终使用当前票据。
      try {
        const code = new URL(request.url, 'http://localhost').searchParams.get('sharecode');
        if (code && /^[A-Za-z0-9_-]{1,64}$/.test(code)) cloudShareCode = code;
      } catch { /* URL 异常时忽略，保持上一次票据 */ }
    }
    // 未启用鉴权（云端完全公开或测试注入）时全部放行。
    if (!authActive) return;
    // 放行登录页、静态资源与公网参与者入口。
    // 参与者页面/API 自带邀请码与 token 鉴权，无需管理端访问口令。
    const pathname = request.url.split('?')[0] ?? '';
    const participantPath = pathname === '/p' || pathname.startsWith('/participant') || pathname.startsWith('/api/participant/');
    if (pathname === loginPath || pathname === logoutPath || pathname === sessionPath || pathname === setupPath ||
        pathname === '/api/student-entry' || pathname === healthPath || pathname === '/' || pathname.startsWith('/assets/') || pathname.startsWith('/fonts/') || pathname.startsWith('/avatars/') || participantPath) {
      return;
    }
    // 讲台配对是唯一不需要已有会话的写接口，自带 6 位配对码与失败限流。
    if ((pathname === stagePairPath || pathname === stageResumePath) && request.method === 'POST') return;
    // 讲台标签页显式携带 X-Stage-Token 时，只按讲台会话鉴权，不受同浏览器管理员 Cookie 影响：
    // 控台标签页不带该头照常走管理员会话，两个标签页各自有效、互不顶替。
    const explicitStage = stageHeaderToken(request);
    if (explicitStage !== undefined) {
      if (stagePairing.authenticate(explicitStage)) {
        if (stageAllowedRoute(request.method, pathname)) return;
        return sendError(reply, 403, 'STAGE_SESSION_ONLY', '讲台会话只能用于讲台放映，请用管理员身份登录。');
      }
      return sendError(reply, 401, 'UNAUTHORIZED', '讲台会话已失效，请重新输入配对码。');
    }
    const secret = currentAuthSecret();
    if (secret?.length && sessionFromRequest(request, secret)) {
      // 采音写接口只属于讲台端：管理员在控台直接启停/收回录音字幕一律拒绝；
      // 同机管理员经由讲台页（领取过采音令牌）或讲台配对会话/主讲人账号才放行。
      if (stageCaptureRoute(request.method, pathname) && !stageCaptureTokens.verify(request.headers['x-stage-capture'])) {
        return sendError(reply, 403, 'STAGE_CAPTURE_ONLY', '麦克风与收音只能在讲台端使用。');
      }
      return;
    }
    // 常驻人员账号会话：教务组只进档案库，主讲人只进讲台，越权接口一律 403。
    if (localAccounts) {
      const staff = staffAccounts.authenticate(staffTokenFromRequest(request));
      if (staff) {
        if (staffAllowedRoute(request.method, pathname)) return;
        return sendError(reply, 403, 'ROLE_FORBIDDEN', '教务组账号仅可访问档案库。');
      }
    }
    // 讲台会话（配对码换取）：只放行讲台放映、本机采音与字幕上传所需的接口。
    if (stagePairing.authenticate(stageTokenFromRequest(request))) {
      if (stageAllowedRoute(request.method, pathname)) return;
      return sendError(reply, 403, 'STAGE_SESSION_ONLY', '讲台会话只能用于讲台放映，请用管理员身份登录。');
    }
    const message = adminAuth && !adminAuth.initialized() ? '请先设置管理员密码。' : '请输入管理员密码。';
    if (pathname.startsWith('/api/')) return sendError(reply, 401, 'UNAUTHORIZED', message);
    return sendError(reply, 401, 'UNAUTHORIZED', message);
  });
  app.setErrorHandler((error, request, reply) => {
    const status = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
      ? error.statusCode
      : 500;
    if (status === 413) return sendError(reply, status, 'PAYLOAD_TOO_LARGE', '请求内容超过大小限制。');
    // 业务拒绝（InteractionError，如 409 COURSE_PAGE_CHANGED、404 TRANSCRIPT_UNAVAILABLE）保留真实 code 与 message：
    // 云端模式的参与者路由直接挂在主应用上，不能像局域网实例那样走 participantError，也不能被下面的通用 4xx 文案吞掉。
    if (error instanceof InteractionError && status >= 400 && status < 500) {
      return sendError(reply, status, error.code, error.message);
    }
    if (status >= 400 && status < 500) {
      return sendError(reply, status, 'INVALID_REQUEST', '请求格式无效。');
    }
    request.log.error({ err: error }, '请求处理失败');
    return sendError(reply, 500, 'INTERNAL_ERROR', '处理失败，请重试。');
  });
  app.setNotFoundHandler((_request, reply) => notFound(reply));

  function sessionCookie(request: FastifyRequest, secret: Buffer) {
    const secure = forwardedHttps(request) ? '; Secure' : '';
    return `${authCookie}=${sessionToken(secret)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionMaxAge}${secure}`;
  }
  function clearSessionCookie(request: FastifyRequest) {
    const secure = forwardedHttps(request) ? '; Secure' : '';
    return `${authCookie}=; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=0`;
  }

  function stageCookie(request: FastifyRequest, token: string) {
    const secure = forwardedHttps(request) ? '; Secure' : '';
    return `${stageCookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${stageMaxAgeSeconds}${secure}`;
  }
  function clearStageCookie(request: FastifyRequest) {
    const secure = forwardedHttps(request) ? '; Secure' : '';
    return `${stageCookieName}=; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=0`;
  }
  // 讲台配对/续连只下发讲台 Cookie，不再清掉管理员与人员账号 Cookie：
  // 同一浏览器可以同时开控台（管理员会话）与讲台（标签页内 X-Stage-Token）。
  function stageEntryCookies(request: FastifyRequest, token: string) {
    return [stageCookie(request, token)];
  }
  function staffCookie(request: FastifyRequest, token: string) {
    const secure = forwardedHttps(request) ? '; Secure' : '';
    return `${staffCookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${staffMaxAgeSeconds}${secure}`;
  }
  function clearStaffCookie(request: FastifyRequest) {
    const secure = forwardedHttps(request) ? '; Secure' : '';
    return `${staffCookieName}=; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=0`;
  }

  if (authActive) {
    if (adminAuth) {
      app.post(setupPath, (request, reply) => {
        try {
          adminAuth.setup((request.body as { password?: unknown } | null)?.password);
        } catch (error) {
          if (error instanceof AdminAuthError) return sendError(reply, error.status, error.code, error.message);
          throw error;
        }
        return reply.header('Set-Cookie', [sessionCookie(request, adminAuth.secret()!), clearStaffCookie(request)]).send({ ok: true });
      });
      app.post(passwordPath, (request, reply) => {
        const body = request.body as { currentPassword?: unknown; newPassword?: unknown } | null;
        try {
          adminAuth.changePassword(body?.currentPassword, body?.newPassword);
        } catch (error) {
          if (error instanceof AdminAuthError) return sendError(reply, error.status, error.code, error.message);
          throw error;
        }
        return reply.header('Set-Cookie', [sessionCookie(request, adminAuth.secret()!), clearStaffCookie(request)]).send({ ok: true });
      });
    }
    app.post(loginPath, (request, reply) => {
      const body = request.body as { username?: unknown; password?: unknown } | null;
      const username = typeof body?.username === 'string' ? body.username.trim() : '';
      // 填了非 admin 的登录名即按常驻人员账号（教务组 / 主讲人）校验；留空或 admin 仍走管理员密码。
      if (localAccounts && username && username.toLowerCase() !== 'admin') {
        const source = request.ip || 'unknown';
        if (!staffLoginLimiter.check(source)) {
          return sendError(reply, 429, 'LOGIN_RATE_LIMITED', '尝试次数过多，请稍后再试。');
        }
        let signedIn: ReturnType<typeof staffAccounts.login>;
        try { signedIn = staffAccounts.login(username, body?.password); }
        catch (error) {
          if (error instanceof StaffAccountError) return sendError(reply, error.status, error.code, error.message);
          throw error;
        }
        if (!signedIn) {
          staffLoginLimiter.fail(source);
          return sendError(reply, 401, 'UNAUTHORIZED', '账号或密码不正确，或账号已停用。');
        }
        staffLoginLimiter.clear(source);
        return reply.header('Set-Cookie', [staffCookie(request, signedIn.token), clearSessionCookie(request)])
          .header('Cache-Control', 'no-store').send({ ok: true });
      }
      const password = body?.password;
      const source = request.ip || 'unknown';
      if (!adminLoginLimiter.check(source)) {
        return sendError(reply, 429, 'LOGIN_RATE_LIMITED', '尝试次数过多，请稍后再试。');
      }
      const ok = adminAuth ? adminAuth.verify(password) : false;
      if (!ok) {
        adminLoginLimiter.fail(source);
        return sendError(reply, 401, 'UNAUTHORIZED', adminAuth ? '管理员密码不正确。' : '访问口令不正确。');
      }
      adminLoginLimiter.clear(source);
      // 管理员一个身份只允许一个端登录：每次登录轮换会话密钥，旧设备的 Cookie 立即失效。
      try { adminAuth?.rotateSession(); }
      catch { return sendError(reply, 401, 'UNAUTHORIZED', '管理员密码尚未设置。'); }
      const secret = currentAuthSecret();
      if (!secret?.length) return sendError(reply, 401, 'UNAUTHORIZED', '管理员密码尚未设置。');
      const cookies = [sessionCookie(request, secret)];
      if (localAccounts) cookies.push(clearStaffCookie(request));
      return reply.header('Set-Cookie', cookies).send({ ok: true });
    });
    app.post(logoutPath, (request, reply) => {
      // 讲台标签页退出：只撤销这台讲台的设备授权并清讲台 Cookie，不影响同浏览器的控台管理员会话。
      const explicitStage = stageHeaderToken(request);
      if (explicitStage !== undefined) {
        stagePairing.revokeDevice(explicitStage);
        return reply.header('Set-Cookie', [clearStageCookie(request)]).send({ ok: true });
      }
      const secret = currentAuthSecret();
      const adminSession = !!secret?.length && sessionFromRequest(request, secret);
      // 管理员退出即吊销本机全部管理员会话（轮换会话密钥，旧 Cookie 立即失效）。
      if (adminSession) {
        try { adminAuth?.rotateSession(); } catch { /* 未初始化时无需吊销 */ }
      }
      if (localAccounts) {
        const token = staffTokenFromRequest(request);
        if (token) staffAccounts.logout(token);
      }
      // 独立讲台设备退出登录：撤销本机设备授权并清掉讲台 Cookie。管理员同浏览器退出时不动另一标签页的讲台设备。
      if (!adminSession) stagePairing.revokeDevice(stageCookieToken(request));
      const cookies = [clearSessionCookie(request), clearStageCookie(request)];
      if (localAccounts) cookies.push(clearStaffCookie(request));
      return reply.header('Set-Cookie', cookies).send({ ok: true });
    });
  }

  // 统一的会话探测：本机与云端前端共用同一份登录界面。
  // 讲台配对会话只返回 stageOnly（前端只渲染讲台）；教务组账号带回 role 与姓名。
  // 讲台页采音令牌：讲台页加载时领取并随采音写请求附带；仅管理员会话或讲台端可到达这里
  //（讲台配对会话已在白名单外被 403，主讲人/教务同样不放行）。无鉴权部署直接签发。
  app.post('/api/stage/capture-token', (_request, reply) =>
    reply.header('Cache-Control', 'no-store').send({ token: stageCaptureTokens.issue() }));

  // 讲台单窗口租约：同一时间只允许一个讲台页处于激活状态（同一浏览器多标签或不同设备后开者生效）。
  const stageLeaseClient = (body: unknown) => {
    const clientId = (body as { clientId?: unknown } | null)?.clientId;
    return typeof clientId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(clientId) ? clientId : null;
  };
  app.post('/api/stage/claim', (request, reply) => {
    const clientId = stageLeaseClient(request.body);
    if (!clientId) return sendError(reply, 400, 'INVALID_REQUEST', '讲台窗口标识无效。');
    // 讲台仅限配对码进入：只有讲台配对会话可以占用讲台，管理员/人员账号会话一律拒绝。
    if (!stagePairing.authenticate(stageTokenFromRequest(request))) {
      return sendError(reply, 403, 'STAGE_PAIRING_REQUIRED', '讲台仅限配对码进入，请从控台生成配对码。');
    }
    stageLease.clientId = clientId;
    return reply.header('Cache-Control', 'no-store').send({ active: true });
  });
  app.post('/api/stage/heartbeat', (request, reply) => {
    const clientId = stageLeaseClient(request.body);
    if (!clientId) return sendError(reply, 400, 'INVALID_REQUEST', '讲台窗口标识无效。');
    return reply.header('Cache-Control', 'no-store').send({ active: stageLease.clientId === clientId });
  });
  app.post('/api/stage/release', (request, reply) => {
    const clientId = stageLeaseClient(request.body);
    if (clientId && stageLease.clientId === clientId) stageLease.clientId = null;
    return reply.header('Cache-Control', 'no-store').send({ ok: true });
  });

  app.get(sessionPath, (request, reply) => {
    const secret = currentAuthSecret();
    const explicitStage = stageHeaderToken(request);
    const stageHeaderValid = !!explicitStage && !!stagePairing.authenticate(explicitStage);
    // 无效的讲台标签页令牌一律按未登录处理，不能回落到同浏览器里的管理员 Cookie（否则讲台页会变成管理员）。
    const stageHeaderRejected = authActive && explicitStage !== undefined && !stageHeaderValid;
    const adminSession = !stageHeaderRejected && !stageHeaderValid && !!secret?.length && sessionFromRequest(request, secret);
    const staff = !stageHeaderRejected && !stageHeaderValid && !adminSession && localAccounts
      ? staffAccounts.authenticate(staffTokenFromRequest(request)) : null;
    // 讲台会话：显式标签页令牌优先，其次独立设备的讲台 Cookie（Cookie 只在没有管理员/人员会话时生效）。
    const stageOnly = authActive && !stageHeaderRejected && !adminSession && !staff &&
      (stageHeaderValid || !!stagePairing.authenticate(stageCookieToken(request)));
    // 带旧 Cookie 但会话已失效：说明被同身份的新登录顶下线（或账号被停用/改密），前端给出对应提示。
    const staleCookie = authActive && !adminSession && !staff && !stageOnly && (
      stageHeaderRejected || !!sessionCookieValue(request) || !!staffTokenFromRequest(request) || !!stageTokenFromRequest(request));
    return reply.header('Cache-Control', 'no-store').send({
      authenticated: authActive ? (adminSession || !!staff || stageOnly) : true,
      initialized: authActive ? (adminAuth?.initialized() ?? true) : true,
      cloudMode,
      ...(stageOnly ? { stageOnly: true } : {}),
      ...(staleCookie ? { superseded: true } : {}),
      ...(staff ? { role: staff.role, name: staff.name } : {}),
      // 云端沙箱缺少 macOS 原生工具链，这些底层引擎仅在单机 macOS 上可用；
      // 对应能力已用云端替代实现（千问字幕/视觉、pdfjs、浏览器语音、同域名参与者入口）。
      ...(cloudMode ? { localOnly: ['native-caption', 'voice-speech'] } : {}),
    });
  });

  // 讲台配对：凭控台生成的 6 位码换取只够讲台放映的会话（不进管理员口令体系）。
  app.post(stagePairPath, (request, reply) => {
    const source = request.ip || 'unknown';
    if (!stagePairLimiter.check(source)) {
      return sendError(reply, 429, 'PAIRING_RATE_LIMITED', '尝试次数过多，请稍后再试。');
    }
    const code = (request.body as { code?: unknown } | null)?.code;
    const token = normalizeStageCode(code) ? stagePairing.exchange(code) : null;
    if (!token) {
      stagePairLimiter.fail(source);
      return sendError(reply, 401, 'PAIRING_INVALID', '配对码不正确或已失效。');
    }
    stagePairLimiter.clear(source);
    // 配对成功即退出管理员/教务会话，只保留讲台配对会话；令牌长期记住这台讲台设备。
    const cookies = stageEntryCookies(request, token);
    // 同值令牌随响应返回一次，供讲台本机 localStorage 保存：Cookie 闪退丢失或换场时凭它自动续连。
    return reply.header('Set-Cookie', cookies)
      .header('Cache-Control', 'no-store').send({ ok: true, token });
  });

  // 讲台续连：本场配对或这台讲台的长期设备授权仍有效时，凭本机保存的令牌重新签发讲台 Cookie，
  // 免重新输入配对码；换码、撤销配对或讲台退出登录后令牌立即失效。
  app.post(stageResumePath, (request, reply) => {
    const source = request.ip || 'unknown';
    if (!stagePairLimiter.check(source)) {
      return sendError(reply, 429, 'PAIRING_RATE_LIMITED', '尝试次数过多，请稍后再试。');
    }
    const token = (request.body as { token?: unknown } | null)?.token;
    const meetingId = typeof token === 'string' ? stagePairing.authenticate(token) : null;
    if (!meetingId) {
      stagePairLimiter.fail(source);
      return sendError(reply, 401, 'STAGE_RESUME_INVALID', '讲台会话已失效，请重新输入配对码。');
    }
    stagePairLimiter.clear(source);
    const cookies = stageEntryCookies(request, token as string);
    return reply.header('Set-Cookie', cookies)
      .header('Cache-Control', 'no-store').send({ ok: true });
  });

  // 就绪探针：不鉴权、不碰数据库，供网关/监控判断进程是否已监听，
  // 便于在冷启动完成前拦截流量，降低发布初期 502 的暴露窗口。
  app.get(healthPath, (_request, reply) => {
    return reply.header('Cache-Control', 'no-store').send({
      status: 'ok', mode: cloudMode ? 'cloud' : 'local', cloudMode, uptime: process.uptime(),
    });
  });

  app.get(preferencesPath, (_request, reply) => {
    return reply.header('Cache-Control', 'no-store').send(preferences.get());
  });

  app.patch(preferencesPath, (request, reply) => {
    if (!validPatch(request.body)) {
      return sendError(reply, 400, 'INVALID_REQUEST', '请选择有效的主题和栏宽设置。');
    }
    return reply.header('Cache-Control', 'no-store').send(preferences.patch(request.body));
  });

  if (distDirectory) {
    // 首页统一返回前端壳：未初始化显示首次设密，未登录显示身份选择页（与本地一致）。
    app.get('/', (_request, reply) => sendFile(reply, join(distDirectory, 'index.html'), 'text/html; charset=utf-8', pageCacheControl));
    app.get<{ Params: { filename: string } }>('/assets/:filename', (request, reply) => {
      const { filename } = request.params;
      if (!/^[a-zA-Z0-9_-]+\.(?:css|js)$/.test(filename)) return notFound(reply);
      const contentType = filename.endsWith('.css') ? 'text/css' : 'text/javascript';
      return sendFile(reply, join(distDirectory, 'assets', filename), `${contentType}; charset=utf-8`, assetCacheControl, request.headers['accept-encoding']);
    });
    // 内置离线字体（Inter / Noto Sans SC）：桌面端与手机参与页同源引用，不依赖外网 CDN。
    app.get<{ Params: { filename: string } }>('/fonts/:filename', (request, reply) => {
      const { filename } = request.params;
      if (!/^(?:[a-z0-9-]+\.woff2|fonts\.css)$/.test(filename)) return notFound(reply);
      const css = filename.endsWith('.css');
      return sendFile(reply, join(distDirectory, 'fonts', filename), css ? 'text/css; charset=utf-8' : 'font/woff2',
        assetCacheControl, css ? request.headers['accept-encoding'] : undefined);
    });
    // 讲台与控台同源显示发言人拟态头像（手机页由局域网入口单独挂载同一路由）。
    app.get<{ Params: { filename: string } }>('/avatars/:filename', (request, reply) => {
      const data = participantAvatar(request.params.filename);
      if (!data) return notFound(reply);
      return reply.type('image/webp').header('Cache-Control', 'public, max-age=604800')
        .header('X-Content-Type-Options', 'nosniff').send(data);
    });
    // 入口页鲁宝宝是 9 张叠加图层（/avatars/bot/bot-*.webp）：生产服务必须挂嵌套目录路由，
    // 否则线上只显示破图占位（本地 Vite 直接服务 public/，掩盖了缺失）。
    app.get<{ Params: { filename: string } }>('/avatars/bot/:filename', (request, reply) => {
      const data = mascotAvatar(request.params.filename);
      if (!data) return notFound(reply);
      return reply.type('image/webp').header('Cache-Control', 'public, max-age=604800')
        .header('X-Content-Type-Options', 'nosniff').send(data);
    });
  }

  return app;
}
