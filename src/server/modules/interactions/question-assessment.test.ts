import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { MeetingCommand, MeetingSnapshot } from '../../../contracts/meeting.ts';
import { createMeetingStore } from '../meetings/meeting-service.ts';
import { createInteractionStore } from './interaction-store.ts';
import { aiCapabilities } from '../../../contracts/ai-capabilities.ts';
import {
  assessmentPromptVersion, buildAssessmentMessages, createQuestionAssessor, parseAssessmentReply,
  type AssessmentStore, type PendingAssessmentQuestion, type QuestionAssessment,
} from './question-assessment.ts';

test('parseAssessmentReply accepts fenced JSON and clamps/drops invalid entries', () => {
  const raw = '```json\n' + JSON.stringify([
    { id: 3, intent: 'question', value: 78.4, topic: '分数通分与分析讨论', reason: '具体可答' },
    { id: '4', intent: 'chatter', value: 5, topic: '寒暄', reason: '在线确认' },
    { id: 5, intent: 'unknown', value: 90 },
    { id: 6, intent: 'question', value: 'abc' },
    { id: 7, intent: 'question', value: 150 },
    { id: 3, intent: 'question', value: 10 },
  ]) + '\n```';
  const parsed = parseAssessmentReply(raw);
  assert.deepEqual(parsed.map(item => item.sequence), [3, 4, 7]);
  assert.equal(parsed[0]!.assessment.value, 78);
  assert.equal(parsed[0]!.assessment.topic, '分数通分与分析讨论');
  assert.equal(parsed[1]!.assessment.intent, 'chatter');
  assert.equal(parsed[2]!.assessment.value, 100, '越界分值夹取到 100');
  assert.deepEqual(parseAssessmentReply('模型拒绝输出'), []);
  assert.deepEqual(parseAssessmentReply('[{"id":1,"intent":"question","value":50'), []);
});

test('buildAssessmentMessages sends topic and {id: sequence, text} payload without rewriting text', () => {
  const items: PendingAssessmentQuestion[] = [
    { meetingId: 'm1', questionId: 'q1', sequence: 12, text: '为什么先通分？', topic: '分数加法' },
  ];
  const messages = buildAssessmentMessages('分数加法', items);
  assert.equal(messages.length, 2);
  assert.match(messages[1]!.content as string, /课堂主题：分数加法/);
  assert.match(messages[1]!.content as string, /"id":12,"text":"为什么先通分？"/);
});

function fakeStore(items: PendingAssessmentQuestion[]) {
  const saved: Array<{ meetingId: string; questionId: string; status: string; assessment?: QuestionAssessment; promptVersion: string }> = [];
  const store: AssessmentStore = {
    unassessedQuestionGroups: () => items,
    saveQuestionAssessment: input => { saved.push(input); },
  };
  return { store, saved };
}

function replyStream(reply: string | Error) {
  let calls = 0;
  const stream = async function* () {
    calls += 1;
    if (reply instanceof Error) throw reply;
    yield reply;
  } as unknown as Parameters<typeof createQuestionAssessor>[0]['stream'];
  return { stream: stream!, calls: () => calls };
}

test('assessor saves done for valid ids and failed for missing ids; never fabricates scores', async () => {
  const { store, saved } = fakeStore([
    { meetingId: 'm1', questionId: 'q1', sequence: 1, text: '为什么先通分？', topic: '分数' },
    { meetingId: 'm1', questionId: 'q2', sequence: 2, text: '这节课好难啊', topic: '分数' },
  ]);
  const fake = replyStream(JSON.stringify([{ id: 1, intent: 'question', value: 82, topic: '通分', reason: '具体可答' }]));
  const assessor = createQuestionAssessor({ store, stream: fake.stream, readCredential: () => 'key', now: () => 5_000, intervalMs: 60_000 });
  try {
    await assessor.tick();
    assert.equal(fake.calls(), 1);
    assert.equal(saved.length, 2);
    assert.deepEqual(saved.find(item => item.questionId === 'q1'), {
      meetingId: 'm1', questionId: 'q1', status: 'done', model: aiCapabilities.bot.model, promptVersion: assessmentPromptVersion,
      assessment: { intent: 'question', value: 82, topic: '通分', reason: '具体可答' },
    });
    assert.equal(saved.find(item => item.questionId === 'q2')!.status, 'failed');
    assert.equal(saved.find(item => item.questionId === 'q2')!.assessment, undefined);
  } finally { assessor.shutdown(); }
});

