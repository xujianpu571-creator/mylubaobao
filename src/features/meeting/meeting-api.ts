import type { Asset, AssetPurpose } from '../../contracts/assets.ts';
import type { ClassworkStatus } from '../../contracts/assignments.ts';
import type { CaptionState } from '../../contracts/captions.ts';
import type { BotAnswerResult, DanmakuPlayback, FrequentQuestionPage, InteractionBotSnapshot, InteractionDirector, InteractionDisplay, InteractionEntrySnapshot, InteractionFeed, InteractionInterface, InteractionQuestion, InteractionQuestionPage, PdfPageResult, PdfPageSelection, PublicInteractionEntrySnapshot, VideoPlaybackSample } from '../../contracts/interaction.ts';
import type { CanvasLayout, Surface } from '../../contracts/layout.ts';
import type { MeetingMinutes, MinutesDiagnostics, MinutesSkip } from '../../contracts/meeting-minutes.ts';
import type { MeetingArchiveSummary, CoursePageChange, MeetingCommand, MeetingSnapshot, MeetingSummary, StagePairingStatus } from '../../contracts/meeting.ts';
import type { RecordingStatus } from '../../contracts/recording.ts';
import { currentStageCaptureToken } from './stage-capture-token.ts';

export class MeetingRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function requestFailure(status: number, message: string | undefined, code: string | undefined) {
  // 平台网关拦截（403/401）时响应不是应用 JSON，直接展示兜底文案会让用户以为是功能坏了。
  // 这里按状态码给出可操作的提示，让「链接票据失效」与「服务暂不可用」一眼可辨。
  if (status === 401) return new MeetingRequestError(message || '登录状态已失效，请刷新页面重试。', status, code || 'UNAUTHORIZED');
  if (status === 403) return new MeetingRequestError(
    message || '访问票据已失效，请用主持人提供的最新链接重新打开。', status, code || 'FORBIDDEN');
  if (status === 503) return new MeetingRequestError(message || '服务暂时不可用，请稍后重试。', status, code || 'UNAVAILABLE');
  return new MeetingRequestError(message || '操作失败，请重试。', status, code || '');
}

/** 不可变课件内容与页图服务端已返回 public,max-age=31536000,immutable，允许浏览器强缓存。 */
function isImmutableAssetPath(path: string): boolean {
  return /^\/assets\/[^/]+\/(?:pdf-preview|word-preview)(\?|$)/.test(path) ||
    /^\/assets\/[^/]+\/content\?v=/.test(path);
}

