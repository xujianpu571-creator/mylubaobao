import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MinutesPhase } from '../../../contracts/meeting-minutes.ts';
import {
  MINUTES_PHASE_CONTRACT, buildPhaseDecisionMessages, clampNextCheck, defaultMinutesPolicy, extractDecisionJson,
  pickOpenWindow, resolveMinutesPolicy, validatePhaseDecision, type PhaseDecisionContext, type PhaseDecisionInput,
} from './minutes-contract.ts';
import {
  buildProvisionalSummary, collectClosingCandidates, collectClosingTail, consumeHeadLine, createHeadDraft,
  mergeHeadIntoSummary, phaseDigestText, summaryHasHead,
  type HeadContext,
} from './minutes-service.ts';

// ===== 契约纯函数 =====

test('extractDecisionJson 取第一个完整对象，容忍围栏与解释文字，拒绝残缺/非法 JSON', () => {
  assert.deepEqual(extractDecisionJson('说明文字 {"action":"hold","reason":"半句"} 后记'), {
    ok: true, value: { action: 'hold', reason: '半句' },
  });
  assert.deepEqual(extractDecisionJson('```json\n{"action":"emit","points":[{"text":"含 } 的字符串"}]}\n```'), {
    ok: true, value: { action: 'emit', points: [{ text: '含 } 的字符串' }] },
  });
  assert.equal(extractDecisionJson('没有 JSON').ok, false);
  assert.equal(extractDecisionJson('{"action":"hold"').ok, false);
  assert.equal(extractDecisionJson('{"action":"hold",}').ok, false);
});

test('clampNextCheck 夹在策略包络内，缺省/非法用默认节奏', () => {
  const policy = defaultMinutesPolicy;
  assert.deepEqual(clampNextCheck({ afterMs: 1_000, afterChars: 5 }, policy), { afterMs: 20_000, afterChars: 80 });
  assert.deepEqual(clampNextCheck({ afterMs: 999_999, afterChars: 9_999 }, policy), { afterMs: 180_000, afterChars: 600 });
  assert.deepEqual(clampNextCheck(undefined, policy), { afterMs: 120_000, afterChars: 400 });
  assert.deepEqual(clampNextCheck({ afterMs: 'x', afterChars: Number.NaN }, policy), { afterMs: 120_000, afterChars: 400 });
  assert.deepEqual(clampNextCheck({ afterMs: 60_000, afterChars: 260 }, policy), { afterMs: 60_000, afterChars: 260 });
});

