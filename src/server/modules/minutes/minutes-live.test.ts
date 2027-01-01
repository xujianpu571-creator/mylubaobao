import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { CaptionSegment } from '../../../contracts/captions.ts';
import type { MeetingPhase } from '../../../contracts/meeting.ts';
import type { MinutesPhase } from '../../../contracts/meeting-minutes.ts';
import { qianwenBaseUrl, qianwenCredentialRef, type ProviderConfiguration } from '../../../contracts/model-configuration.ts';
import type { ModelChatMessage } from '../agent/local-chat-model.ts';
import {
  consumeLiveDraftLine, liveDraftPrompt, liveDraftToPhase, numbersGrounded, wholeTranscriptPrompt,
  type LiveDraftInput, type LiveDraftPayload,
} from './minutes-live.ts';
import { createMinutesService, type MinutesTimings } from './minutes-service.ts';

type LiveCall = { input: LiveDraftInput; signal: AbortSignal; messages: ModelChatMessage[] };
type HeadCall = { input: { phases: Array<{ title: string }> }; signal: AbortSignal };
type WholeCall = {
  input: { captions: Array<{ text: string }>; period: { fromMs: number; toMs: number }; recentPhases: unknown[] };
  signal: AbortSignal;
};

const fastLive: MinutesTimings = {
  firstDraftChars: 5,
  draftDebounceMs: 0,
  draftTriggerChars: 12,
  draftTriggerIntervalMs: 60,
  draftTriggerIntervalChars: 4,
  draftMaxIntervalMs: 120,
  draftMinIntervalMs: 10,
  draftTimeoutMs: 250,
  finalizeChars: 80,
  finalizeSpanMs: 10_000,
  silenceFinalizeMs: 5_000,
  // 测试里窗口很短，把「静音定稿最小内容量」与「小窗口 skip 门槛」同步缩小；
  // 需要验证门槛本身的用例会显式覆盖成更大的值。
  minFinalizeChars: 5,
  minFinalizeSpanMs: 1_000,
  skipMinChars: 5,
  skipMinSpanMs: 1_000,
  finalizeTimeoutMs: 250,
  draftBackoffMs: [40, 80],
  summaryTimeoutMs: 300,
  summaryFastRetryMs: 200,
  responseCharacters: 8_000,
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor<T>(get: () => T | undefined | false, timeout = 3_000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const item = get();
    if (item !== undefined && item !== false) return item;
    await delay(5);
  }
  throw new Error('Minutes live did not reach expected state');
}