test('assessor marks the whole batch failed when the model call throws, and skips without a credential', async () => {
  const items: PendingAssessmentQuestion[] = [{ meetingId: 'm1', questionId: 'q1', sequence: 1, text: '为什么先通分？', topic: '' }];
  const failed = fakeStore(items);
  const broken = replyStream(new Error('boom'));
  const assessor = createQuestionAssessor({ store: failed.store, stream: broken.stream, readCredential: () => 'key', intervalMs: 60_000 });
  try {
    await assessor.tick();
    assert.deepEqual(failed.saved.map(item => [item.questionId, item.status, item.assessment]), [['q1', 'failed', undefined]]);
  } finally { assessor.shutdown(); }

  const skipped = fakeStore(items);
  const never = replyStream('[]');
  const noKey = createQuestionAssessor({ store: skipped.store, stream: never.stream, readCredential: () => undefined, intervalMs: 60_000 });
  try {
    await noKey.tick();
    assert.equal(never.calls(), 0);
    assert.equal(skipped.saved.length, 0);
  } finally { noKey.shutdown(); }
});

type Action<T = MeetingCommand> = T extends MeetingCommand ? Omit<T, 'requestId' | 'expectedRevision'> : never;

function open(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const meetings = createMeetingStore(db, () => false, () => 1_000);
  const questions = createInteractionStore(db, () => 2_000);
  const apply = (meeting: MeetingSnapshot, action: Action) =>
    meetings.applyCommand(meeting.id, { ...action, expectedRevision: meeting.revision, requestId: randomUUID() });
  const running = apply(meetings.getCurrent(), { action: 'start' });
  return { db, questions, meetingId: running.id };
}

const model = 'test-model';
const assess = (intent: string, value: number): QuestionAssessment => ({ intent: intent as QuestionAssessment['intent'], value, topic: '分数', reason: '测试' });

test('low-value single question ranks last but stays in stage hot list, chat stream and console feed', t => {
  const { questions, meetingId } = open(t);
  const first = questions.submit(meetingId, 'p1', 'c1', '为什么先通分？');
  const second = questions.submit(meetingId, 'p2', 'c2', '分数加法为什么要通分？');
  const third = questions.submit(meetingId, 'p3', 'c3', '怎么理解分数除法？');
  // 评估前：无评估 = 中性，顺序与规则行为一致（先问在前）。
  assert.deepEqual(questions.display(meetingId).questions.map(item => item.id), [first.id, second.id, third.id]);

  const beforeRevision = questions.frequentDisplay(meetingId)?.revision ?? 0;
  questions.saveQuestionAssessment({ meetingId, questionId: first.id, status: 'done', assessment: assess('question', 10), model, promptVersion: 'v1' });
  assert.ok((questions.frequentDisplay(meetingId)?.revision ?? 0) > beforeRevision, '评估写入后大屏 revision 递增');

  // 低价值 + 单人 + 未置顶：只降到排序末尾，不再从讲台高频榜剔除。
  const firstDisplay = questions.display(meetingId);
  assert.deepEqual(firstDisplay.questions.map(item => item.id), [second.id, third.id, first.id]);
  assert.equal(firstDisplay.questionTotal, 3);
  assert.equal(firstDisplay.stream?.some(item => item.id === first.id) ?? false, true);
  const firstFeed = questions.feed(meetingId);
  assert.equal(firstFeed.questions.find(item => item.groupId === first.id)?.onStage, true);
  assert.equal(firstFeed.questions.find(item => item.groupId === first.id)?.displayRank, 3);
  const phone = questions.frequentQuestionsForParticipant(meetingId, 'p1').groups;
  assert.equal(phone.some(group => group.questionId === first.id), true);

  // failed 不降权：其它条目保持中性。
  questions.saveQuestionAssessment({ meetingId, questionId: second.id, status: 'failed', model, promptVersion: 'v1' });
  assert.deepEqual(questions.display(meetingId).questions.map(item => item.id), [second.id, third.id, first.id]);

  // 非提问意图同样降权（即使分值高）：与 first 同降权，按评估分排（third 90 > first 10）。
  questions.saveQuestionAssessment({ meetingId, questionId: third.id, status: 'done', assessment: assess('chatter', 90), model, promptVersion: 'v1' });
  assert.deepEqual(questions.display(meetingId).questions.map(item => item.id), [second.id, third.id, first.id]);
  const secondFeed = questions.feed(meetingId);
  assert.equal(secondFeed.questions.find(item => item.groupId === second.id)?.displayRank, 1);
  assert.equal(secondFeed.questions.find(item => item.groupId === first.id)?.displayRank, 3);
});

