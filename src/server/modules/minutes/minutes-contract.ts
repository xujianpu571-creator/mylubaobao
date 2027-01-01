import { minutesRefClock } from '../../../contracts/meeting-minutes.ts';
import type { MinutesPhase, MinutesPhasePoint } from '../../../contracts/meeting-minutes.ts';
import { numbersGrounded } from './minutes-live.ts';

/**
 * 阶段决策旧契约（版本化，纯函数）。
 * @deprecated 生产路径已改为 `minutes.live.v3` 实时草稿流（草稿 → topicShift/硬上限定稿为阶段），
 * 本文件的 phaseDecisionPrompt / buildPhaseDecisionMessages / validatePhaseDecision 不再被服务调用，
 * 仅保留作历史契约参考；新代码勿引用。
 */
export const MINUTES_PHASE_CONTRACT = 'minutes.phase.v2';
export const MINUTES_FINAL_CONTRACT = 'minutes.final.v2';

export type MinutesOutputLimits = {
  /** 安全上限，不是生成目标。 */
  title: number;
  conclusion: number;
  points: number;
  pointChars: number;
  quoteChars: number;
  jsonChars: number;
};

export type MinutesPolicy = {
  /** 首次检查：最早增量字数或最晚时间，先到先查。 */
  firstCheck: { afterMs: number; afterChars: number };
  /** 模型 nextCheck 的允许包络：服务端只做夹取，不让检查间隔失控。 */
  checkClamp: { afterMs: { min: number; max: number }; afterChars: { min: number; max: number } };
  nextCheckDefault: { afterMs: number; afterChars: number };
  /** 上下文与费用安全信封：未覆盖窗口到线强制检查。 */
  openHardChars: number;
  maxOpenMs: number;
  /** 安全阀：只在极端长会触顶；2027-01-01 由 48 提到 240，且触顶后不再冻结，改为把新内容并入最后一段继续整理。 */
  maxPhasesPerMeeting: number;
  requestTimeoutMs: number;
  summaryTimeoutMs: number;
  summaryFastRetryMs: number;
  /** 课中课堂纪要眉题（标题/导语/核心要点）：最早在几个阶段后开始生成。 */
  liveSummaryMinPhases: number;
  /** 课中眉题刷新最短间隔：新阶段到达时若距上次尝试不足该间隔则延后合并刷新。 */
  liveSummaryMinIntervalMs: number;
  /** 课中眉题单次模型请求超时。 */
  liveSummaryTimeoutMs: number;
  backoffMs: number[];
  minEmitIntervalMs: number;
  /** 连续 hold 达到此次数且未覆盖字数足够时，升级为「必须成段」，避免实时纪要永远空白。 */
  holdEscalateCount: number;
  holdEscalateChars: number;
  summaryClosingChars: number;
  closingCandidatesLimit: number;
  responseCharacters: number;
  outputLimits: MinutesOutputLimits;
  /** 实时草稿：开讲后达到该字数且新定稿静置 draftDebounceMs 即生成第一版（不等到「完整教学单元」）。 */
  firstDraftChars: number;
  /** 实时草稿：新定稿后防抖等待，避免逐句抖动请求。 */
  draftDebounceMs: number;
  /** 实时草稿：距上次更新新增定稿达到该字数触发更新。 */
  draftTriggerChars: number;
  /** 实时草稿：距上次更新达到该时间且新增字数达到 draftTriggerIntervalChars 触发更新。 */
  draftTriggerIntervalMs: number;
  draftTriggerIntervalChars: number;
  /** 实时草稿：最长多久必须刷新一次（有新内容时）。 */
  draftMaxIntervalMs: number;
  /** 实时草稿：两次请求最短间隔（防抖）。 */
  draftMinIntervalMs: number;
  /** 实时草稿：单次请求超时。 */
  draftTimeoutMs: number;
  /** @deprecated 旧机械切段阈值；仅作为 phaseHardChars 的兼容别名，新代码用 phaseHardChars。 */
  finalizeChars: number;
  /** @deprecated 旧机械切段阈值；仅作为 phaseHardSpanMs 的兼容别名。 */
  finalizeSpanMs: number;
  /** 主题驱动切段：模型给出 topicShift 才切；同一主题累计到该字数强制定稿（安全上限）。 */
  phaseHardChars: number;
  /** 主题驱动切段：同一主题累计到该跨度强制定稿（安全上限）。 */
  phaseHardSpanMs: number;
  /** 模型给出 topicShift 时，窗口至少达到该字数才切段，避免开场碎片成段。 */
  topicShiftMinChars: number;
  /** 草稿定稿：定稿流停顿达到该时间且本段有足够内容时转为正式阶段。 */
  silenceFinalizeMs: number;
  /** 静音定稿最小内容门槛：字数或跨度不足时只更新草稿、继续累计，避免每停顿就切碎。 */
  minFinalizeChars: number;
  minFinalizeSpanMs: number;
  /** 小窗口不允许模型 skip 丢弃：字数或跨度不足时视作继续累计。 */
  skipMinChars: number;
  skipMinSpanMs: number;
  /** 定稿补写：定稿前若草稿过期，等待最终版的最长时间。 */
  finalizeTimeoutMs: number;
  /** 草稿/定稿失败退避。 */
  draftBackoffMs: number[];
  /** 连续多少次 noop 后放弃沿用上一版，改为独立重总结一次窗口。 */
  noopRecoverStreak: number;
  /** 采音仍在出帧但连续未识别到新定稿字幕多久后提示检查麦克风。 */
  captionSilenceMs: number;
};