function setup(t: TestContext, options: {
  timings?: Partial<MinutesTimings>;
  draftLines?: () => Array<string | { pause?: Promise<void>; partial?: string }>;
  headLines?: (call: HeadCall) => Array<string>;
  wholeLines?: (call: WholeCall) => Array<string>;
  failDraft?: () => boolean;
  failFinalize?: () => boolean;
  failWhole?: () => boolean;
} = {}) {
  const db = new DatabaseSync(':memory:');
  const id = randomUUID();
  const meeting = { id, phase: 'running' as MeetingPhase };
  db.exec('CREATE TABLE meetings(id TEXT PRIMARY KEY)');
  db.prepare('INSERT INTO meetings VALUES (?)').run(id);
  const provider: ProviderConfiguration = {
    id: randomUUID(), name: '千问纪要模型', modelId: 'qwen-fixture', baseUrl: qianwenBaseUrl,
    protocol: 'openai-compatible', credentialRef: qianwenCredentialRef, credentialStatus: 'available', capabilities: ['chat'], revision: 1,
  };
  const segments: CaptionSegment[] = [];
  const liveCalls: LiveCall[] = [];
  const headCalls: HeadCall[] = [];
  const wholeCalls: WholeCall[] = [];
  const phasesSeen: MinutesPhase[] = [];
  const logs: Array<{ event: string; detail: Record<string, unknown> }> = [];
  let failDraft = options.failDraft;
  const failWhole = options.failWhole;
  const failFinalize = options.failFinalize;
  const waitAbort = (signal: AbortSignal) => new Promise<void>(resolve => {
    if (signal.aborted) { resolve(); return; }
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
  const defaultDraftLines = (call: LiveCall) => {
    const first = call.input.window.captions[0]?.text ?? '';
    return [
      JSON.stringify({ title: '样衣检查与反馈安排' }),
      JSON.stringify({ conclusion: '周四检查样衣针脚，周五提交尺码反馈。' }),
      JSON.stringify({ point: '检查领口袖口针脚' }),
      JSON.stringify({ quote: { text: first.slice(0, Math.min(6, first.length)) } }),
      JSON.stringify({ done: true }),
    ];
  };
  const modelStream = async function* (_provider: ProviderConfiguration, messages: ModelChatMessage[], signal: AbortSignal,
    streamOptions?: { requireComplete?: boolean }) {
    assert.equal(streamOptions?.requireComplete, true);
    const system = String(messages[0]?.content ?? '');
    const content = JSON.parse(String(messages[1]?.content ?? '{}'));
    if (system.includes('实时纪要助手')) {
      const call: LiveCall = { input: content as LiveDraftInput, signal, messages };
      liveCalls.push(call);
      if (failDraft?.() || (call.input.finalize && failFinalize?.())) throw new Error('模型暂时不可用');
      const steps = options.draftLines ? options.draftLines() : defaultDraftLines(call);
      for (const step of steps) {
        if (signal.aborted) return;
        if (typeof step === 'string') { yield step + '\n'; continue; }
        if (step.partial !== undefined) { yield step.partial; continue; }
        await Promise.race([step.pause, waitAbort(signal)]);
        if (signal.aborted) return;
      }
      return;
    }
    if (system.includes('全部定稿字幕')) {
      const whole: WholeCall = { input: content as WholeCall['input'], signal };
      wholeCalls.push(whole);
      if (failWhole?.()) throw new Error('整场模型不可用');
      const wholeLines = (options.wholeLines ?? (() => [
        JSON.stringify({ title: '样衣检查与反馈安排' }),
        JSON.stringify({ conclusion: '周四检查针脚，周五提交尺码数量。' }),
        JSON.stringify({ point: '检查领口袖口针脚' }),
        JSON.stringify({ done: true }),
      ]))(whole);
      for (const line of wholeLines) {
        if (signal.aborted) return;
        yield line + '\n';
      }
      return;
    }
    assert.match(system, /主编/);
    const call: HeadCall = { input: content as HeadCall['input'], signal };
    headCalls.push(call);
    const lines = (options.headLines ?? (() => [
      JSON.stringify({ title: '样衣检查与反馈安排' }),
      JSON.stringify({ standfirst: '周四检查针脚，周五提交尺码数量。' }),
      JSON.stringify({ done: true }),
    ]))(call);
    for (const line of lines) {
      if (signal.aborted) return;
      yield line + '\n';
    }
  };
  const dependencies = {
    readMeeting: (candidate: string) => candidate === id ? meeting : null,
    readCaptions: (_id: string, after: number, limit: number) => ({
      segments: segments.filter(segment => segment.startMs >= after).slice(0, limit), incomplete: false,
    }),
    readPartial: () => null,
    stream: modelStream, summaryStream: modelStream,
    readCredential: () => 'sk-synthetic-minutes-live-fixture',
    onPhase: (_meetingId: string, phase: MinutesPhase) => { phasesSeen.push(phase); },
    log: (event: string, detail: Record<string, unknown>) => { logs.push({ event, detail }); },
    timings: { ...fastLive, ...options.timings },
  };
  const minutes = createMinutesService(db, dependencies);
  t.after(async () => { await minutes.shutdown(); db.close(); });
  let cursor = 0;
  return {
    minutes, id, provider, meeting, db, liveCalls, headCalls, wholeCalls, phasesSeen, logs,
    enable() { return minutes.configure(id, provider.id); },
    caption(text: string, startMs?: number, endMs?: number) {
      const start = startMs ?? cursor;
      const item: CaptionSegment = { id: randomUUID(), startMs: start, endMs: endMs ?? start + 100, text };
      cursor = item.endMs;
      segments.push(item);
      minutes.captionFinalized(id);
      return item;
    },
    setFailDraft(next: (() => boolean) | undefined) { failDraft = next; },
  };
}

const sampleText = '周四检查样衣时请重点看领口和袖口的针脚是否平整，走线是否顺直，纽扣和拉链是否牢固。周五提交反馈时请把尺码数量写清楚。';

test('生成中的字段增量随 liveStream 暴露并逐字增长，请求结束后清除', async t => {
  const gate = deferred<void>();
  const f = setup(t, {
    timings: { draftMinIntervalMs: 0 },
    draftLines: () => [
      { partial: '{"title":"样' },
      { pause: gate.promise },
      { partial: '衣检查' },
      { partial: '"}\n' },
      { partial: JSON.stringify({ conclusion: '周四检查样衣针脚，周五提交尺码反馈。' }) + '\n' },
      { partial: JSON.stringify({ done: true }) + '\n' },
    ],
  });
  f.enable();
  f.caption('今天讲样衣检查', 0, 1_000);
  await waitFor(() => f.minutes.liveStream(f.id)?.draft?.title === '样');
  assert.equal(f.minutes.liveStream(f.id)?.draft?.active?.field, 'title');
  assert.equal(f.minutes.liveStream(f.id)?.draft?.scope, 'draft');
  gate.resolve();
  await waitFor(() => !f.minutes.liveStream(f.id) && !!f.minutes.readDraft(f.id)?.title);
  assert.equal(f.minutes.readDraft(f.id)?.title, '样衣检查');
  assert.equal(f.minutes.readDraft(f.id)?.conclusion, '周四检查样衣针脚，周五提交尺码反馈。');
});

// ===== 纯函数 =====

test('consumeLiveDraftLine：逐行累积标题/结论/要点/原话，编号与小节去重，原话必须逐字命中', () => {
  const captions = [
    { startMs: 0, endMs: 1000, text: '周四检查样衣时请重点看领口和袖口的针脚是否平整。' },
    { startMs: 1000, endMs: 2000, text: '周五提交反馈时请把尺码数量写清楚。' },
  ];
  const payload: LiveDraftPayload = { title: '', conclusion: '', points: [] };
  assert.equal(consumeLiveDraftLine(payload, { title: '样衣检查与反馈安排' }, captions), true);
  assert.equal(payload.title, '样衣检查与反馈安排');
  assert.equal(consumeLiveDraftLine(payload, { conclusion: '周四检查针脚，周五提交尺码数量。' }, captions), true);
  assert.equal(consumeLiveDraftLine(payload, { point: '检查领口袖口针脚' }, captions), true);
  assert.equal(consumeLiveDraftLine(payload, { point: '检查领口袖口针脚' }, captions), false, '重复要点被丢弃');
  assert.equal(consumeLiveDraftLine(payload, { point: '检查99处针脚' }, captions), false, '字幕里没有的数字被拒绝');
  assert.equal(consumeLiveDraftLine(payload, { quote: { text: '周五提交反馈时请把尺码数量写清楚' } }, captions), true);
  assert.deepEqual(payload.quote, { text: '周五提交反馈时请把尺码数量写清楚', at: '00:01' });
  assert.equal(consumeLiveDraftLine(payload, { quote: { text: '编造的原话' } }, captions), false);
  assert.equal(payload.points.length, 1);
});

test('consumeLiveDraftLine：无新信息时接受 noop（兼容整场 skip），有内容行后清除标记；旧总结数字可作依据', () => {
  const captions = [
    { startMs: 0, endMs: 1000, text: '同学们好，请坐好，把书翻到第十二页。' },
  ];
  const payload: LiveDraftPayload = { title: '', conclusion: '', points: [] };
  assert.equal(consumeLiveDraftLine(payload, { noop: true }, captions), true);
  assert.equal(payload.noop, true);
  assert.equal(payload.title, '');
  assert.equal(payload.points.length, 0);
  assert.equal(consumeLiveDraftLine(payload, { title: '翻到第十二页' }, captions), true);
  assert.equal(payload.noop, undefined, '写入内容行后不再是 noop 态');
  const legacy: LiveDraftPayload = { title: '', conclusion: '', points: [] };
  assert.equal(consumeLiveDraftLine(legacy, { skip: true }, captions), true);
  assert.equal(legacy.skip, true);
  // 上一版总结里的数字可以作为依据（累计总结不因数字来自旧窗口而被丢弃）。
  const merged: LiveDraftPayload = { title: '尺寸调整', conclusion: '一共 12 处需要修改。', points: [] };
  assert.equal(consumeLiveDraftLine(merged, { point: '保留 12 处修改' }, captions, '一共 12 处需要修改'), true);
});

test('liveDraftToPhase：只接受模型整理出的内容；无有效内容返回 null，不再用裸字幕伪造「课堂记录」', () => {
  assert.equal(liveDraftToPhase(null, 2, 120_000, 121_000), null);
  assert.equal(liveDraftToPhase({ title: '', conclusion: '', points: [] }, 2, 120_000, 121_000), null);
  assert.equal(liveDraftToPhase({ title: '', conclusion: '', points: [], skip: true }, 2, 120_000, 121_000), null);
  const phase = liveDraftToPhase({ title: '', conclusion: '', points: ['检查领口袖口针脚'] }, 2, 120_000, 121_500)!;
  assert.ok(phase);
  assert.equal(phase.sequence, 2);
  assert.equal(phase.title, '本段要点', '缺标题时用中性小标题');
  assert.equal(phase.conclusion, '检查领口袖口针脚', '缺结论时取首条要点');
  assert.deepEqual(phase.points, [{ text: '检查领口袖口针脚', at: '02:00' }]);
  assert.equal(phase.startMs, 120_000);
  assert.equal(phase.endMs, 121_500);
  const quoted = liveDraftToPhase({
    title: '样衣检查', conclusion: '周四检查针脚', points: [],
    quote: { text: '周四检查样衣针脚', at: '02:00' },
  }, 3, 0, 1_000)!;
  assert.equal(quoted.title, '样衣检查');
  assert.equal(quoted.quote, '周四检查样衣针脚');
  assert.equal(quoted.quoteAt, '02:00');
  assert.equal(quoted.endMs, 1_000);
});

test('实时草稿提示词：合并上一版总结、记录口语化实务讨论，noop 只在确无新信息时使用', () => {
  assert.match(liveDraftPrompt, /班级安排\/通知\/作业/);
  assert.match(liveDraftPrompt, /学生提出且尚未解决的问题/);
  assert.match(liveDraftPrompt, /实务做法、版型\/工艺\/操作细节/);
  assert.match(liveDraftPrompt, /不要因为内容「不是教材知识」或表达口语化、碎片化就 noop/);
  assert.match(liveDraftPrompt, /不区分「讲课」和「闲聊」/);
  assert.match(liveDraftPrompt, /学生互动、提问、玩笑、生活话题、离题讨论都按纪要逻辑提炼/);
  assert.match(liveDraftPrompt, /纯寒暄、点名、纪律要求、设备操作、口头禅与重复喊话没有信息量/);
  assert.match(liveDraftPrompt, /只有新增字幕确实没有带来任何新信息/);
  assert.match(liveDraftPrompt, /内容红线：遇到辱骂、脏话/);
  assert.ok(!liveDraftPrompt.includes('私人闲聊不是课堂内容'), '不再按闲聊拦截');
  assert.match(liveDraftPrompt, /合并新增信息/);
  assert.match(liveDraftPrompt, /\{"noop":true,"reason":"chitchat","note":"一句原因"\}/);
  assert.match(liveDraftPrompt, /reason 只能是 chitchat \/ duplicate \/ admin \/ noise \/ low_value 之一/);
  assert.ok(!/\{"skip":true\}/.test(liveDraftPrompt), '实时总结不再使用 skip 丢弃整段');
  assert.match(liveDraftPrompt, /三分之一与 1\/3、百分之六十与 60% 视为等价/);
  assert.match(liveDraftPrompt, /禁止「课堂开始」「课堂记录」「课程导入」这类空标题/);
  assert.match(wholeTranscriptPrompt, /全部定稿字幕/);
  assert.match(wholeTranscriptPrompt, /不分讲课与闲聊/);
  assert.match(wholeTranscriptPrompt, /内容红线/);
  assert.match(wholeTranscriptPrompt, /禁止「课堂记录」「课程开始」这类空标题/);
});

test('纪要输出敏感词拦截：命中的标题/结论/要点/原话都不落总结', () => {
  const payload: LiveDraftPayload = { title: '', conclusion: '', points: [] };
  const captions = [{ startMs: 0, endMs: 1_000, text: '这是傻逼的说法，还是正常讨论针脚。' }];
  consumeLiveDraftLine(payload, { title: '傻逼的说法' }, captions);
  consumeLiveDraftLine(payload, { conclusion: '这是傻逼的说法' }, captions);
  consumeLiveDraftLine(payload, { point: '傻逼的说法' }, captions);
  consumeLiveDraftLine(payload, { quote: { text: '这是傻逼的说法' } }, captions);
  assert.deepEqual(payload, { title: '', conclusion: '', points: [] });
  consumeLiveDraftLine(payload, { title: '针脚讨论', conclusion: '正常讨论针脚问题', point: '检查针脚' }, captions);
  assert.equal(payload.title, '针脚讨论');
  assert.equal(payload.points.length, 1);
});

test('numbersGrounded：中文数字、阿拉伯数字、分数与百分比写法等价后才放行', () => {
  assert.equal(numbersGrounded('三分之一的学生做完', '大约三分之一的学生已经完成'), true);
  assert.equal(numbersGrounded('1/3 的学生做完', '大约三分之一的学生已经完成'), true);
  assert.equal(numbersGrounded('三分之一的学生做完', '一半的学生已经完成'), false);
  assert.equal(numbersGrounded('60% 的同学举手', '百分之六十的同学举手'), true);
  assert.equal(numbersGrounded('百分之六十的同学举手', '60% 的同学举手'), true);
  assert.equal(numbersGrounded('十二个步骤', '一共十二个步骤'), true);
  assert.equal(numbersGrounded('一共 12 个步骤', '一共十二个步骤'), true);
  assert.equal(numbersGrounded('完成 3 个例子', '讲两个例子'), false);
  assert.equal(numbersGrounded('完成 99 处检查', '检查了几处针脚'), false);
  assert.equal(numbersGrounded('有些同学还没交', '有些同学还没交作业'), true, '单字中文数字不作硬性依据');
  assert.equal(numbersGrounded('检查领口针脚', '检查领口针脚'), true);
});

// ===== 服务状态机 =====

test('开讲后达到最小字数即生成第一版草稿；草稿在途时 pending 才为真，完成后 pending 清除', async t => {
  const gate = deferred();
  const f = setup(t, {
    draftLines: () => [
      { pause: gate.promise },
      JSON.stringify({ title: '样衣检查与反馈安排' }),
      JSON.stringify({ conclusion: '周四检查针脚，周五提交尺码数量。' }),
      JSON.stringify({ point: '检查领口袖口针脚' }),
      JSON.stringify({ done: true }),
    ],
  });
  f.enable();
  const first = f.caption(sampleText.slice(0, 24), 0, 1000);
  await waitFor(() => f.liveCalls.length === 1);
  await waitFor(() => f.minutes.phasePending(f.id) === true);
  assert.equal(f.minutes.readDraft(f.id), undefined, '模型尚未吐有效行时不伪造草稿');
  gate.resolve();
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '样衣检查与反馈安排');
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  const draft = f.minutes.readDraft(f.id)!;
  assert.equal(draft.conclusion, '周四检查针脚，周五提交尺码数量。');
  assert.deepEqual(draft.points, ['检查领口袖口针脚']);
  assert.ok(draft.updatedAt >= first.endMs);
  assert.equal(f.phasesSeen.length, 0, '草稿阶段不写正式阶段');
  assert.equal(f.minutes.readPhases(f.id).length, 0);
  const diag = f.minutes.diagnostics(f.id);
  assert.equal(diag.contractVersion, 'minutes.live.v3');
  assert.equal(diag.lastAction, 'draft');
  assert.ok(diag.draftUpdatedAt);
  assert.equal(diag.draftInFlight, false);
  assert.ok(f.liveCalls.every(call => call.input.contract === 'minutes.live.v3'));
});

test('新定稿累积到阈值后草稿原地刷新（版本递增、不新增阶段、不出现模型 hold 决策）', async t => {
  const f = setup(t, { timings: { draftTriggerChars: 20, draftMinIntervalMs: 0, draftMaxIntervalMs: 10_000 } });
  f.enable();
  f.caption(sampleText.slice(0, 30), 0, 1000);
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '样衣检查与反馈安排');
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  const version = f.minutes.readDraft(f.id)!.updatedAt;
  f.caption(sampleText.slice(30, 70), 1000, 2000);
  await waitFor(() => f.liveCalls.length === 2);
  await waitFor(() => (f.minutes.readDraft(f.id)?.updatedAt ?? 0) >= version);
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  assert.equal(f.minutes.readPhases(f.id).length, 0);
  assert.ok(f.logs.some(entry => entry.event === 'minutes.draft.updated'));
  assert.ok(!f.liveCalls.some(call => (call.input as unknown as { openWindow?: unknown }).openWindow));
});

