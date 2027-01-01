import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { captionLimits, type CaptionSegment, type CaptionSource, type CaptionState, type CaptionTranscript } from '../../../contracts/captions.ts';
import type { MeetingPhase } from '../../../contracts/meeting.ts';
import { recordingLimits, type RecordingStatus } from '../../../contracts/recording.ts';
import type { NativeCaptionResult, NativeCaptionSession } from '../../adapters/asr/native-caption-adapter.ts';
import { AcousticOverwriter } from './acoustic-overwrite.ts';
import type { CaptionCorrector } from './caption-correction.ts';

type Dependencies = {
  readMeeting: (id: string) => { id: string; phase: MeetingPhase; startedAt: number | null } | null;
  recordingStatus: (id: string, ownerId: string) => RecordingStatus;
  recognizer: (meetingId: string) => {
    source: CaptionSource;
    /** 云端 wss 背压更高，允许引擎放宽单次写超时；缺省用本机默认值。 */
    writeTimeoutMs?: number;
    /**
     * 识别器是否持续回事件（云端 wss 有心跳）。只有 true 时才启用「长时间无事件=假活」看门狗：
     * 分块 HTTP 与本机识别在没有语音时本来就不产生事件，不能按沉默判死。
     */
    heartbeat?: boolean;
    open: (
      onResult: (result: NativeCaptionResult) => void,
      onError: (error: Error) => void,
      signal: AbortSignal,
    ) => Promise<NativeCaptionSession>;
  };
  onFinalized?: (id: string) => void;
  /** 字幕状态（中间结果/定稿/会话状态）变化时通知，供实时推送中心立即唤醒订阅者。 */
  onChange?: (meetingId: string) => void;
  /** 中间字幕（尚未定稿的逐字稿）更新时通知，供纪要等能力做实时预览。 */
  onPartial?: (id: string, partial: CaptionSegment) => void;
  /**
   * 语音唤醒拦截：返回 true 表示该中间字幕属于鲁宝宝命令句，隐藏不上屏（不落库、不进纪要）。
   * 只隐藏实时字幕；最终是否落库由 suppressFinal 在定稿时按完整文本决定。
   */
  suppressPartial?: (id: string, partial: CaptionSegment) => boolean;
  /** 语音唤醒拦截：返回 true 表示该句定稿是命令句，不写入字幕、不进纪要与纠错。 */
  suppressFinal?: (id: string, text: string) => boolean;
  /**
   * 定稿纠错器。注入即启用：定稿先按 ASR 原文落库（零延迟），
   * 随后异步纠错并回填 corrected_text，再通过 onFinalized 触发一次刷新。
   * 不注入则完全保持原有行为。
   */
  corrector?: CaptionCorrector;
  /**
   * 按会议提供纠错词表：讲者姓名、主题术语。
   * 这些词每场会议都不同，放在全局常量里会互相污染，所以按 meetingId 现取。
   */
  correctionContext?: (meetingId: string) => { topic?: string; hotwords?: readonly string[]; protectedTerms?: readonly string[] };
  assertCanStart?: () => void;
  now?: () => number;
};

type PersistedStatus = 'open' | 'stopped' | 'error';
type Track = { status: PersistedStatus; incomplete: number };
type Receipt = { startedAt: number; digest: string; discontinuity: boolean };
/** 已到达、按序号重排后依次写入识别器的音频帧（支持客户端批处理 + 并发上传）。 */
type QueuedFrame = Receipt & {
  sequence: number;
  pcm: Buffer;
  state: Promise<CaptionState>;
  resolve: (value: CaptionState) => void;
  reject: (error: unknown) => void;
};
type AudioGap = { startMs: number; endMs: number };
type Session = {
  id: string;
  meetingId: string;
  ownerId: string;
  writeTimeoutMs: number;
  meetingStartedAt: number;
  openedAt: number;
  leaseUntil: number;
  phase: 'starting' | 'active' | 'finishing';
  recognizer: NativeCaptionSession | null;
  openingAbort: AbortController;
  opened?: Promise<CaptionState>;
  finished?: Promise<void>;
  audioStart: number | null;
  sampleCount: number;
  /** 重建后的识别器时间原点在会议音频中的位置（毫秒）；续接时加回，时间戳不整体前移。 */
  recognizerOffsetMs: number;
  nextSequence: number;
  receipts: Map<number, Receipt>;
  /** 已到达但尚未写入识别器的帧（按序号升序；并发上传的乱序帧在这里重排）。 */
  queue: QueuedFrame[];
  pumping: boolean;
  pumpTask: Promise<void> | null;
  /** 当前尚未定稿的中间字幕，仅用于实时上屏，不落库、不进纪要。 */
  partial: CaptionSegment | null;
  /** 当前句的 L1 覆写状态机；换句即重建，定稿即丢弃。 */
  overwriter?: AcousticOverwriter;
  /** 该覆写状态机所属的厂商句号，用于识别换句。 */
  overwriterSentenceId?: number;
  finalEnd: number;
  gaps: AudioGap[];
  /** 识别器断开后自动重建中：接受音频但不写入，靠补静音对齐时间轴。 */
  recovering: boolean;
  /** 该会话使用的识别器是否持续回心跳（决定是否启用沉默看门狗）。 */
  heartbeat: boolean;
  reopenAttempts: number;
  /** 每次打开识别器递增；旧识别器迟到的事件凭它丢弃，避免重建后收到错位文字。 */
  recognizerToken: number;
  resumeTimer?: ReturnType<typeof setTimeout>;
  watchdog?: ReturnType<typeof setTimeout>;
  /** 最近一次识别事件（含云端心跳）的时间，用于识别「连接还在但不出字」的假活。 */
  lastEventAt: number;
  /** 最近一次收到音频帧的时间：用于区分「设备掉线」与「在出帧但识别不出字」。 */
  lastFrameAt: number;
  /** 最近一次定稿字幕落库时间；开课时为会话打开时间。 */
  lastFinalAt: number;
};