test('heat (second supporter) or director pin promotes a low-value question back to first', t => {
  const { questions, meetingId } = open(t);
  const first = questions.submit(meetingId, 'p1', 'c1', '为什么先通分？');
  const second = questions.submit(meetingId, 'p2', 'c2', '分数加法为什么要通分？');
  questions.saveQuestionAssessment({ meetingId, questionId: first.id, status: 'done', assessment: assess('question', 10), model, promptVersion: 'v1' });
  assert.deepEqual(questions.display(meetingId).questions.map(item => item.id), [second.id, first.id]);

  // 第二人点赞（支持人数 = 提问者 ∪ 点赞者 = 2）：热度压倒模型低分。
  questions.setVote(meetingId, 'p2', first.id, true);
  assert.deepEqual(questions.display(meetingId).questions.map(item => item.id), [first.id, second.id]);

  // 取消点赞回到单人：重新排到末尾；置顶可拉回并排在最前。
  questions.setVote(meetingId, 'p2', first.id, false);
  assert.deepEqual(questions.display(meetingId).questions.map(item => item.id), [second.id, first.id]);
  questions.setDirector(meetingId, { pinned: [first.id], hidden: [] });
  assert.deepEqual(questions.display(meetingId).questions.map(item => item.id), [first.id, second.id]);
});

test('same supporter count ranks by assessment value, neutral 50 ties keep first-come order', t => {
  const { questions, meetingId } = open(t);
  const first = questions.submit(meetingId, 'p1', 'c1', '第一个问题怎么办？');
  const second = questions.submit(meetingId, 'p2', 'c2', '第二个问题怎么办？');
  const third = questions.submit(meetingId, 'p3', 'c3', '第三个问题怎么办？');
  questions.saveQuestionAssessment({ meetingId, questionId: first.id, status: 'done', assessment: assess('question', 85), model, promptVersion: 'v1' });
  questions.saveQuestionAssessment({ meetingId, questionId: second.id, status: 'done', assessment: assess('question', 20), model, promptVersion: 'v1' });
  // third 未评估（中性 50）；second 低价值单人只降排序；first(85) 排在 third(50) 前，second 仍保留在榜末。
  assert.deepEqual(questions.display(meetingId).questions.map(item => item.id), [first.id, third.id, second.id]);
});

test('unassessedQuestionGroups returns only the earliest representative per text group inside the window', t => {
  const { questions, meetingId } = open(t);
  const first = questions.submit(meetingId, 'p1', 'c1', '为什么先通分？');
  const duplicate = questions.submit(meetingId, 'p2', 'c2', ' 为什么先通分？ ');
  const other = questions.submit(meetingId, 'p3', 'c3', '怎么理解分数除法？');
  const pending = questions.unassessedQuestionGroups(0, 20);
  assert.deepEqual(pending.map(item => [item.questionId, item.sequence]), [[first.id, 1], [other.id, 3]]);
  assert.equal(pending.some(item => item.questionId === duplicate.id), false);

  // 评估代表后该分组不再入队；时间窗之外（since 晚于创建时间）不取。
  questions.saveQuestionAssessment({ meetingId, questionId: first.id, status: 'done', assessment: assess('question', 80), model, promptVersion: 'v1' });
  assert.deepEqual(questions.unassessedQuestionGroups(0, 20).map(item => item.questionId), [other.id]);
  assert.deepEqual(questions.unassessedQuestionGroups(3_000, 20), []);

  // 失败可重试一次：未带 :r1 的 failed 再次入队并带 retry 标记；重试仍失败写入 :r1 后不再入队。
  questions.saveQuestionAssessment({ meetingId, questionId: other.id, status: 'failed', model, promptVersion: 'v1' });
  const retry = questions.unassessedQuestionGroups(0, 20);
  assert.deepEqual(retry.map(item => [item.questionId, item.retry === true]), [[other.id, true]]);
  questions.saveQuestionAssessment({ meetingId, questionId: other.id, status: 'failed', model, promptVersion: 'v1:r1' });
  assert.deepEqual(questions.unassessedQuestionGroups(0, 20), []);
});