test('确定性定稿：字数达到阈值自动成为正式阶段、推进游标，归档后保留上一版实时总结不闪空', async t => {
  const f = setup(t, { timings: { finalizeChars: 50, silenceFinalizeMs: 10_000 } });
  f.enable();
  f.caption(sampleText, 0, 4000);
  await waitFor(() => f.minutes.readPhases(f.id).length === 1);
  const phase = f.minutes.readPhases(f.id)[0]!;
  assert.equal(phase.title, '样衣检查与反馈安排');
  assert.equal(phase.startMs, 0);
  assert.equal(phase.endMs, 4000);
  assert.equal(phase.points.length, 1);
  assert.equal(f.phasesSeen.length, 1);
  assert.equal(f.minutes.readDraft(f.id)?.title, '样衣检查与反馈安排', '归档瞬间保留上一版实时总结，讲台不闪空');
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  const diag = f.minutes.diagnostics(f.id);
  assert.equal(diag.openChars, 0);
  assert.equal(diag.phaseCount, 1);
  assert.ok(f.logs.some(entry => entry.event === 'minutes.phase.finalized'));
});

test('确定性定稿：模型判定整段只有课堂管理（skip）时不生成空阶段，游标照常推进', async t => {
  const f = setup(t, {
    timings: { finalizeChars: 50, silenceFinalizeMs: 10_000 },
    draftLines: () => [JSON.stringify({ noop: true }), JSON.stringify({ done: true })],
  });
  f.enable();
  f.caption(sampleText, 0, 4000);
  await waitFor(() => f.logs.some(entry => entry.event === 'minutes.phase.skipped'));
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  assert.equal(f.liveCalls.length, 1);
  assert.equal(f.liveCalls[0]!.input.finalize, true);
  assert.equal(f.minutes.readPhases(f.id).length, 0, '不写「课堂开始」这类空阶段');
  assert.equal(f.minutes.readDraft(f.id), undefined, '跳过的段不显示草稿');
  assert.equal(f.minutes.diagnostics(f.id).openChars, 0, '游标已推进，待整理字数归零');
});