const frameHistorySize = 64;
/** 允许客户端并发上传的乱序窗口（帧数）：客户端批处理 + 并发上限为 8，这里留一倍余量。 */
const frameReorderWindow = 16;
const maximumTextLength = 64 * 1_024;
const openTimeoutMs = 46_000;
const defaultWriteTimeoutMs = 8_000;
const finishTimeoutMs = 9_000;
const clockToleranceMs = 2_000;
const maximumPendingGaps = 1_024;
const interruptedMessage = '实时字幕已中断，已定稿内容已保存；上课中会自动恢复。';
// 识别器断开不代表整场字幕作废：退避重连，期间音频照收、时间轴照走。
// 前几档覆盖切网、投屏、系统卡顿的常见空窗；之后固定在 30s 一档一直重试——
// 演示中途不该因为一次长断网就要求人手动重开字幕，只有会议暂停/结束才终止。
const recognizerRetryDelaysMs = [300, 1_000, 3_000, 6_000, 10_000, 15_000, 30_000] as const;
// 云端 wss 会在静音时回心跳；若连接还挂着却连续这么久没有任何事件，视为假活并重建。
const watchdogIntervalMs = 5_000;
const silentRecognizerMs = 30_000;

export class CaptionError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function ownerConflict() {
  return new CaptionError(409, 'CAPTION_OWNER', '另一窗口正在使用本场麦克风，请在原窗口操作。');
}

function sessionConflict() {
  return new CaptionError(409, 'CAPTION_SESSION', '当前字幕会话已失效，请重新开启字幕。');
}

function archiveIncomplete(track: Track) {
  return track.incomplete === 1 || track.status === 'open';
}

/**
 * SQLite 不支持 `ADD COLUMN IF NOT EXISTS`，重复执行会抛错。
 * 迁移文件是幂等的 CREATE TABLE IF NOT EXISTS，因此新增列必须在建表之后单独补，
 * 先查 PRAGMA 再决定是否 ALTER。
 */
function ensureColumn(db: DatabaseSync, table: string, column: string, type: string) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (columns.some(entry => entry.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

function bounded<T>(operation: Promise<T>, milliseconds: number) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Caption operation timed out')), milliseconds);
    timer.unref();
  });
  return Promise.race([operation, timeout]).finally(() => clearTimeout(timer));
}