export const defaultMinutesPolicy: MinutesPolicy = {
  firstCheck: { afterMs: 60_000, afterChars: 220 },
  checkClamp: { afterMs: { min: 20_000, max: 180_000 }, afterChars: { min: 80, max: 600 } },
  nextCheckDefault: { afterMs: 120_000, afterChars: 400 },
  openHardChars: 1_400,
  maxOpenMs: 360_000,
  maxPhasesPerMeeting: 240,
  requestTimeoutMs: 20_000,
  summaryTimeoutMs: 15_000,
  summaryFastRetryMs: 3_000,
  liveSummaryMinPhases: 1,
  /** 新阶段定稿即刷新眉题：不设固定冷却，靠 phaseCount 去重避免空转。 */
  liveSummaryMinIntervalMs: 0,
  liveSummaryTimeoutMs: 12_000,
  backoffMs: [15_000, 30_000, 60_000],
  minEmitIntervalMs: 15_000,
  holdEscalateCount: 2,
  holdEscalateChars: 260,
  summaryClosingChars: 600,
  closingCandidatesLimit: 12,
  responseCharacters: 16_000,
  outputLimits: { title: 24, conclusion: 120, points: 5, pointChars: 60, quoteChars: 60, jsonChars: 4_000 },
  firstDraftChars: 1,
  draftDebounceMs: 600,
  draftTriggerChars: 20,
  draftTriggerIntervalMs: 6_000,
  draftTriggerIntervalChars: 1,
  draftMaxIntervalMs: 8_000,
  /** 两次请求最短间隔（防抖；有新增定稿即评估，生成完成后等下一段定稿）。 */
  draftMinIntervalMs: 600,
  draftTimeoutMs: 15_000,
  // 旧字段仅作兼容别名；实际切段由主题切换（topicShift）与下面的硬上限决定。
  finalizeChars: 1_200,
  finalizeSpanMs: 240_000,
  phaseHardChars: 1_200,
  phaseHardSpanMs: 240_000,
  topicShiftMinChars: 60,
  silenceFinalizeMs: 45_000,
  minFinalizeChars: 200,
  minFinalizeSpanMs: 60_000,
  skipMinChars: 120,
  skipMinSpanMs: 20_000,
  finalizeTimeoutMs: 15_000,
  draftBackoffMs: [8_000, 15_000, 30_000],
  noopRecoverStreak: 3,
  captionSilenceMs: 60_000,
};

export type MinutesPolicyOverrides =
  Omit<Partial<MinutesPolicy>, 'firstCheck' | 'checkClamp' | 'nextCheckDefault' | 'outputLimits'> & {
    firstCheck?: Partial<MinutesPolicy['firstCheck']>;
    checkClamp?: Partial<MinutesPolicy['checkClamp']>;
    nextCheckDefault?: Partial<MinutesPolicy['nextCheckDefault']>;
    outputLimits?: Partial<MinutesPolicy['outputLimits']>;
  };