test('确定性定稿：定稿流停顿超过阈值也会收段，不因模型不表态而永远停着', async t => {
  const f = setup(t, { timings: { finalizeChars: 10_000, finalizeSpanMs: 10_000, silenceFinalizeMs: 120 } });
  f.enable();
  f.caption(sampleText.slice(0, 30), 0, 1000);
  await waitFor(() => f.minutes.readPhases(f.id).length === 1);
  assert.equal(f.minutes.readPhases(f.id)[0]!.title, '样衣检查与反馈安排');
});

test('暂停边界立即把当前段定稿；课间不继续更新草稿', async t => {
  const f = setup(t, { timings: { finalizeChars: 10_000, silenceFinalizeMs: 10_000 } });
  f.enable();
  f.caption(sampleText.slice(0, 40), 0, 1000);
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '样衣检查与反馈安排');
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  const callsBefore = f.liveCalls.length;
  f.meeting.phase = 'paused';
  f.minutes.phaseChanged(f.id, 'paused');
  await waitFor(() => f.minutes.readPhases(f.id).length === 1);
  assert.equal(f.minutes.readDraft(f.id), undefined);
  const afterPause = f.liveCalls.length;
  await delay(80);
  assert.ok(f.liveCalls.length <= afterPause, '课间不继续刷新草稿');
  assert.ok(f.liveCalls.length >= callsBefore);
});

test('失败保留上一版草稿并记录退避诊断，重试后恢复更新', async t => {
  const f = setup(t, { timings: { draftTriggerChars: 20, draftMinIntervalMs: 0, draftBackoffMs: [3_000] } });
  f.enable();
  f.caption(sampleText.slice(0, 30), 0, 1000);
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '样衣检查与反馈安排');
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  f.setFailDraft(() => true);
  f.caption(sampleText.slice(30, 70), 1000, 2000);
  await waitFor(() => f.minutes.diagnostics(f.id).lastAction === 'error');
  assert.equal(f.minutes.readDraft(f.id)?.title, '样衣检查与反馈安排', '失败不清空已有草稿');
  const failed = f.minutes.diagnostics(f.id);
  assert.match(failed.lastError ?? '', /模型暂时不可用/);
  assert.equal(failed.consecutiveFailures, 1);
  assert.ok((failed.nextCheckAt ?? 0) > Date.now(), '失败进入退避');
  f.setFailDraft(undefined);
  f.minutes.retry(f.id);
  await waitFor(() => f.liveCalls.length >= 3);
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  assert.equal(f.minutes.diagnostics(f.id).lastError, null);
  assert.equal(f.minutes.diagnostics(f.id).consecutiveFailures, 0);
});

test('结束收口：先确定性定稿残余段，再走导语逐行流式落库', async t => {
  const f = setup(t, { timings: { finalizeChars: 10_000, silenceFinalizeMs: 10_000 } });
  f.enable();
  f.caption(sampleText.slice(0, 40), 0, 1000);
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '样衣检查与反馈安排');
  f.meeting.phase = 'ended';
  f.minutes.phaseChanged(f.id, 'ended');
  f.minutes.finishMeeting(f.id);
  await waitFor(() => f.minutes.readPhases(f.id).length === 1);
  await waitFor(() => f.minutes.status(f.id).status === 'final' && !!f.minutes.status(f.id).version?.summary?.title);
  const summary = f.minutes.status(f.id).version!.summary!;
  assert.equal(summary.title, '样衣检查与反馈安排');
  assert.equal(summary.phases?.length, 1);
  assert.equal(f.minutes.readDraft(f.id), undefined);
  assert.equal(f.headCalls.length, 1);
  assert.equal(f.headCalls[0]!.input.phases.length, 1);
});

test('小窗口模型 skip 视作继续累计：不推游标不丢内容，暂停也不反复请求；窗口攒够后才跳过', async t => {
  const f = setup(t, {
    timings: {
      finalizeChars: 200, finalizeSpanMs: 10_000, silenceFinalizeMs: 10_000,
      skipMinChars: 100, skipMinSpanMs: 20_000,
      firstDraftChars: 1_000, // 先不触发草稿，让暂停边界直接进入定稿判断
    },
    draftLines: () => [JSON.stringify({ noop: true }), JSON.stringify({ done: true })],
  });
  f.enable();
  f.caption('同学们好请坐好。', 0, 1000);
  assert.equal(f.liveCalls.length, 0, '未到首次草稿门槛不请求模型');
  // 暂停边界：窗口太小，模型判 skip 也不能直接丢内容。
  f.meeting.phase = 'paused';
  f.minutes.phaseChanged(f.id, 'paused');
  await waitFor(() => f.logs.some(entry => entry.event === 'minutes.phase.skip_deferred'));
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  assert.equal(f.liveCalls.length, 1);
  assert.equal(f.liveCalls[0]!.input.finalize, true);
  assert.equal(f.minutes.readDraft(f.id), undefined, '跳过态不显示草稿');
  assert.equal(f.minutes.readPhases(f.id).length, 0);
  assert.equal(f.minutes.diagnostics(f.id).openChars, 8, '小窗口 skip 不推进游标');
  assert.equal(f.logs.some(entry => entry.event === 'minutes.phase.skipped'), false);
  await delay(120);
  assert.equal(f.liveCalls.length, 1, '暂停期间已看过的窗口不反复请求');
  // 恢复上课并继续攒够窗口：此时 skip 才允许跳过并推进游标。
  f.meeting.phase = 'running';
  f.minutes.phaseChanged(f.id, 'running');
  const noise = '同学们好请坐好请翻开书。'.repeat(10);
  f.caption(noise, 1000, 25_000);
  await waitFor(() => f.logs.some(entry => entry.event === 'minutes.phase.skipped'));
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  assert.equal(f.minutes.readPhases(f.id).length, 0);
  assert.equal(f.minutes.diagnostics(f.id).openChars, 0, '大窗口 skip 正常推进游标');
  assert.equal(f.liveCalls.at(-1)!.input.finalize, true, '窗口攒够后走定稿流再跳过');
});