test('assessor 不再按创建后 2 小时过期：跟随会议生命周期（上课 / 课间可取，结束后停止）', async t => {
  const { db, questions, meetingId } = open(t);
  const meetings = createMeetingStore(db, () => false, () => 1_000);
  const snapshot = meetings.getCurrent();
  const apply = (action: Action) => meetings.applyCommand(snapshot.id, {
    ...action, expectedRevision: meetings.getCurrent().revision, requestId: randomUUID(),
  });
  questions.submit(meetingId, 'p1', 'c1', '为什么先通分？');
  assert.equal(questions.unassessedQuestionGroups(0, 20).length, 1);

  // 超长会议：创建 2 小时后仍会被评估（assessor 默认不传时间窗，since = 0）。
  let seenSince = -1;
  const store: AssessmentStore = {
    unassessedQuestionGroups: since => {
      seenSince = since;
      return [{ meetingId, questionId: 'q1', sequence: 1, text: '为什么先通分？', topic: '' }];
    },
    saveQuestionAssessment: () => undefined,
  };
  const fake = replyStream(JSON.stringify([{ id: 1, intent: 'question', value: 70, topic: '通分', reason: '具体可答' }]));
  const assessor = createQuestionAssessor({
    store, stream: fake.stream, readCredential: () => 'key', now: () => 3 * 60 * 60 * 1000, intervalMs: 60_000,
  });
  try {
    await assessor.tick();
    assert.equal(seenSince, 0, '不再按 2 小时创建时间窗截断');
    assert.equal(fake.calls(), 1);
  } finally { assessor.shutdown(); }

  // 课间（paused）仍可评估；结束（ended）后不再进入评估队列。
  apply({ action: 'pause' });
  assert.equal(questions.unassessedQuestionGroups(0, 20).length, 1);
  apply({ action: 'resume' });
  apply({ action: 'end' });
  assert.equal(questions.unassessedQuestionGroups(0, 20).length, 0);
});

test('assessor marks a retried failure with the :r1 promptVersion and keeps successes at base version', async () => {
  const retryItems: PendingAssessmentQuestion[] = [
    { meetingId: 'm1', questionId: 'q1', sequence: 1, text: '为什么先通分？', topic: '', retry: true },
    { meetingId: 'm1', questionId: 'q2', sequence: 2, text: '怎么约分？', topic: '' },
  ];
  const retryStore = fakeStore(retryItems);
  const broken = replyStream(new Error('boom'));
  const assessor = createQuestionAssessor({ store: retryStore.store, stream: broken.stream, readCredential: () => 'key', intervalMs: 60_000 });
  try {
    await assessor.tick();
    const byId = new Map(retryStore.saved.map(item => [item.questionId, item.promptVersion]));
    assert.equal(byId.get('q1'), `${assessmentPromptVersion}:r1`);
    assert.equal(byId.get('q2'), assessmentPromptVersion);
  } finally { assessor.shutdown(); }

  const okStore = fakeStore([{ meetingId: 'm1', questionId: 'q1', sequence: 1, text: '为什么先通分？', topic: '', retry: true }]);
  const okStream = replyStream(JSON.stringify([{ id: 1, intent: 'question', value: 80, topic: '通分', reason: '具体可答' }]));
  const okAssessor = createQuestionAssessor({ store: okStore.store, stream: okStream.stream, readCredential: () => 'key', intervalMs: 60_000 });
  try {
    await okAssessor.tick();
    assert.equal(okStore.saved[0]?.status, 'done');
    assert.equal(okStore.saved[0]?.promptVersion, assessmentPromptVersion);
  } finally { okAssessor.shutdown(); }
});