async function responseFor(path: string, options: RequestInit = {}): Promise<Response> {
  // 超时不是为了限制慢请求，而是为了让断网时尽快失败：现场投屏会切换网络，
  // 请求挂 10 秒以上会让整个界面看起来「点了没反应」，这里压到 3.5 秒。
  const response = await fetch('/api' + path, {
    cache: isImmutableAssetPath(path) ? 'force-cache' : 'no-store',
    signal: AbortSignal.timeout(3_500), ...options,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw requestFailure(response.status, error.message, error.code);
  }
  return response;
}

/** 录音/字幕写请求附带讲台采音令牌（管理员同机打开讲台时服务端据此判定讲台端）。 */
function withStageCapture(path: string, options: RequestInit): RequestInit {
  const token = currentStageCaptureToken();
  const method = (options.method ?? 'GET').toUpperCase();
  if (!token || method === 'GET' || !/\/meetings\/[^/]+\/(?:recording|captions)\//.test(path)) return options;
  return { ...options, headers: { ...(options.headers as Record<string, string> | undefined), 'X-Stage-Capture': token } };
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  return (await responseFor(path, withStageCapture(path, options))).json();
}

type PagedCourseKind = 'pdf' | 'word';
const coursePageSignal = (kind: PagedCourseKind, signal: AbortSignal) =>
  AbortSignal.any([signal, AbortSignal.timeout(kind === 'word' ? 90_000 : 45_000)]);

/**
 * 上传超时按体积算，不沿用 3.5 秒的命令超时：单文件上限已到 150 MiB，
 * 现场 Wi-Fi 或手机热点上行可能只有 1–2 MB/s，固定 90 秒会把正常上传判成失败。
 * 每 512 KiB 给 1 秒（约等于 0.5 MB/s 的下限），150 MiB 约 300 秒。
 */
const uploadTimeout = (bytes: number) => Math.max(90_000, Math.ceil(bytes / (512 * 1024)) * 1_000);

/**
 * 超过这个体积改走分片：托管网关（stgw）把单请求体卡在 100 MiB，
 * 整包直传会让 100 MB 以上的课件直接被网关拒掉（返回的是英文 HTML，不是我们的提示）。
 * 阈值取 16 MiB，小文件仍走一次请求，大文件才付建会话的额外来回。
 */
const uploadChunkThreshold = 16 * 1024 * 1024;

type UploadSession = { id: string; size: number; chunkBytes: number; chunks: number; received: number };

/**
 * 上传用 XHR 而不是 fetch：fetch 没有上传进度事件，150 MB 在 600 KB/s 下要传 4 分钟，
 * 期间界面只能显示「正在上传」，用户无法分辨「在传」和「卡死」。
 */
function uploadRequest<T>(path: string, init: {
  method: 'POST' | 'PUT';
  body: Blob;
  headers?: Record<string, string>;
  timeout: number;
}, onProgress?: (loaded: number) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(init.method, '/api' + path);
    xhr.timeout = init.timeout;
    xhr.responseType = 'json';
    for (const [name, value] of Object.entries(init.headers ?? {})) xhr.setRequestHeader(name, value);
    if (onProgress) {
      xhr.upload.onprogress = event => { if (event.lengthComputable) onProgress(event.loaded); };
    }
    xhr.onload = () => {
      const body = xhr.response as { message?: string; code?: string } | null;
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(body as T);
        return;
      }
      // 网关拦截时响应体不是本站 JSON，无法取到 message；413 单独给出可操作的提示，
      // 否则用户会看到「操作失败，请重试」而不知道是文件太大。
      if (xhr.status === 413) {
        reject(new MeetingRequestError(body?.message ?? '上传体积超过服务器允许的上限，请压缩文件后重试。',
          413, body?.code ?? 'ASSET_TOO_LARGE'));
        return;
      }
      reject(requestFailure(xhr.status, body?.message, body?.code));
    };
    xhr.onerror = () => reject(new MeetingRequestError('网络已断开，上传未完成，请重试。', 0, 'NETWORK'));
    xhr.ontimeout = () => reject(new MeetingRequestError('上传超时，请检查网络后重试。', 0, 'TIMEOUT'));
    xhr.onabort = () => reject(new MeetingRequestError('上传已取消。', 0, 'ABORTED'));
    xhr.send(init.body);
  });
}

const uploadHeaders = (file: File) => ({
  'Content-Type': 'application/octet-stream',
  'X-Asset-Name': encodeURIComponent(file.name),
  ...(file.type ? { 'X-Asset-Type': file.type } : {}),
});

function uploadWhole(file: File, purpose: AssetPurpose, onProgress?: (sent: number) => void) {
  return uploadRequest<Asset>('/assets?purpose=' + purpose, {
    method: 'POST',
    body: file,
    headers: uploadHeaders(file),
    timeout: uploadTimeout(file.size),
  }, onProgress);
}

/**
 * 分片上传：按服务端返回的 chunkBytes 切片，严格按序号顺序发送（服务端拒绝乱序），
 * 单片失败会退避重试；重试用尽时主动丢弃会话，避免暂存区留垃圾。
 */
