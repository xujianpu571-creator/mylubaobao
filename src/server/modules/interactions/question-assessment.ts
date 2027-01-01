/**
 * 高频问题智能评估（语义层）：异步、批量、非阻塞、可降级。
 * 只补「合格性」维度：规则层（question-display）仍先过滤脏话/寒暄/表情并判定提问意图；
 * 大模型只对规则判为提问的分组代表输出 intent + value + topic + reason，
 * 供大屏高频条准入降权与同人数排序使用。不改原文、不删记录、不阻塞提交与展示。
 * 无 Key 跳过；调用失败 / 超时 / 输出不合法写 failed，展示退回规则行为，绝不伪造评分。
 */
import { aiCapabilities } from '../../../contracts/ai-capabilities.ts';
import { qianwenBaseUrl, qianwenCredentialRef, type ProviderConfiguration } from '../../../contracts/model-configuration.ts';
import { streamQianwenChat, type ModelChatMessage } from '../agent/local-chat-model.ts';

export const assessmentPromptVersion = 'question-assessment-v1';
const assessmentIntents = ['question', 'reflection', 'chatter', 'noise'] as const;
export type AssessmentIntent = typeof assessmentIntents[number];

export interface QuestionAssessment {
  intent: AssessmentIntent;
  value: number;
  topic: string;
  reason: string;
}

export interface PendingAssessmentQuestion {
  meetingId: string;
  questionId: string;
  sequence: number;
  text: string;
  topic: string;
  /** 上次评估失败后的唯一一次重试（再失败写入 `:r1` 版本标记，不再入队）。 */
  retry?: boolean;
}

export interface AssessmentStore {
  unassessedQuestionGroups(since: number, limit: number): PendingAssessmentQuestion[];
  saveQuestionAssessment(input: {
    meetingId: string; questionId: string; status: 'done' | 'failed';
    assessment?: QuestionAssessment; model: string; promptVersion: string;
  }): void;
}

export interface AssessmentDeps {
  store: AssessmentStore;
  stream?: typeof streamQianwenChat;
  readCredential?: () => string | undefined;
  now?: () => number;
  log?: (event: string, detail: Record<string, unknown>) => void;
  /** 轮询间隔、每批条数与超时，均可注入便于测试。 */
  intervalMs?: number;
  batchSize?: number;
  /** 可选的最长回溯窗口（仅测试 / 特殊部署用）；缺省不按创建时间过期，跟随当前上课 / 课间会议生命周期。 */
  windowMs?: number;
  timeoutMs?: number;
}

function assessmentProvider(): ProviderConfiguration {
  return {
    id: 'question-assessment', revision: 1, credentialStatus: 'available', name: '高频问题评估',
    protocol: 'openai-compatible', baseUrl: qianwenBaseUrl, modelId: aiCapabilities.bot.model,
    credentialRef: qianwenCredentialRef, capabilities: ['chat'],
  };
}

const assessmentSystemPrompt = [
  '你是课堂互动的分拣员：只判断学生发言的意图与它作为课堂问题的价值，不改写原文、不回答问题。',
  '严格输出一个 JSON 数组，不要任何解释、代码围栏或 Markdown。每项字段：',
  '- id：输入的 id（数字）',
  '- intent：question（真实提问，希望得到解答）/ reflection（感受、陈述、称赞、心得）/ chatter（寒暄、附和、在线测试、纯语气）/ noise（乱码、无法理解或与课堂无关）',
  '- value：0–100 整数，仅 intent=question 时高于 20；评价与课堂主题的相关性、是否具体可回答、是否有讨论价值：空泛或显而易见重复 20–45，具体有讨论价值 60–90',
  '- topic：2–8 字主题标签',
  '- reason：不超过 20 字的理由',
].join('\n');

export function buildAssessmentMessages(topic: string, items: PendingAssessmentQuestion[]): ModelChatMessage[] {
  const payload = items.map(item => ({ id: item.sequence, text: item.text }));
  return [
    { role: 'system', content: assessmentSystemPrompt },
    { role: 'user', content: `课堂主题：${topic.trim() || '未填写'}\n待评估发言：\n${JSON.stringify(payload)}` },
  ];
}

const truncateChars = (value: string, max: number) => {
  const chars = Array.from(value.trim());
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('');
};

export interface ParsedAssessment { sequence: number; assessment: QuestionAssessment }