export function resolveMinutesPolicy(overrides?: MinutesPolicyOverrides): MinutesPolicy {
  const base = defaultMinutesPolicy;
  if (!overrides) {
    return {
      ...base,
      firstCheck: { ...base.firstCheck },
      checkClamp: { afterMs: { ...base.checkClamp.afterMs }, afterChars: { ...base.checkClamp.afterChars } },
      nextCheckDefault: { ...base.nextCheckDefault },
      outputLimits: { ...base.outputLimits },
      backoffMs: [...base.backoffMs],
    };
  }
  const { firstCheck, checkClamp, nextCheckDefault, outputLimits, ...rest } = overrides;
  // 旧测试/调用传 finalizeChars/finalizeSpanMs：映射为新硬上限，避免静默失效。
  const phaseHardChars = overrides.phaseHardChars ?? overrides.finalizeChars ?? base.phaseHardChars;
  const phaseHardSpanMs = overrides.phaseHardSpanMs ?? overrides.finalizeSpanMs ?? base.phaseHardSpanMs;
  return {
    ...base, ...rest, phaseHardChars, phaseHardSpanMs,
    finalizeChars: phaseHardChars, finalizeSpanMs: phaseHardSpanMs,
    draftBackoffMs: overrides.draftBackoffMs ? [...overrides.draftBackoffMs] : [...base.draftBackoffMs],
    firstCheck: { ...base.firstCheck, ...firstCheck },
    checkClamp: {
      afterMs: { ...base.checkClamp.afterMs, ...checkClamp?.afterMs },
      afterChars: { ...base.checkClamp.afterChars, ...checkClamp?.afterChars },
    },
    nextCheckDefault: { ...base.nextCheckDefault, ...nextCheckDefault },
    outputLimits: { ...base.outputLimits, ...outputLimits },
    backoffMs: overrides.backoffMs ? [...overrides.backoffMs] : [...base.backoffMs],
  };
}

/** 契约输入：给模型的「当前未覆盖字幕窗口」，不是一个已经切好的段落。 */
export type PhaseDecisionInput = {
  contract: typeof MINUTES_PHASE_CONTRACT;
  meeting: { phase: 'running' | 'paused' | 'ended'; elapsedMs: number; recentCharsPerMinute: number };
  openWindow: {
    fromMs: number;
    toMs: number;
    chars: number;
    captions: Array<{ i: number; at: string; text: string }>;
  };
  recentPhases: Array<{ title: string; conclusion: string; endMs: number }>;
  directive: string;
};

/**
 * 课中阶段决策系统提示：判断 + 总结一体（旧契约，未接入生产）。
 * @deprecated 由 `minutes.live.v3` 取代；仅保留作历史契约参考，新代码勿引用。
 */
export const phaseDecisionPrompt = [
  '你是课堂纪要助手。你能看到一堂课尚未被整理的一段连续定稿字幕 openWindow，需要先判断它的开头是否已经构成一个可独立回顾的教学单元：完整就 emit，不完整就 hold；hold 是正常输出，不是失败。',
  '',
  '【什么是一个阶段】',
  '- 一个概念/定义说完、一个例题讲完、一组对比结束、一个方法步骤列完，才算一个教学单元。',
  '- 半截定义、过渡语（「我们来看下一页」「先休息一下」）、纯课堂管理不单独成段。',
  '- 同一主题还在继续讲、且目前只讲了半句或一个零散片段，就 hold 等讲完；如果已经把一层意思讲清楚（一个知识点、一组例子、一个明确话题），即使老师后面还会继续，也可以先整理为这一阶段的纪要，后续阶段接着记。',
  '- 不要为凑一段而写；但也不要因为「后面可能还会补充」而把已经讲清的内容一直压着不成段。',
  '',
  '【输出】只返回一个 JSON 对象，不要代码块、不要解释文字：',
  '- 继续观察：{"action":"hold","nextCheck":{"afterMs":45000,"afterChars":260},"reason":"为什么还不成段（一句话）"}',
  '- 整理成段：{"action":"emit","coverage":{"toIndex":13},"title":"…","conclusion":"…","points":[{"text":"…","evidence":[3]}],"quote":{"text":"…","evidence":[5]},"nextCheck":{"afterMs":90000,"afterChars":500},"reason":"为什么到这里算完整"}',
  '',
  '【emit 契约】',
  '- coverage.toIndex 是 openWindow.captions 的 0 基下标，必须从 0 开始连续覆盖到 toIndex；不能跳过、不能挑中间，toIndex 之后的字幕留在窗口里给下一段。只覆盖你判断已经讲完整的前缀。',
  '- title：点名主题，不写「第一部分」「阶段一」，不用问句；长度按信息量自然决定。',
  '- conclusion：把这一段的核心判断/方法抽象成一句可复习的话（反对「讲了……介绍了……」的流水句），必须能被所覆盖的字幕支撑。',
  '- points：关键步骤、例子或易错点；每条给出 evidence（所依据的字幕下标数组，只能引用 0..toIndex），文字要能在这些字幕里找到依据。',
  '- quote：可选，逐字来自某条字幕（不改写、不拼接、不跨句改写）；给出 evidence 下标。',
  '- reason：一句话说明为什么在这里收束；nextCheck：下一次检查节奏（afterMs 20~180 秒，afterChars 80~600 字，在此期间有足够新内容再查）。',
  '',
  '【铁律】',
  '- 只依据 openWindow.captions；数字、人名、书名必须能在对应字幕里逐字找到；不要补充没讲到的知识。',
  '- 不重复 recentPhases 的标题和结论，不把上一阶段换个说法再写一遍。',
  '- 若 directive 明确要求「必须成段」，必须返回 emit（整理当前窗口里已经讲出的内容），不得 hold。',
  '- 全部中文，不用 Markdown、列表符号或 emoji；不输出 JSON 之外的内容。',
].join('\n');