async function uploadInChunks(file: File, purpose: AssetPurpose, onProgress?: (sent: number) => void) {
  const session = await uploadRequest<UploadSession>('/assets/uploads?purpose=' + purpose, {
    method: 'POST',
    body: new Blob([JSON.stringify({ size: file.size })], { type: 'application/json' }),
    headers: {
      'Content-Type': 'application/json',
      'X-Asset-Name': encodeURIComponent(file.name),
      ...(file.type ? { 'X-Asset-Type': file.type } : {}),
    },
    timeout: 15_000,
  });
  const abortSession = () => {
    void fetch('/api/assets/uploads/' + encodeURIComponent(session.id), { method: 'DELETE' }).catch(() => {});
  };
  let sent = 0;
  try {
    for (let sequence = 0; sequence < session.chunks; sequence += 1) {
      const start = sequence * session.chunkBytes;
      const chunk = file.slice(start, Math.min(start + session.chunkBytes, file.size));
      for (let attempt = 0; ; attempt += 1) {
        try {
          await uploadRequest<UploadSession>(
            '/assets/uploads/' + session.id + '/chunks/' + sequence,
            { method: 'PUT', body: chunk, headers: { 'Content-Type': 'application/octet-stream' }, timeout: 120_000 },
            loaded => onProgress?.(sent + loaded),
          );
          break;
        } catch (error) {
          // 4xx 是确定的拒绝（顺序错、大小不符、会话过期），重试只会重复失败。
          const fatal = error instanceof MeetingRequestError && error.status >= 400 && error.status < 500;
          if (fatal || attempt >= 2) {
            abortSession();
            throw error;
          }
          await new Promise(done => setTimeout(done, 800 * (attempt + 1)));
        }
      }
      sent += chunk.size;
      onProgress?.(sent);
    }
    return await uploadRequest<Asset>('/assets/uploads/' + session.id + '/complete', {
      method: 'POST', body: new Blob([]), timeout: 120_000,
    });
  } catch (error) {
    abortSession();
    throw error;
  }
}

function json(body: object, method: 'POST' | 'PATCH' | 'PUT' | 'DELETE' = 'POST'): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

/** 自定义布局方案（仅大屏画布，跨课程持久）。 */
export interface SavedLayoutScheme {
  id: string;
  name: string;
  layout: CanvasLayout;
  createdAt: number;
  updatedAt: number;
}

export const layoutSchemesApi = {
  list: () => request<{ schemes: SavedLayoutScheme[] }>('/layout-schemes'),
  create: (name: string, layout: CanvasLayout) =>
    request<{ scheme: SavedLayoutScheme }>('/layout-schemes', json({ name, layout })),
  remove: (id: string) => request<{ ok: true }>('/layout-schemes/' + encodeURIComponent(id), { method: 'DELETE' }),
};

/** 课件目录短时缓存：控台刷新/重进与窗口聚焦不重复拉同一份列表；上传/移除时立即失效。 */
let assetsCache: { at: number; value: Asset[] } | null = null;
export function invalidateAssetsCache() { assetsCache = null; }

export const meetingApi = {
  current: () => request<MeetingSnapshot>('/meetings/current'),
  history: (signal?: AbortSignal) => request<MeetingArchiveSummary[]>('/meetings', signal
    ? { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) } : undefined),
  /** 上一堂课：当前课程之前最近一场已归档会议（作业画面档切换用）。 */
  previous: () => request<Pick<MeetingSummary, 'id' | 'topic' | 'speaker' | 'startedAt' | 'endedAt'> | null>('/meetings/previous'),
  command: (id: string, command: MeetingCommand) =>
    request<MeetingSnapshot>('/meetings/' + encodeURIComponent(id) + '/commands', {
      ...json(command),
      // 结束/退出要在服务端收尾录音和字幕，给足时间；其余命令仍在 3.5 秒内放弃，
      // 好让断网时的失败尽快呈现出来，而不是把界面锁住十几秒。
      ...(['pause', 'end', 'exit'].includes(command.action) ? { signal: AbortSignal.timeout(8_000) } : {}),
    }).then(result => {
      if (command.action === 'remove-course' || command.action === 'remove-ppt-course') invalidateAssetsCache();
      return result;
    }),
  assets: async () => {
    if (assetsCache && Date.now() - assetsCache.at < 5_000) return assetsCache.value;
    const value = await request<Asset[]>('/assets');
    assetsCache = { at: Date.now(), value };
    return value;
  },
  setCoursePage: (id: string, assetId: string, cursor: CoursePageChange, expectedPageRevision: number) =>
    request<MeetingSnapshot>('/meetings/' + encodeURIComponent(id) + '/course-page',
      json({
        assetId, page: cursor.page, expectedPageRevision,
        ...(cursor.step === undefined ? {} : { step: cursor.step }),
        ...(cursor.steps === undefined ? {} : { steps: cursor.steps }),
        ...(cursor.landing === undefined ? {} : { landing: cursor.landing }),
        ...(cursor.count === undefined ? {} : { count: cursor.count }),
      }, 'PATCH')),
  /** 讲台端音视频播控上报：只带当前播放状态，服务端按共享状态广播给控台。 */
  setCoursePlayback: (id: string, playback: { assetId: string; playing: boolean; positionMs: number }) =>
    request<MeetingSnapshot>('/meetings/' + encodeURIComponent(id) + '/course-playback', json(playback, 'PATCH')),
  async pagePreview(id: string, kind: PagedCourseKind, page: number, signal: AbortSignal, aspect?: number) {
    const query = '?page=' + page + (aspect === undefined ? '' : '&aspect=' + aspect.toFixed(3));
    const response = await responseFor('/assets/' + encodeURIComponent(id) + '/' + kind + '-preview' + query, {
      signal: coursePageSignal(kind, signal),
    });
    const pageCount = Number(response.headers.get('X-Pdf-Pages'));
    const blob = await response.blob();
    if (blob.type !== 'image/png' || !blob.size || !Number.isSafeInteger(pageCount) || pageCount < page) {
      throw new Error('课件预览回执无效。');
    }
    return { blob, pageCount };
  },
  /** 保存课件备注（资产属性，跨场保留）；成功后失效目录缓存，避免聚焦刷新时拿回旧备注。 */
  setAssetRemark: async (id: string, remark: string) => {
    const asset = await request<Asset>('/assets/' + encodeURIComponent(id) + '/remark', json({ remark }, 'PATCH'));
    invalidateAssetsCache();
    return asset;
  },
  upload: async (file: File, purpose: AssetPurpose, onProgress?: (sent: number) => void) => {
    const result = file.size > uploadChunkThreshold
      ? await uploadInChunks(file, purpose, onProgress) : await uploadWhole(file, purpose, onProgress);
    invalidateAssetsCache();
    return result;
  },
};