test('validatePhaseDecision：emit 覆盖前缀、依据逐条校验、超限截断并记录', () => {
  const captions = [
    { startMs: 1_000, endMs: 5_000, text: '分数的分子和分母同时乘或除以同一个不为零的数，分数的大小不变。' },
    { startMs: 5_000, endMs: 9_000, text: '例如 2/4，分子分母同时乘 2 得到 4/8，大小不变。' },
    { startMs: 9_000, endMs: 12_000, text: '约分时我们要找到分子分母的最大公因数。' },
  ];
  const context: PhaseDecisionContext = { captions, recentPhases: [], sequence: 1, startMs: 1_000 };
  const result = validatePhaseDecision({
    action: 'emit',
    coverage: { toIndex: 1 },
    title: '分数的基本性质',
    conclusion: '分子分母同时乘或除以同一个不为零的数，分数大小不变。',
    points: [
      { text: '分子分母必须同时乘或除以同一个数', evidence: [0] },
      { text: '0 不能作除数', evidence: [0, 1] },
      { text: '2/4 等于 1/2', evidence: [1] },
      { text: '分数大小不变', evidence: [9] },
    ],
    quote: { text: '分数的分子和分母同时乘或除以同一个不为零的数', evidence: [0] },
    nextCheck: { afterMs: 1_000, afterChars: 1 },
    reason: '定义和例子讲完了',
  }, context, defaultMinutesPolicy);
  assert.equal(result.action, 'emit');
  if (result.action !== 'emit') return;
  assert.equal(result.toIndex, 1);
  assert.equal(result.phase.sequence, 1);
  assert.equal(result.phase.startMs, 1_000);
  assert.equal(result.phase.endMs, 9_000);
  assert.equal(result.phase.title, '分数的基本性质');
  // 「不为零」与「0 不能作除数」是同一数量表达的等价写法，视为有依据；2/4=1/2 的 1/2 在字幕里找不到则整条丢弃。
  assert.deepEqual(result.phase.points.map(point => point.text), ['分子分母必须同时乘或除以同一个数', '0 不能作除数']);
  assert.equal(result.phase.quote, '分数的分子和分母同时乘或除以同一个不为零的数');
  assert.equal(result.phase.quoteAt, '00:01');
  assert.deepEqual(result.nextCheck, { afterMs: 20_000, afterChars: 80 });
  assert.deepEqual(result.truncated, []);

  const truncated = validatePhaseDecision({
    action: 'emit',
    coverage: { toIndex: 0 },
    title: '分数的基本性质与约分通分的联系和区别以及在计算中的应用方法总结',
    conclusion: '长'.repeat(140),
    points: [{ text: '要'.repeat(80), evidence: [0] }],
    quote: { text: captions[0]!.text.repeat(2), evidence: [0] },
    nextCheck: { afterMs: 60_000, afterChars: 200 },
  }, context, defaultMinutesPolicy);
  assert.equal(truncated.action, 'emit');
  if (truncated.action !== 'emit') return;
  assert.ok(truncated.truncated.includes('title'));
  assert.ok(truncated.truncated.includes('conclusion'));
  assert.ok(truncated.truncated.includes('point'));
  assert.equal(Array.from(truncated.phase.title).length, 24);
  assert.equal(Array.from(truncated.phase.conclusion).length, 120);
  assert.equal(Array.from(truncated.phase.points[0]!.text).length, 60);
});