/** 解析模型回复：宽容提取 JSON 数组；不合法条目整条丢弃（调用方按缺失记 failed），绝不补造评分。 */
export function parseAssessmentReply(raw: string): ParsedAssessment[] {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const source = (fenced?.[1] ?? raw).trim();
  const start = source.indexOf('[');
  const end = source.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(source.slice(start, end + 1)); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<number>();
  const result: ParsedAssessment[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const sequence = typeof record.id === 'number' ? record.id : Number(record.id);
    if (!Number.isSafeInteger(sequence) || sequence < 1 || seen.has(sequence)) continue;
    const intent = typeof record.intent === 'string' ? record.intent.trim().toLowerCase() : '';
    if (!(assessmentIntents as readonly string[]).includes(intent)) continue;
    const value = typeof record.value === 'number' ? record.value : Number(record.value);
    if (!Number.isFinite(value)) continue;
    const topic = typeof record.topic === 'string' ? truncateChars(record.topic, 12) : '';
    const reason = typeof record.reason === 'string' ? truncateChars(record.reason, 60) : '';
    seen.add(sequence);
    result.push({
      sequence,
      assessment: { intent: intent as AssessmentIntent, value: Math.min(100, Math.max(0, Math.round(value))), topic, reason },
    });
  }
  return result;
}

export function createQuestionAssessor(deps: AssessmentDeps) {
  const store = deps.store;
  const stream = deps.stream ?? streamQianwenChat;
  const readCredential = deps.readCredential ?? (() => undefined);
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const intervalMs = deps.intervalMs ?? 10_000;
  const batchSize = deps.batchSize ?? 20;
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const model = aiCapabilities.bot.model;
  const lifecycle = new AbortController();
  let closed = false;
  let running = false;

  async function assessBatch(meetingId: string, items: PendingAssessmentQuestion[], credential: string) {
    const failedVersion = (item: PendingAssessmentQuestion) =>
      item.retry ? `${assessmentPromptVersion}:r1` : assessmentPromptVersion;
    const failAll = () => {
      for (const item of items) {
        store.saveQuestionAssessment({ meetingId, questionId: item.questionId, status: 'failed', model, promptVersion: failedVersion(item) });
      }
    };
    let raw = '';
    try {
      const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(timeoutMs)]);
      const messages = buildAssessmentMessages(items[0]?.topic ?? '', items);
      for await (const chunk of stream(assessmentProvider(), messages, signal, { credential })) raw += chunk;
    } catch (error) {
      log('question_assessment_failed', { meetingId, count: items.length, reason: error instanceof Error ? error.name : 'unknown' });
      if (!closed) failAll();
      return;
    }
    const bySequence = new Map(parseAssessmentReply(raw).map(item => [item.sequence, item.assessment]));
    for (const item of items) {
      const assessment = bySequence.get(item.sequence);
      store.saveQuestionAssessment({
        meetingId, questionId: item.questionId, status: assessment ? 'done' : 'failed',
        ...(assessment ? { assessment } : {}), model,
        promptVersion: assessment ? assessmentPromptVersion : failedVersion(item),
      });
    }
  }

  /** 取一批未评估的提问分组代表并按会议分批请求模型；单次只跑一批，避免重叠。 */
  async function tick(): Promise<void> {
    if (closed || running) return;
    const credential = readCredential();
    if (!credential) return;
    // 不再按「创建后 2 小时」过期：超长会议全程有效；只评估仍在进行（上课 / 课间）的会议，结束即停。
    const since = deps.windowMs === undefined ? 0 : now() - deps.windowMs;
    const pending = store.unassessedQuestionGroups(since, batchSize);
    if (!pending.length) return;
    running = true;
    try {
      const byMeeting = new Map<string, PendingAssessmentQuestion[]>();
      for (const item of pending) byMeeting.set(item.meetingId, [...(byMeeting.get(item.meetingId) ?? []), item]);
      for (const [meetingId, items] of byMeeting) {
        if (closed) break;
        await assessBatch(meetingId, items, credential);
      }
    } catch (error) {
      log('question_assessment_failed', { reason: error instanceof Error ? error.name : 'unknown' });
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();

  return {
    tick,
    shutdown() {
      closed = true;
      lifecycle.abort();
      clearInterval(timer);
    },
  };
}