/** version 传资源校验和时走不可变缓存，避免切换课件重复下载同一文件。 */
export const assetContentUrl = (id: string, version?: string) => '/api/assets/' + encodeURIComponent(id) + '/content'
  + (version ? '?v=' + encodeURIComponent(version) : '');
// Keynote 课件由服务端解析为纯 JSON deck；媒体资源单独按 id 读取（内容随资产不可变，可长缓存）。
export const assetKeynoteDeckUrl = (id: string, version?: string) => '/api/assets/' + encodeURIComponent(id) + '/keynote'
  + (version ? '?v=' + encodeURIComponent(version) : '');
export const assetKeynoteResourceUrl = (id: string, resourceId: string) =>
  '/api/assets/' + encodeURIComponent(id) + '/keynote-resource/' + encodeURIComponent(resourceId);

export const meetingErrorText = (error: unknown, fallback: string) =>
  error instanceof MeetingRequestError ? error.message : fallback;

const minutesPath = (meetingId: string) => '/meetings/' + encodeURIComponent(meetingId) + '/minutes';
const minutesSignal = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(15_000)]);

export const minutesApi = {
  read: (id: string, signal: AbortSignal) =>
    request<MeetingMinutes>(minutesPath(id), { signal: minutesSignal(signal) }),
  configure: (id: string, providerId: string | null) =>
    request<MeetingMinutes>(minutesPath(id), json({ providerId }, 'PATCH')),
  retry: (id: string) => request<MeetingMinutes>(minutesPath(id) + '/retry', { method: 'POST' }),
  diagnostics: (id: string, signal: AbortSignal) =>
    request<MinutesDiagnostics>(minutesPath(id) + '/diagnostics', { signal: minutesSignal(signal) }),
  skips: (id: string, signal: AbortSignal) =>
    request<{ skips: MinutesSkip[] }>(minutesPath(id) + '/skips', { signal: minutesSignal(signal) }),
  retrySkip: (id: string, sequence: number) =>
    request<{ status: 'saved'; phase: unknown } | { status: 'skipped'; skip: MinutesSkip }>(
      minutesPath(id) + '/skips/' + sequence + '/retry', { method: 'POST' }),
};

const interactionPath = (meetingId: string) => '/meetings/' + encodeURIComponent(meetingId) + '/interaction';
const classworkPath = (meetingId: string) => interactionPath(meetingId) + '/classwork';
const interactionSignal = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
export type InteractionShareKind = 'transcript';