test('validatePhaseDecision：hold 正常、非法结构/越界/重复拒绝、quote 必须逐字（支持相邻拼接）', () => {
  const captions = [
    { startMs: 0, endMs: 1_000, text: '今天讲分数的意义' },
    { startMs: 1_000, endMs: 2_000, text: '把单位一平均分成若干份' },
    { startMs: 2_000, endMs: 3_000, text: '表示其中的一份或几份' },
  ];
  const context: PhaseDecisionContext = { captions, recentPhases: [], sequence: 1, startMs: 0 };
  const hold = validatePhaseDecision({ action: 'hold', nextCheck: { afterMs: 45_000, afterChars: 260 }, reason: '例题讲到一半。' },
    context, defaultMinutesPolicy);
  assert.deepEqual(hold, { action: 'hold', reason: '例题讲到一半。', nextCheck: { afterMs: 45_000, afterChars: 260 } });
  const bareHold = validatePhaseDecision({ action: 'hold' }, context, defaultMinutesPolicy);
  assert.equal(bareHold.action, 'hold');
  if (bareHold.action === 'hold') assert.equal(bareHold.nextCheck.afterMs, 120_000);

  const base = { action: 'emit', title: '分数的意义', conclusion: '把单位一平均分成若干份，表示这样的一份或几份。', points: [] };
  const outOfRange = validatePhaseDecision({ ...base, coverage: { toIndex: 3 } }, context);
  assert.equal(outOfRange.action, 'invalid');
  if (outOfRange.action === 'invalid') assert.equal(outOfRange.code, 'COVERAGE');
  const negative = validatePhaseDecision({ ...base, coverage: { toIndex: -1 } }, context);
  assert.equal(negative.action, 'invalid');
  const fractional = validatePhaseDecision({ ...base, coverage: { toIndex: 0.5 } }, context);
  assert.equal(fractional.action, 'invalid');
  if (fractional.action === 'invalid') assert.equal(fractional.code, 'STRUCTURE');
  const noTitle = validatePhaseDecision({ ...base, coverage: { toIndex: 0 }, title: '' }, context);
  assert.equal(noTitle.action, 'invalid');
  if (noTitle.action === 'invalid') assert.equal(noTitle.code, 'STRUCTURE');
  const fabricatedNumber = validatePhaseDecision({
    ...base, coverage: { toIndex: 0 }, conclusion: '这里有 3 个关键结论需要记住。',
  }, context);
  assert.equal(fabricatedNumber.action, 'invalid');
  if (fabricatedNumber.action === 'invalid') assert.equal(fabricatedNumber.code, 'STRUCTURE');
  const fabricatedTerm = validatePhaseDecision({
    ...base, coverage: { toIndex: 0 }, points: [{ text: '类似「最小公倍数」的概念', evidence: [0] }],
  }, context);
  assert.equal(fabricatedTerm.action, 'emit', '不合格的要点单独丢弃，不连坐整段');
  if (fabricatedTerm.action === 'emit') assert.equal(fabricatedTerm.phase.points.length, 0);

  const dupContext: PhaseDecisionContext = {
    ...context, sequence: 2, recentPhases: [{ title: '分数的意义', conclusion: '上一段结论。' }],
  };
  const duplicate = validatePhaseDecision({ ...base, coverage: { toIndex: 0 } }, dupContext);
  assert.equal(duplicate.action, 'invalid');
  if (duplicate.action === 'invalid') assert.equal(duplicate.code, 'DUPLICATE');
  const oldRecent = validatePhaseDecision({ ...base, coverage: { toIndex: 0 } }, {
    ...context, sequence: 4, recentPhases: [
      { title: '分数的意义', conclusion: '更早的结论。' },
      { title: '别的主题', conclusion: '别的结论。' },
      { title: '另一个主题', conclusion: '另一段的结论。' },
    ],
  });
  assert.equal(oldRecent.action, 'emit', '只与最近 2 段比较，更早的同名主题可再次出现');

  const badQuote = validatePhaseDecision({
    ...base, coverage: { toIndex: 2 }, quote: { text: '老师把单位一分成两半', evidence: [1] },
  }, context);
  assert.equal(badQuote.action, 'emit');
  if (badQuote.action === 'emit') {
    assert.equal(badQuote.phase.quote, undefined, '改写过的 quote 被丢弃');
  }
  const joinedQuote = validatePhaseDecision({
    ...base, coverage: { toIndex: 2 }, quote: { text: '把单位一平均分成若干份表示其中的一份或几份', evidence: [1, 2] },
  }, context);
  assert.equal(joinedQuote.action, 'emit');
  if (joinedQuote.action === 'emit') {
    assert.equal(joinedQuote.phase.quote, '把单位一平均分成若干份表示其中的一份或几份');
    assert.equal(joinedQuote.phase.quoteAt, '00:01');
  }
});

test('buildPhaseDecisionMessages 与 pickOpenWindow：系统提示为纪要助手、输入为契约 JSON、窗口至少 1 条', () => {
  const input: PhaseDecisionInput = {
    contract: MINUTES_PHASE_CONTRACT, meeting: { phase: 'running', elapsedMs: 10_000, recentCharsPerMinute: 120 },
    openWindow: { fromMs: 0, toMs: 10_000, chars: 20, captions: [{ i: 0, at: '00:00', text: '课堂开始' }] },
    recentPhases: [], directive: '判断前缀。',
  };
  const messages = buildPhaseDecisionMessages(input);
  assert.equal(messages[0]!.role, 'system');
  assert.match(messages[0]!.content, /课堂纪要助手/);
  assert.match(messages[0]!.content, /hold 是正常输出/);
  assert.deepEqual(JSON.parse(messages[1]!.content), input);
  assert.equal(pickOpenWindow([{ text: 'aaaa' }, { text: 'bbbb' }, { text: 'cccc' }], 8).length, 2);
  assert.equal(pickOpenWindow([{ text: 'a'.repeat(50) }, { text: 'b' }], 8).length, 1, '单条超限也至少保留 1 条');
});