export function createCaptionService(db: DatabaseSync, {
  readMeeting, recordingStatus, recognizer, onFinalized, onChange, onPartial, suppressPartial, suppressFinal,
  corrector, correctionContext, assertCanStart, now = Date.now,
}: Dependencies) {
  db.exec(readFileSync(new URL('../../db/migrations/012-captions.sql', import.meta.url), 'utf8'));
  // 012 是 CREATE TABLE IF NOT EXISTS：老库已存在表时不会补新列，这里幂等补齐，新库上为空操作。
  ensureColumn(db, 'meeting_caption_segments', 'corrected_text', 'TEXT');
  ensureColumn(db, 'meeting_caption_segments', 'correction_note', 'TEXT');
  db.exec("UPDATE meeting_caption_transcripts SET status = 'error', incomplete = 1 WHERE status = 'open'");
  const readTrack = db.prepare('SELECT status, incomplete FROM meeting_caption_transcripts WHERE meeting_id = ?');
  const markTrack = db.prepare(`
    INSERT INTO meeting_caption_transcripts (meeting_id, status, incomplete) VALUES (?, ?, ?)
    ON CONFLICT(meeting_id) DO UPDATE SET status = excluded.status, incomplete = MAX(incomplete, excluded.incomplete)
  `);
  // 读取口径：有纠错结果就用纠错后版本，否则用 ASR 原文。原文列 text 永不覆盖，可回溯。
  const selectSegment = 'SELECT id, start_ms AS startMs, end_ms AS endMs, COALESCE(corrected_text, text) AS text FROM meeting_caption_segments WHERE meeting_id = ?';
  const readLast = db.prepare(selectSegment + ' ORDER BY start_ms DESC LIMIT 1');
  const readAll = db.prepare(selectSegment + ' ORDER BY start_ms');
  const readAfter = db.prepare(selectSegment + ' AND start_ms >= ? ORDER BY start_ms LIMIT ?');
  // 最新 N 条定稿（按时间升序返回）：长会上下文取最近内容，不受最早 5000 条截断影响。
  const readLatestRows = db.prepare(selectSegment + ' ORDER BY start_ms DESC, end_ms DESC LIMIT ?');
  // 纠错上下文：最近若干句定稿，供语义消歧。
  const readContext = db.prepare('SELECT COALESCE(corrected_text, text) AS text FROM meeting_caption_segments WHERE meeting_id = ? ORDER BY start_ms DESC LIMIT ?');
  const hasFinalized = db.prepare('SELECT 1 FROM meeting_caption_segments WHERE meeting_id = ? LIMIT 1');
  const insert = db.prepare('INSERT INTO meeting_caption_segments (id, meeting_id, start_ms, end_ms, text) VALUES (?, ?, ?, ?, ?)');
  const backfill = db.prepare('UPDATE meeting_caption_segments SET corrected_text = ?, correction_note = ? WHERE id = ?');

  let active: Session | null = null;
  let lastClosed: Pick<Session, 'id' | 'meetingId' | 'ownerId'> | null = null;
  let leaseTimer: ReturnType<typeof setTimeout> | undefined;
  let revision = now() * 1_000;
  let closed = false;
  // 识别器由设置决定，创建一次即可；重建时复用同一份能力声明。
  const captionEngine = (meetingId: string) => recognizer(meetingId);

  function changed(meetingId?: string) {
    revision = Math.max(revision + 1, now() * 1_000);
    const target = meetingId ?? active?.meetingId ?? lastClosed?.meetingId;
    if (target && onChange) {
      try { onChange(target); } catch { /* 推送通知失败不影响字幕主链路 */ }
    }
  }

  function meeting(id: string) {
    const value = readMeeting(id);
    if (!value) throw new CaptionError(404, 'CAPTION_MEETING_NOT_FOUND', '找不到该会议。');
    return value;
  }

  function release(session: Session, status: 'stopped' | 'error', incomplete = status === 'error') {
    if (active !== session) return;
    active = null;
    session.partial = null;
    rejectQueued(session, sessionConflict());
    lastClosed = { id: session.id, meetingId: session.meetingId, ownerId: session.ownerId };
    clearTimeout(leaseTimer);
    clearTimeout(session.resumeTimer);
    clearTimeout(session.watchdog);
    session.recovering = false;
    markTrack.run(session.meetingId, status, incomplete ? 1 : 0);
    changed();
    if (session.phase === 'starting') session.openingAbort.abort(sessionConflict());
    session.recognizer?.close();
  }

  /** 只组装一次识别器回调：首次开启与中途重建共用，行为不分叉。 */
  function openRecognizer(session: Session) {
    const signal = session.openingAbort.signal;
    const token = session.recognizerToken + 1;
    session.recognizerToken = token;
    const live = () => active === session && session.recognizerToken === token;
    return captionEngine(session.meetingId).open(
      event => {
        if (!live()) return;
        session.lastEventAt = now();
        observe(session, event);
      },
      () => {
        if (!live() || signal.aborted) return;
        // 已进入正常播报后断开才走自愈；启动阶段失败仍按整场失败处理，错误更准。
        if (session.phase === 'active') recognizerLost(session);
        else release(session, 'error');
      },
      signal,
    );
  }

  function resumeRecognizer(session: Session) {
    if (active !== session || session.phase !== 'active' || session.resumeTimer !== undefined) return;
    const delay = recognizerRetryDelaysMs[Math.min(session.reopenAttempts, recognizerRetryDelaysMs.length - 1)];
    session.reopenAttempts += 1;
    session.resumeTimer = setTimeout(() => {
      session.resumeTimer = undefined;
      if (active !== session || session.phase !== 'active') return;
      if (session.recognizer) { session.recovering = false; return; }
      const opening = bounded(Promise.resolve().then(() => openRecognizer(session)), openTimeoutMs);
      void opening.then(native => {
        if (active !== session || session.phase !== 'active') { native.close(); return; }
        void (async () => {
          try {
            if (active !== session || session.phase !== 'active') { native.close(); return; }
            session.recognizer = native;
            // 新识别器的 0 点对应此刻的音频位置；断开期间没送进去的音频不重放，
            // 只把时间原点加回去，续接后的句子时间不会整体前移。
            session.recognizerOffsetMs = Math.round(session.sampleCount * 1_000 / captionLimits.sampleRate);
            session.recovering = false;
            session.reopenAttempts = 0;
            session.lastEventAt = now();
            session.leaseUntil = now() + captionLimits.leaseMs;
            changed();
            startWatchdog(session);
          } catch {
            native.close();
            resumeRecognizer(session);
          }
        })();
      }, () => {
        if (active !== session || session.phase !== 'active') return;
        resumeRecognizer(session);
      });
    }, delay);
    session.resumeTimer.unref?.();
  }

  /**
   * 识别器断开（socket 关闭、进程退出、或仍在但长时间不出字）：
   * 会话本身保留，音频继续入账，后台退避重建；只有反复建不起来才把整场标为中断。
   */
  function recognizerLost(session: Session) {
    if (active !== session || session.phase !== 'active' || session.recovering) return;
    session.recovering = true;
    session.reopenAttempts = 0;
    session.partial = null;
    const stale = session.recognizer;
    session.recognizer = null;
    // 立刻让旧识别器的迟到事件失效，否则重建后会收到错位的文字。
    session.recognizerToken += 1;
    changed();
    try { stale?.close(); } catch { /* 已断的识别器只管关掉 */ }
    resumeRecognizer(session);
  }

  function startWatchdog(session: Session) {
    clearTimeout(session.watchdog);
    session.watchdog = setTimeout(() => {
      session.watchdog = undefined;
      if (active !== session || session.phase !== 'active') return;
      // 只有持续回心跳的识别器（云端 wss）才能按「沉默」判假活；
      // 分块 HTTP 与本机识别在静音时本就没有事件，判死只会反复重建并丢音频。
      if (session.heartbeat && !session.recovering && session.recognizer &&
          now() - session.lastEventAt >= silentRecognizerMs) {
        recognizerLost(session);
        return;
      }
      startWatchdog(session);
    }, watchdogIntervalMs);
    session.watchdog.unref?.();
  }

  function expire() {
    if (active?.phase === 'active' && now() >= active.leaseUntil) release(active, 'error');
  }

  function checkLease() {
    expire();
    if (active?.phase !== 'active') return;
    leaseTimer = setTimeout(checkLease, Math.max(1, active.leaseUntil - now()));
    leaseTimer.unref();
  }

  function status(id: string, ownerId?: string): CaptionState {
    meeting(id);
    expire();
    const session = active?.meetingId === id ? active : null;
    const track = readTrack.get(id) as Track | undefined;
    const status = session?.phase ?? (track?.status === 'error' ? 'error' : track ? 'stopped' : 'idle');
    const owned = !!session && session.ownerId === ownerId;
    return {
      meetingId: id, status, owned, sessionId: owned ? session.id : null,
      partial: session?.partial ?? null,
      final: (readLast.get(id) as unknown as CaptionSegment | undefined) ?? null,
      revision,
      // 识别器断开但会话仍在（自愈中）：如实说明正在重连，而不是报错或假装正常。
      error: status === 'error' ? interruptedMessage
        : session?.recovering ? '字幕识别器已断开，正在自动重连…' : null,
      serverTime: now(),
    };
  }

  /**
   * 取当前句的 L1 状态机。句号变化即换句：新建实例，
   * 避免把上一句的稳定前缀带到新句上（厂商句号缺失时沿用现有实例）。
   */
  function pickOverwriter(session: Session, sentenceId: number | undefined): AcousticOverwriter {
    const reusable = session.overwriter &&
      (sentenceId === undefined || session.overwriterSentenceId === sentenceId);
    if (reusable) return session.overwriter as AcousticOverwriter;
    session.overwriter = new AcousticOverwriter();
    session.overwriterSentenceId = sentenceId;
    return session.overwriter;
  }

  function observe(session: Session, event: NativeCaptionResult) {
    if (active !== session || session.audioStart === null || session.phase === 'starting' ||
        typeof event.text !== 'string' || event.text.length > maximumTextLength ||
        !Number.isFinite(event.startMs) || event.startMs < 0) return;
    const text = event.text.trim();
    if (!text) return;
    // base：本场字幕起点在会议时间轴上的位置；audioEndMs：已送入的音频时长（相对字幕起点）。
    // 识别器重建后，它的 0 点对应音频时间轴上的 recognizerOffsetMs，因此「会议时间」= base + 音频时间。
    // 旧实现把 recognizerOffsetMs 同时加进 offset 与 relativeEnd，重建后 endMs 会被多加一次偏移，
    // 单句跨度被拉长到几十秒（DB 中 68s 的异常跨度即由此而来）。
    const base = session.audioStart - session.meetingStartedAt;
    const recognizerBase = base + session.recognizerOffsetMs;
    const audioEndMs = session.sampleCount * 1_000 / captionLimits.sampleRate;
    // 识别器报的是它自己的相对时间；加回重建原点后与会议音频时间轴同尺度。
    const relativeEnd = event.endMs + session.recognizerOffsetMs;
    // 中间结果只用于实时上屏：不做严格时间轴裁剪、不落库、不进纪要；定稿会覆盖它。
    if (!event.final) {
      if (!Number.isFinite(event.endMs)) return;
      const startMs = Math.round(recognizerBase + event.startMs);
      const endMs = Math.max(startMs + 1, Math.round(base + Math.min(relativeEnd, audioEndMs + captionLimits.frameMs)));
      // L1：把连续 partial 整理成「稳定前缀 + 可覆写尾部」，避免灰字整句重排。
      // audioEndMs 用真实已送音频时长（单调递增），而不是厂商时间戳——
      // 同句内厂商 partial 的 end_time 常为 null，回退成句首时间，无法判进退。
      const selection = pickOverwriter(session, event.sentenceId);
      const decision = selection.feed({ text, audioEndMs, stablePrefixLen: event.stablePrefixLen });
      if (!decision.emit) return;
      const partial: CaptionSegment = {
        id: session.id, startMs, endMs, text: decision.text, stablePrefixLen: decision.stablePrefixLen,
      };
      // 语音唤醒：命令句实时字幕隐藏（不显示在画面/不供纪要预览），定稿时再按完整句子决定是否落库。
      if (suppressPartial?.(session.meetingId, partial)) {
        if (session.partial !== null) { session.partial = null; changed(); }
        return;
      }
      if (session.partial?.text === partial.text && session.partial.endMs === partial.endMs &&
          session.partial.stablePrefixLen === partial.stablePrefixLen) return;
      session.partial = partial;
      changed();
      onPartial?.(session.meetingId, partial);
      return;
    }
    // 到这里已是定稿（或应当作废）：本句的覆写状态机不再复用，
    // 下个 partial 会按新句号重建。放在最前面可一并覆盖后面几条提前返回的路径。
    session.overwriter = undefined;
    session.overwriterSentenceId = undefined;
    let startMs = Math.round(recognizerBase + event.startMs);
    if (!Number.isFinite(event.endMs) || relativeEnd > audioEndMs + captionLimits.frameMs) {
      session.partial = null;
      changed();
      return;
    }
    // 与部分结果同口径：允许识别器少量超前（frameMs 内），再兜底非零宽度，
    // 否则重建原点后的首句常因 end==start 被当成空段丢掉。
    let endMs = Math.max(startMs + 1, Math.round(base + Math.min(relativeEnd, audioEndMs + captionLimits.frameMs)));
    // The recognizer can extend a phrase into padding, which contains no captured audio.
    for (const gap of session.gaps) {
      if (endMs <= gap.startMs) break;
      if (startMs >= gap.startMs && startMs < gap.endMs) startMs = gap.endMs;
      if (endMs <= gap.endMs) endMs = gap.startMs;
    }
    if (startMs < session.finalEnd || endMs <= startMs) {
      session.partial = null;
      changed();
      return;
    }
    // 语音唤醒：命令句定稿不落库（不写字幕/不进纪要/不纠错），并清掉它可能残留的实时字幕。
    if (suppressFinal?.(session.meetingId, text)) {
      session.partial = null;
      changed();
      return;
    }
    const segmentId = randomUUID();
    insert.run(segmentId, session.meetingId, startMs, endMs, text);
    session.finalEnd = endMs;
    session.lastFinalAt = now();
    session.gaps = session.gaps.filter(gap => gap.endMs > endMs);
    session.partial = null;
    changed();
    onFinalized?.(session.meetingId);
    // 原文此刻已经落库、可以立即上屏和进纪要；纠错在后台回填后触发第二次刷新。
    scheduleCorrection(session.meetingId, segmentId, text);
  }

  /**
   * 定稿纠错：先落原文、后异步改写（选定的口径）。
   *
   * 关键约束：
   *  - 不 await：observe() 由音频帧驱动，阻塞会拖慢定稿节奏。
   *  - 不改 text 列：原文必须可回溯，只写 corrected_text。
   *  - 失败静默：纠错是增强项，坏掉不能让逐字稿丢句。
   *  - 服务关闭后不再回填：此时数据库可能已不可用，宁可不纠错也不能抛错。
   */
  function scheduleCorrection(meetingId: string, segmentId: string, rawText: string) {
    if (!corrector || closed) return;
    const context = (readContext.all(meetingId, 3) as { text: string }[])
      .map(row => row.text)
      .reverse();
    const wordlist = correctionContext?.(meetingId) ?? {};
    void corrector.correct({ segmentId, meetingId, rawText, context, ...wordlist }).then(decision => {
      if (closed || !decision.changed) return;
      const note = decision.needsConfirm
        ? `已修正（${decision.edits.length} 处，含待确认实体）`
        : `已修正 ${decision.edits.length} 处`;
      const result = backfill.run(decision.correctedText, note, segmentId);
      // 只在该行确实被改写后通知，避免前端做无意义的重新拉取。
      if (result.changes > 0) onFinalized?.(meetingId);
    }).catch(() => { /* 纠错失败保持原文，不影响已定稿内容 */ });
  }

  async function start(id: string, ownerId: string): Promise<CaptionState> {
    const current = meeting(id);
    if (closed) throw new CaptionError(503, 'CAPTION_UNAVAILABLE', '实时字幕服务正在关闭。');
    if (current.phase !== 'running' || current.startedAt === null) {
      throw new CaptionError(409, 'CAPTION_PHASE', '会议进行中才能开启实时字幕。');
    }
    expire();
    if (active) {
      if (active.meetingId !== id || active.ownerId !== ownerId) throw ownerConflict();
      if (active.phase === 'starting') return active.opened!;
      if (active.phase === 'active') return status(id, ownerId);
      throw sessionConflict();
    }
    assertCanStart?.();
    const recording = recordingStatus(id, ownerId);
    if ((recording.status === 'recording' || recording.status === 'paused') && !recording.owned) throw ownerConflict();

    const engine = captionEngine(id);
    const session: Session = {
      id: randomUUID(), meetingId: id, ownerId,
      writeTimeoutMs: engine.writeTimeoutMs ?? defaultWriteTimeoutMs,
      meetingStartedAt: current.startedAt,
      openedAt: now(), leaseUntil: 0, phase: 'starting', recognizer: null,
      audioStart: null, openingAbort: new AbortController(),
      sampleCount: 0, recognizerOffsetMs: 0, nextSequence: 0, receipts: new Map(), queue: [], pumping: false, pumpTask: null, gaps: [],
      partial: null,
      finalEnd: (readLast.get(id) as unknown as CaptionSegment | undefined)?.endMs ?? 0,
      recovering: false, heartbeat: engine.heartbeat === true, reopenAttempts: 0, recognizerToken: 0, lastEventAt: now(),
      lastFrameAt: now(), lastFinalAt: now(),
    };
    markTrack.run(id, 'open', 0);
    active = session;
    changed();
    const signal = session.openingAbort.signal;
    const opened = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return openRecognizer(session);
    }).then(native => {
      if (active !== session || session.phase !== 'starting') {
        native.close();
        throw sessionConflict();
      }
      return native;
    });
    session.opened = (async () => {
      try {
        const native = await bounded(opened, openTimeoutMs);
        if (active !== session || session.phase !== 'starting') {
          native.close();
          throw sessionConflict();
        }
        session.recognizer = native;
        session.phase = 'active';
        session.leaseUntil = now() + captionLimits.leaseMs;
        changed();
        checkLease();
        startWatchdog(session);
        return status(id, ownerId);
      } catch (error) {
        if (signal.aborted) throw sessionConflict();
        if (active === session) release(session, 'error');
        if (error instanceof CaptionError) throw error;
        if (engine.source === 'qwen') {
          throw new CaptionError(503, 'CAPTION_QWEN_UNAVAILABLE', '无法开启千问实时字幕，请检查网络、API Key 与模型额度后重试。');
        }
        throw new CaptionError(503, 'CAPTION_UNAVAILABLE', '无法开启本机实时字幕，请检查 macOS 26 与简体中文语音识别资源后重试。');
      }
    })();
    return session.opened;
  }

  function requireSession(id: string, ownerId: string, sessionId: string) {
    expire();
    const session = active;
    if (session?.meetingId !== id || session.id !== sessionId || session.ownerId !== ownerId) throw sessionConflict();
    return session;
  }

  /** 丢弃所有等待写入的帧：客户端收到 4xx/5xx 后按自身策略重试或重开，不会留下悬空请求。 */
  function rejectQueued(session: Session, error: unknown) {
    if (!session.queue.length) return;
    const queued = session.queue.splice(0, session.queue.length);
    for (const frame of queued) frame.reject(error);
  }

  async function processFrame(session: Session, frame: QueuedFrame) {
    const { sequence, startedAt, pcm, discontinuity } = frame;
    const id = session.meetingId;
    if (active !== session || session.phase !== 'active') throw sessionConflict();
    if (meeting(id).phase !== 'running') throw new CaptionError(409, 'CAPTION_PHASE', '会议进行中才能接收字幕音频。');
    const firstFrame = session.audioStart === null;
    const expected = (session.audioStart ?? startedAt) + session.sampleCount * 1_000 / captionLimits.sampleRate;
    const delta = startedAt - expected;
    let withinTimeline = Math.abs(delta) <= captionLimits.continuityToleranceMs;
    if (discontinuity) {
      withinTimeline = firstFrame
        ? startedAt - session.openedAt > captionLimits.continuityToleranceMs
        : delta > captionLimits.continuityToleranceMs && delta <= captionLimits.maxDiscontinuityMs &&
          session.gaps.length < maximumPendingGaps;
    }
    if (startedAt < session.meetingStartedAt || startedAt < session.openedAt - clockToleranceMs ||
        startedAt > now() + clockToleranceMs || !withinTimeline) {
      throw new CaptionError(409, 'CAPTION_TIMELINE', '字幕音频时间不连续，请重新开启字幕。');
    }
    const gapSamples = discontinuity && !firstFrame ? Math.round(delta * captionLimits.sampleRate / 1_000) : 0;
    if (gapSamples) {
      session.gaps.push({
        startMs: Math.round(expected - session.meetingStartedAt),
        endMs: startedAt - session.meetingStartedAt,
      });
    }
    if (discontinuity) {
      markTrack.run(id, 'open', 1);
      changed(id);
    }
    session.audioStart ??= startedAt;
    session.sampleCount += gapSamples + pcm.length / recordingLimits.bytesPerSample;
    session.leaseUntil = now() + captionLimits.leaseMs;
    session.lastFrameAt = now();
    const native = session.recognizer;
    const receipt: Receipt = { startedAt, digest: frame.digest, discontinuity };
    try {
      if (native) {
        // Advance the native recognizer's time without adding samples to the meeting recording.
        let remaining = gapSamples * recordingLimits.bytesPerSample;
        while (remaining > 0) {
          const size = Math.min(remaining, recordingLimits.maxChunkBytes);
          await native.write(Buffer.alloc(size));
          remaining -= size;
        }
        await bounded(Promise.resolve().then(() => native.write(pcm)), session.writeTimeoutMs);
      }
      if (active !== session) throw sessionConflict();
      session.receipts.set(sequence, receipt);
      if (session.receipts.size > frameHistorySize) session.receipts.delete(sequence - frameHistorySize);
      session.nextSequence = sequence + 1;
    } catch (error) {
      if (active !== session) throw sessionConflict();
      // 这一帧注定进不了识别器：回执照记，客户端重试会被按重复处理，
      // 不会因时间轴回退把整场字幕判死。识别器本身交给自愈流程重建。
      session.receipts.set(sequence, receipt);
      if (session.receipts.size > frameHistorySize) session.receipts.delete(sequence - frameHistorySize);
      session.nextSequence = sequence + 1;
      if (!(error instanceof CaptionError)) { recognizerLost(session); return; }
      release(session, 'error');
      throw error;
    }
  }

  /** 按序号串行写入识别器；并发到达的乱序帧在 session.queue 中等待缺口补齐。 */
  function pump(session: Session) {
    if (session.pumping) return;
    session.pumping = true;
    const task = (async () => {
      try {
        while (active === session && session.phase === 'active' && session.queue.length) {
          const frame = session.queue[0];
          if (frame.sequence !== session.nextSequence) break;
          // 处理中仍保留在队列里：并发重复请求命中同一帧时共享同一份结果，不会产生孤儿帧。
          try {
            await processFrame(session, frame);
            session.queue.shift();
            frame.resolve(status(session.meetingId, session.ownerId));
          } catch (error) {
            session.queue.shift();
            frame.reject(error);
            rejectQueued(session, error);
            break;
          }
        }
      } finally {
        session.pumping = false;
        session.pumpTask = null;
      }
    })();
    session.pumpTask = task;
  }

  async function append(id: string, ownerId: string, sessionId: string, sequence: number, startedAt: number,
    pcm: Buffer, discontinuity = false) {
    const session = requireSession(id, ownerId, sessionId);
    // 重建窗口内照收音频：不写入识别器，但租约与时间轴继续推进，客户端不会看到任何错误。
    if (session.phase !== 'active' || (!session.recognizer && !session.recovering)) throw sessionConflict();
    if (meeting(id).phase !== 'running') throw new CaptionError(409, 'CAPTION_PHASE', '会议进行中才能接收字幕音频。');
    if (!Number.isSafeInteger(sequence) || sequence < 0 || !Number.isSafeInteger(startedAt) ||
        !Buffer.isBuffer(pcm) || pcm.length < 2 || pcm.length > captionLimits.maxUploadFrameBytes || pcm.length % 2 !== 0) {
      throw new CaptionError(400, 'INVALID_CAPTION_REQUEST', '字幕音频必须是有效的 PCM16 分段。');
    }
    const digest = createHash('sha256').update(pcm).digest('hex');
    const receipt: Receipt = { startedAt, digest, discontinuity };
    const previous = session.receipts.get(sequence);
    if (previous) {
      if (previous.startedAt !== startedAt || previous.digest !== digest || previous.discontinuity !== discontinuity) {
        throw new CaptionError(409, 'CAPTION_FRAME_CONFLICT', '同一字幕分段编号的音频已变更。');
      }
      session.leaseUntil = now() + captionLimits.leaseMs;
      session.lastFrameAt = now();
      return status(id, ownerId);
    }
    const queued = session.queue.find(frame => frame.sequence === sequence);
    if (queued) {
      if (queued.startedAt !== startedAt || queued.digest !== digest || queued.discontinuity !== discontinuity) {
        throw new CaptionError(409, 'CAPTION_FRAME_CONFLICT', '同一字幕分段编号的音频已变更。');
      }
      session.leaseUntil = now() + captionLimits.leaseMs;
      session.lastFrameAt = now();
      return queued.state;
    }
    // 允许在途并发帧乱序到达：只接受 [nextSequence, nextSequence + 窗口) 内的分段，超出仍按顺序错误拒绝。
    if (sequence < session.nextSequence || sequence >= session.nextSequence + frameReorderWindow) {
      throw new CaptionError(409, 'CAPTION_SEQUENCE', '字幕分段顺序不符，请重试原分段。');
    }
    let resolve!: (value: CaptionState) => void;
    let reject!: (error: unknown) => void;
    const state = new Promise<CaptionState>((res, rej) => { resolve = res; reject = rej; });
    // 调用方 await 的是 state，这里的 reject 由 state 承接，避免未处理拒绝告警。
    state.catch(() => {});
    const frame: QueuedFrame = { sequence, ...receipt, pcm, state, resolve, reject };
    session.queue.push(frame);
    session.queue.sort((left, right) => left.sequence - right.sequence);
    session.leaseUntil = now() + captionLimits.leaseMs;
    session.lastFrameAt = now();
    pump(session);
    return state;
  }

  function finish(session: Session, interrupted: boolean): Promise<void> {
    if (session.finished) return session.finished;
    if (session.phase === 'starting') session.openingAbort.abort(sessionConflict());
    session.phase = 'finishing';
    changed();
    clearTimeout(leaseTimer);
    session.finished = (async () => {
      try {
        rejectQueued(session, sessionConflict());
        await session.pumpTask;
        const native = session.recognizer;
        if (native) await bounded(Promise.resolve().then(() => native.finish()), finishTimeoutMs);
        release(session, interrupted ? 'error' : 'stopped');
      } catch {
        release(session, 'error');
      }
    })();
    return session.finished;
  }

  return {
    hasAudioOwner() {
      expire();
      return active !== null;
    },
    status,
    /**
     * 采音健康度（只读）：当前会话是否仍在持续收帧、距最近一条定稿多久。
     * 用于区分「麦克风掉线」（无帧 → 走客户端自动重建）与「在出帧但识别不出新字幕」（静默看门狗）。
     */
    audioHealth(id: string): { framesFlowing: boolean; sinceFinalMs: number } | null {
      expire();
      if (!active || active.meetingId !== id || active.phase !== 'active') return null;
      const t = now();
      return {
        framesFlowing: t - active.lastFrameAt <= 5_000,
        sinceFinalMs: Math.max(0, t - active.lastFinalAt),
      };
    },
    /** 供纪要读取当前未定稿逐字稿；不抛错、不影响会话。 */
    readPartial(id: string): CaptionSegment | null {
      expire();
      return active?.meetingId === id ? active.partial : null;
    },
    start,
    append,
    async stop(id: string, ownerId: string, sessionId: string, interrupted = false) {
      if (active?.meetingId !== id && lastClosed?.meetingId === id &&
          lastClosed.id === sessionId && lastClosed.ownerId === ownerId) return status(id, ownerId);
      const session = requireSession(id, ownerId, sessionId);
      await finish(session, interrupted);
      return status(id, ownerId);
    },
    async takeover(id: string, ownerId: string) {
      meeting(id);
      expire();
      const session = active;
      // 没有他人占用时什么也不做：调用方照常 start 即可。
      if (!session || session.meetingId !== id || session.ownerId === ownerId) return status(id, ownerId);
      await finish(session, true);
      return status(id, ownerId);
    },
    async finishMeeting(id: string) {
      expire();
      // A host command can reach the server before the capture window flushes its PCM queue.
      if (active?.meetingId === id) await finish(active, true);
    },
    assertAudioOwner(id: string, ownerId: string) {
      expire();
      if (active && (active.meetingId !== id || active.ownerId !== ownerId)) throw ownerConflict();
    },
    archiveAvailability(id: string) {
      const track = readTrack.get(id) as Track | undefined;
      if (!track || !hasFinalized.get(id)) return 'none';
      return archiveIncomplete(track) ? 'partial' : 'complete';
    },
    transcript(id: string): CaptionTranscript | undefined {
      const track = readTrack.get(id) as Track | undefined;
      if (!track) return undefined;
      const segments = readAll.all(id) as unknown as CaptionSegment[];
      return { segments, incomplete: archiveIncomplete(track) };
    },
    readFinalized(id: string, afterEndMs: number, limit: number, scope: 'live' | 'archive' = 'live'): CaptionTranscript {
      const track = readTrack.get(id) as Track | undefined;
      const segments = readAfter.all(id, afterEndMs, limit) as unknown as CaptionSegment[];
      return { segments, incomplete: !!track && (scope === 'archive' ? archiveIncomplete(track) : track.incomplete === 1) };
    },
    /** 按时间升序返回本场最新 limit 条定稿字幕（长会取上下文用，避免从头 LIMIT 截断丢掉后段）。 */
    readLatest(id: string, limit: number): CaptionSegment[] {
      const safe = Math.min(Math.max(1, Math.floor(limit)), 20_000);
      return (readLatestRows.all(id, safe) as unknown as CaptionSegment[]).reverse();
    },
    shutdown() {
      closed = true;
      if (active) release(active, 'error');
    },
  };
}