export const interactionApi = {
  interfaces: (signal: AbortSignal) =>
    request<{ interfaces: InteractionInterface[] }>('/interaction/interfaces', { signal: interactionSignal(signal) }),
  entry: (meetingId: string, signal: AbortSignal) =>
    request<InteractionEntrySnapshot>(interactionPath(meetingId) + '/entry', { signal: interactionSignal(signal) }),
  changeEntry: (meetingId: string, address: string | null, signal: AbortSignal) => request<InteractionEntrySnapshot>(
    interactionPath(meetingId) + '/entry', {
      ...(address === null ? { method: 'DELETE' } : json({ address })), signal: interactionSignal(signal),
    },
  ),
  publicEntry: (meetingId: string, signal: AbortSignal) => request<PublicInteractionEntrySnapshot>(
    interactionPath(meetingId) + '/public-entry', { signal: interactionSignal(signal) },
  ),
  changePublicEntry: (meetingId: string, enabled: boolean, signal: AbortSignal) => {
    // 发布平台网关转发时剥离 query，但地址栏的 sharecode 前端可读。开启入口时经 POST body
    // 透传给后端，后端才能把票据拼进手机加入链接/二维码；网关不剥离 body。关闭时无需票据。
    const sharecode = new URLSearchParams(window.location.search).get('sharecode') ?? undefined;
    return request<PublicInteractionEntrySnapshot>(
      interactionPath(meetingId) + '/public-entry',
      { method: enabled ? 'POST' : 'DELETE', ...(enabled ? json({ sharecode }) : {}), signal: interactionSignal(signal) },
    );
  },
  changeShare: (meetingId: string, kind: InteractionShareKind, entryVersion: string, enabled: boolean, signal: AbortSignal) => request<InteractionEntrySnapshot>(
    interactionPath(meetingId) + `/${kind}-share`, { ...json({ entryVersion, enabled }, 'PATCH'), signal: interactionSignal(signal) },
  ),
  changeLearner: (meetingId: string, entryVersion: string, enabled: boolean, signal: AbortSignal) => request<InteractionEntrySnapshot>(
    interactionPath(meetingId) + '/learner', { ...json({ entryVersion, enabled }, 'PATCH'), signal: interactionSignal(signal) },
  ),
  changeCourseFollow: (meetingId: string, entryVersion: string, enabled: boolean, signal: AbortSignal) => request<InteractionEntrySnapshot>(
    interactionPath(meetingId) + '/course-follow', { ...json({ entryVersion, enabled }, 'PATCH'), signal: interactionSignal(signal) },
  ),
  changeMobileCourseShare: (meetingId: string, entryVersion: string, enabled: boolean, signal: AbortSignal) => request<InteractionEntrySnapshot>(
    interactionPath(meetingId) + '/mobile-course-share', { ...json({ entryVersion, enabled }, 'PATCH'), signal: interactionSignal(signal) },
  ),
  /** 举手提问入口开关（默认关）；关闭后手机新举手 403、画布立即隐藏举手区。 */
  changeRaise: (meetingId: string, entryVersion: string, enabled: boolean, signal: AbortSignal) => request<InteractionEntrySnapshot>(
    interactionPath(meetingId) + '/raise', { ...json({ entryVersion, enabled }, 'PATCH'), signal: interactionSignal(signal) },
  ),
  /** 控台清空当前举手（队列记录保留，不删除审计）。 */
  clearRaises: (meetingId: string) => request<{ cleared: number }>(
    interactionPath(meetingId) + '/raises', { method: 'DELETE' },
  ),
  /** 控台手动释放某学生的登录绑定（换手机/旧手机丢失时使用），被释放的手机回到未选本人状态。 */
  releaseStudent: (meetingId: string, studentId: string) => request<{ released: number }>(
    interactionPath(meetingId) + '/students/release', json({ studentId }),
  ),
  /** 让鲁宝宝回答一条指定提问（语音指挥 / 举手列表快捷按钮）：已有回复直接复用。 */
  answerBot: (meetingId: string, target: { questionId: string } | { participantId: string }) =>
    request<BotAnswerResult>(interactionPath(meetingId) + '/bot/answer', json(target)),
  videoPlayback: (meetingId: string, data: VideoPlaybackSample, signal: AbortSignal) => request<{ accepted: true }>(interactionPath(meetingId) + '/video-playback', {
    ...json(data, 'PATCH'), signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]), keepalive: data.release,
  }),
  publishCoursePage: (meetingId: string, data: PdfPageSelection, kind: PagedCourseKind, signal: AbortSignal) =>
    request<PdfPageResult>(interactionPath(meetingId) + '/pdf-page', { ...json(data, 'PATCH'), signal: coursePageSignal(kind, signal) }),
  classwork: (meetingId: string, entryVersion: string, signal: AbortSignal) => request<ClassworkStatus>(
    classworkPath(meetingId) + '?entryVersion=' + encodeURIComponent(entryVersion), { signal: interactionSignal(signal) },
  ),
  changeClasswork: (meetingId: string, entryVersion: string, enabled: boolean, signal: AbortSignal) => request<ClassworkStatus>(
    classworkPath(meetingId), { ...json({ enabled, entryVersion }, 'PATCH'), signal: interactionSignal(signal) },
  ),
  publishClasswork: (meetingId: string, entryVersion: string, title: string, instructions: string, signal: AbortSignal) => request<ClassworkStatus>(
    classworkPath(meetingId) + '/publication', { ...json({ entryVersion, title, instructions }), signal: interactionSignal(signal) },
  ),
  withdrawClasswork: (meetingId: string, entryVersion: string, publicationId: string, signal: AbortSignal) => request<ClassworkStatus>(
    classworkPath(meetingId) + '/publication', { ...json({ entryVersion, publicationId }, 'DELETE'), signal: interactionSignal(signal) },
  ),
  questions: (meetingId: string, after: number, signal: AbortSignal) => request<InteractionQuestionPage>(
    interactionPath(meetingId) + '/questions?after=' + after, { signal: interactionSignal(signal) },
  ),
  danmaku: (meetingId: string, surface: Surface, signal: AbortSignal) => request<{ playback: DanmakuPlayback | null }>(
    interactionPath(meetingId) + '/danmaku?surface=' + surface, { signal: interactionSignal(signal) },
  ),
  frequent: (meetingId: string, offset: number, signal: AbortSignal) => request<FrequentQuestionPage>(
    interactionPath(meetingId) + '/frequent?offset=' + offset, { signal: interactionSignal(signal) },
  ),
  frequentSources: (meetingId: string, firstSequence: number, after: number, signal: AbortSignal) => request<InteractionQuestionPage>(
    interactionPath(meetingId) + '/frequent/' + firstSequence + '/sources?after=' + after, { signal: interactionSignal(signal) },
  ),
  reflections: (meetingId: string, signal: AbortSignal) => request<{ items: InteractionQuestion[] }>(
    interactionPath(meetingId) + '/reflections?limit=500', { signal: interactionSignal(signal) },
  ),
  display: (meetingId: string, signal: AbortSignal) => request<InteractionDisplay>(
    interactionPath(meetingId) + '/display', { signal: interactionSignal(signal) },
  ),
  director: (meetingId: string, signal: AbortSignal) => request<InteractionDirector>(
    interactionPath(meetingId) + '/director', { signal: interactionSignal(signal) },
  ),
  setDirector: (meetingId: string, pinned: string[], hidden: string[]) => request<InteractionDirector>(
    interactionPath(meetingId) + '/director', json({ pinned, hidden }, 'PUT'),
  ),
  feed: (meetingId: string, signal: AbortSignal) => request<InteractionFeed>(
    interactionPath(meetingId) + '/feed', { signal: interactionSignal(signal) },
  ),
  /** AI 学伴状态、模型可用性与最近动态（内化能力，只读）。 */
  bot: (meetingId: string, signal: AbortSignal) => request<InteractionBotSnapshot>(
    interactionPath(meetingId) + '/bot', { signal: interactionSignal(signal) },
  ),
  qrUrl: (meetingId: string, version: string) => '/api' + interactionPath(meetingId) + '/qr?version=' + encodeURIComponent(version),
  publicQrUrl: (meetingId: string, version: string) => '/api' + interactionPath(meetingId) + '/public-qr?version=' + encodeURIComponent(version),
};