// ===== 服务调度：契约决策 =====

test('收尾候选与导语校验：布置类候选句、原话逐字、行动有据、要点不复述阶段', () => {
  const segments = [
    { startMs: 0, text: '这节课我们学习约分和通分。' },
    { startMs: 60_000, text: '约分和通分的联系我们下节课讨论。' },
    { startMs: 120_000, text: '周五提交反馈时请把尺码写清楚。' },
    { startMs: 180_000, text: '今天的作业是练习册第十二页。' },
  ];
  const candidates = collectClosingCandidates(segments, 12);
  assert.ok(candidates.some(item => item.text.includes('下节课讨论')));
  assert.ok(candidates.some(item => item.text.includes('周五提交反馈')));
  assert.ok(candidates.some(item => item.text.includes('今天的作业')));
  assert.ok(!candidates.some(item => item.text.includes('我们学习约分和通分')));
  const tail = collectClosingTail(segments, 40);
  assert.ok(tail.length >= 1);
  const tailText = tail.map(item => item.text).join('');
  assert.ok(tailText.length <= 40 + 2);

  const phase: MinutesPhase = {
    sequence: 1, startMs: 0, endMs: 60_000, title: '约分的方法', conclusion: '用最大公因数同时约去分子分母。',
    points: [{ at: '00:10', text: '先找最大公因数' }],
    quote: '约分和通分的联系我们下节课讨论。',
  };
  const quotePool = [phase.quote, ...tail.map(item => item.text), ...candidates.map(item => item.text)].join('\n');
  const directivePool = [...tail.map(item => item.text), ...candidates.map(item => item.text)].join('\n');
  const context: HeadContext = {
    phases: [phase], quotePool, directivePool, segments,
    inputSource: [phase.title, phase.conclusion, ...phase.points.map(point => point.text), quotePool].join('\n'),
  };
  const draft = createHeadDraft();
  assert.equal(consumeHeadLine(draft, { point: '用最大公因数同时约去分子分母。' }, context), false, '要点复述阶段结论被丢弃');
  assert.equal(consumeHeadLine(draft, { quote: { text: '编造的一句课堂金句' } }, context), false, '不在候选池的原话被丢弃');
  assert.equal(consumeHeadLine(draft, { action: '下节课讨论约分和通分', quote: '编造的原话' }, context), false, '行动没有逐字原文依据被丢弃');
  assert.equal(consumeHeadLine(draft, { title: '本堂课讲了约分和通分' }, context), true);
  assert.equal(draft.title, '约分和通分');
  assert.equal(consumeHeadLine(draft, { action: '下节课讨论约分和通分', quote: '约分和通分的联系我们下节课讨论' }, context), true);
  assert.deepEqual(draft.actions, ['下节课讨论约分和通分']);
  assert.equal(consumeHeadLine(draft, { quote: { text: '约分和通分的联系我们下节课讨论' } }, context), true);
  assert.equal(draft.quotes[0]!.at, '01:00');
  const merged = mergeHeadIntoSummary([phase], draft, 123);
  assert.equal(merged.title, '约分和通分');
  assert.equal(merged.actions?.[0], '下节课讨论约分和通分');
  assert.equal(summaryHasHead(merged), true);
  assert.equal(summaryHasHead(buildProvisionalSummary([phase], 123)), false);
  assert.equal(phaseDigestText([phase]), '【约分的方法】用最大公因数同时约去分子分母。');
  assert.equal(resolveMinutesPolicy().maxPhasesPerMeeting, 240, '阶段安全阀提到 240，正常长会不会触顶；触顶后并入最后一段');
});