/** @deprecated 旧阶段决策契约的输入构造，生产未调用。 */
export function buildPhaseDecisionMessages(input: PhaseDecisionInput): Array<{ role: 'system' | 'user'; content: string }> {
  return [
    { role: 'system', content: phaseDecisionPrompt },
    { role: 'user', content: JSON.stringify(input) },
  ];
}

/** 只接受 0 基连续窗口的“前 N 条”截断：安全上限内尽量多给，至少 1 条。 */
export function pickOpenWindow<T extends { text: string }>(segments: T[], maxChars: number): T[] {
  const picked: T[] = [];
  let chars = 0;
  for (const segment of segments) {
    const length = segment.text.trim().length;
    if (picked.length && chars + length > maxChars) break;
    picked.push(segment);
    chars += length;
  }
  return picked;
}

/** 模型 nextCheck 夹取到策略包络；缺省/非法用默认节奏。 */
export function clampNextCheck(
  raw: unknown,
  policy: Pick<MinutesPolicy, 'checkClamp' | 'nextCheckDefault'>,
): { afterMs: number; afterChars: number } {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const rawMs = typeof record.afterMs === 'number' && Number.isFinite(record.afterMs)
    ? record.afterMs : policy.nextCheckDefault.afterMs;
  const rawChars = typeof record.afterChars === 'number' && Number.isFinite(record.afterChars)
    ? record.afterChars : policy.nextCheckDefault.afterChars;
  return {
    afterMs: Math.min(policy.checkClamp.afterMs.max, Math.max(policy.checkClamp.afterMs.min, Math.round(rawMs))),
    afterChars: Math.min(policy.checkClamp.afterChars.max, Math.max(policy.checkClamp.afterChars.min, Math.round(rawChars))),
  };
}

export type DecisionJsonResult = { ok: true; value: unknown } | { ok: false; reason: string };

/** 取响应里的第一个完整 JSON 对象（容忍前后解释文字/代码块围栏）。 */
export function extractDecisionJson(raw: string): DecisionJsonResult {
  const start = raw.indexOf('{');
  if (start < 0) return { ok: false, reason: '响应中没有 JSON 对象。' };
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return { ok: true, value: JSON.parse(raw.slice(start, index + 1)) };
        } catch {
          return { ok: false, reason: 'JSON 无法解析。' };
        }
      }
    }
  }
  return { ok: false, reason: 'JSON 对象不完整。' };
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ') : '';
}

function clipChars(value: string, max: number): { text: string; clipped: boolean } {
  const chars = Array.from(value);
  return chars.length <= max ? { text: value, clipped: false } : { text: chars.slice(0, max).join(''), clipped: true };
}