const recordingPath = (meetingId: string) => '/meetings/' + encodeURIComponent(meetingId) + '/recording';
const captionPath = (meetingId: string) => '/meetings/' + encodeURIComponent(meetingId) + '/captions';
const recordingTimeout = () => AbortSignal.timeout(3_000);
// 服务端字幕写入最多等待 8 秒；客户端必须更晚超时，才能收到明确响应并幂等重试同一帧。
const captionFrameTimeout = () => AbortSignal.timeout(12_000);

export const captionApi = {
  status: (meetingId: string, ownerId: string) => request<CaptionState>(captionPath(meetingId), {
    headers: { 'X-Caption-Owner': ownerId }, signal: recordingTimeout(),
  }),
  start: (meetingId: string, ownerId: string, signal: AbortSignal) => request<CaptionState>(captionPath(meetingId) + '/start', {
    ...json({ ownerId }), signal: AbortSignal.any([signal, AbortSignal.timeout(50_000)]),
  }),
  stop: (meetingId: string, ownerId: string, sessionId: string, interrupted: boolean) =>
    request<CaptionState>(captionPath(meetingId) + '/stop', {
      ...json({ ownerId, sessionId, interrupted }), signal: AbortSignal.timeout(16_000), keepalive: true,
    }),
  append: (meetingId: string, ownerId: string, sessionId: string, sequence: number,
    startedAt: number, bytes: ArrayBuffer, signal: AbortSignal, discontinuity = false) =>
    request<CaptionState>(captionPath(meetingId) + '/frames/' + sequence, {
      method: 'PUT', body: bytes, signal: AbortSignal.any([signal, captionFrameTimeout()]),
      headers: {
        'Content-Type': 'application/octet-stream', 'X-Caption-Owner': ownerId,
        'X-Caption-Session': sessionId, 'X-Caption-Started-At': String(startedAt),
        ...(discontinuity ? { 'X-Caption-Discontinuity': '1' } : {}),
      },
    }),
  // 另一窗口卡住时强制释放字幕会话；释放后由本窗口正常 start。
  takeover: (meetingId: string, ownerId: string) =>
    request<CaptionState>(captionPath(meetingId) + '/takeover', {
      ...json({ ownerId }), signal: AbortSignal.timeout(20_000),
    }),
};