test('草稿判定 skip 后不重复请求同一窗口，只有新字幕到达才再次整理', async t => {
  const f = setup(t, {
    timings: {
      finalizeChars: 10_000, finalizeSpanMs: 60_000, silenceFinalizeMs: 10_000,
      skipMinChars: 100, skipMinSpanMs: 20_000,
    },
    draftLines: () => [JSON.stringify({ noop: true }), JSON.stringify({ done: true })],
  });
  f.enable();
  f.caption('同学们好请坐好。', 0, 1000);
  await waitFor(() => f.liveCalls.length === 1);
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  assert.equal(f.minutes.readDraft(f.id), undefined);
  await delay(150);
  assert.equal(f.liveCalls.length, 1, '已看过的无内容窗口不重复请求模型');
  assert.equal(f.minutes.diagnostics(f.id).openChars, 8);
  f.caption('请翻开书看例题。', 1000, 2000);
  await waitFor(() => f.liveCalls.length === 2);
  assert.equal(f.liveCalls[1]!.input.finalize, false, '有新字幕时走草稿流再看一次');
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  assert.equal(f.minutes.diagnostics(f.id).openChars, 16);
});

test('静音定稿门槛：停顿但内容量不足时只保留草稿、不切碎成段，累计够跨度后再收段', async t => {
  const f = setup(t, {
    timings: {
      finalizeChars: 10_000, finalizeSpanMs: 60_000, silenceFinalizeMs: 120,
      minFinalizeChars: 10_000, minFinalizeSpanMs: 10_000,
    },
  });
  f.enable();
  f.caption(sampleText.slice(0, 30), 0, 1000);
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '样衣检查与反馈安排');
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  await delay(250);
  assert.equal(f.minutes.readPhases(f.id).length, 0, '字数与跨度都不足时静音不定稿');
  assert.equal(f.minutes.diagnostics(f.id).openChars, 30, '内容继续留在待整理窗口');
  assert.ok(f.minutes.readDraft(f.id), '草稿仍正常显示');
  assert.equal(f.logs.some(entry => entry.event === 'minutes.phase.finalized'), false);
  // 继续讲到跨度门槛：静音定稿生效。
  f.caption(sampleText.slice(30, 58), 12_000, 13_000);
  await waitFor(() => f.minutes.readPhases(f.id).length === 1);
  assert.equal(f.minutes.readPhases(f.id)[0]!.title, '样衣检查与反馈安排');
  assert.equal(f.minutes.diagnostics(f.id).openChars, 0);
});

test('定稿模型失败不锁死：先用实时草稿刷新/兜底归档，不写「课堂记录」、不推游标丢内容', async t => {
  let attempts = 0;
  const f = setup(t, {
    timings: { finalizeChars: 50, silenceFinalizeMs: 10_000, draftBackoffMs: [60] },
    failDraft: () => { attempts += 1; return attempts === 1; },
  });
  f.enable();
  f.caption(sampleText, 0, 4000);
  await waitFor(() => f.minutes.readPhases(f.id).length === 1);
  const phase = f.minutes.readPhases(f.id)[0]!;
  assert.equal(phase.title, '样衣检查与反馈安排');
  assert.equal(f.minutes.readPhases(f.id).some(item => item.title === '课堂记录'), false, '不写伪造阶段');
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  const diag = f.minutes.diagnostics(f.id);
  assert.equal(diag.lastError, null);
  assert.equal(diag.consecutiveFailures, 0);
  assert.equal(diag.openChars, 0);
  assert.ok(f.logs.some(entry => entry.event === 'minutes.live.failed'), '首轮定稿失败如实记录');
  assert.ok(f.liveCalls.length >= 2, '定稿失败后立即用草稿刷新，草稿覆盖窗口后直接归档');
});

test('草稿与定稿同时失败的窗口保留错误并自动重试成功，不丢内容', async t => {
  let fails = 0;
  const f = setup(t, {
    timings: { finalizeChars: 50, silenceFinalizeMs: 10_000, draftBackoffMs: [40] },
    failDraft: () => { fails += 1; return fails <= 2; },
  });
  f.enable();
  f.caption(sampleText, 0, 4000);
  await waitFor(() => f.minutes.diagnostics(f.id).lastAction === 'error');
  assert.equal(f.minutes.readPhases(f.id).length, 0, '都失败时不写伪造阶段');
  assert.equal(f.minutes.readPhases(f.id).some(phase => phase.title === '课堂记录'), false);
  assert.equal(f.minutes.diagnostics(f.id).openChars, sampleText.length, '失败不推进游标、内容不丢');
  assert.equal(f.minutes.readDraft(f.id), undefined, '没有模型内容时不伪造草稿');
  await waitFor(() => f.minutes.readPhases(f.id).length === 1);
  assert.equal(f.minutes.readPhases(f.id)[0]!.title, '样衣检查与反馈安排');
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  const diag = f.minutes.diagnostics(f.id);
  assert.equal(diag.lastError, null);
  assert.equal(diag.consecutiveFailures, 0);
  assert.equal(diag.openChars, 0);
});

test('结束收口：课中零阶段时用整场定稿字幕兜底整理出阶段，再补导语', async t => {
  const f = setup(t, {
    timings: { finalizeChars: 10_000, silenceFinalizeMs: 10_000 },
    draftLines: () => [JSON.stringify({ noop: true }), JSON.stringify({ done: true })],
  });
  f.enable();
  f.caption(sampleText, 0, 4000);
  await waitFor(() => f.liveCalls.length >= 1);
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  f.meeting.phase = 'ended';
  f.minutes.phaseChanged(f.id, 'ended');
  f.minutes.finishMeeting(f.id);
  await waitFor(() => f.minutes.readPhases(f.id).length === 1);
  const phase = f.minutes.readPhases(f.id)[0]!;
  assert.equal(phase.title, '样衣检查与反馈安排');
  assert.equal(phase.points.length, 1);
  assert.equal(f.wholeCalls.length, 1);
  assert.ok(f.wholeCalls[0]!.input.captions.some(caption => caption.text.includes('周四检查样衣')));
  await waitFor(() => f.minutes.status(f.id).status === 'final' && !!f.minutes.status(f.id).version?.summary?.title);
  assert.equal(f.minutes.status(f.id).version!.summary!.phases?.length, 1);
  assert.equal(f.minutes.readDraft(f.id), undefined);
});

