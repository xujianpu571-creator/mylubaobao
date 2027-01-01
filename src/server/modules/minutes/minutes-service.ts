import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { CaptionSegment } from '../../../contracts/captions.ts';
import type { MeetingPhase } from '../../../contracts/meeting.ts';
import { minutesBudgets } from '../../../contracts/minutes-budgets.ts';
import { minutesPhaseRange, minutesRefClock } from '../../../contracts/meeting-minutes.ts';
import type {
  MeetingMinutes, MeetingMinutesVersion, MinutesCoverage, MinutesDiagnostics, MinutesDraft, MinutesDroppedFields,
  MinutesPhase, MinutesQuote, MinutesSkip, MinutesSkipReason, MinutesStream, MinutesSummary,
} from '../../../contracts/meeting-minutes.ts';
import {
  modelIntegrationPending, qianwenBaseUrl, qianwenCredentialRef, qianwenDefaultModelId,
  type ProviderConfiguration,
} from '../../../contracts/model-configuration.ts';
import { aiCapabilities } from '../../../contracts/ai-capabilities.ts';
import { ChatModelError, type ModelChatMessage, type streamQianwenChat, validateQianwenChatProvider } from '../agent/local-chat-model.ts';
import {
  pickOpenWindow, resolveMinutesPolicy,
  type MinutesPolicy, type MinutesPolicyOverrides,
} from './minutes-contract.ts';
import {
  MINUTES_LIVE_CONTRACT, buildLiveDraftMessages, buildWholeTranscriptMessages, consumeLiveDraftLine,
  emptyLiveFieldDrops, liveDraftToPhase, numbersGrounded, partialStreamFields, skipReasons,
  type LiveDraftInput, type LiveDraftPayload, type LiveDraftWindowCaption,
} from './minutes-live.ts';
import { containsSensitiveContent } from '../interactions/question-display.ts';

/**
 * 纪要统一走 Token Plan 单 Key，不再依赖设置页保存的 provider。
 * streamQianwenChat 的校验仍要求标准千问 provider 形状，实际请求端点由 openQianwenChatResponse
 * 按 Key 前缀（sk-sp-）自动切到 Token Plan；这里构造满足校验的固定 provider，模型 ID 取统一能力注册表。
 */
const minutesProvider: ProviderConfiguration = {
  id: 'qianwen-minutes',
  name: '千问纪要',
  protocol: 'openai-compatible',
  baseUrl: qianwenBaseUrl,
  modelId: aiCapabilities.minutes.model || aiCapabilities.chat.model || qianwenDefaultModelId,
  credentialRef: qianwenCredentialRef,
  capabilities: ['chat'],
  revision: 0,
  credentialStatus: 'available',
};

/** 兼容旧命名：策略覆盖项（超时、退避、安全包络等，全部可注入）。 */
export type MinutesTimings = MinutesPolicyOverrides;
export type { MinutesPolicy };

type Dependencies = {
  readMeeting: (id: string) => { phase: MeetingPhase } | null;
  readCaptions: (id: string, afterEndMs: number, limit: number) => { segments: CaptionSegment[]; incomplete: boolean };
  /** 读取最新定稿字幕（按时间升序返回最近 limit 条）；不注入时退回 readCaptions 从头取，超长会议会丢后段。 */
  readLatestCaptions?: (id: string, limit: number) => CaptionSegment[];
  /** 当前未定稿逐字稿，用于零定稿场景的自动启用与内容兜底。 */
  readPartial?: (id: string) => CaptionSegment | null;
  getProvider?: (id: string) => ProviderConfiguration | undefined;
  stream?: typeof streamQianwenChat;
  /** 阶段与收口共用的模型流；未提供则不生成（兼容既有装配与测试）。 */
  summaryStream?: typeof streamQianwenChat;
  readCredential?: () => string | undefined;
  now?: () => number;
  /** 阶段纪要保持/落库后回调（用于鲁宝宝阶段小结统一取阶段结论，不阻塞主流程）。 */
  onPhase?: (meetingId: string, phase: MinutesPhase) => void;
  /** 静默日志（阶段纪要失败只记录，不写假条目、不打断课堂）。 */
  log?: (event: string, detail: Record<string, unknown>) => void;
  /** 本场字幕纠错累计计数（诊断行展示；不注入则缺省）。 */
  correctionStats?: (meetingId: string) => NonNullable<MinutesDiagnostics['correction']>;
  /** 本场主题与讲者（供模型区分课堂内容与离题闲聊；不注入则提示词不带锚点）。 */
  readMeetingContext?: (meetingId: string) => { topic?: string; speaker?: string } | null;
  /** 可缩短/覆盖的策略（默认值见 defaultMinutesPolicy）。 */
  timings?: MinutesTimings;
};

type Row = {
  provider_id: string | null;
  status: MeetingMinutes['status'];
  version_json: string | null;
  error: string | null;
  final_requested: number;
};

type Job = { controller: AbortController };

type PhaseStateRow = {
  covered_to_ms: number;
  segment_count: number;
  first_segment_id: string | null;
  last_segment_id: string | null;
  first_start_ms: number | null;
};

const interruptedMessage = '纪要处理在服务关闭前未完成，请重试。';

/** 眉题字数预算：提示词与 consumeHeadLine 接收端共用同一常量。 */
const H = minutesBudgets.head;

/**
 * 课后收口提示词：阶段回顾已是正文，导语只写「眉题三件」（标题 / 导语 / 跨阶段主线要点）。
 * 编辑契约而非字数填空；长度只受服务端安全上限约束。
 * 逐行 JSON 协议：每完成一行立刻落库上屏；原话、行动、待确认必须逐字有依据，没有就不写。
 */
const summaryHeadPrompt = [
  '你是本堂课的主编。phases 已经是按时间整理好的阶段纪要，是这堂课的主体，不要重写、不要逐段复述。你只负责本堂课的「眉题三件」：标题、导语、跨阶段的核心要点；另有确凿依据时补课堂原话、课后行动或待确认。',
  '这份总结是给缺课学生看的复习提纲：写清知识、方法、易错点，以及老师明确布置的安排/通知/待解决问题；不记录谁说谁答、不写课堂流程（导入/新授/练习/小结）和时间，也不复述寒暄、纪律、设备操作。',
  '',
  '【输入】',
  '- phases：已核对的分阶段纪要（时间段、主题、结论、要点、可选原话）。',
  '- closing.tail：最近几句收尾定稿（含时间），用于取原话与确认布置。',
  '- closing.candidates：从课堂里筛出的布置/通知类候选句（含时间）。',
  '只能使用这些内容；人名、数字、时间必须能在输入原文里逐字找到，找不到的整句不写，不补全、不换算。',
  '',
  '【输出协议 · 逐行 JSON，边生成边上屏】',
  '必须一行一个完整 JSON 对象，不加数组、不加代码块、不加任何解释文字。顺序即层级：',
  '{"title":"…"}                     一句判断，点出本堂主线；一个结论，不是「本堂课讲了…」，不复述某个阶段标题，不用问句',
  '{"standfirst":"…"}                导语：补足标题没说清的范围、价值或方法，起句直接说内容，不复述阶段结论',
  '{"point":"…"}                     0~3 行，只写跨阶段的知识主线、方法或易错点（可独立复习的书面短句）；禁止逐条复述阶段结论或要点，不写空话与课堂流水账',
  '{"quote":{"text":"…"}}            可选，0~2 行，只从 phases[].quote 或 closing.tail 原样截取',
  '{"action":"…","quote":"原话片段"}  可选，最多 3 行，仅当 closing.candidates 或 closing.tail 明确布置了任务时才写；quote 必须逐字来自这两处',
  '{"open":"…","quote":"原话片段"}    可选，最多 3 行，仅当 closing.candidates 或 closing.tail 确实留下未决问题时才写；quote 必须逐字来自这两处',
  '{"done":true}                     最后一行',
  '',
  '【写作铁律】',
  '- point 是跨阶段的知识判断，不是阶段标题的改写；不写「需要重视」「继续跟进」这类空话。',
  '- 阶段内容单薄就少写，不拿课堂过程凑数；不写「老师问了……学生答了……」这类对话。',
  '- 课堂没有明确布置或未决问题，就整行不写，绝不编造作业或疑问。',
  `- 长度按信息量自然决定；服务端只做安全上限（标题 ≤${H.title} 字、导语 ≤${H.standfirst} 字、要点 ≤${H.point} 字、原话 ≤${H.quote} 字、行动/待确认 ≤${H.action} 字），不要为凑字数牺牲信息。`,
  '- 不输出 phases 数组；不要输出 JSON 之外的内容，不用 emoji、不用 Markdown，不评价课堂。',
].join('\n');

/**
 * 课中课堂纪要眉题提示词：与课后收口同一「主编」口径，只维护标题 / 导语 / 核心要点；
 * 原话、行动、待确认没有收尾依据，课中不输出，留给课后收口补齐。
 */
const liveSummaryHeadPrompt = [
  '你是本堂课的主编。phases 是到目前为止按时间整理好的阶段纪要，是这堂课的主体，不要重写、不要逐段复述。',
  '这堂课还在进行中：你只负责持续维护「课堂纪要」的眉题三件——标题、导语、跨阶段的核心要点，让它们随课堂推进逐步成形；原话、课后行动与待确认留到课后收口再补，这里不要输出。',
  '这份纪要是给缺课学生看的复习提纲：写清知识、方法、易错点；不记录谁说谁答、不写课堂流程（导入/新授/练习/小结）和时间，也不复述寒暄、纪律、设备操作。',
  '',
  '【输入】',
  '- phases：已核对的分阶段纪要（时间段、主题、结论、要点、可选原话）。',
  '只能使用这些内容；人名、数字、时间必须能在输入原文里逐字找到，找不到的整句不写，不补全、不换算。',
  '',
  '【输出协议 · 逐行 JSON，边生成边上屏】',
  '必须一行一个完整 JSON 对象，不加数组、不加代码块、不加任何解释文字。顺序即层级：',
  '{"title":"…"}                     一句判断，点出本堂主线；一个结论，不是「本堂课讲了…」，不复述某个阶段标题，不用问句',
  '{"standfirst":"…"}                导语：补足标题没说清的范围、价值或方法，起句直接说内容，不复述阶段结论',
  '{"point":"…"}                     0~3 行，只写跨阶段的知识主线、方法或易错点（可独立复习的书面短句）；禁止逐条复述阶段结论或要点，不写空话与课堂流水账',
  '{"done":true}                     最后一行',
  '',
  '【写作铁律】',
  '- point 是跨阶段的知识判断，不是阶段标题的改写；不写「需要重视」「继续跟进」这类空话。',
  '- 阶段内容单薄就少写，不拿课堂过程凑数；不写「老师问了……学生答了……」这类对话。',
  `- 长度按信息量自然决定；服务端只做安全上限（标题 ≤${H.title} 字、导语 ≤${H.standfirst} 字、要点 ≤${H.point} 字），不要为凑字数牺牲信息。`,
  '- 不要输出 quote / action / open 行，不要输出 phases 数组；不要输出 JSON 之外的内容，不用 emoji、不用 Markdown，不评价课堂。',
].join('\n');

/** 本地拼接的阶段正文（导出 / 版本 text 用）：【标题】结论 逐行。 */
export function phaseDigestText(phases: MinutesPhase[]): string {
  return phases.map(phase => `【${phase.title}】${phase.conclusion}`).join('\n');
}

/** 结束 0ms 可读的阶段版骨架：阶段回看已在，导语等收口补齐。 */
export function buildProvisionalSummary(phases: MinutesPhase[], generatedAt: number): MinutesSummary | undefined {
  if (!phases.length) return undefined;
  return { overview: '', sections: [], generatedAt, phases };
}

const closingDirectivePattern = /(?:请\s*记得|请\s*在|请\s*于|别忘了|不要忘记|务必|作业|练习|预习|复习|提交|下次课|下节课|课后|考试|检查|准备|带齐|完成)/u;

/** 收尾定稿：最后 ≤maxChars 字的连续定稿字幕（含时间）。 */
export function collectClosingTail(
  segments: ReadonlyArray<{ startMs: number; text: string }>, maxChars = 600,
): Array<{ at: string; text: string }> {
  const picked: Array<{ at: string; text: string }> = [];
  let used = 0;
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const text = segments[index]!.text.trim();
    if (!text) continue;
    if (picked.length && used + text.length > maxChars) break;
    picked.unshift({ at: minutesRefClock(segments[index]!.startMs), text });
    used += text.length;
  }
  return picked;
}

/** 从全部定稿字幕里用本地规则挑出布置/通知类候选句，最近的优先，最多 limit 条。 */
export function collectClosingCandidates(
  segments: ReadonlyArray<{ startMs: number; text: string }>, limit = 12,
): Array<{ at: string; text: string }> {
  const seen = new Set<string>();
  const result: Array<{ at: string; text: string }> = [];
  for (const segment of segments) {
    const text = segment.text.trim();
    if (!text) continue;
    for (const part of text.matchAll(/[^。！？!?；;\r\n]+[。！？!?；;]*/gu)) {
      const sentence = part[0].trim();
      if (sentence.length < 4 || sentence.length > 80 || seen.has(sentence)) continue;
      if (!closingDirectivePattern.test(sentence)) continue;
      seen.add(sentence);
      result.push({ at: minutesRefClock(segment.startMs), text: sentence });
    }
  }
  return result.slice(-limit);
}

export type SummaryHeadDraft = {
  title?: string;
  standfirst?: string;
  keyPoints: string[];
  quotes: Array<{ text: string; at: string }>;
  actions: string[];
  openQuestions: string[];
};

export type HeadContext = {
  phases: MinutesPhase[];
  quotePool: string;
  directivePool: string;
  segments: ReadonlyArray<{ startMs: number; text: string }>;
  inputSource: string;
};

export function createHeadDraft(): SummaryHeadDraft {
  return { keyPoints: [], quotes: [], actions: [], openQuestions: [] };
}

function clean(value: unknown) {
  return typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ') : '';
}

function clipText(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join('');
}