function compact(value: string): string {
  return value.replace(/[\s，。！？、；：,.!?;:"“”'‘’（）()《》「」]/gu, '');
}

/** 书名号、引号里的专名，以及「×老师/同学」这类称名，必须能在所引字幕里找到。 */
function properTermsGrounded(text: string, source: string): boolean {
  const terms: string[] = [];
  for (const match of text.matchAll(/《([^》]{1,24})》/gu)) terms.push(match[1]!);
  for (const match of text.matchAll(/[「“"]([^」”"]{1,16})[」”"]/gu)) terms.push(match[1]!);
  for (const match of text.matchAll(/[\u4e00-\u9fa5]{2,4}(?=老师|同学|先生|女士)/gu)) terms.push(match[0]!);
  return terms.every(term => !term.trim() || source.includes(term.trim()));
}

function groundedIn(text: string, source: string): boolean {
  return numbersGrounded(text, source) && properTermsGrounded(text, source);
}

function similarText(left: string, right: string): boolean {
  const a = compact(left);
  const b = compact(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const shortest = Math.min(a.length, b.length);
  if (shortest < 4) return false;
  return a.includes(b) || b.includes(a);
}

export type DecisionCaption = { startMs: number; endMs: number; text: string };

export type PhaseDecisionContext = {
  /** openWindow 的字幕（与输入 captions 一一对应）。 */
  captions: ReadonlyArray<DecisionCaption>;
  /** 最近 2 个阶段（用于去重）。 */
  recentPhases: ReadonlyArray<{ title: string; conclusion: string }>;
  sequence: number;
  /** 新阶段的开始时间（已有阶段时为游标，否则为首条字幕开始时间）。 */
  startMs: number;
};

export type PhaseDecisionNextCheck = { afterMs: number; afterChars: number };

export type PhaseDecisionInvalidCode = 'INVALID_JSON' | 'STRUCTURE' | 'COVERAGE' | 'DUPLICATE';

export type PhaseDecisionResult =
  | {
    action: 'emit'; phase: MinutesPhase; toIndex: number; truncated: string[]; reason: string;
    nextCheck: PhaseDecisionNextCheck;
  }
  | { action: 'hold'; reason: string; nextCheck: PhaseDecisionNextCheck }
  | { action: 'invalid'; code: PhaseDecisionInvalidCode; reason: string; nextCheck: PhaseDecisionNextCheck };

function isIndex(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}

function evidenceIndices(value: unknown, max: number): number[] {
  const raw = Array.isArray(value) ? value : typeof value === 'number' ? [value] : [];
  const indices: number[] = [];
  for (const entry of raw) {
    if (!isIndex(entry, max) || indices.includes(entry)) continue;
    indices.push(entry);
  }
  return indices;
}

/**
 * 校验模型决策（旧契约，未接入生产）。
 * @deprecated 由 `consumeLiveDraftLine` / `validateBotPost` 等现行校验取代，新代码勿引用。
 * 校验模型决策，只接受契约内合法输出：
 * - emit 必须给出合法的 coverage.toIndex、title、conclusion；
 * - 覆盖必须从 0 连续到 toIndex，不越界、不回退；
 * - 每条 point / quote 独立校验依据，不合格的条目单独丢弃，不连坐整段；
 * - 与最近 2 段重复（规范化后相同或互相包含）拒绝本次 emit；
 * - 超长字段截断到安全上限并记录 truncated。
 */
export function validatePhaseDecision(
  value: unknown,
  context: PhaseDecisionContext,
  policy: Pick<MinutesPolicy, 'nextCheckDefault' | 'checkClamp' | 'outputLimits'> = defaultMinutesPolicy,
): PhaseDecisionResult {
  const limits = policy.outputLimits;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      action: 'invalid', code: 'STRUCTURE', reason: '模型输出不是 JSON 对象。',
      nextCheck: clampNextCheck(undefined, policy),
    };
  }
  const record = value as Record<string, unknown>;
  const nextCheck = clampNextCheck(record.nextCheck, policy);
  const reason = clipChars(cleanText(record.reason), 200).text;
  const action = record.action;
  if (action === 'hold') {
    return { action: 'hold', reason: reason || '模型选择继续观察。', nextCheck };
  }
  if (action !== 'emit') {
    return {
      action: 'invalid', code: 'STRUCTURE', reason: 'action 必须是 emit 或 hold。',
      nextCheck,
    };
  }
  const captions = context.captions;
  if (!captions.length) {
    return { action: 'invalid', code: 'COVERAGE', reason: '没有可覆盖的字幕。', nextCheck };
  }
  const coverage = record.coverage && typeof record.coverage === 'object' && !Array.isArray(record.coverage)
    ? record.coverage as Record<string, unknown> : undefined;
  if (!coverage || typeof coverage.toIndex !== 'number' || !Number.isInteger(coverage.toIndex)) {
    return {
      action: 'invalid', code: 'STRUCTURE', reason: 'emit 缺少合法的 coverage.toIndex。',
      nextCheck,
    };
  }
  const toIndex = coverage.toIndex;
  if (toIndex < 0 || toIndex >= captions.length) {
    return {
      action: 'invalid', code: 'COVERAGE', reason: `coverage.toIndex=${toIndex} 超出窗口范围 0..${captions.length - 1}。`,
      nextCheck,
    };
  }
  const rawTitle = cleanText(record.title).replace(/^[「『“"'《]+|[」』”"'》]+$/gu, '').replace(/[。；;，,、]+$/u, '');
  const rawConclusion = cleanText(record.conclusion);
  if (!rawTitle || !rawConclusion) {
    return {
      action: 'invalid', code: 'STRUCTURE', reason: 'emit 必须同时给出 title 与 conclusion。',
      nextCheck,
    };
  }
  const sourceCovered = captions.slice(0, toIndex + 1).map(caption => caption.text.trim()).join('\n');
  if (!groundedIn(rawTitle, sourceCovered) || !groundedIn(rawConclusion, sourceCovered)) {
    return {
      action: 'invalid', code: 'STRUCTURE', reason: '标题或结论出现所覆盖字幕里没有的数字/专名。',
      nextCheck,
    };
  }
  const recent = context.recentPhases.slice(-2);
  const duplicate = recent.some(phase =>
    similarText(rawTitle, phase.title) || similarText(rawTitle, phase.conclusion)
    || similarText(rawConclusion, phase.title) || similarText(rawConclusion, phase.conclusion));
  if (duplicate) {
    return {
      action: 'invalid', code: 'DUPLICATE', reason: '与最近阶段重复（标题/结论相同或互相包含）。',
      nextCheck,
    };
  }
  const truncated: string[] = [];
  const titleClip = clipChars(rawTitle, limits.title);
  if (titleClip.clipped) truncated.push('title');
  const conclusionClip = clipChars(rawConclusion, limits.conclusion);
  if (conclusionClip.clipped) truncated.push('conclusion');

  const rawPoints = Array.isArray(record.points) ? record.points : [];
  const points: MinutesPhasePoint[] = [];
  for (const entry of rawPoints) {
    if (points.length >= limits.points) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const text = cleanText(item.text);
    if (!text) continue;
    const indices = evidenceIndices(item.evidence, toIndex);
    if (!indices.length) continue;
    const source = indices.map(index => captions[index]!.text.trim()).join('\n');
    if (!groundedIn(text, source)) continue;
    const clipped = clipChars(text, limits.pointChars);
    const pointText = clipped.text;
    if (clipped.clipped && !truncated.includes('point')) truncated.push('point');
    if (!pointText || points.some(point => point.text === pointText)) continue;
    const atMs = captions[indices[0]!]!.startMs;
    const at = atMs >= context.startMs ? minutesRefClock(atMs) : minutesRefClock(context.startMs);
    points.push({ at, text: pointText });
  }

  let quote: string | undefined;
  let quoteAt: string | undefined;
  const rawQuote = record.quote;
  if (rawQuote !== undefined && rawQuote !== null) {
    const quoteRecord = typeof rawQuote === 'string'
      ? { text: rawQuote } as Record<string, unknown>
      : rawQuote && typeof rawQuote === 'object' && !Array.isArray(rawQuote) ? rawQuote as Record<string, unknown> : undefined;
    const quoteText = cleanText(quoteRecord?.text);
    if (quoteRecord && quoteText) {
      const indices = evidenceIndices(quoteRecord.evidence, toIndex);
      const pool = indices.length
        ? indices.map(index => captions[index]!.text.trim())
        : captions.slice(0, toIndex + 1).map(caption => caption.text.trim());
      const rawJoined = pool.join('');
      const newlineJoined = pool.join('\n');
      const exact = pool.some(segment => segment.includes(quoteText))
        || rawJoined.includes(quoteText) || newlineJoined.includes(quoteText);
      if (exact) {
        const found = captions.findIndex((caption, index) =>
          index <= toIndex && (caption.text.trim().includes(quoteText)
            || rawJoined.includes(quoteText) && indices.includes(index)));
        const sourceIndex = found >= 0 ? found : Math.max(0, indices[0] ?? 0);
        const clipped = clipChars(quoteText, limits.quoteChars);
        if (clipped.clipped && !truncated.includes('quote')) truncated.push('quote');
        quote = clipped.text;
        quoteAt = minutesRefClock(captions[sourceIndex]!.startMs);
      }
    }
  }

  const endCaption = captions[toIndex]!;
  const phase: MinutesPhase = {
    sequence: context.sequence,
    startMs: context.startMs,
    endMs: endCaption.endMs,
    title: titleClip.text,
    conclusion: conclusionClip.text,
    points,
    ...(quote && quoteAt ? { quote, quoteAt } : {}),
  };
  return {
    action: 'emit', phase, toIndex, truncated, reason, nextCheck,
  };
}