test('结束收口：整场兜底失败保留 error 供 retry，重试成功后正常出阶段与导语', async t => {
  let wholeFail = true;
  const f = setup(t, {
    timings: { finalizeChars: 10_000, silenceFinalizeMs: 10_000 },
    draftLines: () => [JSON.stringify({ noop: true }), JSON.stringify({ done: true })],
    failWhole: () => wholeFail,
  });
  f.enable();
  f.caption(sampleText, 0, 4000);
  await waitFor(() => f.liveCalls.length >= 1);
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  f.meeting.phase = 'ended';
  f.minutes.phaseChanged(f.id, 'ended');
  f.minutes.finishMeeting(f.id);
  await waitFor(() => f.minutes.status(f.id).status === 'error');
  assert.match(f.minutes.status(f.id).error ?? '', /整场模型不可用/);
  assert.equal(f.minutes.readPhases(f.id).length, 0, '失败不编造阶段也不静默清成 empty');
  assert.ok(f.logs.some(entry => entry.event === 'minutes.whole.failed'));
  wholeFail = false;
  f.minutes.retry(f.id);
  await waitFor(() => f.minutes.readPhases(f.id).length === 1);
  await waitFor(() => f.minutes.status(f.id).status === 'final' && !!f.minutes.status(f.id).version?.summary?.title);
  assert.equal(f.minutes.readPhases(f.id)[0]!.title, '样衣检查与反馈安排');
  assert.equal(f.minutes.status(f.id).error, null);
});

test('结束收口：整场都是纯噪声时不产生「课堂记录」类垃圾阶段，状态诚实为 empty', async t => {
  const f = setup(t, {
    timings: { finalizeChars: 10_000, silenceFinalizeMs: 10_000 },
    draftLines: () => [JSON.stringify({ noop: true }), JSON.stringify({ done: true })],
    wholeLines: () => [JSON.stringify({ skip: true }), JSON.stringify({ done: true })],
  });
  f.enable();
  f.caption('同学们好，请坐好，把书翻到第十二页。', 0, 1000);
  await waitFor(() => f.liveCalls.length >= 1);
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  f.meeting.phase = 'ended';
  f.minutes.phaseChanged(f.id, 'ended');
  f.minutes.finishMeeting(f.id);
  await waitFor(() => f.minutes.status(f.id).status === 'empty');
  assert.equal(f.wholeCalls.length, 1, '整场兜底确实问过模型');
  assert.equal(f.minutes.readPhases(f.id).length, 0, '不写垃圾阶段');
  assert.equal(f.minutes.readVersion(f.id), null);
  assert.equal(f.minutes.status(f.id).error, null);
});

test('实时总结不被 noop 清空：窗口跳过只推进后台游标，保留上一版总结；尾部 41 字仍触发更新', async t => {
  let call = 0;
  const f = setup(t, {
    timings: {
      finalizeChars: 10_000, finalizeSpanMs: 60_000, silenceFinalizeMs: 10_000,
      skipMinChars: 20, skipMinSpanMs: 1_000, firstDraftChars: 25, draftMinIntervalMs: 0,
      minFinalizeChars: 10_000, minFinalizeSpanMs: 10_000,
    },
    draftLines: () => {
      call += 1;
      if (call === 1) return [
        JSON.stringify({ title: '样衣检查与反馈安排' }),
        JSON.stringify({ conclusion: '周四检查针脚，周五提交尺码数量。' }),
        JSON.stringify({ done: true }),
      ];
      if (call === 2) return [JSON.stringify({ noop: true }), JSON.stringify({ done: true })];
      return [
        JSON.stringify({ title: '腰型与袖口做法' }),
        JSON.stringify({ conclusion: '这块只做腰型，袖口也可以做腰型。' }),
        JSON.stringify({ done: true }),
      ];
    },
  });
  f.enable();
  f.caption(sampleText.slice(0, 30), 0, 1000);
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '样衣检查与反馈安排');
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  // 第二段被模型判为没有新信息：暂停边界强制定稿后跳过，游标推进但实时总结不消失。
  f.caption('嗯，好的，那我们下次再说吧。', 1000, 2000);
  f.meeting.phase = 'paused';
  f.minutes.phaseChanged(f.id, 'paused');
  await waitFor(() => f.logs.some(entry => entry.event === 'minutes.phase.skipped'));
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  assert.equal(f.minutes.readDraft(f.id)?.title, '样衣检查与反馈安排', 'noop 不得清空已上屏的实时总结');
  assert.equal(f.minutes.diagnostics(f.id).openChars, 0, '后台游标已推进');
  // 恢复上课，仅剩 41 字的口语内容也应触发实时总结更新，不因门槛卡死。
  f.meeting.phase = 'running';
  f.minutes.phaseChanged(f.id, 'running');
  f.caption('这块只是做腰型，还是那个袖口也可以做腰型？', 2000, 3000);
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '腰型与袖口做法');
  assert.equal(f.liveCalls.length, 3);
});

test('新定稿防抖：draftDebounceMs 内不抢跑，静置后只发一次总结请求', async t => {
  const f = setup(t, { timings: { draftDebounceMs: 80 } });
  f.enable();
  f.caption(sampleText.slice(0, 30), 0, 1000);
  assert.equal(f.liveCalls.length, 0, '防抖窗口内不立即请求');
  await waitFor(() => f.liveCalls.length === 1);
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '样衣检查与反馈安排');
  assert.equal(f.liveCalls.length, 1);
});

test('稳定性：定稿模型持续超时/失败时，实时总结不被锁死，仍持续刷新并用草稿归档', async t => {
  let finalizeFails = 0;
  let version = 0;
  const f = setup(t, {
    timings: {
      finalizeChars: 30, silenceFinalizeMs: 10_000, draftDebounceMs: 0,
      draftMaxIntervalMs: 30, draftMinIntervalMs: 0, draftTriggerChars: 5,
      finalizeTimeoutMs: 60, draftBackoffMs: [40],
    },
    draftLines: () => {
      version += 1;
      return [
        JSON.stringify({ title: version === 1 ? '起步版课堂要点' : '进阶版课堂要点' }),
        JSON.stringify({ conclusion: '课堂要点持续更新。' }),
        JSON.stringify({ done: true }),
      ];
    },
    failFinalize: () => { finalizeFails += 1; return finalizeFails <= 2; },
  });
  f.enable();
  f.caption(sampleText.slice(0, 40), 0, 1_000);
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '起步版课堂要点');
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  // 窗口越过定稿门槛，定稿模型连续失败：实时总结仍须继续更新，不得卡死在定稿重试上。
  f.caption(sampleText.slice(40, 90), 1_000, 2_000);
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '进阶版课堂要点', 2_000);
  // 草稿覆盖窗口后，定稿直接复用草稿归档，内容不丢。
  await waitFor(() => f.minutes.readPhases(f.id).length >= 1, 2_000);
  const phase = f.minutes.readPhases(f.id)[0]!;
  assert.match(phase.title, /课堂要点/);
  assert.ok(finalizeFails >= 1, '确实经历定稿失败');
  assert.ok(f.logs.some(entry => entry.event === 'minutes.live.failed' || entry.event === 'minutes.live.finalize_failed' || entry.event === 'minutes.live.finalize_fallback'));
  await waitFor(() => f.minutes.phasePending(f.id) === false);
});