export const recordingApi = {
  status: (meetingId: string, ownerId: string) => request<RecordingStatus>(recordingPath(meetingId), {
    headers: { 'X-Recording-Owner': ownerId },
    signal: recordingTimeout(),
  }),
  start: (meetingId: string, ownerId: string) => request<RecordingStatus>(recordingPath(meetingId) + '/start', {
    ...json({ ownerId }), signal: recordingTimeout(),
  }),
  // 另一窗口卡住时强制释放录音占用；释放后由本窗口正常 /start 开录。
  takeover: (meetingId: string) => request<RecordingStatus>(recordingPath(meetingId) + '/takeover', {
    method: 'POST', signal: recordingTimeout(),
  }),
  heartbeat: (meetingId: string, ownerId: string, generation: number) => request<RecordingStatus>(recordingPath(meetingId) + '/heartbeat', {
    ...json({ ownerId, generation }), signal: recordingTimeout(),
    }),
  stop: (meetingId: string, ownerId: string, generation: number, reason: 'manual' | 'transition' | 'interrupted') =>
    request<RecordingStatus>(recordingPath(meetingId) + '/stop', {
      ...json({ ownerId, generation, reason }), signal: recordingTimeout(), keepalive: true,
    }),
  append: (
    meetingId: string, ownerId: string, generation: number, sequence: number,
    startedAt: number, bytes: ArrayBuffer, signal: AbortSignal, initialGapMs = 0,
  ) => request<RecordingStatus>(recordingPath(meetingId) + '/chunks/' + sequence, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Recording-Owner': ownerId,
      'X-Recording-Generation': String(generation),
      'X-Recording-Started-At': String(startedAt),
      ...(initialGapMs ? { 'X-Recording-Initial-Gap-Ms': String(initialGapMs) } : {}),
    },
    signal: AbortSignal.any([signal, recordingTimeout()]),
    body: bytes,
  }),
};

export const stagePairingApi = {
  status: (signal?: AbortSignal) => request<StagePairingStatus>('/stage/pairing', signal ? { signal } : undefined),
  create: () => request<{ code: string; createdAt: number }>('/stage/pairing', { method: 'POST' }),
  revoke: () => request<{ ok: true }>('/stage/pairing', { method: 'DELETE' }),
  pair: (code: string) => request<{ ok: true }>('/stage/pair', json({ code })),
};