function compact(value: string) {
  return value.replace(/[\s，。！？、；：,.!?;:"“”'‘’（）()《》「」]/gu, '');
}

/** 去掉「本堂课讲了…」这类空开头，返回正文。 */
function stripHeadOpening(value: string) {
  return value.replace(/^(?:本堂课|本节课|这节课|本次课|本课)(?:主要)?(?:讲了|介绍了|围绕|学习了|讨论了|提到了|带来了|带领大家)[：:，,\s]*/u, '').trim();
}

/** 核心要点不得逐条复述阶段结论：与任一阶段结论/标题相同或互相包含即丢弃。 */
function repeatsPhaseConclusion(point: string, phases: MinutesPhase[]): boolean {
  const key = compact(point);
  if (key.length < 4) return true;
  return phases.some(phase => {
    if (compact(phase.title) === key) return true;
    const conclusion = compact(phase.conclusion);
    if (!conclusion) return false;
    return conclusion === key || conclusion.includes(key) || key.includes(conclusion);
  });
}

export type HeadConsumeOptions = {
  /** repair 阶段：已落库的标题不重写。 */
  keepTitle?: boolean;
  /** repair 阶段：已落库的导语不重写。 */
  keepStandfirst?: boolean;
};

/**
 * 消费一行导语 JSON：宽松丢弃，不整体失败。
 * 数字必须能在输入中找到；原话逐字命中候选池并在全量定稿字幕里定位时间；行动/待确认必须逐字命中布置候选或收尾定稿。
 */
export function consumeHeadLine(
  draft: SummaryHeadDraft, value: unknown, context: HeadContext, options: HeadConsumeOptions = {},
): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  let consumed = false;
  const title = clipText(stripHeadOpening(clean(record.title)), H.title).replace(/[。；;，,]+$/u, '');
  if (!options.keepTitle && title && title.length >= 2 && numbersGrounded(title, context.inputSource)) {
    draft.title = title;
    consumed = true;
  }
  const standfirst = clipText(stripHeadOpening(clean(record.standfirst) || clean(record.overview)), H.standfirst);
  if (!options.keepStandfirst && standfirst && standfirst.length >= 6 && numbersGrounded(standfirst, context.inputSource)) {
    draft.standfirst = standfirst;
    consumed = true;
  }
  if (typeof record.point === 'string') {
    const point = clipText(clean(record.point), H.point).replace(/[。；;]+$/u, '');
    if (point.length >= 4 && draft.keyPoints.length < 3 && !draft.keyPoints.includes(point)
      && numbersGrounded(point, context.inputSource) && !repeatsPhaseConclusion(point, context.phases)) {
      draft.keyPoints.push(point);
      consumed = true;
    }
  }
  // action / open 行里的 quote 是「依据原文片段」，不是课堂金句，不能混进 quotes。
  const directive = 'action' in record || 'open' in record;
  if (!directive && record.quote !== undefined) {
    const rawQuote = record.quote;
    const quoteText = clean(typeof rawQuote === 'string' ? rawQuote
      : rawQuote && typeof rawQuote === 'object' ? (rawQuote as { text?: unknown }).text : '');
    const text = clipText(quoteText, H.quote);
    if (text.length >= 4 && draft.quotes.length < 3 && !draft.quotes.some(quote => quote.text === text)
      && context.quotePool.includes(text)) {
      const source = context.segments.find(segment => segment.text.includes(text));
      if (source) {
        draft.quotes.push({ text, at: minutesRefClock(source.startMs) });
        consumed = true;
      }
    }
  }
  for (const key of ['action', 'open'] as const) {
    const entry = record[key];
    const bucket = key === 'action' ? draft.actions : draft.openQuestions;
    const fallback = clean(record.quote);
    let text = '';
    let quote = '';
    if (typeof entry === 'string') {
      text = clean(entry);
      quote = fallback;
    } else if (entry && typeof entry === 'object') {
      text = clean((entry as { text?: unknown }).text);
      quote = clean((entry as { quote?: unknown }).quote) || fallback;
    }
    const body = clipText(text, H.action).replace(/[。；;]+$/u, '');
    const source = clipText(quote, 80);
    if (body.length >= 4 && source.length >= 4 && !bucket.includes(body) && bucket.length < 3
      && context.directivePool.includes(source) && numbersGrounded(body, context.inputSource)) {
      bucket.push(body);
      consumed = true;
    }
  }
  return consumed;
}

export function mergeHeadIntoSummary(phases: MinutesPhase[], head: SummaryHeadDraft, generatedAt: number): MinutesSummary {
  const standfirst = head.standfirst ?? '';
  const quotes: MinutesQuote[] = head.quotes.map(quote => ({ text: quote.text, at: quote.at }));
  return {
    overview: standfirst, sections: [], generatedAt,
    ...(head.title ? { title: head.title } : {}),
    ...(standfirst ? { standfirst } : {}),
    ...(head.keyPoints.length ? { keyPoints: head.keyPoints } : {}),
    phases,
    ...(quotes.length ? { quotes } : {}),
    ...(head.actions.length ? { actions: head.actions } : {}),
    ...(head.openQuestions.length ? { openQuestions: head.openQuestions } : {}),
  };
}

/** 总结是否已有「导语」（标题/导语/要点/原话/行动/待确认任一）：没有时允许 retry 只补收口。 */
export function summaryHasHead(summary: MinutesSummary | undefined): boolean {
  if (!summary) return false;
  return !!(summary.title || summary.standfirst || summary.keyPoints?.length || summary.quotes?.length
    || summary.actions?.length || summary.openQuestions?.length);
}

/** 把已落库的总结眉题转成可继续叠加的草稿（课中渐进刷新 / 课后收口都以它兜底，避免字段闪空）。 */
function summaryHeadDraftOf(summary: MinutesSummary | undefined): SummaryHeadDraft | undefined {
  if (!summary || !summaryHasHead(summary)) return undefined;
  return {
    ...(summary.title ? { title: summary.title } : {}),
    ...(summary.standfirst ? { standfirst: summary.standfirst } : {}),
    keyPoints: [...(summary.keyPoints ?? [])],
    quotes: (summary.quotes ?? []).map(quote => ({ text: quote.text, at: quote.at })),
    actions: [...(summary.actions ?? [])],
    openQuestions: [...(summary.openQuestions ?? [])],
  };
}

/** 新草稿未产出的栏目沿用上一版眉题：模型逐行到达时旧内容不消失，新内容逐项替换。 */
function mergeHeadDraft(draft: SummaryHeadDraft, previous: SummaryHeadDraft | undefined): SummaryHeadDraft {
  if (!previous) return draft;
  const title = draft.title ?? previous.title;
  const standfirst = draft.standfirst ?? previous.standfirst;
  return {
    ...(title ? { title } : {}),
    ...(standfirst ? { standfirst } : {}),
    keyPoints: draft.keyPoints.length ? draft.keyPoints : previous.keyPoints,
    quotes: draft.quotes.length ? draft.quotes : previous.quotes,
    actions: draft.actions.length ? draft.actions : previous.actions,
    openQuestions: draft.openQuestions.length ? draft.openQuestions : previous.openQuestions,
  };
}

export class MinutesError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function version(row: Pick<Row, 'version_json'> | undefined): MeetingMinutesVersion | null {
  return row?.version_json ? JSON.parse(row.version_json) as MeetingMinutesVersion : null;
}

function visibleVersion(row: Pick<Row, 'version_json'> | undefined) {
  const saved = version(row);
  return saved?.text ? saved : null;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function createMinutesService(db: DatabaseSync, {
  readMeeting, readCaptions, readLatestCaptions, readPartial, stream, summaryStream, readCredential, now = Date.now, onPhase, log, correctionStats,
  readMeetingContext, timings: policyOverrides,
}: Dependencies) {
  db.exec(readFileSync(new URL('../../db/migrations/013-minutes.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../../db/migrations/035-minutes-phases.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../../db/migrations/036-minutes-phase-cursor.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../../db/migrations/037-minutes-contract.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../../db/migrations/041-minutes-live-draft.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../../db/migrations/045-minutes-skip-ledger.sql', import.meta.url), 'utf8'));
  const policy: MinutesPolicy = resolveMinutesPolicy(policyOverrides);
  // 阶段纪要独立成表；游标单独一行，失败/中止不推进，重启后可续跑。
  const selectPhases = db.prepare('SELECT payload FROM meeting_minutes_phases WHERE meeting_id = ? ORDER BY sequence');
  const insertPhaseStmt = db.prepare(`
    INSERT OR REPLACE INTO meeting_minutes_phases (meeting_id, sequence, start_ms, end_ms, payload, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const deletePhasesStmt = db.prepare('DELETE FROM meeting_minutes_phases WHERE meeting_id = ?');
  const selectPhaseState = db.prepare(
    'SELECT covered_to_ms, segment_count, first_segment_id, last_segment_id, first_start_ms FROM meeting_minutes_phase_state WHERE meeting_id = ?');
  const upsertPhaseState = db.prepare(`
    INSERT INTO meeting_minutes_phase_state
      (meeting_id, covered_to_ms, segment_count, first_segment_id, last_segment_id, first_start_ms, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(meeting_id) DO UPDATE SET
      covered_to_ms = excluded.covered_to_ms, segment_count = excluded.segment_count,
      first_segment_id = excluded.first_segment_id, last_segment_id = excluded.last_segment_id,
      first_start_ms = excluded.first_start_ms, updated_at = excluded.updated_at
  `);
  const deletePhaseStateStmt = db.prepare('DELETE FROM meeting_minutes_phase_state WHERE meeting_id = ?');
  // 实时纪要草稿层：每场一行，保存当前段落的草稿与调度状态。
  const selectDraft = db.prepare(`
    SELECT version, payload_json, status, start_ms, end_ms, coverage_to_ms, updated_at,
      last_draft_at, last_draft_chars, last_caption_at, last_attempt_at, consecutive_failures, last_error
    FROM meeting_minutes_drafts WHERE meeting_id = ?
  `);
  const insertDraft = db.prepare(`
    INSERT INTO meeting_minutes_drafts
      (meeting_id, version, payload_json, status, start_ms, end_ms, coverage_to_ms, updated_at,
       last_draft_at, last_draft_chars, last_caption_at, last_attempt_at, consecutive_failures, last_error)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(meeting_id) DO UPDATE SET
      version = excluded.version, payload_json = excluded.payload_json, status = excluded.status,
      start_ms = excluded.start_ms, end_ms = excluded.end_ms, coverage_to_ms = excluded.coverage_to_ms,
      updated_at = excluded.updated_at, last_draft_at = excluded.last_draft_at,
      last_draft_chars = excluded.last_draft_chars, last_caption_at = excluded.last_caption_at,
      last_attempt_at = excluded.last_attempt_at, consecutive_failures = excluded.consecutive_failures,
      last_error = excluded.last_error
  `);
  const deleteDraftStmt = db.prepare('DELETE FROM meeting_minutes_drafts WHERE meeting_id = ?');
  // 跳过账本：被模型判 noop 的窗口与结束残余窗口都入账（含原文），供核对与恢复。
  const selectSkips = db.prepare(`
    SELECT sequence, start_ms, end_ms, chars, caption_count, reason, note, payload_json, created_at
    FROM meeting_minutes_skips WHERE meeting_id = ? ORDER BY sequence
  `);
  const insertSkipStmt = db.prepare(`
    INSERT OR REPLACE INTO meeting_minutes_skips
      (meeting_id, sequence, start_ms, end_ms, chars, caption_count, reason, note, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const deleteSkipStmt = db.prepare('DELETE FROM meeting_minutes_skips WHERE meeting_id = ? AND sequence = ?');
  const deleteSkipsStmt = db.prepare('DELETE FROM meeting_minutes_skips WHERE meeting_id = ?');
  type SkipRow = {
    sequence: number;
    start_ms: number;
    end_ms: number;
    chars: number;
    caption_count: number;
    reason: MinutesSkipReason;
    note: string;
    payload_json: string;
    created_at: number;
  };
  type DraftRow = {
    version: number;
    payload_json: string | null;
    status: 'idle' | 'updating';
    start_ms: number | null;
    end_ms: number | null;
    coverage_to_ms: number;
    updated_at: number;
    last_draft_at: number | null;
    last_draft_chars: number;
    last_caption_at: number | null;
    last_attempt_at: number | null;
    consecutive_failures: number;
    last_error: string | null;
  };
  const emptyDraftRow = (nowMs: number): DraftRow => ({
    version: 0, payload_json: null, status: 'idle', start_ms: null, end_ms: null, coverage_to_ms: 0,
    updated_at: nowMs, last_draft_at: null, last_draft_chars: 0, last_caption_at: null,
    last_attempt_at: null, consecutive_failures: 0, last_error: null,
  });
  // A legacy local provider selection did not authorize sending this meeting to Qianwen.
  if (!db.prepare('PRAGMA table_info(meeting_minutes)').all().some(column => column.name === 'qianwen_provider_id')) {
    db.exec('ALTER TABLE meeting_minutes ADD COLUMN qianwen_provider_id TEXT');
  }
  // 上次进程在收尾中途退出：显式标错，等 retry 只补收口（阶段已落库的不丢）。
  const recover = stream && db.prepare("UPDATE meeting_minutes SET status = 'error', error = ? WHERE qianwen_provider_id IS NOT NULL AND status IN ('updating', 'finalizing')");
  recover?.run(interruptedMessage);
  const select = db.prepare('SELECT qianwen_provider_id AS provider_id, status, version_json, error, final_requested FROM meeting_minutes WHERE meeting_id = ?');
  const updateConfig = db.prepare(`
    INSERT INTO meeting_minutes (meeting_id, qianwen_provider_id, status, version_json, error, final_requested)
    VALUES (?, ?, ?, NULL, NULL, 0)
    ON CONFLICT(meeting_id) DO UPDATE SET qianwen_provider_id = excluded.qianwen_provider_id, status = excluded.status, error = NULL, final_requested = 0
  `);
  const updateStatus = db.prepare('UPDATE meeting_minutes SET status = ?, error = ? WHERE meeting_id = ?');
  const markFinalRequested = db.prepare("UPDATE meeting_minutes SET final_requested = 1, status = 'finalizing', error = NULL WHERE meeting_id = ?");
  const commit = db.prepare('UPDATE meeting_minutes SET status = ?, version_json = ?, error = NULL WHERE meeting_id = ?');
  // 重启恢复清单：课中/暂停且已启用的场次恢复阶段评估；结束未收完的交给显式 retry。
  const resumable = stream
    ? db.prepare("SELECT meeting_id FROM meeting_minutes WHERE qianwen_provider_id IS NOT NULL AND status IN ('waiting', 'ready')").all() as unknown as Array<{ meeting_id: string }>
    : [];

  const liveJobs = new Map<string, Job>();
  const liveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const liveTasks = new Set<Promise<void>>();
  const finalizeJobs = new Map<string, Job>();
  const finalizeTasks = new Set<Promise<void>>();
  // 收口逐行落库期间的内存标记：数据库 status 在骨架提交后已是 final，
  // 前端只能靠这个标记把轮询压到毫秒级，做到「模型吐一行、屏幕就多一行」。
  const summaryPending = new Set<string>();
  // 课中眉题渐进刷新：每场独立任务、节流状态与定时器（失败静默退避，保留上一版眉题）。
  const liveHeadJobs = new Map<string, Job>();
  const liveHeadTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const liveHeadTasks = new Set<Promise<void>>();
  const liveHeadState = new Map<string, { attemptedAt: number; failures: number; phaseCount: number }>();
  // 稳定性控制（进程内）：区分最近失败的是定稿还是草稿，定稿失败时仍允许草稿刷新实时总结；
  // 连续 noop 累计与独立重总结冷却；阶段归档后保留上一版实时总结直到新草稿就绪，避免闪空。
  const liveFailureKind = new Map<string, 'draft' | 'finalize'>();
  const noopStreak = new Map<string, number>();
  const lastNoopRecoverAt = new Map<string, number>();
  const lastShownDraft = new Map<string, MinutesDraft>();
  // 场级连续实时总结：阶段归档/跳过都不清空，下一窗口的草稿继续在其基础上合并（P1-3）。
  const liveSummary = new Map<string, LiveDraftPayload>();
  // 字段级闸门拒绝计数（进程内按场累计；诊断行展示，避免「写了但被静默丢弃」）。
  const droppedFields = new Map<string, MinutesDroppedFields>();
  // 生成中的字段增量（只在内存）：模型吐字过程通过现有快照下发给前端逐字渲染，整行校验后再落库。
  const liveStreams = new Map<string, { draft?: MinutesStream; head?: MinutesStream }>();
  let streamRunSeq = 0;
  function startStreamRun(scope: 'draft' | 'head') {
    streamRunSeq += 1;
    return `${scope}-${now()}-${streamRunSeq}`;
  }
  function noteLiveStream(id: string, scope: 'draft' | 'head', runId: string, buffer: string) {
    const parsed = partialStreamFields(buffer);
    const previous = liveStreams.get(id);
    if (!parsed) {
      clearLiveStream(id, scope, runId);
      return;
    }
    const stream: MinutesStream = { ...parsed, runId, scope, updatedAt: now() };
    liveStreams.set(id, { ...previous, [scope]: stream });
  }
  function clearLiveStream(id: string, scope: 'draft' | 'head', runId: string) {
    const previous = liveStreams.get(id);
    if (!previous || previous[scope]?.runId !== runId) return;
    const next = { ...previous };
    delete next[scope];
    if (next.draft || next.head) liveStreams.set(id, next);
    else liveStreams.delete(id);
  }
  function liveStreamOf(id: string): { draft?: MinutesStream; head?: MinutesStream } | undefined {
    const current = liveStreams.get(id);
    if (!current) return undefined;
    return { ...(current.draft ? { draft: current.draft } : {}), ...(current.head ? { head: current.head } : {}) };
  }
  let closed = false;

  function row(id: string) {
    return select.get(id) as Row | undefined;
  }

  function meeting(id: string) {
    const result = readMeeting(id);
    if (!result) throw new MinutesError(404, 'MINUTES_MEETING_NOT_FOUND', '找不到这场会议。');
    return result;
  }

  function provider() {
    try {
      validateQianwenChatProvider(minutesProvider, readCredential?.());
    } catch (error) {
      if (error instanceof ChatModelError) throw new MinutesError(error.statusCode, 'MINUTES_PROVIDER_INVALID', error.message);
      throw error;
    }
    return minutesProvider;
  }

  function requireGeneration() {
    if (!stream) throw new MinutesError(503, modelIntegrationPending.code, modelIntegrationPending.message);
    return stream;
  }

  function phasesOf(id: string): MinutesPhase[] {
    return (selectPhases.all(id) as unknown as Array<{ payload: string }>).flatMap(item => {
      try {
        const phase = JSON.parse(item.payload) as MinutesPhase;
        return phase && typeof phase.title === 'string' ? [phase] : [];
      } catch { return []; }
    });
  }

  /** 把阶段纪要附到版本视图上；版本 JSON 本身不写 phases，避免两路写入互相覆盖。 */
  function attachPhases(id: string, value: MeetingMinutesVersion | null): MeetingMinutesVersion | null {
    if (!value) return value;
    const phases = phasesOf(id);
    if (!phases.length) return value;
    // 阶段表是唯一事实来源：成文总结里的阶段回顾也必须同步到最新阶段。
    const summary = value.summary ? { ...value.summary, phases } : undefined;
    return { ...value, phases, ...(summary ? { summary } : {}) };
  }

  // 实时推送用的轻量签名：只读几张表的标量字段，不解析/拼装完整纪要与阶段内容。
  const selectMinutesSignature = db.prepare('SELECT status, version_json, error FROM meeting_minutes WHERE meeting_id = ?');
  const selectDraftSignature = db.prepare('SELECT version, status, updated_at FROM meeting_minutes_drafts WHERE meeting_id = ?');
  const selectPhasesSignature = db.prepare('SELECT COUNT(*) AS count, MAX(created_at) AS updated FROM meeting_minutes_phases WHERE meeting_id = ?');
  const selectCursorSignature = db.prepare('SELECT covered_to_ms, segment_count, updated_at FROM meeting_minutes_phase_state WHERE meeting_id = ?');
  function shortHash(text: string): number {
    let hash = 0;
    for (let index = 0; index < text.length; index += 1) hash = (hash * 31 + text.charCodeAt(index)) | 0;
    return hash;
  }
  function signature(id: string): string {
    const saved = selectMinutesSignature.get(id) as { status: string; version_json: string | null; error: string | null } | undefined;
    const draft = selectDraftSignature.get(id) as { version: number; status: string; updated_at: number } | undefined;
    const phases = selectPhasesSignature.get(id) as { count: number; updated: number | null } | undefined;
    const cursor = selectCursorSignature.get(id) as { covered_to_ms: number; segment_count: number; updated_at: number } | undefined;
    return [
      saved?.status ?? '', shortHash(saved?.version_json ?? ''), saved?.error ?? '',
      draft?.version ?? 0, draft?.status ?? '', draft?.updated_at ?? 0,
      phases?.count ?? 0, phases?.updated ?? 0,
      cursor?.covered_to_ms ?? 0, cursor?.segment_count ?? 0, cursor?.updated_at ?? 0,
      summaryPending.has(id) ? 1 : 0, phasePending(id) ? 1 : 0,
    ].join('|');
  }

  function status(id: string): MeetingMinutes {
    meeting(id);
    const saved = row(id);
    const savedVersion = attachPhases(id, visibleVersion(saved));
    const savedStatus = saved?.status ?? 'idle';
    const available = !!stream && !!readCredential?.();
    const inactive = !available && (savedStatus === 'waiting' || savedStatus === 'updating' || savedStatus === 'finalizing');
    return {
      meetingId: id, enabled: available && !!saved?.provider_id, providerId: minutesProvider.id,
      status: inactive ? (savedVersion ? 'ready' : 'idle') : savedStatus, version: savedVersion, error: saved?.error ?? null,
    };
  }

  /** 阶段落库（新段追加）；触顶后不丢内容，由 mergePhaseOverflow 并入最后一段。 */
  function savePhase(id: string, phase: MinutesPhase): boolean {
    const existing = phasesOf(id);
    if (existing.length >= policy.maxPhasesPerMeeting) return false;
    if (existing.some(item => item.sequence === phase.sequence)) return false;
    insertPhaseStmt.run(id, phase.sequence, phase.startMs, phase.endMs, JSON.stringify(phase), now());
    return true;
  }

  /**
   * 安全阀：阶段数达到 maxPhasesPerMeeting 后把新窗口的结论并入最后一段（延长 endMs、追加结论与要点），
   * 实时草稿、游标与后续整理继续推进，会议再长也不会冻结。
   */
  function mergePhaseOverflow(id: string, last: MinutesPhase, next: MinutesPhase): MinutesPhase {
    const joined = `${last.conclusion}；${next.conclusion}`;
    const conclusionChars = Array.from(joined);
    const conclusion = conclusionChars.length <= 360 ? joined : conclusionChars.slice(-360).join('');
    const points = [...last.points, ...next.points].slice(-10);
    const merged: MinutesPhase = {
      ...last,
      endMs: Math.max(last.endMs, next.endMs),
      conclusion,
      points,
      ...(next.quote ? { quote: next.quote, quoteAt: next.quoteAt } : {}),
    };
    insertPhaseStmt.run(id, merged.sequence, merged.startMs, merged.endMs, JSON.stringify(merged), now());
    return merged;
  }

  function logPhaseFailure(id: string, error: unknown) {
    log?.('minutes.phase.failed', { meetingId: id, message: errorMessage(error) });
  }

  function emitPhase(id: string, phase: MinutesPhase) {
    try {
      onPhase?.(id, phase);
    } catch (error) {
      logPhaseFailure(id, error);
    }
  }

  // ===== 阶段游标 =====

  function phaseStateRow(id: string): PhaseStateRow | undefined {
    return selectPhaseState.get(id) as PhaseStateRow | undefined;
  }

  /**
   * 每场一行游标。老库升级没有回填：首次访问时按现有阶段最后一段的 endMs 初始化，
   * 并用一次全量读取补齐已覆盖条数与起止字幕（仅一次）。
   */
  function ensurePhaseState(id: string): PhaseStateRow {
    const existing = phaseStateRow(id);
    if (existing) return existing;
    const last = phasesOf(id).at(-1);
    let state: PhaseStateRow;
    if (last) {
      const covered = readCaptions(id, 0, 5_000).segments.filter(segment => segment.text.trim() && segment.endMs <= last.endMs);
      state = {
        covered_to_ms: last.endMs,
        segment_count: covered.length,
        first_segment_id: covered[0]?.id ?? null,
        last_segment_id: covered.at(-1)?.id ?? null,
        first_start_ms: covered[0]?.startMs ?? null,
      };
    } else {
      state = { covered_to_ms: 0, segment_count: 0, first_segment_id: null, last_segment_id: null, first_start_ms: null };
    }
    upsertPhaseState.run(id, state.covered_to_ms, state.segment_count, state.first_segment_id,
      state.last_segment_id, state.first_start_ms, now());
    return state;
  }

  /** 游标只在阶段落库成功时按覆盖前缀推进；收口结束后可用于补齐 coverage，不产生阶段。 */
  function advanceCursor(id: string, segments: CaptionSegment[]) {
    if (!segments.length) return;
    const state = ensurePhaseState(id);
    const first = segments[0]!;
    const last = segments.at(-1)!;
    upsertPhaseState.run(id, last.endMs, state.segment_count + segments.length,
      state.first_segment_id ?? first.id, last.id, state.first_start_ms ?? first.startMs, now());
  }

  function coverageOf(id: string): MinutesCoverage | undefined {
    const state = phaseStateRow(id);
    if (!state || !state.segment_count || !state.first_segment_id || !state.last_segment_id || state.first_start_ms === null) {
      return undefined;
    }
    return {
      segmentCount: state.segment_count, firstSegmentId: state.first_segment_id, lastSegmentId: state.last_segment_id,
      startMs: state.first_start_ms, endMs: state.covered_to_ms,
    };
  }

  type PendingWindow = {
    all: CaptionSegment[];
    window: CaptionSegment[];
    totalChars: number;
    windowChars: number;
    fromMs: number;
    toMs: number;
    spanMs: number;
  };

  /** 游标之后的全部未覆盖定稿；送入模型时按安全上限截成前 N 条。 */
  function phasePendingOf(id: string): PendingWindow {
    const state = ensurePhaseState(id);
    const all = readCaptions(id, state.covered_to_ms, 500).segments.filter(segment => segment.text.trim());
    const totalChars = all.reduce((sum, segment) => sum + segment.text.trim().length, 0);
    const window = pickOpenWindow(all, policy.openHardChars);
    const windowChars = window.reduce((sum, segment) => sum + segment.text.trim().length, 0);
    const first = window[0];
    const last = all.at(-1);
    const fromMs = state.covered_to_ms || first?.startMs || 0;
    const toMs = last?.endMs ?? fromMs;
    return {
      all, window, totalChars, windowChars, fromMs, toMs,
      spanMs: last ? Math.max(0, last.endMs - fromMs) : 0,
    };
  }

  // ===== 跳过账本（透明 + 可恢复） =====

  function normalizeSkipReason(value: unknown): MinutesSkipReason {
    return typeof value === 'string' && (skipReasons as readonly string[]).includes(value)
      ? value as MinutesSkipReason : 'unknown';
  }

  function skipRows(id: string): SkipRow[] {
    return selectSkips.all(id) as unknown as SkipRow[];
  }

  function skipSegments(row: SkipRow): CaptionSegment[] {
    try {
      const parsed = JSON.parse(row.payload_json) as { segments?: Array<{ startMs?: unknown; endMs?: unknown; text?: unknown }> };
      const segments = Array.isArray(parsed?.segments) ? parsed.segments : [];
      return segments.flatMap((segment, index) => {
        if (!segment || typeof segment.text !== 'string' || typeof segment.startMs !== 'number' || typeof segment.endMs !== 'number') return [];
        return [{
          id: `skip-${row.sequence}-${index}`, startMs: segment.startMs, endMs: segment.endMs, text: segment.text.trim(),
        } satisfies CaptionSegment];
      });
    } catch { return []; }
  }

  function skipPublic(row: SkipRow): MinutesSkip {
    const preview = skipSegments(row).map(segment => segment.text).join(' ').slice(0, 60);
    return {
      sequence: row.sequence, startMs: row.start_ms, endMs: row.end_ms, chars: row.chars,
      captionCount: row.caption_count, reason: normalizeSkipReason(row.reason),
      note: row.note, preview, createdAt: row.created_at,
    };
  }

  /** 写入一条跳过记录：窗口原文、时间范围、字数、原因与说明都留档。 */
  function recordSkip(id: string, segments: CaptionSegment[], reason: MinutesSkipReason, note: string): SkipRow | null {
    const window = segments.filter(segment => segment.text.trim());
    if (!window.length) return null;
    const rows = skipRows(id);
    const sequence = Math.max(0, ...rows.map(row => row.sequence)) + 1;
    const chars = window.reduce((sum, segment) => sum + segment.text.trim().length, 0);
    const first = window[0]!;
    const last = window.at(-1)!;
    const payload = JSON.stringify({
      segments: window.map(segment => ({ startMs: segment.startMs, endMs: segment.endMs, text: segment.text.trim() })),
    });
    const clippedNote = note.trim().slice(0, 120);
    const createdAt = now();
    insertSkipStmt.run(id, sequence, first.startMs, last.endMs, chars, window.length, reason, clippedNote, payload, createdAt);
    return {
      sequence, start_ms: first.startMs, end_ms: last.endMs, chars, caption_count: window.length,
      reason, note: clippedNote, payload_json: payload, created_at: createdAt,
    };
  }

  /** 阶段落库后清掉与它时间区间重叠的跳过记录：同一批字幕不能既算已跳过又算已整理。 */
  function pruneSkipsOverlapping(id: string, startMs: number, endMs: number) {
    for (const row of skipRows(id)) {
      if (row.start_ms < endMs && row.end_ms > startMs) deleteSkipStmt.run(id, row.sequence);
    }
  }

  function skipConflictsWithPhases(row: SkipRow, phases: MinutesPhase[]): boolean {
    return phases.some(phase => row.start_ms < phase.endMs && row.end_ms > phase.startMs);
  }

  /**
   * 旧场次升级：已推进游标但没有阶段、也没有跳过记录的字幕，一次性补一条 legacy 记录，
   * 让四元账本在旧数据上也能对平（原因标 unknown + 说明）。
   */
  function ensureLedger(id: string) {
    if (skipRows(id).length) return;
    const state = phaseStateRow(id);
    if (!state || state.covered_to_ms <= 0) return;
    const all = readCaptions(id, 0, 5_000).segments.filter(segment => segment.text.trim());
    const phases = phasesOf(id);
    const inPhase = (segment: CaptionSegment) => phases.some(phase =>
      segment.startMs >= phase.startMs && segment.endMs <= phase.endMs);
    const legacy = all.filter(segment => segment.endMs <= state.covered_to_ms && !inPhase(segment));
    if (!legacy.length) return;
    recordSkip(id, legacy, 'unknown', '旧版本未记录原因');
  }

  function listSkips(id: string): MinutesSkip[] {
    meeting(id);
    ensureLedger(id);
    const phases = phasesOf(id);
    return skipRows(id).filter(row => !skipConflictsWithPhases(row, phases)).map(skipPublic);
  }

  // ===== 实时草稿存储 =====

  function draftRow(id: string): DraftRow | undefined {
    return selectDraft.get(id) as DraftRow | undefined;
  }

  function ensureDraftRow(id: string): DraftRow {
    const existing = draftRow(id);
    if (existing) return existing;
    const created = emptyDraftRow(now());
    saveDraftRow(id, created);
    return created;
  }

  function saveDraftRow(id: string, row: DraftRow) {
    insertDraft.run(
      id, row.version, row.payload_json, row.status, row.start_ms, row.end_ms, row.coverage_to_ms,
      row.updated_at, row.last_draft_at, row.last_draft_chars, row.last_caption_at, row.last_attempt_at,
      row.consecutive_failures, row.last_error,
    );
  }

  function payloadOf(row: DraftRow | undefined): LiveDraftPayload | null {
    if (!row?.payload_json) return null;
    try {
      const parsed = JSON.parse(row.payload_json) as Partial<LiveDraftPayload>;
      if (!parsed || typeof parsed !== 'object') return null;
      const title = typeof parsed.title === 'string' ? parsed.title : '';
      const conclusion = typeof parsed.conclusion === 'string' ? parsed.conclusion : '';
      const points = Array.isArray(parsed.points) ? parsed.points.filter((item): item is string => typeof item === 'string') : [];
      const quote = parsed.quote && typeof parsed.quote === 'object'
        && typeof (parsed.quote as { text?: unknown }).text === 'string'
        && typeof (parsed.quote as { at?: unknown }).at === 'string'
        ? { text: (parsed.quote as { text: string }).text, at: (parsed.quote as { at: string }).at } : undefined;
      const skip = parsed.skip === true;
      const windowNoop = parsed.windowNoop === true;
      const splitAtMs = typeof parsed.splitAtMs === 'number' && Number.isFinite(parsed.splitAtMs) ? parsed.splitAtMs : undefined;
      const noopReason = typeof parsed.noopReason === 'string' && (skipReasons as readonly string[]).includes(parsed.noopReason)
        ? parsed.noopReason as MinutesSkipReason : undefined;
      const noopNote = typeof parsed.noopNote === 'string' ? parsed.noopNote : undefined;
      if (!title && !conclusion && !points.length && !skip) return null;
      if (skip && !title && !conclusion && !points.length) return { title: '', conclusion: '', points: [], skip: true };
      return {
        title, conclusion, points,
        ...(quote ? { quote } : {}),
        ...(windowNoop ? { windowNoop: true } : {}),
        ...(splitAtMs !== undefined ? { splitAtMs } : {}),
        ...(noopReason ? { noopReason } : {}),
        ...(noopNote ? { noopNote } : {}),
      };
    } catch {
      return null;
    }
  }

  function draftPublic(id: string): MinutesDraft | undefined {
    const current = draftRow(id);
    const payload = payloadOf(current);
    if (!current || !payload || payload.skip || (!payload.title && !payload.conclusion && !payload.points.length)) {
      // 上课中阶段刚归档、新草稿还没落库的短暂空档：继续展示上一版实时总结，讲台不闪空。
      return readMeeting(id)?.phase === 'running' ? lastShownDraft.get(id) : undefined;
    }
    return {
      title: payload.title,
      conclusion: payload.conclusion,
      points: payload.points,
      ...(payload.quote ? { quote: payload.quote } : {}),
      startMs: current.start_ms ?? 0,
      endMs: current.end_ms ?? current.start_ms ?? 0,
      updatedAt: current.updated_at,
      ...(liveJobs.has(id) ? { updating: true } : {}),
    };
  }

  // ===== 模型调用与版本写入 =====

  function timeoutError(message: string) {
    return new MinutesError(504, 'MINUTES_TIMEOUT', message);
  }

  /** 由游标、阶段与覆盖构造版本 JSON：text 本地由阶段拼出，不再生成 evidence/sections。 */
  function buildVersion(
    id: string, kind: 'incremental' | 'final', revision: number, summary?: MinutesSummary,
  ): MeetingMinutesVersion | undefined {
    const phases = phasesOf(id);
    const text = phaseDigestText(phases);
    const coverage = coverageOf(id);
    if (!text || !coverage) return undefined;
    return {
      text, kind, revision, updatedAt: now(), coverage,
      transcriptIncomplete: readCaptions(id, 0, 1).incomplete,
      ...(summary ? { summary } : {}),
    };
  }

  /** 阶段落库后写增量版本（kind=incremental，running/paused）：保留已生成的眉题，阶段回顾同步最新。 */
  function writePhaseVersion(id: string): MeetingMinutesVersion | undefined {
    const previous = version(row(id));
    const phases = phasesOf(id);
    const summary = previous?.summary
      ? { ...previous.summary, phases, ...(previous.summary.closed ? { closed: true } : {}) }
      : buildProvisionalSummary(phases, now());
    const next = buildVersion(id, 'incremental', (previous?.revision ?? 0) + 1, summary);
    if (!next) return undefined;
    commit.run('ready', JSON.stringify(next), id);
    return next;
  }

  /** 结束 0ms 可读的阶段版骨架；保留课中已生成的眉题（不再被阶段版覆盖清空）。 */
  function commitSkeleton(id: string): MeetingMinutesVersion | undefined {
    const phases = phasesOf(id);
    const previous = version(row(id));
    const previousHead = previous?.summary && summaryHasHead(previous.summary) ? previous.summary : undefined;
    const summary = previousHead
      ? { ...previousHead, phases, closed: previousHead.closed === true }
      : buildProvisionalSummary(phases, now());
    if (!summary) return undefined;
    const next = buildVersion(id, 'final', (previous?.revision ?? 0) + 1, summary);
    if (!next) return undefined;
    commit.run('final', JSON.stringify(next), id);
    return next;
  }

  // ===== 实时纪要：滚动草稿 + 确定性定稿 =====

  type LiveMode = 'draft' | 'finalize' | 'recover';

  function liveWindowCaptions(pending: ReturnType<typeof phasePendingOf>): LiveDraftWindowCaption[] {
    return pending.window.map(segment => ({ startMs: segment.startMs, endMs: segment.endMs, text: segment.text.trim() }));
  }

  function liveFailureWait(row: DraftRow): number {
    const delays = policy.draftBackoffMs;
    const index = Math.min(Math.max(row.consecutive_failures - 1, 0), delays.length - 1);
    return delays[index] ?? delays.at(-1) ?? 0;
  }

  /**
   * 读模型逐行输出的实时草稿：每解析出一行合法字段就立即更新草稿版本，
   * 画布轮询即可原地刷新；失败时保留上一版草稿，不清空已有内容。
   */
  async function streamLiveDraft(
    id: string, pending: ReturnType<typeof phasePendingOf>, mode: LiveMode, signal: AbortSignal,
    options: { persistDraft?: boolean } = {},
  ): Promise<{ payload: LiveDraftPayload | null; changed: boolean }> {
    if (!summaryStream || closed) return { payload: null, changed: false };
    const persistDraft = options.persistDraft !== false;
    const rawCaptions = liveWindowCaptions(pending);
    // 敏感内容硬拦截：命中脏话 / 敏感词的字幕不送模型；整窗都被拦截时直接按无新信息返回。
    const captions = rawCaptions.filter(caption => !containsSensitiveContent(caption.text));
    if (!captions.length && rawCaptions.length) {
      return {
        payload: { title: '', conclusion: '', points: [], noop: true, noopReason: 'noise', noopNote: '本段仅含违规内容，已拦截' },
        changed: true,
      };
    }
    const safeWindowChars = captions.reduce((sum, caption) => sum + caption.text.length, 0);
    const rawExisting = payloadOf(draftRow(id));
    const existing = rawExisting && !rawExisting.skip && !rawExisting.noop && !rawExisting.windowNoop
      && (rawExisting.title || rawExisting.conclusion || rawExisting.points.length) ? rawExisting : null;
    // 跨阶段连续：本段还没有新草稿时，用全场上一版实时总结作为合并基准，总结不回退、不清空。
    const merged = existing ?? (mode === 'draft' ? liveSummary.get(id) ?? null : null);
    const previousSummary = merged ? {
      title: merged.title, conclusion: merged.conclusion, points: [...merged.points],
      ...(merged.quote ? { quote: { ...merged.quote } } : {}),
    } : null;
    // 草稿流在上一版总结基础上合并新增字幕；定稿流只看当前窗口，避免把上一段内容带进正式阶段；
    // recover 模式不带上版总结，用于连续 noop 时独立重读当前窗口。
    const previous = mode === 'draft' ? merged : null;
    const fresh: LiveDraftPayload = previous
      ? {
        title: previous.title, conclusion: previous.conclusion, points: [...previous.points],
        ...(previous.quote ? { quote: { ...previous.quote } } : {}),
      }
      : { title: '', conclusion: '', points: [] };
    const previousSource = previous
      ? [previous.title, previous.conclusion, ...previous.points, previous.quote?.text ?? ''].filter(Boolean).join('\n')
      : '';
    const contentKey = () => JSON.stringify({
      title: fresh.title, conclusion: fresh.conclusion, points: fresh.points, quote: fresh.quote,
      splitAtMs: fresh.splitAtMs,
    });
    const startMs = pending.fromMs || captions[0]?.startMs || 0;
    const context = readMeetingContext?.(id) ?? null;
    const input: LiveDraftInput = {
      contract: MINUTES_LIVE_CONTRACT,
      finalize: mode === 'finalize',
      ...(context?.topic?.trim() ? { topic: context.topic.trim() } : {}),
      ...(context?.speaker?.trim() ? { speaker: context.speaker.trim() } : {}),
      recentPhases: phasesOf(id).slice(-2).map(phase => ({ title: phase.title, conclusion: phase.conclusion })),
      currentDraft: previous,
      window: {
        fromMs: pending.fromMs,
        toMs: pending.toMs,
        chars: safeWindowChars,
        captions: captions.map((caption, index) => ({
          i: index, at: minutesRefClock(caption.startMs), text: caption.text,
        })),
      },
    };
    let answered = false;
    let pointsReplaced = false;
    let row = ensureDraftRow(id);
    let persistedKey = contentKey();
    const persist = () => {
      if (!persistDraft) return;
      if (!fresh.title && !fresh.conclusion && !fresh.points.length) return;
      const key = contentKey();
      if (key === persistedKey) return;
      persistedKey = key;
      const payload: LiveDraftPayload = {
        title: fresh.title, conclusion: fresh.conclusion, points: [...fresh.points],
        ...(fresh.quote ? { quote: { ...fresh.quote } } : {}),
        // 主题切换点必须随草稿落库，调度器才能据此按主题切段。
        ...(fresh.splitAtMs !== undefined ? { splitAtMs: fresh.splitAtMs } : {}),
      };
      const nowMs = now();
      row = {
        ...row,
        version: row.version + 1,
        payload_json: JSON.stringify(payload),
        start_ms: row.start_ms ?? Math.round(startMs),
        end_ms: Math.round(pending.toMs),
        updated_at: nowMs,
      };
      saveDraftRow(id, row);
      lastShownDraft.delete(id);
    };
    const timeoutMs = mode === 'finalize' ? policy.finalizeTimeoutMs : policy.draftTimeoutMs;
    const local = new AbortController();
    let timedOut = false;
    const onAbort = () => local.abort();
    if (signal.aborted) local.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; local.abort(); }, timeoutMs);
    timer.unref?.();
    let buffer = '';
    let rawChars = 0;
    const runId = startStreamRun('draft');
    const drops = emptyLiveFieldDrops();
    const flush = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('```')) return;
      let value: unknown;
      try { value = JSON.parse(trimmed); } catch { return; }
      const record = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
      if (record?.noop === true) {
        answered = true;
        const reason = typeof record.reason === 'string' && (skipReasons as readonly string[]).includes(record.reason)
          ? record.reason as MinutesSkipReason : 'unknown';
        const note = typeof record.note === 'string' ? record.note.trim().slice(0, 120) : '';
        if (!fresh.title && !fresh.conclusion && !fresh.points.length) {
          fresh.noop = true;
          fresh.noopReason = reason;
          if (note) fresh.noopNote = note;
        }
        if (mode === 'draft') noopStreak.set(id, (noopStreak.get(id) ?? 0) + 1);
        // 上一版总结保留并标记「本窗口无新信息」：定稿时不会把旧总结当成新窗口内容再存一遍阶段。
        if (mode === 'draft' && previousSummary) {
          const marked: LiveDraftPayload = { ...previousSummary, windowNoop: true, noopReason: reason, ...(note ? { noopNote: note } : {}) };
          row = {
            ...row, version: row.version + 1, payload_json: JSON.stringify(marked),
            end_ms: Math.round(pending.toMs), updated_at: now(),
          };
          saveDraftRow(id, row);
        }
        return;
      }
      // 模型每轮输出的是「最新完整要点列表」：本轮首条 point 视为替换旧列表，避免累计去重不彻底导致同义重复。
      if (record?.point !== undefined && !pointsReplaced) {
        fresh.points = [];
        pointsReplaced = true;
      }
      if (!consumeLiveDraftLine(fresh, value, captions, previousSource, drops)) return;
      answered = true;
      if (mode !== 'finalize') noopStreak.delete(id);
      persist();
    };
    try {
      for await (const fragment of summaryStream(provider(), buildLiveDraftMessages(input), local.signal, {
        requireComplete: true, credential: readCredential?.(),
      })) {
        if (local.signal.aborted) throw timedOut && !signal.aborted ? timeoutError('实时纪要更新超时。') : new Error('aborted');
        rawChars += fragment.length;
        buffer += fragment;
        if (rawChars > policy.responseCharacters) break;
        let index = buffer.indexOf('\n');
        while (index >= 0) {
          flush(buffer.slice(0, index));
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf('\n');
        }
        noteLiveStream(id, 'draft', runId, buffer);
      }
      if (local.signal.aborted) throw timedOut && !signal.aborted ? timeoutError('实时纪要更新超时。') : new Error('aborted');
      if (buffer.trim()) flush(buffer);
    } catch (error) {
      if (timedOut && !signal.aborted) throw timeoutError('实时纪要更新超时。');
      throw error;
    } finally {
      clearLiveStream(id, 'draft', runId);
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (drops.title || drops.conclusion || drops.point || drops.quote) {
        const total = droppedFields.get(id) ?? { title: 0, conclusion: 0, point: 0, quote: 0 };
        droppedFields.set(id, {
          title: total.title + drops.title, conclusion: total.conclusion + drops.conclusion,
          point: total.point + drops.point, quote: total.quote + drops.quote,
        });
      }
    }
    return { payload: answered ? fresh : null, changed: answered };
  }

  /** 定稿后清空草稿、推进草稿起点；下一段从新游标开始重新滚动。 */
  function resetDraftForNextPhase(id: string, cursorMs: number) {
    const current = draftRow(id);
    const nowMs = now();
    const next: DraftRow = current
      ? {
        ...current, version: current.version + 1, payload_json: null, status: 'idle',
        start_ms: null, end_ms: null, coverage_to_ms: cursorMs, updated_at: nowMs,
        last_draft_at: null, last_draft_chars: 0, last_attempt_at: null,
        // 错误状态只在下一次成功后由调用方清零，这里不掩盖历史失败。
        consecutive_failures: current.consecutive_failures, last_error: current.last_error,
      }
      : { ...emptyDraftRow(nowMs), version: 1, coverage_to_ms: cursorMs };
    saveDraftRow(id, next);
  }

  type LiveFinalizeResult = 'saved' | 'skipped' | 'deferred';

  /**
   * 确定性定稿：按当前窗口（不是整份模型输出）落一个正式阶段。
   * - 草稿过期先补一次最终版；失败只记错误并抛出，绝不推进游标、绝不用裸字幕造阶段；
   * - 小窗口的 skip 视作继续累计；窗口足够且确实无信息才跳过；
   * - 没有有效内容时保留窗口等待重试。
   */
  async function finalizeLivePhase(
    id: string, pending: ReturnType<typeof phasePendingOf>, signal: AbortSignal, options: { force?: boolean } = {},
  ): Promise<LiveFinalizeResult> {
    const row = ensureDraftRow(id);
    let payload = payloadOf(row);
    // 实时草稿已经覆盖本窗口且是有效内容：定稿模型失败/超时/判无内容时用草稿兜底，绝不锁死总结。
    const freshDraftPayload = (): LiveDraftPayload | null => {
      const latest = draftRow(id);
      const candidate = payloadOf(latest);
      if (!latest || !candidate || candidate.skip || candidate.noop || candidate.windowNoop) return null;
      if (!(candidate.title || candidate.conclusion || candidate.points.length)) return null;
      return latest.last_draft_chars >= pending.totalChars ? candidate : null;
    };
    // 草稿流已确认本窗口无新信息（windowNoop 且字数已覆盖）：定稿直接走跳过分支，不再重复请求模型。
    const windowNoopFresh = payload?.windowNoop === true && row.last_draft_chars >= pending.totalChars;
    const stale = !payload || (!windowNoopFresh && (payload.windowNoop || row.last_draft_chars < pending.totalChars));
    if (stale) {
      try {
        const result = await streamLiveDraft(id, pending, 'finalize', signal);
        payload = result.payload;
      } catch (error) {
        if (signal.aborted || closed) throw error;
        const fallback = freshDraftPayload();
        if (fallback) {
          log?.('minutes.live.finalize_fallback', { meetingId: id, message: errorMessage(error) });
          payload = fallback;
        } else {
          log?.('minutes.live.finalize_failed', { meetingId: id, message: errorMessage(error) });
          throw error;
        }
      }
    }
    if (signal.aborted || closed) return 'deferred';
    let hasContent = !!payload && !payload.skip && !payload.noop && !payload.windowNoop
      && !!(payload.title || payload.conclusion || payload.points.length);
    if (!hasContent) {
      const fallback = freshDraftPayload();
      if (fallback) {
        payload = fallback;
        hasContent = true;
      }
    }
    if (!hasContent) {
      if (payload?.skip || payload?.noop || payload?.windowNoop) {
        const windowReady = options.force
          || pending.windowChars >= policy.skipMinChars || pending.spanMs >= policy.skipMinSpanMs;
        if (!windowReady) {
          // 记录「这段已经看过且无新信息」，避免暂停/调度器立刻对同一窗口反复请求模型。
          const latest = ensureDraftRow(id);
          saveDraftRow(id, {
            ...latest, last_draft_at: now(), last_draft_chars: pending.totalChars, updated_at: now(),
          });
          log?.('minutes.phase.skip_deferred', { meetingId: id, chars: pending.windowChars, spanMs: pending.spanMs });
          return 'deferred';
        }
        const skipReason = normalizeSkipReason(payload?.noopReason);
        const skipNote = payload?.noopNote?.trim() || (payload?.windowNoop ? '本窗口无新课堂信息' : '模型判定无课堂信息');
        // 跳过不再静默：原文、时间范围、字数、原因与说明写入账本，可核对、可恢复。
        recordSkip(id, pending.window, skipReason, skipNote);
        advanceCursor(id, pending.window);
        // 无新信息的窗口只推进后台游标：保留已上屏的实时总结，不清空、不回到空态。
        // 场级总结同样保留，下一窗口的新草稿继续在它基础上合并。
        const shown = payloadOf(ensureDraftRow(id));
        if (shown && (shown.title || shown.conclusion || shown.points.length)) {
          const carried: LiveDraftPayload = {
            title: shown.title, conclusion: shown.conclusion, points: [...shown.points],
            ...(shown.quote ? { quote: { ...shown.quote } } : {}),
          };
          liveSummary.set(id, carried);
          lastShownDraft.set(id, {
            title: carried.title, conclusion: carried.conclusion, points: [...carried.points],
            ...(carried.quote ? { quote: { ...carried.quote } } : {}),
            startMs: pending.fromMs, endMs: Math.round(pending.toMs), updatedAt: now(),
          });
        }
        const latest = ensureDraftRow(id);
        saveDraftRow(id, {
          ...latest, status: 'idle', last_draft_at: now(), last_draft_chars: 0,
          coverage_to_ms: ensurePhaseState(id).covered_to_ms, updated_at: now(),
        });
        noopStreak.delete(id);
        liveFailureKind.delete(id);
        log?.('minutes.phase.skipped', { meetingId: id, chars: pending.windowChars, spanMs: pending.spanMs, reason: skipReason });
        return 'skipped';
      }
      throw new Error('实时纪要未能整理出有效内容。');
    }
    const existing = phasesOf(id);
    const overflow = existing.length >= policy.maxPhasesPerMeeting;
    // 主题切段：模型标出 splitAtMs 时只把切换前的字幕归入本段，切换后的留给下一段。
    let windowSegments = pending.window;
    if (payload?.splitAtMs !== undefined) {
      const before = pending.window.filter(segment => segment.startMs < payload.splitAtMs!);
      if (before.length) windowSegments = before;
    }
    const state = ensurePhaseState(id);
    const lastExisting = existing.at(-1);
    const overflowMerge = overflow && !!lastExisting;
    const sequence = overflowMerge ? lastExisting.sequence : Math.max(0, ...existing.map(item => item.sequence)) + 1;
    const startMs = overflowMerge ? lastExisting.startMs
      : (existing.length ? state.covered_to_ms : windowSegments[0]!.startMs);
    const endMs = windowSegments.at(-1)!.endMs;
    const drafted = liveDraftToPhase(payload, sequence, startMs, endMs);
    if (!drafted) throw new Error('实时纪要未能整理出有效内容。');
    let phase: MinutesPhase = drafted;
    if (overflowMerge) {
      // 触顶后不再冻结：把本窗口结论并入最后一段并继续推进游标 / 草稿。
      phase = mergePhaseOverflow(id, lastExisting, drafted);
      log?.('minutes.phase.merged', { meetingId: id, sequence: phase.sequence, limit: policy.maxPhasesPerMeeting });
    } else if (!savePhase(id, phase)) {
      throw new Error('阶段未能保存（编号冲突或已达上限）。');
    }
    pruneSkipsOverlapping(id, phase.startMs, phase.endMs);
    advanceCursor(id, windowSegments);
    // 归档瞬间保留上一版实时总结：直到下一窗口的新草稿落库再替换，避免讲台上总结闪空。
    const savedRow = ensureDraftRow(id);
    const carry: MinutesDraft | null = payload && !payload.skip
      && (payload.title || payload.conclusion || payload.points.length)
      ? {
        title: payload.title, conclusion: payload.conclusion, points: [...payload.points],
        ...(payload.quote ? { quote: { ...payload.quote } } : {}),
        startMs: savedRow.start_ms ?? 0, endMs: savedRow.end_ms ?? Math.round(pending.toMs),
        updatedAt: savedRow.updated_at,
      }
      : null;
    resetDraftForNextPhase(id, ensurePhaseState(id).covered_to_ms);
    if (carry) {
      lastShownDraft.set(id, carry);
      // 场级连续总结：下一窗口草稿以本段总结为基准继续合并（全课累计、跨段不清空）。
      liveSummary.set(id, {
        title: carry.title, conclusion: carry.conclusion, points: [...carry.points],
        ...(carry.quote ? { quote: { ...carry.quote } } : {}),
      });
    }
    noopStreak.delete(id);
    liveFailureKind.delete(id);
    writePhaseVersion(id);
    emitPhase(id, phase);
    scheduleLiveHead(id);
    log?.('minutes.phase.finalized', { meetingId: id, sequence: phase.sequence, chars: pending.windowChars });
    return 'saved';
  }

  function ownsLive(id: string, job: Job) {
    return !closed && liveJobs.get(id) === job && !job.controller.signal.aborted;
  }

  function startLiveJob(id: string, mode: LiveMode) {
    if (liveJobs.has(id) || closed || !summaryStream) return;
    const pending = phasePendingOf(id);
    if (!pending.window.length || !pending.windowChars) return;
    const job: Job = { controller: new AbortController() };
    liveJobs.set(id, job);
    const startedAt = now();
    const currentRow = ensureDraftRow(id);
    saveDraftRow(id, {
      ...currentRow, status: 'updating', last_attempt_at: startedAt,
      coverage_to_ms: ensurePhaseState(id).covered_to_ms,
    });
    const task = Promise.resolve().then(async () => {
      try {
        if (mode === 'draft' || mode === 'recover') {
          const result = await streamLiveDraft(id, pending, mode, job.controller.signal);
          if (!ownsLive(id, job)) return;
          if (!result.changed) throw new Error('实时纪要没有产生有效内容。');
          const latest = ensureDraftRow(id);
          const after = phasePendingOf(id);
          saveDraftRow(id, {
            ...latest, status: 'idle', end_ms: Math.round(after.toMs), updated_at: now(),
            last_draft_at: now(), last_draft_chars: after.totalChars,
            consecutive_failures: 0, last_error: null,
          });
          liveFailureKind.delete(id);
          log?.('minutes.draft.updated', { meetingId: id, chars: after.totalChars, version: latest.version, mode });
        } else {
          const result = await finalizeLivePhase(id, pending, job.controller.signal);
          const latest = ensureDraftRow(id);
          saveDraftRow(id, result === 'deferred'
            ? { ...latest, status: 'idle' }
            : { ...latest, status: 'idle', last_error: null, consecutive_failures: 0 });
          if (result !== 'deferred') liveFailureKind.delete(id);
        }
      } catch (error) {
        if (!job.controller.signal.aborted && !closed) {
          const latest = ensureDraftRow(id);
          const failures = latest.consecutive_failures + 1;
          liveFailureKind.set(id, mode === 'finalize' ? 'finalize' : 'draft');
          saveDraftRow(id, {
            ...latest, status: 'idle', consecutive_failures: failures,
            last_error: errorMessage(error), updated_at: now(),
          });
          log?.('minutes.live.failed', { meetingId: id, mode, message: errorMessage(error), failures });
        }
      } finally {
        liveTasks.delete(task);
        if (liveJobs.get(id) === job) liveJobs.delete(id);
        if (!closed && !job.controller.signal.aborted) {
          const current = readMeeting(id)?.phase;
          if (current === 'running' || current === 'paused') evaluateLive(id);
        }
      }
    });
    liveTasks.add(task);
  }

  function scheduleLiveTimer(id: string, delayMs: number) {
    if (closed) return;
    const existing = liveTimers.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      liveTimers.delete(id);
      evaluateLive(id);
    }, Math.max(0, delayMs));
    timer.unref?.();
    liveTimers.set(id, timer);
  }

  function clearLiveTimer(id: string) {
    const timer = liveTimers.get(id);
    if (!timer) return;
    clearTimeout(timer);
    liveTimers.delete(id);
  }

  /**
   * 实时纪要调度唯一入口：草稿按「新增字数 / 时间 / 最长间隔」节奏刷新，
   * 本段按「60 秒 / 320 字 / 停顿 15 秒」确定性定稿，不再依赖模型 hold/emit。
   */
  function evaluateLive(id: string) {
    if (!summaryStream || closed) return;
    clearLiveTimer(id);
    if (liveJobs.has(id) || finalizeJobs.has(id)) return;
    const meetingPhase = readMeeting(id)?.phase;
    if (meetingPhase !== 'running' && meetingPhase !== 'paused') return;
    if (!readCredential?.()) return;
    const saved = row(id);
    if (!saved?.provider_id) return;
    const pending = phasePendingOf(id);
    const nowMs = now();
    const draft = ensureDraftRow(id);
    const payload = payloadOf(draft);
    const hasContent = !!payload && !payload.skip && !payload.noop && !payload.windowNoop
      && !!(payload.title || payload.conclusion || payload.points.length);
    const draftStale = !hasContent || payload?.windowNoop === true || draft.last_draft_chars < pending.totalChars;
    if (draft.last_error && draft.last_attempt_at !== null) {
      const retryAt = draft.last_attempt_at + liveFailureWait(draft);
      if (nowMs < retryAt) {
        // 定稿失败不能连带冻结实时总结：上课中且草稿过期时，先用草稿刷新，不等定稿退避。
        const bypass = meetingPhase === 'running' && liveFailureKind.get(id) === 'finalize' && draftStale;
        if (!bypass) {
          scheduleLiveTimer(id, retryAt - nowMs);
          return;
        }
      }
    }
    if (meetingPhase === 'paused') {
      // 暂停边界：有未覆盖内容就立即定稿，课间不再刷新草稿；
      // 已经看过且模型判定无内容的窗口不重复请求，等新字幕或恢复上课再评估。
      const lookedAt = draft.last_draft_at !== null && draft.last_draft_chars >= pending.totalChars;
      if (pending.all.length && pending.window.length && (hasContent || payload?.windowNoop || !lookedAt)) startLiveJob(id, 'finalize');
      return;
    }
    if (!pending.all.length || !pending.window.length) return;
    const lastCaptionAt = draft.last_caption_at ?? nowMs;
    const sinceCaption = nowMs - lastCaptionAt;
    const debounceLeft = policy.draftDebounceMs - sinceCaption;
    const hasPayload = !!payload && !payload.skip && !payload.noop
      && !!(payload.title || payload.conclusion || payload.points.length);
    // 主题驱动切段：模型给出 topicShift（splitAtMs）且切换前已有足够内容即定稿；
    // 硬上限（字数/跨度）与长停顿只作安全兜底，不再按时钟机械切段。
    const splitAtMs = hasPayload ? payload?.splitAtMs : undefined;
    const preSplitChars = splitAtMs === undefined ? 0
      : pending.window.filter(segment => segment.startMs < splitAtMs).reduce((sum, segment) => sum + segment.text.trim().length, 0);
    const topicShiftDue = splitAtMs !== undefined && preSplitChars >= policy.topicShiftMinChars;
    const enoughForSilence = pending.totalChars >= policy.minFinalizeChars || pending.spanMs >= policy.minFinalizeSpanMs;
    const silenceDue = sinceCaption >= policy.silenceFinalizeMs && enoughForSilence;
    if (topicShiftDue || pending.spanMs >= policy.phaseHardSpanMs || pending.totalChars >= policy.phaseHardChars || silenceDue) {
      if (liveFailureKind.get(id) === 'finalize' && draftStale) {
        // 上一次定稿失败且草稿未覆盖当前窗口：本轮先刷新实时总结，避免卡死在同一个定稿重试上。
        if (debounceLeft > 0) { scheduleLiveTimer(id, debounceLeft); return; }
        startLiveJob(id, 'draft');
        return;
      }
      startLiveJob(id, 'finalize');
      return;
    }
    const silenceAt = lastCaptionAt + policy.silenceFinalizeMs;
    const streak = noopStreak.get(id) ?? 0;
    if (streak >= policy.noopRecoverStreak && nowMs - (lastNoopRecoverAt.get(id) ?? 0) >= 60_000) {
      // 连续 noop 后不再沿用上一版：独立重读累计窗口一次，识别被上一版带偏的漏记。
      if (debounceLeft > 0) { scheduleLiveTimer(id, debounceLeft); return; }
      lastNoopRecoverAt.set(id, nowMs);
      startLiveJob(id, 'recover');
      return;
    }
    if (!hasPayload) {
      // 已经看过这段（模型返回 noop）时等新字幕或静音定稿；不再用字数门槛把首版总结挡在门外。
      const lookedAt = draft.last_draft_at !== null && draft.last_draft_chars >= pending.totalChars;
      if (!lookedAt && pending.totalChars >= policy.firstDraftChars) {
        if (debounceLeft > 0) { scheduleLiveTimer(id, debounceLeft); return; }
        startLiveJob(id, 'draft');
        return;
      }
      if (silenceAt > nowMs) scheduleLiveTimer(id, silenceAt - nowMs);
      return;
    }
    const lastDraftAt = draft.last_draft_at ?? draft.updated_at;
    const newChars = Math.max(0, pending.totalChars - draft.last_draft_chars);
    if (newChars <= 0) {
      if (silenceAt > nowMs) scheduleLiveTimer(id, silenceAt - nowMs);
      return;
    }
    if (debounceLeft > 0) {
      scheduleLiveTimer(id, debounceLeft);
      return;
    }
    if (draft.last_attempt_at !== null) {
      const sinceAttempt = nowMs - draft.last_attempt_at;
      if (sinceAttempt < policy.draftMinIntervalMs) {
        scheduleLiveTimer(id, policy.draftMinIntervalMs - sinceAttempt);
        return;
      }
    }
    const sinceDraft = Math.max(0, nowMs - lastDraftAt);
    const dueChars = newChars >= policy.draftTriggerChars;
    const dueInterval = sinceDraft >= policy.draftTriggerIntervalMs && newChars >= policy.draftTriggerIntervalChars;
    const dueMax = sinceDraft >= policy.draftMaxIntervalMs;
    if (dueChars || dueInterval || dueMax) {
      startLiveJob(id, 'draft');
      return;
    }
    const waits = [
      policy.draftDebounceMs - sinceCaption,
      policy.draftTriggerIntervalMs - sinceDraft,
      policy.draftMaxIntervalMs - sinceDraft,
      silenceAt - nowMs,
    ].filter(value => value > 0);
    if (waits.length) scheduleLiveTimer(id, Math.min(...waits));
  }

  // ===== 课中眉题渐进刷新：一份纪要随阶段推进逐步成形 =====

  function clearLiveHeadTimer(id: string) {
    const timer = liveHeadTimers.get(id);
    if (!timer) return;
    clearTimeout(timer);
    liveHeadTimers.delete(id);
  }

  /** 返回距离下次课中眉题尝试的毫秒数；null=当前无需尝试（无新阶段或已结束）。 */
  function liveHeadDelay(id: string): number | null {
    if (closed || !summaryStream || !readCredential?.()) return null;
    const meetingPhase = readMeeting(id)?.phase;
    if (meetingPhase !== 'running' && meetingPhase !== 'paused') return null;
    const saved = row(id);
    if (!saved?.provider_id) return null;
    const phaseCount = phasesOf(id).length;
    if (phaseCount < policy.liveSummaryMinPhases) return null;
    const state = liveHeadState.get(id);
    if (!state) return 0;
    const nowMs = now();
    if (state.failures > 0) {
      const delays = policy.backoffMs;
      const wait = delays[Math.min(state.failures - 1, delays.length - 1)] ?? delays.at(-1) ?? 0;
      const retryAt = state.attemptedAt + wait;
      return retryAt > nowMs ? retryAt - nowMs : 0;
    }
    if (state.phaseCount >= phaseCount) return null;
    const dueAt = state.attemptedAt + policy.liveSummaryMinIntervalMs;
    return dueAt > nowMs ? dueAt - nowMs : 0;
  }

  function scheduleLiveHead(id: string) {
    if (closed) return;
    clearLiveHeadTimer(id);
    if (liveHeadJobs.has(id)) return;
    const delayMs = liveHeadDelay(id);
    if (delayMs === null) return;
    if (delayMs <= 0) {
      startLiveHeadJob(id);
      return;
    }
    const timer = setTimeout(() => {
      liveHeadTimers.delete(id);
      scheduleLiveHead(id);
    }, delayMs);
    timer.unref?.();
    liveHeadTimers.set(id, timer);
  }

  function cancelLiveHead(id: string) {
    clearLiveHeadTimer(id);
    const job = liveHeadJobs.get(id);
    if (job) {
      liveHeadJobs.delete(id);
      job.controller.abort();
    }
    liveHeadState.delete(id);
  }

  function startLiveHeadJob(id: string) {
    if (closed || liveHeadJobs.has(id) || !summaryStream) return;
    const job: Job = { controller: new AbortController() };
    liveHeadJobs.set(id, job);
    const task = Promise.resolve().then(async () => {
      const state = liveHeadState.get(id);
      const phases = phasesOf(id);
      const base = version(row(id));
      if (!phases.length || !base) return;
      try {
        const changed = await runLiveSummaryHead(id, phases, base, job.controller.signal);
        if (job.controller.signal.aborted) return;
        liveHeadState.set(id, {
          attemptedAt: now(),
          failures: changed ? 0 : (state?.failures ?? 0) + 1,
          phaseCount: changed ? phases.length : (state?.phaseCount ?? 0),
        });
        if (changed) log?.('minutes.summary.live', { meetingId: id, phases: phases.length });
      } catch (error) {
        if (!job.controller.signal.aborted && !closed) {
          const failures = (state?.failures ?? 0) + 1;
          liveHeadState.set(id, { attemptedAt: now(), failures, phaseCount: state?.phaseCount ?? 0 });
          log?.('minutes.summary.live_failed', { meetingId: id, message: errorMessage(error), failures });
        }
      } finally {
        liveHeadTasks.delete(task);
        if (liveHeadJobs.get(id) === job) liveHeadJobs.delete(id);
        if (!closed && !job.controller.signal.aborted) scheduleLiveHead(id);
      }
    });
    liveHeadTasks.add(task);
  }

  /**
   * 课中眉题：只读已定稿阶段，逐行消费标题/导语/要点并立刻落库到当前增量版本；
   * 失败抛给调度器退避重试，已落库的上一版眉题保持不变（不清空、不置 error、不打断课堂）。
   */
  async function runLiveSummaryHead(
    id: string, phases: MinutesPhase[], base: MeetingMinutesVersion, signal: AbortSignal,
  ): Promise<boolean> {
    if (!summaryStream || closed) return false;
    const inputSource = phases.flatMap(phase => [
      phase.title, phase.conclusion, ...phase.points.map(point => point.text), phase.quote ?? '',
    ]).join('\n');
    // 课中没有收尾依据：quote/action/open 的候选池留空，模型即使输出也会被校验丢弃。
    const context: HeadContext = { phases, quotePool: '', directivePool: '', segments: [], inputSource };
    const content = JSON.stringify({
      phases: phases.map(phase => ({
        n: phase.sequence, range: minutesPhaseRange(phase), title: phase.title, conclusion: phase.conclusion,
        points: phase.points.map(point => point.text),
        ...(phase.quote ? { quote: phase.quote } : {}),
      })),
    });
    const messages: ModelChatMessage[] = [
      { role: 'system', content: liveSummaryHeadPrompt }, { role: 'user', content },
    ];
    const previous = summaryHeadDraftOf(base.summary);
    const draft = createHeadDraft();
    let consumed = 0;
    const persist = () => {
      const latest = version(row(id));
      const meetingPhase = readMeeting(id)?.phase;
      if (!latest || latest.kind !== 'incremental' || (meetingPhase !== 'running' && meetingPhase !== 'paused')) return false;
      const summary = { ...mergeHeadIntoSummary(phasesOf(id), mergeHeadDraft(draft, previous), now()), closed: false };
      commit.run('ready', JSON.stringify({ ...latest, revision: latest.revision + 1, updatedAt: now(), summary }), id);
      return true;
    };
    const local = new AbortController();
    let timedOut = false;
    const onAbort = () => local.abort();
    if (signal.aborted) local.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; local.abort(); }, policy.liveSummaryTimeoutMs);
    timer.unref?.();
    let raw = '';
    let buffer = '';
    const runId = startStreamRun('head');
    const flush = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('```')) return;
      let value: unknown;
      try { value = JSON.parse(trimmed); } catch { return; }
      if (!consumeHeadLine(draft, value, context)) return;
      consumed += 1;
      persist();
    };
    try {
      for await (const fragment of summaryStream(provider(), messages, local.signal, {
        requireComplete: true, credential: readCredential?.(),
      })) {
        if (local.signal.aborted) throw timedOut && !signal.aborted ? timeoutError('课堂纪要整理超时。') : new Error('aborted');
        raw += fragment;
        buffer += fragment;
        if (raw.length > policy.responseCharacters) break;
        let index = buffer.indexOf('\n');
        while (index >= 0) {
          flush(buffer.slice(0, index));
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf('\n');
        }
        noteLiveStream(id, 'head', runId, buffer);
      }
      if (local.signal.aborted) throw timedOut && !signal.aborted ? timeoutError('课堂纪要整理超时。') : new Error('aborted');
      if (buffer.trim()) flush(buffer);
      return consumed > 0;
    } catch (error) {
      if (timedOut && !signal.aborted) throw timeoutError('课堂纪要整理超时。');
      throw error;
    } finally {
      clearLiveStream(id, 'head', runId);
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  function cancelLive(id: string) {
    clearLiveTimer(id);
    const job = liveJobs.get(id);
    if (!job) return;
    liveJobs.delete(id);
    job.controller.abort();
  }

  function cancelMeeting(id: string) {
    cancelLive(id);
    cancelLiveHead(id);
    liveStreams.delete(id);
    liveFailureKind.delete(id);
    noopStreak.delete(id);
    lastNoopRecoverAt.delete(id);
    lastShownDraft.delete(id);
    liveSummary.delete(id);
    const fin = finalizeJobs.get(id);
    if (fin) {
      finalizeJobs.delete(id);
      fin.controller.abort();
    }
    summaryPending.delete(id);
  }

  // ===== 课后收口 =====

  async function runSummaryHead(
    id: string, phases: MinutesPhase[], base: MeetingMinutesVersion, signal: AbortSignal,
  ) {
    // 收尾只依赖最近内容（收尾原话 / 布置候选）：按最新字幕取，长会不会被「从头 LIMIT」截掉后段。
    const all = (readLatestCaptions ? readLatestCaptions(id, 800) : readCaptions(id, 0, 5_000).segments)
      .filter(segment => segment.text.trim());
    const tail = collectClosingTail(all, policy.summaryClosingChars);
    const candidates = collectClosingCandidates(all, policy.closingCandidatesLimit);
    const quotePool = [
      ...phases.map(phase => phase.quote ?? ''),
      ...tail.map(item => item.text),
      ...candidates.map(item => item.text),
    ].filter(Boolean).join('\n');
    const directivePool = [...tail.map(item => item.text), ...candidates.map(item => item.text)].join('\n');
    const inputSource = [
      ...phases.flatMap(phase => [phase.title, phase.conclusion, ...phase.points.map(point => point.text), phase.quote ?? '']),
      ...tail.map(item => item.text), ...candidates.map(item => item.text),
    ].join('\n');
    const content = JSON.stringify({
      phases: phases.map(phase => ({
        n: phase.sequence, range: minutesPhaseRange(phase), title: phase.title, conclusion: phase.conclusion,
        points: phase.points.map(point => point.text),
        ...(phase.quote ? { quote: phase.quote } : {}),
      })),
      closing: { tail, candidates },
    });
    const context: HeadContext = { phases, quotePool, directivePool, segments: all, inputSource };
    const baseMessages: ModelChatMessage[] = [
      { role: 'system', content: summaryHeadPrompt }, { role: 'user', content },
    ];
    let revision = base.revision;
    const draft = createHeadDraft();
    // 课中渐进生成的眉题先兜底：收口逐行到达时只替换对应栏目，不清空、不闪空。
    const previous = summaryHeadDraftOf(base.summary);
    const writeDraft = (sealed = false) => {
      revision += 1;
      const summary = { ...mergeHeadIntoSummary(phases, mergeHeadDraft(draft, previous), now()), closed: sealed };
      commit.run('final', JSON.stringify({ ...base, revision, updatedAt: now(), summary }), id);
    };

    /**
     * 单次尝试：逐行消费导语 JSON，每行有效就立刻落库上屏；返回本行新增的有效行数与丢弃行数。
     * repair 时带上已接受字段的锁，只补缺失项，不重写已落库内容。
     */
    const attempt = async (options: HeadConsumeOptions & { feedback?: string } = {}) => {
      const messages: ModelChatMessage[] = options.feedback
        ? [...baseMessages, { role: 'user', content: options.feedback }]
        : baseMessages;
      const local = new AbortController();
      let timedOut = false;
      const onAbort = () => local.abort();
      if (signal.aborted) local.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => { timedOut = true; local.abort(); }, policy.summaryTimeoutMs);
      timer.unref?.();
      let consumed = 0;
      let dropped = 0;
      let raw = '';
      let buffer = '';
      const flush = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('```')) return;
        let value: unknown;
        try { value = JSON.parse(trimmed); } catch { dropped += 1; return; }
        if (!consumeHeadLine(draft, value, context, {
          keepTitle: options.keepTitle, keepStandfirst: options.keepStandfirst,
        })) { dropped += 1; return; }
        consumed += 1;
        writeDraft();
      };
      try {
        for await (const fragment of summaryStream!(provider(), messages, local.signal, {
          requireComplete: true, credential: readCredential?.(),
        })) {
          if (local.signal.aborted) throw timedOut && !signal.aborted ? timeoutError('课堂纪要整理超时，请重试。') : new Error('aborted');
          raw += fragment;
          buffer += fragment;
          if (raw.length > policy.responseCharacters) break;
          let index = buffer.indexOf('\n');
          while (index >= 0) {
            flush(buffer.slice(0, index));
            buffer = buffer.slice(index + 1);
            index = buffer.indexOf('\n');
          }
        }
        if (local.signal.aborted) throw timedOut && !signal.aborted ? timeoutError('课堂纪要整理超时，请重试。') : new Error('aborted');
        if (buffer.trim()) flush(buffer);
        return { consumed, dropped };
      } catch (error) {
        if (timedOut && !signal.aborted) throw timeoutError('课堂纪要整理超时，请重试。');
        throw error;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      }
    };

    // 首次尝试；缺标题/导语或没有任何有效行且耗时 < 3s 时，带校验反馈只补缺失字段一次。
    const started = now();
    let total = 0;
    let dropped = 0;
    let lastError: unknown;
    let timedOut = false;
    try {
      const first = await attempt();
      total += first.consumed;
      dropped += first.dropped;
    } catch (error) {
      lastError = error;
      timedOut = error instanceof MinutesError && error.code === 'MINUTES_TIMEOUT';
    }
    const missing = [!draft.title ? '标题（title）' : '', !draft.standfirst ? '导语（standfirst）' : ''].filter(Boolean);
    const needsRepair = !signal.aborted && !timedOut && (total === 0 || missing.length > 0)
      && now() - started < policy.summaryFastRetryMs;
    if (needsRepair) {
      const feedback = `上一轮输出${total === 0 ? '没有产生有效内容' : '缺少必需字段'}`
        + `${missing.length ? `：还缺少${missing.join('、')}` : ''}`
        + `${dropped > 0 ? `；有 ${dropped} 行未通过校验已丢弃` : ''}。`
        + '请只补缺失字段，一行一个完整 JSON 对象；已接受的字段不要重写；所有原话、行动、待确认必须逐字来自输入，找不到就不写。';
      try {
        const repaired = await attempt({
          keepTitle: !!draft.title, keepStandfirst: !!draft.standfirst, feedback,
        });
        total += repaired.consumed;
        dropped += repaired.dropped;
      } catch (error) {
        lastError = error;
      }
    }
    if (total === 0 && lastError && !signal.aborted) {
      log?.('minutes.summary.failed', { meetingId: id, message: errorMessage(lastError) });
    }
    // 收口完成（有有效输出或模型正常结束）：落 closed 标记，之后 retry 不再重复补收口；
    // 收口失败/超时且没有任何有效输出时保持未收口，供 retry 继续。
    if (!signal.aborted && (total > 0 || !lastError)) writeDraft(true);
  }

  /** 整段兜底总结：一次模型调用把一块定稿字幕整理成 payload；失败/超时抛出，由调用方保留 error 状态。 */
  async function streamWholePayload(
    messages: ReturnType<typeof buildWholeTranscriptMessages>,
    captions: LiveDraftWindowCaption[], signal: AbortSignal,
  ): Promise<LiveDraftPayload | null> {
    if (!summaryStream || closed) return null;
    const fresh: LiveDraftPayload = { title: '', conclusion: '', points: [] };
    let changed = false;
    const local = new AbortController();
    let timedOut = false;
    const onAbort = () => local.abort();
    if (signal.aborted) local.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; local.abort(); }, policy.finalizeTimeoutMs);
    timer.unref?.();
    let buffer = '';
    let rawChars = 0;
    const flush = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('```')) return;
      let value: unknown;
      try { value = JSON.parse(trimmed); } catch { return; }
      if (consumeLiveDraftLine(fresh, value, captions)) changed = true;
    };
    try {
      for await (const fragment of summaryStream(provider(), messages, local.signal, {
        requireComplete: true, credential: readCredential?.(),
      })) {
        if (local.signal.aborted) throw timedOut && !signal.aborted ? timeoutError('整场字幕总结超时。') : new Error('aborted');
        rawChars += fragment.length;
        buffer += fragment;
        if (rawChars > policy.responseCharacters) break;
        let index = buffer.indexOf('\n');
        while (index >= 0) {
          flush(buffer.slice(0, index));
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf('\n');
        }
      }
      if (local.signal.aborted) throw timedOut && !signal.aborted ? timeoutError('整场字幕总结超时。') : new Error('aborted');
      if (buffer.trim()) flush(buffer);
    } catch (error) {
      if (timedOut && !signal.aborted) throw timeoutError('整场字幕总结超时。');
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
    return changed ? fresh : null;
  }

  /**
   * 结束兜底：课中阶段为空但存在定稿字幕时，按安全长度分块（最多 6 块）用整场字幕直接整理成阶段；
   * 模型明确判定整段无信息时跳过该块；调用失败直接抛出，由 finalizeMeeting 置 error 供 retry。
   */
  async function summarizeWholeMeeting(id: string, signal: AbortSignal): Promise<boolean> {
    if (!summaryStream || closed) return false;
    const all = readCaptions(id, 0, 20_000).segments.filter(segment => segment.text.trim());
    if (!all.length) return false;
    const totalChars = all.reduce((sum, segment) => sum + segment.text.trim().length, 0);
    const maxChunks = 6;
    const chunkChars = Math.max(2_000, Math.ceil(totalChars / maxChunks));
    const chunks: CaptionSegment[][] = [];
    let current: CaptionSegment[] = [];
    let used = 0;
    for (const segment of all) {
      const length = segment.text.trim().length;
      if (current.length && used + length > chunkChars) {
        chunks.push(current);
        current = [];
        used = 0;
      }
      current.push(segment);
      used += length;
    }
    if (current.length) chunks.push(current);
    let created = 0;
    let cursor = 0;
    for (const chunk of chunks.slice(0, maxChunks)) {
      if (signal.aborted || closed) break;
      const safeChunk = chunk.filter(segment => !containsSensitiveContent(segment.text.trim()));
      const captions = safeChunk.map(segment => ({ startMs: segment.startMs, endMs: segment.endMs, text: segment.text.trim() }));
      const context = readMeetingContext?.(id) ?? null;
      const payload: LiveDraftPayload | null = captions.length
        ? await streamWholePayload(buildWholeTranscriptMessages({
          ...(context?.topic?.trim() ? { topic: context.topic.trim() } : {}),
          ...(context?.speaker?.trim() ? { speaker: context.speaker.trim() } : {}),
          recentPhases: phasesOf(id).slice(-2).map(phase => ({ title: phase.title, conclusion: phase.conclusion })),
          period: { fromMs: cursor, toMs: chunk.at(-1)!.endMs },
          captions,
        }), captions, signal)
        : { title: '', conclusion: '', points: [], skip: true, noopReason: 'noise', noopNote: '本段仅含违规内容，已拦截' };
      cursor = chunk.at(-1)!.endMs;
      if (!payload || payload.skip || (!payload.title && !payload.conclusion && !payload.points.length)) {
        recordSkip(id, chunk, normalizeSkipReason(payload?.noopReason),
          payload?.noopNote?.trim() || '整场兜底未整理出有效内容');
        advanceCursor(id, chunk);
        continue;
      }
      const existing = phasesOf(id);
      const sequence = Math.max(0, ...existing.map(item => item.sequence)) + 1;
      const startMs = existing.length ? ensurePhaseState(id).covered_to_ms : chunk[0]!.startMs;
      const phase = liveDraftToPhase(payload, sequence, startMs, chunk.at(-1)!.endMs);
      if (phase && savePhase(id, phase)) {
        created += 1;
        pruneSkipsOverlapping(id, phase.startMs, phase.endMs);
        advanceCursor(id, chunk);
        writePhaseVersion(id);
        emitPhase(id, phase);
      } else {
        advanceCursor(id, chunk);
      }
    }
    return created > 0;
  }

  /**
   * 收口：0ms 骨架已在 → 把当前未定稿的这一段确定性定稿（草稿过期先补最终版）→
   * 仍无任何阶段时用整场字幕兜底总结 → 残余字幕计入覆盖 → 重建骨架 → 导语逐行流式落库。
   * 兜底失败保留 error 状态供 retry，不再静默 empty。
   */
  async function finalizeMeeting(id: string, job: Job) {
    const { signal } = job.controller;
    if (signal.aborted || closed) return;
    // 存量阶段先保证 0ms 可读（retry 路径也成立）。
    if (phasesOf(id).length) commitSkeleton(id);
    // 结束时把当前草稿/未覆盖内容定稿，最多补 3 个阶段，避免超长待整理窗口丢内容。
    for (let round = 0; round < 3 && !signal.aborted && !closed; round += 1) {
      const pending = phasePendingOf(id);
      if (!pending.window.length || !pending.windowChars) break;
      try {
        const result = await finalizeLivePhase(id, pending, signal, { force: true });
        if (result === 'deferred') break;
      } catch (error) {
        if (signal.aborted || closed) return;
        log?.('minutes.live.finalize_failed', { meetingId: id, message: errorMessage(error) });
        break;
      }
    }
    if (signal.aborted || closed) return;
    // 结束兜底：仍没有任何阶段但有定稿字幕 → 用整场字幕直接整理成阶段，不再静默留空。
    if (!phasesOf(id).length && summaryStream) {
      try {
        const ok = await summarizeWholeMeeting(id, signal);
        if (ok) log?.('minutes.whole.finalized', { meetingId: id, phases: phasesOf(id).length });
      } catch (error) {
        if (signal.aborted || closed) return;
        log?.('minutes.whole.failed', { meetingId: id, message: errorMessage(error) });
        updateStatus.run('error', errorMessage(error), id);
        return;
      }
    }
    if (signal.aborted || closed) return;
    // 残余字幕（不足一轮或定稿失败）计入覆盖，保证 coverage 完整、收尾说明有据可查。
    const leftover = phasePendingOf(id);
    if (phasesOf(id).length && leftover.window.length) {
      // 收尾残余同样入账，不再无记录推进游标。
      recordSkip(id, leftover.window, 'residual', '收尾时未整理完的残余字幕');
      advanceCursor(id, leftover.window);
      resetDraftForNextPhase(id, ensurePhaseState(id).covered_to_ms);
    }
    const phases = phasesOf(id);
    if (!phases.length || !summaryStream) return;
    const skeleton = commitSkeleton(id);
    const base = skeleton ?? attachPhases(id, visibleVersion(row(id)));
    if (!base) return;
    try {
      await runSummaryHead(id, phases, base, signal);
    } catch (error) {
      if (!signal.aborted) log?.('minutes.summary.failed', { meetingId: id, message: errorMessage(error) });
    }
  }

  /** 收口任务收尾：清除 pending 并确保最终版本可读；无阶段时置 empty。 */
  function settleFinalStatus(id: string) {
    const saved = row(id);
    if (!saved) return;
    const phases = phasesOf(id);
    if (!phases.length) {
      // 收口失败（例如整场兜底总结调用失败）保留 error 与原因供 retry，不静默改成 empty。
      if (saved.status === 'error' && saved.error) return;
      if (saved.status !== 'empty') updateStatus.run('empty', null, id);
      return;
    }
    const current = attachPhases(id, visibleVersion(saved));
    const summary = current?.summary ?? buildProvisionalSummary(phases, now());
    const next = buildVersion(id, 'final', current?.revision ?? 1, summary);
    if (!next) return;
    if (JSON.stringify(next) !== saved.version_json || saved.status !== 'final') {
      commit.run('final', JSON.stringify(next), id);
    }
  }

  function startFinalize(id: string) {
    if (closed || finalizeJobs.has(id)) return;
    const job: Job = { controller: new AbortController() };
    finalizeJobs.set(id, job);
    summaryPending.add(id);
    const task = Promise.resolve().then(async () => {
      try {
        await finalizeMeeting(id, job);
      } catch (error) {
        if (!job.controller.signal.aborted) log?.('minutes.finalize.failed', { meetingId: id, message: errorMessage(error) });
      } finally {
        finalizeTasks.delete(task);
        if (finalizeJobs.get(id) === job) finalizeJobs.delete(id);
        summaryPending.delete(id);
        if (!closed && !job.controller.signal.aborted) settleFinalStatus(id);
      }
    });
    finalizeTasks.add(task);
  }

  // ===== 诊断与课中 pending =====

  /** 只有草稿/定稿/收口请求真正在途时为真；不再用「有未覆盖定稿」永久冒充整理中。 */
  function phasePending(id: string): boolean {
    if (!summaryStream || closed || !readCredential?.()) return false;
    const phase = readMeeting(id)?.phase;
    if (phase !== 'running' && phase !== 'paused') return false;
    const saved = row(id);
    if (!saved?.provider_id) return false;
    return liveJobs.has(id) || finalizeJobs.has(id);
  }

  function diagnostics(id: string): MinutesDiagnostics {
    meeting(id);
    ensureLedger(id);
    const pending = phasePendingOf(id);
    const state = phaseStateRow(id);
    const draft = draftRow(id);
    const payload = payloadOf(draft);
    const captions = readCaptions(id, 0, 5_000).segments.filter(segment => segment.text.trim());
    const captionChars = captions.reduce((sum, segment) => sum + segment.text.trim().length, 0);
    const phases = phasesOf(id);
    const coveredToMs = state?.covered_to_ms ?? 0;
    // 四元账本按字幕逐条归类：阶段区间内=已整理，游标已过但不在阶段内=已跳过，其余=待整理。
    // 恒等式 capturedChars = summarizedChars + skippedChars + pendingChars 由此天然成立。
    const inPhase = (segment: CaptionSegment) => phases.some(phase =>
      segment.startMs >= phase.startMs && segment.endMs <= phase.endMs);
    let summarizedChars = 0;
    let skippedChars = 0;
    let pendingChars = 0;
    for (const segment of captions) {
      const length = segment.text.trim().length;
      if (inPhase(segment)) summarizedChars += length;
      else if (segment.endMs <= coveredToMs) skippedChars += length;
      else pendingChars += length;
    }
    const skips = skipRows(id).filter(row => !skipConflictsWithPhases(row, phases));
    const skippedByReason: Partial<Record<MinutesSkipReason, number>> = {};
    for (const skip of skips) {
      const reason = normalizeSkipReason(skip.reason);
      skippedByReason[reason] = (skippedByReason[reason] ?? 0) + skip.chars;
    }
    const lastAction: MinutesDiagnostics['lastAction'] = draft?.last_error
      ? 'error'
      : draft?.last_draft_at
        ? 'draft'
        : phases.length ? 'emit' : null;
    return {
      contractVersion: MINUTES_LIVE_CONTRACT,
      captionChars,
      capturedChars: summarizedChars + skippedChars + pendingChars,
      summarizedChars,
      skippedChars,
      pendingChars,
      skippedWindows: skips.length,
      skippedByReason,
      ...(droppedFields.has(id) ? { droppedFields: { ...droppedFields.get(id)! } } : {}),
      coveredToMs,
      openChars: pending.totalChars,
      phaseCount: phases.length,
      lastCheckAt: draft?.last_attempt_at ?? draft?.updated_at ?? null,
      nextCheckAt: draft?.last_attempt_at && draft.last_error
        ? draft.last_attempt_at + liveFailureWait(draft)
        : draft?.last_draft_at ? draft.last_draft_at + policy.draftMaxIntervalMs : null,
      lastAction,
      lastReason: draft?.last_error ?? null,
      consecutiveFailures: draft?.consecutive_failures ?? 0,
      lastError: draft?.last_error ?? null,
      checking: liveJobs.has(id) || finalizeJobs.has(id),
      summaryPending: summaryPending.has(id),
      draftWindowNoop: payload?.windowNoop === true,
      draftUpdatedAt: payload && !payload.skip ? draft?.updated_at ?? null : null,
      nextDraftAt: draft?.last_draft_at ? draft.last_draft_at + policy.draftMaxIntervalMs : null,
      draftInFlight: liveJobs.has(id),
      ...(correctionStats ? { correction: correctionStats(id) } : {}),
    };
  }

  type SkipRetryResult = { status: 'saved'; phase: MinutesPhase } | { status: 'skipped'; skip: MinutesSkip };

  /**
   * 恢复一条被跳过的窗口：用账本里的原文重跑一次定稿流。
   * 成功则生成阶段并删除该跳过记录；模型仍判无课堂信息则回写原因并返回 skipped（记录保留）。
   * 只追加阶段，不回退游标、不改写已有阶段；不影响当前草稿。
   */
  async function retrySkip(id: string, sequence: number): Promise<SkipRetryResult> {
    meeting(id);
    requireGeneration();
    if (closed) throw new MinutesError(503, 'MINUTES_UNAVAILABLE', '纪要服务暂时不可用。');
    const saved = row(id);
    if (!saved?.provider_id) throw new MinutesError(409, 'MINUTES_DISABLED', '请先开启本场会议纪要。');
    provider();
    const found = skipRows(id).find(item => item.sequence === sequence);
    if (!found) throw new MinutesError(404, 'MINUTES_SKIP_NOT_FOUND', '找不到这条跳过记录。');
    const segments = skipSegments(found);
    if (!segments.length) throw new MinutesError(422, 'MINUTES_SKIP_EMPTY', '这条跳过记录没有可恢复的字幕原文。');
    if (liveJobs.has(id) || finalizeJobs.has(id)) {
      throw new MinutesError(409, 'MINUTES_BUSY', '纪要正在整理本场内容，请稍后再试。');
    }
    if (phasesOf(id).length >= policy.maxPhasesPerMeeting) {
      throw new MinutesError(409, 'MINUTES_PHASE_LIMIT', '本场纪要段数已达上限。');
    }
    const synthetic = {
      all: segments, window: segments, totalChars: found.chars, windowChars: found.chars,
      fromMs: found.start_ms, toMs: found.end_ms, spanMs: Math.max(0, found.end_ms - found.start_ms),
    };
    const job: Job = { controller: new AbortController() };
    liveJobs.set(id, job);
    try {
      const result = await streamLiveDraft(id, synthetic, 'finalize', job.controller.signal, { persistDraft: false });
      const payload = result.payload;
      const hasContent = !!payload && !payload.skip && !payload.noop && !payload.windowNoop
        && !!(payload.title || payload.conclusion || payload.points.length);
      if (!hasContent) {
        const reason = normalizeSkipReason(payload?.noopReason ?? found.reason);
        const note = payload?.noopNote?.trim() || '模型复核后仍判为无课堂信息';
        insertSkipStmt.run(id, found.sequence, found.start_ms, found.end_ms, found.chars, found.caption_count,
          reason, note.slice(0, 120), found.payload_json, now());
        const updated = skipRows(id).find(item => item.sequence === sequence)!;
        log?.('minutes.skip.retried_skipped', { meetingId: id, sequence, reason });
        return { status: 'skipped', skip: skipPublic(updated) };
      }
      const existing = phasesOf(id);
      const nextSequence = Math.max(0, ...existing.map(item => item.sequence)) + 1;
      const phase = liveDraftToPhase(payload, nextSequence, found.start_ms, found.end_ms);
      if (!phase) throw new MinutesError(422, 'MINUTES_SKIP_NO_CONTENT', '模型未能整理出有效内容。');
      if (!savePhase(id, phase)) throw new MinutesError(409, 'MINUTES_PHASE_LIMIT', '本段未能保存。');
      pruneSkipsOverlapping(id, phase.startMs, phase.endMs);
      writePhaseVersion(id);
      emitPhase(id, phase);
      scheduleLiveHead(id);
      log?.('minutes.skip.retried_saved', { meetingId: id, sequence, phase: phase.sequence });
      return { status: 'saved', phase };
    } finally {
      if (liveJobs.get(id) === job) liveJobs.delete(id);
    }
  }

  // 重启恢复：running/paused 的场次恢复实时草稿调度（游标在，不重复已落库阶段）；ended 未收完置错等 retry。
  for (const saved of resumable) {
    const id = saved.meeting_id;
    let phase: MeetingPhase | undefined;
    try { phase = readMeeting(id)?.phase; } catch { phase = undefined; }
    if (phase === 'running' || phase === 'paused') {
      evaluateLive(id);
      scheduleLiveHead(id);
    } else if (phase === 'ended') {
      updateStatus.run('error', interruptedMessage, id);
    }
  }

  return {
    generationAvailable: !!stream,
    status,
    /** 实时推送主题变化签名，避免每轮轮询解析完整纪要。 */
    signature,
    /** 课后收口正在逐行流式落库（内存态，比 status 更早、更准）。 */
    summaryPending: (id: string) => summaryPending.has(id),
    /** 实时纪要请求真正在途（驱动画布「正在整理」轻提示，不阻塞已有草稿）。 */
    phasePending,
    diagnostics,
    /** 被跳过窗口列表（含原因、字数、原文摘要），用于核对与恢复。 */
    listSkips,
    /** 恢复一条跳过记录（重跑定稿流）。 */
    retrySkip,
    readVersion: (id: string) => attachPhases(id, visibleVersion(row(id))),
    /** 阶段纪要独立于版本：讲台「课堂纪要」按阶段脉络展示。 */
    readPhases: (id: string) => phasesOf(id),
    /** 实时草稿（尚未定稿的这一段）；无内容时返回 undefined。 */
    readDraft: (id: string) => draftPublic(id),
    /** 模型生成中的字段增量（草稿 / 眉题），只读内存态，用于逐字上屏。 */
    liveStream: (id: string) => liveStreamOf(id),
    archiveAvailability(id: string) {
      const saved = row(id);
      const visible = visibleVersion(saved);
      if (visible) return visible.kind === 'final' ? 'final' : 'draft';
      if (saved?.status === 'error') return 'failed';
      if (stream && saved?.provider_id && (saved.status === 'waiting' || saved?.status === 'updating' || saved?.status === 'finalizing')) return 'in-progress';
      return 'none';
    },
    configure(id: string, providerId: string | null): MeetingMinutes {
      const { phase } = meeting(id);
      requireGeneration();
      provider();
      if (phase === 'ended') throw new MinutesError(409, 'MINUTES_PHASE', '已结束的会议不能修改纪要设置。');
      const saved = row(id);
      // 纪要不再依赖用户选择模型；providerId 仅为兼容前端旧调用，统一视为"启用"。
      const enabled = providerId !== null;
      if ((saved?.provider_id ?? null) === (enabled ? minutesProvider.id : null)) return status(id);
      cancelMeeting(id);
      if (!enabled) {
        deletePhasesStmt.run(id);
        deletePhaseStateStmt.run(id);
        deleteDraftStmt.run(id);
        deleteSkipsStmt.run(id);
      }
      updateConfig.run(id, enabled ? minutesProvider.id : null, enabled ? 'waiting' : 'idle');
      if (enabled && (phase === 'running' || phase === 'paused')) evaluateLive(id);
      return status(id);
    },
    retry(id: string): MeetingMinutes {
      const { phase } = meeting(id);
      requireGeneration();
      const saved = row(id);
      if (!saved?.provider_id) throw new MinutesError(409, 'MINUTES_DISABLED', '请先开启本场会议纪要。');
      if (phase === 'running' || phase === 'paused') {
        // 手动重试：清空失败退避与草稿基线，立即评估一次（已有草稿保留）。
        if (saved.status === 'error') updateStatus.run(version(saved)?.text ? 'ready' : 'waiting', null, id);
        const current = ensureDraftRow(id);
        if (current.last_error) {
          saveDraftRow(id, { ...current, last_error: null, consecutive_failures: 0, last_attempt_at: null });
        }
        evaluateLive(id);
        return status(id);
      }
      if (phase !== 'ended') return status(id);
      if (finalizeJobs.has(id)) return status(id);
      const current = attachPhases(id, visibleVersion(saved));
      // 课中已渐进生成眉题时 closed=false；只有收口完成（或旧数据无该标记）才视为无需重试。
      if (current && summaryHasHead(current.summary) && current.summary?.closed !== false) return status(id);
      // 无导语（或收口失败/超时）：只补尾段（若有）+ 导语，不重复已落库阶段。
      markFinalRequested.run(id);
      startFinalize(id);
      return status(id);
    },
    captionFinalized(id: string) {
      if (!stream || !readCredential?.()) return;
      const phase = readMeeting(id)?.phase;
      if (phase !== 'running' && phase !== 'paused') return;
      const saved = row(id);
      // 开字幕即自动生成纪要：首次定稿字幕到达时自动启用，无需用户在设置页选模型或手动开启。
      if (!saved?.provider_id) {
        updateConfig.run(id, minutesProvider.id, 'waiting');
      } else if (saved.status === 'error') {
        updateStatus.run(version(saved)?.text ? 'ready' : 'waiting', null, id);
      }
      const current = ensureDraftRow(id);
      saveDraftRow(id, {
        ...current, last_caption_at: now(), coverage_to_ms: ensurePhaseState(id).covered_to_ms,
      });
      evaluateLive(id);
    },
    captionPartial(id: string) {
      if (!stream || !readCredential?.() || !readPartial) return;
      const phase = readMeeting(id)?.phase;
      if (phase !== 'running' && phase !== 'paused') return;
      if (!readPartial(id)?.text?.trim()) return;
      const saved = row(id);
      // 开字幕即启用纪要能力；逐字稿由画布零成本实时上屏，不在这里调 LLM。
      if (!saved?.provider_id) updateConfig.run(id, minutesProvider.id, 'waiting');
      else if (saved.status === 'error') updateStatus.run('waiting', null, id);
    },
    /** 会议阶段切换：暂停边界立即把当前段定稿；继续后恢复实时节奏；结束后停掉课中任务。 */
    phaseChanged(id: string, phase: MeetingPhase) {
      if (phase === 'paused') {
        evaluateLive(id);
      } else if (phase === 'running') {
        evaluateLive(id);
        scheduleLiveHead(id);
      } else {
        cancelLive(id);
        cancelLiveHead(id);
        noopStreak.delete(id);
        lastNoopRecoverAt.delete(id);
      }
    },
    finishMeeting(id: string) {
      if (!stream || closed || readMeeting(id)?.phase !== 'ended') return;
      if (finalizeJobs.has(id)) return;
      const saved = row(id);
      if (!saved?.provider_id || saved.final_requested) return;
      cancelLive(id);
      cancelLiveHead(id);
      markFinalRequested.run(id);
      // 0ms：先把阶段版「本堂总结」骨架提交，界面立刻可读，不等模型。
      commitSkeleton(id);
      startFinalize(id);
    },
    cancelMeeting,
    /** 档案被真正删除时清算：中止任务并丢弃阶段、游标与草稿，避免新会议复用旧数据。 */
    forgetMeeting(id: string) {
      cancelMeeting(id);
      deletePhasesStmt.run(id);
      deletePhaseStateStmt.run(id);
      deleteDraftStmt.run(id);
      deleteSkipsStmt.run(id);
      droppedFields.delete(id);
    },
    async shutdown() {
      if (closed) return;
      closed = true;
      const ids = new Set([
        ...liveJobs.keys(), ...liveTimers.keys(), ...liveHeadJobs.keys(), ...liveHeadTimers.keys(), ...finalizeJobs.keys(),
      ]);
      for (const id of ids) cancelMeeting(id);
      await Promise.allSettled([...liveTasks, ...liveHeadTasks, ...finalizeTasks]);
      recover?.run(interruptedMessage);
    },
  };
}