test('稳定性：连续 noop 后独立重读累计窗口一次，不被上一版带偏；新内容仍能替换总结', async t => {
  let call = 0;
  const f = setup(t, {
    timings: {
      finalizeChars: 10_000, finalizeSpanMs: 10_000, silenceFinalizeMs: 10_000,
      minFinalizeChars: 10_000, minFinalizeSpanMs: 10_000,
      draftDebounceMs: 0, draftMaxIntervalMs: 30, draftMinIntervalMs: 0,
      draftTriggerChars: 5, noopRecoverStreak: 3, draftBackoffMs: [20],
    },
    draftLines: () => {
      call += 1;
      if (call === 1) return [
        JSON.stringify({ title: '第一版课堂要点' }),
        JSON.stringify({ conclusion: '先讲样衣检查。' }),
        JSON.stringify({ done: true }),
      ];
      if (call <= 4) return [JSON.stringify({ noop: true }), JSON.stringify({ done: true })];
      return [
        JSON.stringify({ title: '重读后的新要点' }),
        JSON.stringify({ conclusion: '确认袖口也能做腰型。' }),
        JSON.stringify({ done: true }),
      ];
    },
  });
  f.enable();
  f.caption('我们先看样衣的针脚检查安排。', 0, 1_000);
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '第一版课堂要点');
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  for (const [index, text] of ['嗯好的。', '那我们下次再说吧。', '就这样。'].entries()) {
    f.caption(text, 1_000 + index * 500, 1_500 + index * 500);
    await waitFor(() => f.liveCalls.length >= index + 2);
    await waitFor(() => f.minutes.phasePending(f.id) === false);
  }
  // 第 3 次 noop 完成后自动触发 recover：不带上一版总结独立重读当前窗口。
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '重读后的新要点', 3_000);
  const recoverCall = f.liveCalls.at(-1)!;
  assert.equal(recoverCall.input.currentDraft, null, 'recover 模式不沿用上一版，避免被带偏');
  assert.equal(recoverCall.input.finalize, false);
});

test('稳定性：阶段归档后新草稿就绪即替换保留的上一版总结，不长期冻结旧内容', async t => {
  let call = 0;
  const f = setup(t, {
    timings: {
      finalizeChars: 30, silenceFinalizeMs: 10_000, draftDebounceMs: 0,
      draftMaxIntervalMs: 30, draftMinIntervalMs: 0, draftTriggerChars: 5, draftBackoffMs: [20],
    },
    draftLines: () => {
      call += 1;
      return [
        JSON.stringify({ title: call === 1 ? '第一段：样衣检查' : '第二段：尺码反馈' }),
        JSON.stringify({ conclusion: '按课堂进度更新。' }),
        JSON.stringify({ done: true }),
      ];
    },
  });
  f.enable();
  f.caption(sampleText.slice(0, 40), 0, 1_000);
  await waitFor(() => f.minutes.readPhases(f.id).length === 1);
  assert.equal(f.minutes.readDraft(f.id)?.title, '第一段：样衣检查', '归档瞬间仍保留上一版总结');
  f.caption(sampleText.slice(40, 90), 1_000, 2_000);
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '第二段：尺码反馈', 2_000);
  await waitFor(() => f.minutes.phasePending(f.id) === false);
});

test('跳过账本：noop 窗口留档原文/字数/原因，四元账本恒等，且可单独恢复为阶段', async t => {
  let answer: 'first' | 'content' | 'noop' = 'first';
  const chitChat = '我跟你说一件事，外卖点好了，快递放在门口了。';
  const f = setup(t, {
    timings: {
      finalizeChars: 30, finalizeSpanMs: 600_000, phaseHardSpanMs: 600_000,
      silenceFinalizeMs: 600_000, minFinalizeChars: 10_000, minFinalizeSpanMs: 600_000,
      skipMinChars: 5, skipMinSpanMs: 1_000, firstDraftChars: 5, draftMinIntervalMs: 0,
    },
    draftLines: () => answer === 'noop'
      ? [JSON.stringify({ noop: true, reason: 'chitchat', note: '外卖与快递闲聊' }), JSON.stringify({ done: true })]
      : answer === 'first'
        ? [
          JSON.stringify({ title: '样衣检查与反馈安排' }),
          JSON.stringify({ conclusion: '周四检查针脚，周五提交尺码数量。' }),
          JSON.stringify({ point: '检查领口袖口针脚' }),
          JSON.stringify({ done: true }),
        ]
        : [
          JSON.stringify({ title: '闲聊整理' }),
          JSON.stringify({ conclusion: '外卖和快递的事。' }),
          JSON.stringify({ point: '外卖点好了' }),
          JSON.stringify({ done: true }),
        ],
  });
  f.enable();
  f.caption(sampleText.slice(0, 30), 0, 1_000);
  await waitFor(() => f.minutes.readPhases(f.id).length === 1);
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  // 闲聊窗口：判 noop → 跳过并入账（不再静默丢弃）。
  answer = 'noop';
  f.caption(chitChat, 1_000, 2_000);
  f.meeting.phase = 'paused';
  f.minutes.phaseChanged(f.id, 'paused');
  await waitFor(() => f.logs.some(entry => entry.event === 'minutes.phase.skipped'));
  await waitFor(() => f.minutes.phasePending(f.id) === false);

  const diag = f.minutes.diagnostics(f.id);
  assert.equal(diag.capturedChars, diag.summarizedChars + diag.skippedChars + diag.pendingChars, '四元账本必须对平');
  assert.equal(diag.capturedChars, diag.captionChars);
  assert.equal(diag.skippedChars, chitChat.length);
  assert.equal(diag.skippedWindows, 1);
  assert.equal(diag.skippedByReason.chitchat, chitChat.length);
  const skips = f.minutes.listSkips(f.id);
  assert.equal(skips.length, 1);
  assert.equal(skips[0]!.reason, 'chitchat');
  assert.equal(skips[0]!.note, '外卖与快递闲聊');
  assert.match(skips[0]!.preview, /外卖/);

  // 恢复一次：模型仍判 noop → 保留记录并回写原因。
  answer = 'noop';
  const first = await f.minutes.retrySkip(f.id, skips[0]!.sequence);
  assert.equal(first.status, 'skipped');
  assert.equal(f.minutes.listSkips(f.id).length, 1);
  assert.equal(f.minutes.readPhases(f.id).length, 1);

  // 再次恢复：模型整理出内容 → 生成阶段并删除该跳过记录。
  answer = 'content';
  const second = await f.minutes.retrySkip(f.id, skips[0]!.sequence);
  assert.equal(second.status, 'saved');
  const phases = f.minutes.readPhases(f.id);
  assert.equal(phases.length, 2);
  assert.equal(phases[1]!.title, '闲聊整理');
  assert.equal(phases[1]!.startMs, 1_000);
  assert.equal(phases[1]!.endMs, 2_000);
  assert.equal(f.minutes.listSkips(f.id).length, 0);
  const after = f.minutes.diagnostics(f.id);
  assert.equal(after.capturedChars, after.summarizedChars + after.skippedChars + after.pendingChars);
  assert.equal(after.skippedChars, 0);
});

test('主题驱动切段：模型标出 topicShift 时只在切换点前定稿，后半段留在待整理窗口', async t => {
  let call = 0;
  const f = setup(t, {
    timings: {
      finalizeChars: 10_000, finalizeSpanMs: 600_000, phaseHardChars: 10_000, phaseHardSpanMs: 600_000,
      silenceFinalizeMs: 600_000, minFinalizeChars: 10_000, minFinalizeSpanMs: 600_000,
      topicShiftMinChars: 8, firstDraftChars: 5, draftMinIntervalMs: 0, skipMinChars: 5,
    },
    draftLines: () => {
      call += 1;
      const lines = [
        JSON.stringify({ title: '样衣针脚检查' }),
        JSON.stringify({ conclusion: '检查领口和袖口的针脚。' }),
        JSON.stringify({ point: '看走线是否顺直' }),
      ];
      // 只在窗口里已经出现两个主题（第 2 次调用、共 2 条字幕）时才标出切换点。
      if (call === 2) lines.push(JSON.stringify({ topicShift: true, at: 1 }));
      lines.push(JSON.stringify({ done: true }));
      return lines;
    },
  });
  f.enable();
  f.caption('周四检查样衣时请重点看领口和袖口的针脚。', 0, 1_000);
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '样衣针脚检查');
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  assert.equal(f.minutes.readPhases(f.id).length, 0, '仅一个主题时 topicShift 不成立（at 越界）不切段');
  f.caption('走线是否顺直，纽扣和拉链是否牢固。', 1_000, 2_000);
  await waitFor(() => f.minutes.readPhases(f.id).length === 1, 3_000);
  f.caption('周五提交反馈时请把尺码数量写清楚。', 2_000, 3_000);
  await waitFor(() => f.minutes.phasePending(f.id) === false);
  const phases = f.minutes.readPhases(f.id);
  assert.equal(phases.length, 1, '同一主题继续讲不再切段');
  assert.equal(phases[0]!.startMs, 0);
  assert.equal(phases[0]!.endMs, 1_000, '定稿只覆盖切换点之前的字幕');
  assert.equal(phases[0]!.title, '样衣针脚检查');
  const diag = f.minutes.diagnostics(f.id);
  assert.equal(diag.capturedChars, diag.summarizedChars + diag.skippedChars + diag.pendingChars);
  assert.equal(diag.summarizedChars, '周四检查样衣时请重点看领口和袖口的针脚。'.length);
  assert.equal(diag.pendingChars, '走线是否顺直，纽扣和拉链是否牢固。'.length + '周五提交反馈时请把尺码数量写清楚。'.length,
    '切换后的字幕留在待整理窗口');
});

test('阶段安全阀：达到 maxPhasesPerMeeting 后新内容并入最后一段，不再冻结实时整理', async t => {
  let call = 0;
  const f = setup(t, {
    timings: {
      maxPhasesPerMeeting: 1, finalizeChars: 30, silenceFinalizeMs: 10_000, draftDebounceMs: 0,
      draftMaxIntervalMs: 30, draftMinIntervalMs: 0, draftTriggerChars: 5, draftBackoffMs: [20],
      phaseHardChars: 30, phaseHardSpanMs: 10_000,
    },
    draftLines: () => {
      call += 1;
      return [
        JSON.stringify({ title: call === 1 ? '第一段：样衣检查' : '第二段：尺码反馈' }),
        JSON.stringify({ conclusion: call === 1 ? '检查领口袖口针脚。' : '周五提交反馈时请把尺码数量写清楚。' }),
        JSON.stringify({ done: true }),
      ];
    },
  });
  f.enable();
  f.caption(sampleText.slice(0, 40), 0, 1_000);
  await waitFor(() => f.minutes.readPhases(f.id).length === 1);
  assert.equal(f.minutes.readPhases(f.id)[0]!.title, '第一段：样衣检查');

  // 第二个窗口触顶：不冻结、不丢新内容，并入最后一段并延长 endMs。
  f.caption('周五提交反馈时请把尺码数量写清楚，并把反馈表交到学习委员那里。', 1_000, 2_000);
  await waitFor(() => f.minutes.readPhases(f.id)[0]?.endMs === 2_000);
  const merged = f.minutes.readPhases(f.id);
  assert.equal(merged.length, 1, '触顶后不再新增阶段，但继续整理');
  assert.match(merged[0]!.conclusion, /检查领口袖口针脚/);
  assert.match(merged[0]!.conclusion, /周五提交反馈时请把尺码数量写清楚/);
  assert.ok(f.logs.some(entry => entry.event === 'minutes.phase.merged'), '记录触顶合并日志');
  assert.equal(f.minutes.diagnostics(f.id).phaseCount, 1);

  // 触顶后仍能正常收口总结。
  f.meeting.phase = 'ended';
  f.minutes.finishMeeting(f.id);
  await waitFor(() => f.minutes.status(f.id).status === 'final');
  assert.equal(f.minutes.readPhases(f.id).length, 1);
});

test('跨阶段连续总结：阶段归档后新草稿以全场上一版总结为合并基准，不回退', async t => {
  let call = 0;
  const f = setup(t, {
    timings: {
      finalizeChars: 30, silenceFinalizeMs: 10_000, draftDebounceMs: 0,
      draftMaxIntervalMs: 30, draftMinIntervalMs: 0, draftTriggerChars: 5, draftBackoffMs: [20],
      phaseHardChars: 30, phaseHardSpanMs: 10_000,
    },
    draftLines: () => {
      call += 1;
      return [
        JSON.stringify({ title: call === 1 ? '第一段：样衣检查' : '第二段：尺码反馈' }),
        JSON.stringify({ conclusion: call === 1 ? '检查领口袖口针脚。' : '周五提交尺码数量。' }),
        JSON.stringify({ done: true }),
      ];
    },
  });
  f.enable();
  f.caption(sampleText.slice(0, 40), 0, 1_000);
  await waitFor(() => f.minutes.readPhases(f.id).length === 1);
  f.caption(sampleText.slice(40, 90), 1_000, 2_000);
  await waitFor(() => f.minutes.readDraft(f.id)?.title === '第二段：尺码反馈', 3_000);
  const after = f.liveCalls.at(-1)!.input;
  assert.equal(after.currentDraft?.title, '第一段：样衣检查', '跨阶段草稿必须带上一段总结作为合并基准');
  assert.equal(after.currentDraft?.conclusion, '检查领口袖口针脚。');
});
