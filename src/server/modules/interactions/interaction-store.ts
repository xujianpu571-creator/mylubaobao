import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { ArchiveQuestion } from '../../../contracts/meeting-archive.ts';
import { isAvatarAsset, type AvatarAsset } from '../../../contracts/avatars.ts';
import {
  botDefaultName, interactionLimits, type FrequentQuestionGroup, type FrequentQuestionPage, type InteractionBotActivity,
  type InteractionBotMessage, type InteractionBotReply, type InteractionBotSettings, type InteractionDirector, type InteractionDisplay,
  type InteractionDisplayItem, type InteractionFeed, type InteractionFeedItem, type InteractionQuestion, type InteractionQuestionPage,
  type InteractionRaise, type ParticipantFrequentReflectionPage, type ParticipantLive, type ParticipantLiveItem,
  type ParticipantProfile, type PublicInteractionMeeting,
} from '../../../contracts/interaction.ts';
import { assessmentNeutralValue, isLowValueAssessment, isQuestionIntent, isReflectionHidden } from './question-display.ts';
import type { PendingAssessmentQuestion, QuestionAssessment } from './question-assessment.ts';

const maxMeetingQuestions = 10_000;
const minFrequentParticipants = 2;
const maxDirectorItems = 100;
const maxDisplayQuestions = 8;
const maxDisplayReflections = 24;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const questionColumns = "id, sequence, text, created_at AS createdAt, author_name AS authorName, author_avatar AS authorAvatar";
// SQLite's default trim only removes spaces. Use the same whitespace set as JavaScript String.trim().
const trimWhitespace = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

/** 鲁宝宝主动发文的一条逐字原文依据（服务端按定稿字幕匹配后写入）。 */
export interface BotPostEvidence {
  quote: string;
  startMs: number;
  endMs: number;
  segmentIds: string[];
}

/** 已落库的鲁宝宝主动发文（仅服务端 / 控台可见证据，不对外暴露 evidence）。 */
export interface BotPostRecord {
  id: string;
  kind: 'share' | 'question';
  authorName: string;
  text: string;
  evidence: BotPostEvidence[];
  evidenceKey: string;
  coveredFromMs: number;
  coveredToMs: number;
  createdAt: number;
}

export interface BotPostInput {
  id?: string;
  meetingId: string;
  kind: 'share' | 'question';
  authorName: string;
  text: string;
  evidence: BotPostEvidence[];
  evidenceKey?: string;
  coveredFromMs: number;
  coveredToMs: number;
}

export class InteractionError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function transaction<T>(db: DatabaseSync, work: () => T, write = true): T {
  db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function questionText(value: unknown) {
  const limit = interactionLimits.questionLength;
  if (typeof value !== 'string' || value.length > limit * 2) {
    throw new InteractionError(400, 'INVALID_QUESTION', `请输入 1–${limit} 个字符的提问。`);
  }
  const text = value.replace(/\r\n?/g, '\n');
  if (!text.trim() || Array.from(text).length > limit || /\p{Cc}/u.test(text.replace(/[\t\n]/g, '')) ||
      Buffer.from(text).toString() !== text) {
    throw new InteractionError(400, 'INVALID_QUESTION', `请输入 1–${limit} 个字符的提问，不含无效字符。`);
  }
  return text;
}

function toQuestion(row: Record<string, SQLOutputValue>): InteractionQuestion {
  const authorName = typeof row.authorName === 'string' ? row.authorName : '';
  const authorAvatar = isAvatarAsset(row.authorAvatar) ? row.authorAvatar : undefined;
  return {
    id: row.id as string,
    sequence: row.sequence as number,
    text: row.text as string,
    createdAt: row.createdAt as number,
    ...(authorName ? { authorName } : {}),
    ...(authorAvatar ? { authorAvatar } : {}),
  };
}

function requireSequence(sequence: number, minimum = 0) {
  if (!Number.isSafeInteger(sequence) || sequence < minimum) throw new InteractionError(400, 'INVALID_SEQUENCE', '问题序号无效。');
}

export function createInteractionStore(db: DatabaseSync, now = Date.now) {
  const migration = readFileSync(new URL('../../db/migrations/008-interactions.sql', import.meta.url), 'utf8');
  const voteMigration = readFileSync(new URL('../../db/migrations/021-question-votes.sql', import.meta.url), 'utf8');
  const authorMigration = readFileSync(new URL('../../db/migrations/022-question-author.sql', import.meta.url), 'utf8');
  const entryMigration = readFileSync(new URL('../../db/migrations/025-interaction-entry-persistence.sql', import.meta.url), 'utf8');
  const directorMigration = readFileSync(new URL('../../db/migrations/030-interaction-director.sql', import.meta.url), 'utf8');
  const botMigration = readFileSync(new URL('../../db/migrations/033-interaction-bot.sql', import.meta.url), 'utf8');
  const botSummaryMigration = readFileSync(new URL('../../db/migrations/034-bot-rename-summaries.sql', import.meta.url), 'utf8');
  const botPostMigration = readFileSync(new URL('../../db/migrations/039-interaction-bot-posts.sql', import.meta.url), 'utf8');
  const raiseMigration = readFileSync(new URL('../../db/migrations/040-interaction-raises.sql', import.meta.url), 'utf8');
  const avatarMigration = readFileSync(new URL('../../db/migrations/038-identity-avatar.sql', import.meta.url), 'utf8');
  const ipIdentityMigration = readFileSync(new URL('../../db/migrations/043-interaction-ip-identities.sql', import.meta.url), 'utf8');
  const assessmentMigration = readFileSync(new URL('../../db/migrations/044-question-assessments.sql', import.meta.url), 'utf8');
  transaction(db, () => {
    db.exec(migration);
    db.exec(voteMigration);
    db.exec(entryMigration);
    db.exec(directorMigration);
    db.exec(botMigration);
    db.exec(botSummaryMigration);
    // CREATE TABLE / INDEX IF NOT EXISTS：老库升级与重复创建 store 均幂等。
    db.exec(botPostMigration);
    db.exec(raiseMigration);
    db.exec(ipIdentityMigration);
    db.exec(assessmentMigration);
    // ALTER 不幂等：同一 db 可能二次创建 store，先判断列存在再加。
    const columns = db.prepare('PRAGMA table_info(interaction_questions)').all() as Array<{ name: string }>;
    if (!columns.some(column => column.name === 'author_name')) db.exec(authorMigration);
    if (!columns.some(column => column.name === 'author_avatar')) db.exec(avatarMigration);
    const entryColumns = db.prepare('PRAGMA table_info(interaction_entries)').all() as Array<{ name: string }>;
    if (!entryColumns.some(column => column.name === 'open')) {
      db.exec(readFileSync(new URL('../../db/migrations/046-interaction-entry-open.sql', import.meta.url), 'utf8'));
    }
  });
  // 意图路由：高频区只聚合「问题意图」发言。注册为确定性 SQLite 函数，让分组/计数/分页
  // 全部在 SQL 一层完成（若只在 JS 过滤，分页与 hasMore 会失真）。同库多 store 重复注册安全，
  // 分类为纯函数、不调模型、结果确定。
  db.function('is_question_intent', { deterministic: true }, (value: unknown) =>
    isQuestionIntent(typeof value === 'string' ? value : '') ? 1 : 0);

  const readPublic = db.prepare(`
    SELECT id, COALESCE(json_extract(state, '$.topic'), '') AS topic,
      COALESCE(json_extract(state, '$.speaker'), '') AS speaker, json_extract(state, '$.phase') AS phase
    FROM meetings WHERE id = ? AND is_current = 1 AND json_extract(state, '$.phase') IN ('draft', 'running', 'paused')
  `);
  const readVisibleDetail = db.prepare(`
    SELECT id, COALESCE(json_extract(state, '$.topic'), '') AS topic,
      COALESCE(json_extract(state, '$.speaker'), '') AS speaker, json_extract(state, '$.phase') AS phase
    FROM meetings WHERE id = ? AND (is_current = 1 OR json_extract(state, '$.phase') = 'ended')
  `);
  const visibleMeeting = db.prepare("SELECT 1 FROM meetings WHERE id = ? AND (is_current = 1 OR json_extract(state, '$.phase') = 'ended')");
  const list = db.prepare(`
    SELECT ${questionColumns} FROM interaction_questions WHERE meeting_id = ? AND sequence > ?
    ORDER BY sequence LIMIT ?
  `);
  const own = db.prepare(`
    SELECT ${questionColumns} FROM interaction_questions WHERE meeting_id = ? AND participant_id = ?
    ORDER BY sequence DESC LIMIT ?
  `);
  const existing = db.prepare(`
    SELECT ${questionColumns} FROM interaction_questions WHERE meeting_id = ? AND participant_id = ? AND client_message_id = ?
  `);
  const lastSequence = db.prepare('SELECT COALESCE(MAX(sequence), 0) AS revision FROM interaction_questions WHERE meeting_id = ?');
  const latestVoteRevision = db.prepare('SELECT COALESCE(MAX(revision), 0) AS revision FROM interaction_vote_revisions WHERE meeting_id = ?');
  const bumpVoteRevision = db.prepare(`
    INSERT INTO interaction_vote_revisions (meeting_id, revision) VALUES (?, 1)
    ON CONFLICT(meeting_id) DO UPDATE SET revision = revision + 1
  `);
  // 支持者 = 提问者 ∪ 点赞者，按参与者去重；点赞通过问题 id 关联到同一问题分组（trim 后的文本）。
  const supporters = `
    SELECT q.meeting_id AS meetingId, trim(q.text, $whitespace) AS groupText, q.participant_id AS participantId
    FROM interaction_questions q WHERE q.meeting_id = $meetingId
    UNION
    SELECT q.meeting_id, trim(q.text, $whitespace), v.participant_id
    FROM interaction_question_votes v
    JOIN interaction_questions q ON q.meeting_id = v.meeting_id AND q.id = v.question_id
    WHERE v.meeting_id = $meetingId
  `;
  const rankingSql = `
    WITH supporters AS (${supporters}),
    groups AS (
      SELECT trim(text, $whitespace) AS groupText, MIN(sequence) AS firstSequence
      FROM interaction_questions WHERE meeting_id = $meetingId AND is_question_intent(text) = 1 GROUP BY groupText
    ),
    ranked AS (
      SELECT groups.groupText, groups.firstSequence,
        COUNT(DISTINCT supporters.participantId) AS participantCount
      FROM groups JOIN supporters ON supporters.groupText = groups.groupText
      WHERE supporters.meetingId = $meetingId
      GROUP BY groups.groupText
      HAVING participantCount >= $minCount
      ORDER BY participantCount DESC, groups.firstSequence
      LIMIT $limit OFFSET $offset
    )
    SELECT ranked.*, revision.value AS revision
    FROM (
      SELECT (SELECT COALESCE(MAX(sequence), 0) FROM interaction_questions WHERE meeting_id = $meetingId) +
             (SELECT COALESCE(MAX(revision), 0) FROM interaction_vote_revisions WHERE meeting_id = $meetingId) AS value
    ) AS revision
    LEFT JOIN ranked ON TRUE ORDER BY participantCount DESC, firstSequence
  `;
  // 手机端「高频问题」仍要求 ≥2 人；大屏展示放宽到 ≥1 人，让单人提问也上屏。
  const ranking = db.prepare(rankingSql);
  const displayRanking = db.prepare(rankingSql);
  const sourceGroup = db.prepare(`
    SELECT trim(text, $whitespace) AS groupText FROM interaction_questions
    WHERE meeting_id = $meetingId AND trim(text, $whitespace) = (
      SELECT trim(text, $whitespace) FROM interaction_questions WHERE meeting_id = $meetingId AND sequence = $firstSequence
    )
    GROUP BY groupText HAVING MIN(sequence) = $firstSequence AND COUNT(DISTINCT participant_id) >= ${minFrequentParticipants}
  `);
  const sources = db.prepare(`
    SELECT ${questionColumns} FROM interaction_questions
    WHERE meeting_id = ? AND sequence > ? AND trim(text, ?) = ?
    ORDER BY sequence LIMIT ?
  `);
  const insert = db.prepare(`
    INSERT INTO interaction_questions (meeting_id, sequence, id, participant_id, client_message_id, text, created_at, author_name, author_avatar)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // 本场已提交作业的去重人数：学习生三项作业与随堂作业按学生合并去重。
  // 两张表由其它模块迁移创建，本 store 构造时它们可能尚未建表，故延迟到调用时按实际存在的表统计。
  const tableExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  function countSubmitted(meetingId: string): number {
    const students = new Set<string>();
    if (tableExists.get('learner_submissions')) {
      const rows = db.prepare('SELECT student_id FROM learner_submissions WHERE meeting_id = ?').all(meetingId) as Array<{ student_id: string }>;
      for (const row of rows) students.add(row.student_id);
    }
    if (tableExists.get('participant_assignment_submissions')) {
      const rows = db.prepare('SELECT student_id FROM participant_assignment_submissions WHERE meeting_id = ?').all(meetingId) as Array<{ student_id: string }>;
      for (const row of rows) students.add(row.student_id);
    }
    return students.size;
  }
  const questionById = db.prepare(`
    SELECT ${questionColumns}, participant_id AS participantId, trim(text, $whitespace) AS groupText
    FROM interaction_questions WHERE meeting_id = $meetingId AND id = $questionId
  `);
  const questionIdBySequence = db.prepare('SELECT id, author_name AS authorName, author_avatar AS authorAvatar FROM interaction_questions WHERE meeting_id = ? AND sequence = ?');
  const voteRow = db.prepare(`
    SELECT 1 FROM interaction_question_votes
    WHERE meeting_id = ? AND question_id = ? AND participant_id = ?
  `);
  const insertVote = db.prepare(`
    INSERT OR IGNORE INTO interaction_question_votes (meeting_id, question_id, participant_id, created_at)
    VALUES (?, ?, ?, ?)
  `);
  const deleteVote = db.prepare(`
    DELETE FROM interaction_question_votes WHERE meeting_id = ? AND question_id = ? AND participant_id = ?
  `);
  // 每条内容（提问 / 心得）收到的点赞人数：提问用于支持人数口径时另有提问者合并，心得直接用这张表。
  const voteCountsStmt = db.prepare(`
    SELECT question_id AS id, COUNT(DISTINCT participant_id) AS count
    FROM interaction_question_votes WHERE meeting_id = ? GROUP BY question_id
  `);
  // 热门心得：按点赞人数降序、同票先发在前；只取非问题意图的真实心得，隐藏与敏感内容在 JS 侧过滤。
  const frequentReflectionsStmt = db.prepare(`
    SELECT q.id AS id, q.text AS text, q.created_at AS createdAt, q.author_name AS authorName,
      q.author_avatar AS authorAvatar, COUNT(DISTINCT v.participant_id) AS participantCount
    FROM interaction_questions q
    JOIN interaction_question_votes v ON v.meeting_id = q.meeting_id AND v.question_id = q.id
    WHERE q.meeting_id = ? AND is_question_intent(q.text) = 0
    GROUP BY q.id
    HAVING participantCount >= 1
    ORDER BY participantCount DESC, q.sequence ASC
    LIMIT ?
  `);
  // 导播状态：每场一行，记录置顶与隐藏的分组 id（JSON），revision 每次改写递增。
  const readDirectorRow = db.prepare('SELECT pinned, hidden, revision FROM interaction_director WHERE meeting_id = ?');
  const writeDirectorRow = db.prepare(`
    INSERT INTO interaction_director (meeting_id, pinned, hidden, revision, updated_at) VALUES (?, ?, ?, 1, ?)
    ON CONFLICT(meeting_id) DO UPDATE SET pinned = excluded.pinned, hidden = excluded.hidden,
      revision = interaction_director.revision + 1, updated_at = excluded.updated_at
  `);
  const questionExists = db.prepare('SELECT 1 FROM interaction_questions WHERE meeting_id = ? AND id = ?');
  // 主动发文中的「课堂提问」与学生的提问共用置顶/隐藏导演清单，校验按主动发文 id 放行。
  const botQuestionExists = db.prepare("SELECT 1 FROM interaction_bot_posts WHERE meeting_id = ? AND id = ? AND kind = 'question' AND status = 'done'");
  // 提问按 trim 后文本归组：组 id 取最早一条的 id，人数 = 支持者去重数。
  const questionGroups = db.prepare(`
    SELECT q.id, q.sequence, q.text, q.created_at AS createdAt, q.author_name AS authorName,
      q.author_avatar AS authorAvatar, trim(q.text, $whitespace) AS groupText
    FROM interaction_questions q
    WHERE q.meeting_id = $meetingId AND is_question_intent(q.text) = 1
      AND q.sequence = (
        SELECT MIN(q2.sequence) FROM interaction_questions q2
        WHERE q2.meeting_id = q.meeting_id AND is_question_intent(q2.text) = 1
          AND trim(q2.text, $whitespace) = trim(q.text, $whitespace)
      )
    ORDER BY q.sequence
  `);
  const questionGroupCounts = db.prepare(`
    WITH supporters AS (${supporters})
    SELECT groupText, COUNT(DISTINCT participantId) AS count FROM supporters
    WHERE meetingId = $meetingId GROUP BY groupText
  `);
  // 语义评估队列：规则判为提问的分组代表（trim 后文本最早一条）中，时间窗内尚未评估的条目。
  // 未评估过，或上次 failed 且未标记重试（prompt_version 不以 :r1 结尾）→ 允许重试一次；重复提问共享该组评估。
  const unassessedQuestionGroupsStmt = db.prepare(`
    SELECT q.meeting_id AS meetingId, q.id AS questionId, q.sequence AS sequence, q.text AS text,
      COALESCE(json_extract(m.state, '$.topic'), '') AS topic,
      EXISTS (
        SELECT 1 FROM interaction_question_assessments a
        WHERE a.meeting_id = q.meeting_id AND a.question_id = q.id AND a.status = 'failed'
      ) AS retry
    FROM interaction_questions q
    JOIN meetings m ON m.id = q.meeting_id
    WHERE q.created_at >= $since
      AND COALESCE(json_extract(m.state, '$.phase'), '') IN ('running', 'paused')
      AND is_question_intent(q.text) = 1
      AND q.sequence = (
        SELECT MIN(q2.sequence) FROM interaction_questions q2
        WHERE q2.meeting_id = q.meeting_id AND is_question_intent(q2.text) = 1
          AND trim(q2.text, $whitespace) = trim(q.text, $whitespace)
      )
      AND NOT EXISTS (
        SELECT 1 FROM interaction_question_assessments a
        WHERE a.meeting_id = q.meeting_id AND a.question_id = q.id
          AND (a.status = 'done' OR (a.status = 'failed' AND a.prompt_version LIKE '%:r1'))
      )
    ORDER BY q.created_at, q.sequence LIMIT $limit
  `);
  // 评估按 (meeting_id, question_id) 唯一：done 可回填展示，failed 只作降级标记不参与排序。
  const saveAssessmentStmt = db.prepare(`
    INSERT INTO interaction_question_assessments
      (meeting_id, question_id, status, intent, value, topic, reason, model, prompt_version, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(meeting_id, question_id) DO UPDATE SET status = excluded.status, intent = excluded.intent,
      value = excluded.value, topic = excluded.topic, reason = excluded.reason,
      model = excluded.model, prompt_version = excluded.prompt_version, created_at = excluded.created_at
  `);
  const doneAssessmentsStmt = db.prepare(
    "SELECT question_id AS questionId, intent, value FROM interaction_question_assessments WHERE meeting_id = ? AND status = 'done'");
  const allMessages = db.prepare(`
    SELECT ${questionColumns} FROM interaction_questions WHERE meeting_id = ? ORDER BY sequence DESC LIMIT ?
  `);
  // ---- AI 学伴：每场设置、提问回复、入场欢迎 ----
  const readBotSettings = db.prepare(`
    SELECT enabled, name, welcome_enabled AS welcomeEnabled, reply_enabled AS replyEnabled
    FROM interaction_bot_settings WHERE meeting_id = ?
  `);
  const writeBotSettings = db.prepare(`
    INSERT INTO interaction_bot_settings (meeting_id, enabled, name, welcome_enabled, reply_enabled, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(meeting_id) DO UPDATE SET enabled = excluded.enabled, name = excluded.name,
      welcome_enabled = excluded.welcome_enabled, reply_enabled = excluded.reply_enabled, updated_at = excluded.updated_at
  `);
  const insertBotReply = db.prepare(`
    INSERT OR IGNORE INTO interaction_bot_replies
      (id, meeting_id, question_id, question_sequence, author_name, text, status, error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const readBotReplies = db.prepare(`
    SELECT question_id AS questionId, author_name AS authorName, text, status, error, created_at AS createdAt
    FROM interaction_bot_replies WHERE meeting_id = ?
  `);
  const countBotReplies = db.prepare('SELECT COUNT(*) AS count FROM interaction_bot_replies WHERE meeting_id = ?');
  const hasBotReplyStmt = db.prepare('SELECT 1 FROM interaction_bot_replies WHERE meeting_id = ? AND question_id = ?');
  const botReplyStatusStmt = db.prepare('SELECT status FROM interaction_bot_replies WHERE meeting_id = ? AND question_id = ?');
  const replaceFailedBotReplyStmt = db.prepare(`
    UPDATE interaction_bot_replies SET author_name = ?, text = ?, status = 'done', error = NULL, updated_at = ?
    WHERE meeting_id = ? AND question_id = ? AND status = 'failed'
  `);
  const botReplyRevision = db.prepare('SELECT COALESCE(MAX(seq), 0) AS revision FROM interaction_bot_replies WHERE meeting_id = ?');
  const pendingWelcomeStmt = db.prepare(`
    SELECT author_name AS authorName, text FROM interaction_bot_welcomes
    WHERE meeting_id = ? AND participant_id = ? AND delivered_at IS NULL
  `);
  const hasWelcomeStmt = db.prepare('SELECT 1 FROM interaction_bot_welcomes WHERE meeting_id = ? AND participant_id = ?');
  const insertWelcome = db.prepare(`
    INSERT OR IGNORE INTO interaction_bot_welcomes (meeting_id, participant_id, author_name, text, delivered_at, created_at)
    VALUES (?, ?, ?, ?, NULL, ?)
  `);
  const ackWelcomeStmt = db.prepare(`
    UPDATE interaction_bot_welcomes SET delivered_at = ? WHERE meeting_id = ? AND participant_id = ? AND delivered_at IS NULL
  `);
  const welcomeCountStmt = db.prepare('SELECT COUNT(*) AS count FROM interaction_bot_welcomes WHERE meeting_id = ?');
  const recentBotReplies = db.prepare(`
    SELECT author_name AS authorName, text, status, error, created_at AS createdAt
    FROM interaction_bot_replies WHERE meeting_id = ? ORDER BY seq DESC LIMIT ?
  `);
  const recentBotWelcomes = db.prepare(`
    SELECT author_name AS authorName, text, created_at AS createdAt
    FROM interaction_bot_welcomes WHERE meeting_id = ? ORDER BY created_at DESC LIMIT ?
  `);
  // 讲台互动展示用的入场欢迎（按时间升序）；手机端仍走欢迎卡，不从这里取。
  const readBotWelcomes = db.prepare(`
    SELECT participant_id AS participantId, author_name AS authorName, text, created_at AS createdAt
    FROM interaction_bot_welcomes WHERE meeting_id = ? ORDER BY created_at
  `);
  // ---- 鲁宝宝阶段小结 ----
  const readBotSummaries = db.prepare(`
    SELECT id, author_name AS authorName, text, from_ms AS fromMs, to_ms AS toMs, created_at AS createdAt
    FROM interaction_bot_summaries WHERE meeting_id = ? AND status = 'done' ORDER BY seq
  `);
  const insertBotSummary = db.prepare(`
    INSERT OR IGNORE INTO interaction_bot_summaries
      (id, meeting_id, author_name, text, status, from_ms, to_ms, created_at)
    VALUES (?, ?, ?, ?, 'done', ?, ?, ?)
  `);
  const countBotSummariesStmt = db.prepare("SELECT COUNT(*) AS count FROM interaction_bot_summaries WHERE meeting_id = ? AND status = 'done'");
  const latestBotSummaryStmt = db.prepare(`
    SELECT to_ms AS toMs, created_at AS createdAt FROM interaction_bot_summaries
    WHERE meeting_id = ? AND status = 'done' ORDER BY seq DESC LIMIT 1
  `);
  const recentBotSummaries = db.prepare(`
    SELECT author_name AS authorName, text, created_at AS createdAt
    FROM interaction_bot_summaries WHERE meeting_id = ? ORDER BY seq DESC LIMIT ?
  `);
  // ---- 鲁宝宝主动发文（观点分享 / 课堂提问）----
  const insertBotPost = db.prepare(`
    INSERT OR IGNORE INTO interaction_bot_posts
      (id, meeting_id, kind, author_name, text, evidence_json, evidence_key, covered_from_ms, covered_to_ms, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'done', ?)
  `);
  const readBotPostsStmt = db.prepare(`
    SELECT id, kind, author_name AS authorName, text, evidence_json AS evidenceJson, evidence_key AS evidenceKey,
      covered_from_ms AS coveredFromMs, covered_to_ms AS coveredToMs, created_at AS createdAt
    FROM interaction_bot_posts WHERE meeting_id = ? AND status = 'done' ORDER BY seq
  `);
  const recentBotPostsStmt = db.prepare(`
    SELECT id, kind, author_name AS authorName, text, evidence_json AS evidenceJson, evidence_key AS evidenceKey,
      covered_from_ms AS coveredFromMs, covered_to_ms AS coveredToMs, created_at AS createdAt
    FROM interaction_bot_posts WHERE meeting_id = ? AND status = 'done' ORDER BY seq DESC LIMIT ?
  `);
  const recentBotPostActivityStmt = db.prepare(`
    SELECT kind, author_name AS authorName, text, created_at AS createdAt
    FROM interaction_bot_posts WHERE meeting_id = ? AND status = 'done' ORDER BY seq DESC LIMIT ?
  `);
  const botPostKindCounts = db.prepare(`
    SELECT kind, COUNT(*) AS count FROM interaction_bot_posts
    WHERE meeting_id = ? AND status = 'done' GROUP BY kind
  `);
  const botPostCountStmt = db.prepare("SELECT COUNT(*) AS count FROM interaction_bot_posts WHERE meeting_id = ? AND status = 'done'");
  const botPostsCoveredUntilStmt = db.prepare(`
    SELECT COALESCE(MAX(covered_to_ms), 0) AS coveredUntil FROM interaction_bot_posts
    WHERE meeting_id = ? AND status = 'done'
  `);
  // 现场流只需要最近一段真实消息：多取一些再按过滤规则截取最近 limit 条可见发言。
  const liveMessages = db.prepare(`
    SELECT id, sequence, text, created_at AS createdAt, author_name AS authorName, author_avatar AS authorAvatar,
      participant_id AS participantId
    FROM interaction_questions WHERE meeting_id = ? ORDER BY sequence DESC LIMIT ?
  `);
  const votedIdsStmt = db.prepare('SELECT question_id FROM interaction_question_votes WHERE meeting_id = ? AND participant_id = ?');
  // ---- 举手提问：队列状态与入口开关（040） ----
  const readRaiseSetting = db.prepare('SELECT raise_enabled AS raiseEnabled FROM interaction_entry_settings WHERE meeting_id = ?');
  const writeRaiseSetting = db.prepare(`
    INSERT INTO interaction_entry_settings (meeting_id, raise_enabled, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(meeting_id) DO UPDATE SET raise_enabled = excluded.raise_enabled, updated_at = excluded.updated_at
  `);
  const readRaisedQueue = db.prepare(`
    SELECT participant_id AS participantId, author_name AS authorName, author_avatar AS authorAvatar, raised_at AS raisedAt
    FROM interaction_raises WHERE meeting_id = ? AND state = 'raised' ORDER BY raised_at, participant_id
  `);
  const readRaise = db.prepare(`
    SELECT participant_id AS participantId, author_name AS authorName, author_avatar AS authorAvatar, raised_at AS raisedAt
    FROM interaction_raises WHERE meeting_id = ? AND participant_id = ?
  `);
  const upsertRaise = db.prepare(`
    INSERT INTO interaction_raises (meeting_id, participant_id, author_name, author_avatar, raised_at, state, updated_at)
    VALUES (?, ?, ?, ?, ?, 'raised', ?)
    ON CONFLICT(meeting_id, participant_id) DO UPDATE SET
      author_name = excluded.author_name,
      author_avatar = excluded.author_avatar,
      raised_at = CASE WHEN interaction_raises.state = 'raised' THEN interaction_raises.raised_at ELSE excluded.raised_at END,
      state = 'raised',
      updated_at = excluded.updated_at
  `);
  const lowerRaiseStmt = db.prepare(`
    UPDATE interaction_raises SET state = 'cleared', updated_at = ? WHERE meeting_id = ? AND participant_id = ? AND state = 'raised'
  `);
  const clearRaisesStmt = db.prepare(`
    UPDATE interaction_raises SET state = 'cleared', updated_at = ? WHERE meeting_id = ? AND state = 'raised'
  `);
  const answerRaiseStmt = db.prepare(`
    UPDATE interaction_raises SET state = 'answered', updated_at = ? WHERE meeting_id = ? AND participant_id = ? AND state = 'raised'
  `);
  const raisedCountStmt = db.prepare("SELECT COUNT(*) AS count FROM interaction_raises WHERE meeting_id = ? AND state = 'raised'");
  // ---- 现场同学互动率：发言条数 + 收到的他人点赞 + 本场曾举手（一次记 1 分，放下/清空不丢分） ----
  const activityMessagesStmt = db.prepare(`
    SELECT participant_id AS participantId, COUNT(*) AS count FROM interaction_questions
    WHERE meeting_id = ? GROUP BY participant_id
  `);
  const activityLikesStmt = db.prepare(`
    SELECT q.participant_id AS participantId, COUNT(*) AS count
    FROM interaction_question_votes v
    JOIN interaction_questions q ON q.meeting_id = v.meeting_id AND q.id = v.question_id
    WHERE v.meeting_id = ? AND v.participant_id <> q.participant_id
    GROUP BY q.participant_id
  `);
  const activityRaisesStmt = db.prepare(`
    SELECT participant_id AS participantId FROM interaction_raises
    WHERE meeting_id = ? GROUP BY participant_id
  `);

  function raiseEnabledOf(id: string): boolean {
    // 举手已内化为上课中的基础能力：默认开启；旧版控台关闭过的记录仍按关闭处理（接口保留兼容）。
    const row = readRaiseSetting.get(id) as { raiseEnabled: number } | undefined;
    return row ? !!row.raiseEnabled : true;
  }

  function toRaise(row: Record<string, SQLOutputValue>): InteractionRaise {
    const authorName = typeof row.authorName === 'string' && row.authorName.trim() ? row.authorName.trim() : '同学';
    const authorAvatar = isAvatarAsset(row.authorAvatar) ? row.authorAvatar : undefined;
    return {
      participantId: row.participantId as string,
      authorName,
      raisedAt: row.raisedAt as number,
      ...(authorAvatar ? { authorAvatar } : {}),
    };
  }

  function listRaisesOf(id: string, participantId?: string): InteractionRaise[] {
    return (readRaisedQueue.all(id) as Array<Record<string, SQLOutputValue>>).map(row => {
      const raise = toRaise(row);
      return participantId === undefined ? raise : { ...raise, mine: raise.participantId === participantId };
    });
  }

  function publicMeeting(id: string): PublicInteractionMeeting {
    const row = readPublic.get(id);
    if (!row) throw new InteractionError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
    return { id, topic: row.topic as string, speaker: row.speaker as string, phase: row.phase as PublicInteractionMeeting['phase'] };
  }

  /**
   * 课间休息只读、结束后只读：只有上课中（running）接收提问、点赞与举手。
   * 课间另放行「心得感悟」（非提问意图的发言），提问意图仍返回 409 课间提示。
   */
  function writableMeeting(id: string): PublicInteractionMeeting {
    const meeting = publicMeeting(id);
    if (meeting.phase === 'running') return meeting;
    if (meeting.phase === 'paused') {
      throw new InteractionError(409, 'INTERACTION_PAUSED', '课间休息中，上课后再提交。');
    }
    throw new InteractionError(410, 'INTERACTION_ENDED', '本场会议已结束，不能再提交。');
  }

  /** 提交阶段的阶段校验：课间允许发心得感悟，提问意图仍拒绝；结束一律拒绝。 */
  function submitMeeting(id: string, text: string): PublicInteractionMeeting {
    const meeting = publicMeeting(id);
    if (meeting.phase === 'running') return meeting;
    if (meeting.phase === 'paused') {
      if (!isQuestionIntent(text)) return meeting;
      throw new InteractionError(409, 'INTERACTION_PAUSED', '课间休息中，上课后再提问；心得感悟可以继续发送。');
    }
    throw new InteractionError(410, 'INTERACTION_ENDED', '本场会议已结束，不能再提交。');
  }

  /** 会后只读：已归档会议仍可查看纪要，但不开放提问/弹幕等写入。 */
  function visibleReadMeeting(id: string): PublicInteractionMeeting {
    const row = readVisibleDetail.get(id);
    if (!row) throw new InteractionError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
    return { id, topic: row.topic as string, speaker: row.speaker as string, phase: row.phase as PublicInteractionMeeting['phase'] };
  }

  function requireVisibleMeeting(id: string) {
    if (!visibleMeeting.get(id)) throw new InteractionError(404, 'NOT_FOUND', '找不到该场会议。');
  }

  function parseDirectorIds(value: unknown): string[] {
    try {
      const parsed = JSON.parse(String(value)) as unknown;
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
    } catch {
      return [];
    }
  }

  function directorOf(id: string): InteractionDirector {
    const row = readDirectorRow.get(id) as { pinned: string; hidden: string; revision: number } | undefined;
    if (!row) return { pinned: [], hidden: [], revision: 0 };
    return { pinned: parseDirectorIds(row.pinned), hidden: parseDirectorIds(row.hidden), revision: row.revision };
  }

  function activityRevision(id: string): number {
    const questionRev = (lastSequence.get(id)?.revision as number) ?? 0;
    const botRev = ((botReplyRevision.get(id)?.revision as number) ?? 0) + ((welcomeCountStmt.get(id)?.count as number) ?? 0)
      + ((countBotSummariesStmt.get(id)?.count as number) ?? 0) + ((botPostCountStmt.get(id)?.count as number) ?? 0);
    const raiseRev = (raisedCountStmt.get(id)?.count as number) ?? 0;
    return questionRev + ((latestVoteRevision.get(id)?.revision as number) ?? 0) + directorOf(id).revision + botRev + raiseRev;
  }

  function settingsOf(id: string): InteractionBotSettings {
    const row = readBotSettings.get(id) as { enabled: number; name: string; welcomeEnabled: number; replyEnabled: number } | undefined;
    return row
      ? { enabled: !!row.enabled, name: row.name, welcomeEnabled: !!row.welcomeEnabled, replyEnabled: !!row.replyEnabled }
      : { enabled: false, name: botDefaultName, welcomeEnabled: true, replyEnabled: true };
  }

  /** 已完成（done）的学伴回复，按提问 id 索引；生成失败的不参与展示。 */
  function doneBotReplies(id: string): Map<string, InteractionBotReply> {
    const replies = new Map<string, InteractionBotReply>();
    for (const row of readBotReplies.all(id) as Array<Record<string, SQLOutputValue>>) {
      if (row.status === 'done') replies.set(row.questionId as string, { authorName: row.authorName as string, text: row.text as string });
    }
    return replies;
  }

  /**
   * 鲁宝宝的独立发言：已完成的提问回复（文本以 @提问人 开头）与阶段小结，按生成时间升序。
   * 传入 allowedQuestionIds 时只保留这些提问的回复（讲台展示按已展示提问过滤）。
   */
  function botMessagesOf(id: string, allowedQuestionIds?: Set<string>, includeWelcome = false): InteractionBotMessage[] {
    const messages: InteractionBotMessage[] = [];
    if (includeWelcome) {
      for (const row of readBotWelcomes.all(id) as Array<Record<string, SQLOutputValue>>) {
        messages.push({
          id: `welcome:${row.participantId as string}`, kind: 'welcome', authorName: row.authorName as string,
          text: row.text as string, createdAt: row.createdAt as number,
        });
      }
    }
    for (const row of readBotReplies.all(id) as Array<Record<string, SQLOutputValue>>) {
      if (row.status !== 'done') continue;
      const questionId = row.questionId as string;
      if (allowedQuestionIds && !allowedQuestionIds.has(questionId)) continue;
      messages.push({
        id: `reply:${questionId}`, kind: 'reply', authorName: row.authorName as string, text: row.text as string,
        createdAt: row.createdAt as number, questionId,
      });
    }
    for (const row of readBotSummaries.all(id) as Array<Record<string, SQLOutputValue>>) {
      messages.push({
        id: `summary:${row.id as string}`, kind: 'summary', authorName: row.authorName as string,
        text: row.text as string, createdAt: row.createdAt as number,
      });
    }
    // 主动发文（观点 / 提问）不属于任何提问的回复：allowedQuestionIds 只过滤 reply，不过滤它们。
    for (const post of readBotPostsOf(id)) {
      const atMs = post.evidence[0]?.startMs;
      messages.push({
        id: `post:${post.id}`, kind: post.kind, authorName: post.authorName, text: post.text,
        createdAt: post.createdAt, ...(atMs !== undefined ? { atMs } : {}),
      });
    }
    return messages.sort((a, b) => a.createdAt - b.createdAt);
  }

  function parseBotPostRow(row: Record<string, SQLOutputValue>): BotPostRecord {
    let evidence: BotPostEvidence[] = [];
    if (typeof row.evidenceJson === 'string') {
      try {
        const parsed = JSON.parse(row.evidenceJson) as unknown;
        if (Array.isArray(parsed)) {
          evidence = parsed.flatMap(entry => {
            if (!entry || typeof entry !== 'object') return [];
            const record = entry as Record<string, unknown>;
            if (typeof record.quote !== 'string' || typeof record.startMs !== 'number' || typeof record.endMs !== 'number') return [];
            const segmentIds = Array.isArray(record.segmentIds) ? record.segmentIds.filter((id): id is string => typeof id === 'string') : [];
            return [{ quote: record.quote, startMs: record.startMs, endMs: record.endMs, segmentIds }];
          });
        }
      } catch {
        evidence = [];
      }
    }
    return {
      id: row.id as string,
      kind: row.kind === 'question' ? 'question' : 'share',
      authorName: row.authorName as string,
      text: row.text as string,
      evidence,
      evidenceKey: typeof row.evidenceKey === 'string' ? row.evidenceKey : '',
      coveredFromMs: row.coveredFromMs as number,
      coveredToMs: row.coveredToMs as number,
      createdAt: row.createdAt as number,
    };
  }

  function readBotPostsOf(id: string): BotPostRecord[] {
    return (readBotPostsStmt.all(id) as Array<Record<string, SQLOutputValue>>).map(parseBotPostRow);
  }

  /** 鲁宝宝主动提出的「课堂提问」：与学生的提问一起进入高频问题榜单与大屏展示。 */
  function botQuestionPostsOf(id: string): BotPostRecord[] {
    return readBotPostsOf(id).filter(post => post.kind === 'question');
  }

  function votedIdsOf(id: string, participantId: string): string[] {
    return (votedIdsStmt.all(id, participantId) as Array<Record<string, SQLOutputValue>>).map(row => row.question_id as string);
  }

  function voteCountsOf(id: string): Map<string, number> {
    const counts = new Map<string, number>();
    for (const row of voteCountsStmt.all(id) as Array<Record<string, SQLOutputValue>>) {
      counts.set(row.id as string, row.count as number);
    }
    return counts;
  }

  function authorOf(row: Record<string, SQLOutputValue>) {
    const authorName = typeof row.authorName === 'string' ? row.authorName.trim() : '';
    const authorAvatar = isAvatarAsset(row.authorAvatar) ? row.authorAvatar : undefined;
    return {
      ...(authorName ? { authorName } : {}),
      ...(authorAvatar ? { authorAvatar } : {}),
    };
  }

  /** 展示文本压成单行；原文仍完整保存在互动记录里。 */
  const singleLine = (text: string) => text.replace(/\s+/g, ' ').trim();
  // 与 SQLite trim(text, $whitespace) 完全一致的 JS 版本，用于把一条发言映射回它的提问分组。
  const trimCharSet = new Set([...trimWhitespace]);
  function sqlTrim(text: string): string {
    let start = 0;
    let end = text.length;
    while (start < end && trimCharSet.has(text[start]!)) start += 1;
    while (end > start && trimCharSet.has(text[end - 1]!)) end -= 1;
    return text.slice(start, end);
  }

  type RankedQuestion = { id: string; sequence: number; text: string; createdAt: number; authorName?: string;
    authorAvatar?: AvatarAsset; participantCount: number; bot?: true;
    /** 语义评估分（无评估/失败按中性 50），仅同人数排序时作为次要信号。 */
    value: number;
    /** 低价值且无第二人支持、未置顶：不占大屏高频条默认位，仍保留在聊天流/手机/控台。 */
    demoted: boolean;
  };

  /** 默认展示：提问按置顶优先、支持人数降序、先问在前；心得置顶优先、其余按时间先后。隐藏分组不参与。 */
  function buildDisplay(id: string): InteractionDisplay {
    const { pinned, hidden } = directorOf(id);
    const hiddenSet = new Set(hidden);
    const pinnedIndex = new Map(pinned.map((groupId, index) => [groupId, index]));
    const counts = new Map<string, number>();
    for (const row of questionGroupCounts.all({ $meetingId: id, $whitespace: trimWhitespace }) as Array<Record<string, SQLOutputValue>>) {
      counts.set(row.groupText as string, row.count as number);
    }
    const assessments = new Map<string, { intent: string; value: number }>();
    for (const row of doneAssessmentsStmt.all(id) as Array<Record<string, SQLOutputValue>>) {
      assessments.set(row.questionId as string, { intent: row.intent as string, value: row.value as number });
    }
    const ranked: RankedQuestion[] = [];
    const groupIdByText = new Map<string, string>();
    for (const row of questionGroups.all({ $meetingId: id, $whitespace: trimWhitespace }) as Array<Record<string, SQLOutputValue>>) {
      const groupId = row.id as string;
      groupIdByText.set(row.groupText as string, groupId);
      if (hiddenSet.has(groupId)) continue;
      const participantCount = Math.max(1, counts.get(row.groupText as string) ?? 1);
      const assessment = assessments.get(groupId);
      ranked.push({
        id: groupId, sequence: row.sequence as number, text: singleLine(row.text as string),
        createdAt: row.createdAt as number, ...authorOf(row), participantCount,
        value: assessment?.value ?? assessmentNeutralValue,
        // 降权只作用于「单人且未置顶」：≥2 人支持（热度）或置顶可压过模型低分。
        demoted: isLowValueAssessment(assessment) && participantCount < minFrequentParticipants && !pinnedIndex.has(groupId),
      });
    }
    // 鲁宝宝主动提出的课堂提问与学生提问同榜：固定 1 人关注，排在学生提问之后，可被控台置顶 / 不上屏。
    const lastStudentSequence = (lastSequence.get(id)?.revision as number) ?? 0;
    botQuestionPostsOf(id).forEach((post, index) => {
      if (hiddenSet.has(post.id)) return;
      ranked.push({
        id: post.id, sequence: lastStudentSequence + index + 1, text: singleLine(post.text),
        createdAt: post.createdAt, ...(post.authorName ? { authorName: post.authorName } : {}),
        participantCount: 1, bot: true, value: assessmentNeutralValue, demoted: false,
      });
    });
    ranked.sort((a, b) => {
      const pinnedA = pinnedIndex.get(a.id);
      const pinnedB = pinnedIndex.get(b.id);
      if (pinnedA !== undefined || pinnedB !== undefined) return (pinnedA ?? Number.MAX_SAFE_INTEGER) - (pinnedB ?? Number.MAX_SAFE_INTEGER);
      if (a.demoted !== b.demoted) return a.demoted ? 1 : -1;
      return b.participantCount - a.participantCount || b.value - a.value || a.sequence - b.sequence;
    });
    // 低分/非提问意图只影响排序（排在未降权之后），不再从高频榜剔除：与聊天流、控台、手机保持同一批提问。
    const displayedQuestions = ranked.slice(0, maxDisplayQuestions);
    const displayedQuestionIds = new Set(displayedQuestions.map(item => item.id));
    const messages = allMessages.all(id, maxMeetingQuestions).map(row => toQuestion(row as Record<string, SQLOutputValue>));
    const voteCounts = voteCountsOf(id);
    const reflectionsAll: Array<{ item: InteractionDisplayItem; sequence: number }> = [];
    for (const message of messages) {
      if (isQuestionIntent(message.text) || isReflectionHidden(message.text) || hiddenSet.has(message.id)) continue;
      reflectionsAll.push({
        sequence: message.sequence,
        item: {
          id: message.id, kind: 'reflection', text: singleLine(message.text), createdAt: message.createdAt,
          ...(message.authorName ? { authorName: message.authorName } : {}),
          ...(message.authorAvatar ? { authorAvatar: message.authorAvatar } : {}),
          // 心得点赞人数（不含默认支持）；0 表示还没有人点赞。
          participantCount: voteCounts.get(message.id) ?? 0,
          pinned: pinnedIndex.has(message.id),
        },
      });
    }
    const pinnedReflections = reflectionsAll.filter(entry => entry.item.pinned)
      .sort((a, b) => (pinnedIndex.get(a.item.id) ?? 0) - (pinnedIndex.get(b.item.id) ?? 0));
    const restReflections = reflectionsAll.filter(entry => !entry.item.pinned)
      .sort((a, b) => a.sequence - b.sequence)
      .slice(-Math.max(0, maxDisplayReflections - pinnedReflections.length));
    const reflections = [...pinnedReflections, ...restReflections].map(entry => entry.item);
    const displayedReflectionIds = new Set(reflections.map(item => item.id));

    // 学伴回复跟着它回答的那条发言走：提问组内的任意一条（含重复提问）或一条心得都可能被语音点名回答，
    // 只要该发言仍在展示就展示回复；隐藏分组 / 隐藏心得 / 未进展示上限的发言不展示。避免「已生成回复却在大屏消失」。
    const replies = doneBotReplies(id);
    const allowedReplyQuestions = new Set<string>();
    const groupReply = new Map<string, InteractionBotReply>();
    for (const message of messages) {
      const questionIntent = isQuestionIntent(message.text);
      const groupId = questionIntent ? (groupIdByText.get(sqlTrim(message.text)) ?? message.id) : message.id;
      if (questionIntent ? !displayedQuestionIds.has(groupId) : !displayedReflectionIds.has(message.id)) continue;
      allowedReplyQuestions.add(message.id);
      const reply = replies.get(message.id);
      if (reply && (groupId === message.id || !groupReply.has(groupId))) groupReply.set(groupId, reply);
    }
    const questions: InteractionDisplayItem[] = displayedQuestions.map(item => {
      const botReply = item.bot ? undefined : (replies.get(item.id) ?? groupReply.get(item.id));
      return {
        id: item.id, kind: 'question', text: item.text, createdAt: item.createdAt,
        ...(item.authorName ? { authorName: item.authorName } : {}),
        ...(item.authorAvatar ? { authorAvatar: item.authorAvatar } : {}),
        participantCount: item.participantCount, pinned: pinnedIndex.has(item.id),
        ...(item.bot ? { bot: true as const } : {}),
        ...(botReply ? { botReply } : {}),
      };
    });
    // 现场互动聊天流：最近 120 条真实发言（提问与心得按时间混排），不受高频/心得展示上限影响；
    // 同一问题重复提问逐条保留，大屏按聊天框滚动展示。
    const chatLimit = 120;
    const stream: InteractionDisplayItem[] = [];
    for (const message of messages) {
      const text = message.text;
      if (isReflectionHidden(text)) continue;
      const questionIntent = isQuestionIntent(text);
      const groupId = questionIntent ? (groupIdByText.get(sqlTrim(text)) ?? message.id) : message.id;
      if (hiddenSet.has(groupId) || hiddenSet.has(message.id)) continue;
      stream.push({
        id: message.id, kind: questionIntent ? 'question' : 'reflection', text: singleLine(text), createdAt: message.createdAt,
        ...(message.authorName ? { authorName: message.authorName } : {}),
        ...(message.authorAvatar ? { authorAvatar: message.authorAvatar } : {}),
        participantCount: questionIntent ? Math.max(1, counts.get(sqlTrim(text)) ?? 1) : voteCounts.get(message.id) ?? 0,
        pinned: pinnedIndex.has(groupId) || pinnedIndex.has(message.id),
      });
      if (stream.length >= chatLimit) break;
    }
    stream.reverse();
    // 鲁宝宝主动发文：课堂提问受导演清单控制（不上屏隐藏、置顶带标记），观点分享原样保留。
    const decorateBotMessages = (list: InteractionBotMessage[]): InteractionBotMessage[] => list.flatMap(item => {
      if (!item.id.startsWith('post:')) return [item];
      const postId = item.id.slice(5);
      if (hiddenSet.has(postId)) return [];
      return item.kind === 'question' && pinnedIndex.has(postId) ? [{ ...item, pinned: true }] : [item];
    });
    const botMessages = decorateBotMessages(botMessagesOf(id, allowedReplyQuestions, true));
    // 结束后的画布不再展示举手区；开关关闭时也返回队列（记录保留），由前端按 raiseEnabled 隐藏。
    const ended = visibleReadMeeting(id).phase === 'ended';
    return {
      revision: activityRevision(id), questionTotal: ranked.length, questions, reflections, botMessages,
      stream, streamBotMessages: decorateBotMessages(botMessagesOf(id, undefined, true)),
      raises: ended ? [] : listRaisesOf(id), raiseEnabled: raiseEnabledOf(id),
    };
  }

  function cleanDirectorIds(value: unknown[], label: string): string[] {
    if (value.length > maxDirectorItems) throw new InteractionError(400, 'INVALID_DIRECTOR', `${label}内容最多 ${maxDirectorItems} 条。`);
    const seen = new Set<string>();
    for (const item of value) {
      if (typeof item !== 'string' || !uuidPattern.test(item)) throw new InteractionError(400, 'INVALID_DIRECTOR', '请检查置顶或隐藏内容。');
      seen.add(item);
    }
    return [...seen];
  }

  function rankedQuestions(id: string, offset: number, limit: number, minCount = minFrequentParticipants,
    includeBot = false): FrequentQuestionPage {
    const statement = minCount === minFrequentParticipants ? ranking : displayRanking;
    // 手机端（includeBot）需要把鲁宝宝提问并入同一榜单后统一排序分页，先取全部学生分组再在 JS 合并。
    const rows = statement.all({
      $meetingId: id, $whitespace: trimWhitespace,
      $limit: includeBot ? maxMeetingQuestions + 10 : limit + 1,
      $offset: includeBot ? 0 : offset, $minCount: minCount,
    });
    const groups: FrequentQuestionGroup[] = [];
    for (const row of rows) {
      if (row.firstSequence === null) break;
      groups.push({ text: row.groupText as string, firstSequence: row.firstSequence as number, participantCount: row.participantCount as number });
    }
    const revision = rows[0]?.revision as number;
    if (!includeBot) return { groups: groups.slice(0, limit), hasMore: rows.length > limit, revision };
    const botPosts = botQuestionPostsOf(id);
    const botGroups: FrequentQuestionGroup[] = botPosts.map((post, index) => ({
      text: singleLine(post.text), firstSequence: 1_000_000 + index, participantCount: 1, bot: true,
    }));
    const merged = [...groups, ...botGroups].sort((a, b) =>
      b.participantCount - a.participantCount || a.firstSequence - b.firstSequence);
    return {
      groups: merged.slice(offset, offset + limit),
      hasMore: merged.length > offset + limit,
      revision: revision + botPosts.length,
    };
  }

  type Display = { text: string; revision: number };
  let displayCache: { meetingId: string; revision: number; display: Display | undefined } | undefined;

  // 入口凭证与参会身份持久化：进程重启后复用同一 invite/qrVersion/url 与 token→participant 映射。
  const readEntry = db.prepare('SELECT invite, qr_version AS qrVersion, url, location FROM interaction_entries WHERE scope = ? AND meeting_id = ? AND closed = 0');
  const writeEntry = db.prepare(`
    INSERT INTO interaction_entries (scope, meeting_id, invite, qr_version, url, location, closed, open, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?)
    ON CONFLICT(scope, meeting_id) DO UPDATE SET invite = excluded.invite, qr_version = excluded.qr_version,
      url = excluded.url, location = excluded.location, closed = 0, open = 1, updated_at = excluded.updated_at
  `);
  const entryOpenStmt = db.prepare('UPDATE interaction_entries SET open = ?, updated_at = ? WHERE scope = ? AND meeting_id = ?');
  const readEntryOpen = db.prepare('SELECT 1 AS open FROM interaction_entries WHERE scope = ? AND meeting_id = ? AND closed = 0 AND open = 1');
  const closeEntryStmt = db.prepare('UPDATE interaction_entries SET closed = 1, updated_at = ? WHERE scope = ? AND meeting_id = ?');
  const readIdentities = db.prepare(`SELECT token_digest AS tokenDigest, participant_id AS participantId,
    profile, student_id AS studentId FROM interaction_identities WHERE scope = ? AND meeting_id = ?`);
  const readIdentity = db.prepare(`SELECT token_digest AS tokenDigest, participant_id AS participantId,
    profile, student_id AS studentId FROM interaction_identities WHERE scope = ? AND meeting_id = ? AND token_digest = ?`);
  const writeIdentity = db.prepare(`
    INSERT INTO interaction_identities (scope, meeting_id, token_digest, participant_id, profile, student_id)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope, meeting_id, token_digest) DO UPDATE SET participant_id = excluded.participant_id,
      profile = excluded.profile, student_id = excluded.student_id
  `);
  const clearIdentitiesStmt = db.prepare('DELETE FROM interaction_identities WHERE scope = ? AND meeting_id = ?');
  const readIdentityByIp = db.prepare(`
    SELECT i.token_digest AS tokenDigest, i.participant_id AS participantId, i.profile, i.student_id AS studentId
    FROM interaction_ip_identities m
    JOIN interaction_identities i ON i.scope = m.scope AND i.meeting_id = m.meeting_id AND i.token_digest = m.token_digest
    WHERE m.scope = ? AND m.meeting_id = ? AND m.ip = ?
  `);
  const writeIdentityIp = db.prepare(`
    INSERT INTO interaction_ip_identities (scope, meeting_id, ip, token_digest, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(scope, meeting_id, ip) DO UPDATE SET token_digest = excluded.token_digest, updated_at = excluded.updated_at
  `);
  const clearIpIdentitiesStmt = db.prepare('DELETE FROM interaction_ip_identities WHERE scope = ? AND meeting_id = ?');
  type PersistedEntry = { invite: string; qrVersion: string; url: string; location: string };
  type PersistedIdentity = { tokenDigest: string; participantId: string; profile?: ParticipantProfile; studentId?: string };

  return {
    // ---- 互动入口持久化 ----
    loadEntry(scope: string, meetingId: string): PersistedEntry | null {
      const row = readEntry.get(scope, meetingId) as Record<string, SQLOutputValue> | undefined;
      if (!row) return null;
      return {
        invite: row.invite as string, qrVersion: row.qrVersion as string,
        url: row.url as string, location: row.location as string,
      };
    },
    saveEntry(scope: string, meetingId: string, entry: PersistedEntry): void {
      writeEntry.run(scope, meetingId, entry.invite, entry.qrVersion, entry.url, entry.location, now());
    },
    setEntryOpen(scope: string, meetingId: string, open: boolean): void {
      entryOpenStmt.run(open ? 1 : 0, now(), scope, meetingId);
    },
    isEntryOpen(scope: string, meetingId: string): boolean {
      return readEntryOpen.get(scope, meetingId) !== undefined;
    },
    closeEntry(scope: string, meetingId: string): void {
      closeEntryStmt.run(now(), scope, meetingId);
      clearIdentitiesStmt.run(scope, meetingId);
      clearIpIdentitiesStmt.run(scope, meetingId);
    },
    loadIdentity(scope: string, meetingId: string, tokenDigest: string): PersistedIdentity | null {
      const row = readIdentity.get(scope, meetingId, tokenDigest) as Record<string, SQLOutputValue> | undefined;
      if (!row) return null;
      const profile = typeof row.profile === 'string' ? JSON.parse(row.profile) as ParticipantProfile : undefined;
      const studentId = typeof row.studentId === 'string' ? row.studentId : undefined;
      return {
        tokenDigest: row.tokenDigest as string, participantId: row.participantId as string,
        ...(profile ? { profile } : {}), ...(studentId ? { studentId } : {}),
      };
    },
    loadIdentities(scope: string, meetingId: string): PersistedIdentity[] {
      const rows = readIdentities.all(scope, meetingId) as Array<Record<string, SQLOutputValue>>;
      return rows.map(row => {
        const profile = typeof row.profile === 'string' ? JSON.parse(row.profile) as ParticipantProfile : undefined;
        const studentId = typeof row.studentId === 'string' ? row.studentId : undefined;
        return {
          tokenDigest: row.tokenDigest as string, participantId: row.participantId as string,
          ...(profile ? { profile } : {}), ...(studentId ? { studentId } : {}),
        };
      });
    },
    saveIdentity(scope: string, meetingId: string, identity: PersistedIdentity): void {
      writeIdentity.run(scope, meetingId, identity.tokenDigest, identity.participantId,
        identity.profile ? JSON.stringify(identity.profile) : null, identity.studentId ?? null);
    },
    /** 按来源 IP 读取该 IP 上次已确认身份（仅局域网入口写入）；找不到或身份已清除返回 null。 */
    loadIdentityByIp(scope: string, meetingId: string, ip: string): PersistedIdentity | null {
      if (!ip) return null;
      const row = readIdentityByIp.get(scope, meetingId, ip) as Record<string, SQLOutputValue> | undefined;
      if (!row) return null;
      const profile = typeof row.profile === 'string' ? JSON.parse(row.profile) as ParticipantProfile : undefined;
      const studentId = typeof row.studentId === 'string' ? row.studentId : undefined;
      return {
        tokenDigest: row.tokenDigest as string, participantId: row.participantId as string,
        ...(profile ? { profile } : {}), ...(studentId ? { studentId } : {}),
      };
    },
    saveIdentityIp(scope: string, meetingId: string, ip: string, tokenDigest: string): void {
      if (!ip) return;
      writeIdentityIp.run(scope, meetingId, ip, tokenDigest, now());
    },
    publicMeeting,
    visibleReadMeeting,

    /** 现场同学互动分与总分：发言（提问+心得）每条 1 分、收到他人点赞每个 1 分、本场曾举手 1 分。 */
    interactionActivity(id: string): { scores: Map<string, number>; total: number } {
      const scores = new Map<string, number>();
      const add = (participantId: string, count: number) => {
        if (!participantId || count <= 0) return;
        scores.set(participantId, (scores.get(participantId) ?? 0) + count);
      };
      for (const row of activityMessagesStmt.all(id) as Array<Record<string, SQLOutputValue>>) {
        add(row.participantId as string, row.count as number);
      }
      for (const row of activityLikesStmt.all(id) as Array<Record<string, SQLOutputValue>>) {
        add(row.participantId as string, row.count as number);
      }
      for (const row of activityRaisesStmt.all(id) as Array<Record<string, SQLOutputValue>>) {
        add(row.participantId as string, 1);
      }
      let total = 0;
      for (const score of scores.values()) total += score;
      return { scores, total };
    },

    /** 本场已提交作业的去重人数，学习生与随堂作业合并计数。 */
    submittedCount(id: string): number {
      return countSubmitted(id);
    },

    /** 举手能力（内化能力，默认开启；控台不再提供开关，持久化仅供兼容旧接口）。 */
    raiseEnabled(id: string): boolean {
      return raiseEnabledOf(id);
    },

    /** 兼容旧接口的举手设置写入；结束后只读。 */
    setRaiseEnabled(id: string, enabled: boolean): boolean {
      if (typeof enabled !== 'boolean') throw new InteractionError(400, 'INVALID_RAISE', '举手设置无效。');
      return transaction(db, () => {
        const meeting = visibleReadMeeting(id);
        if (meeting.phase === 'ended') {
          throw new InteractionError(410, 'INTERACTION_ENDED', '本场会议已结束，不能再修改举手设置。');
        }
        writeRaiseSetting.run(id, enabled ? 1 : 0, now());
        return enabled;
      });
    },

    /** 手机举手：仅已确认身份且上课中可举手；重复举手幂等并保留原排队位。 */
    raiseHand(id: string, participantId: string, authorName: string, authorAvatar?: AvatarAsset): InteractionRaise {
      const name = typeof authorName === 'string' ? authorName.trim().slice(0, 24) : '';
      if (!name) throw new InteractionError(403, 'INTERACTION_RAISE_IDENTITY', '请先确认身份后再举手。');
      const avatar = isAvatarAsset(authorAvatar) ? authorAvatar : undefined;
      return transaction(db, () => {
        writableMeeting(id);
        if (!raiseEnabledOf(id)) throw new InteractionError(403, 'INTERACTION_RAISE_DISABLED', '本场未开启举手提问。');
        const at = now();
        upsertRaise.run(id, participantId, name, avatar ?? null, at, at);
        return toRaise(readRaise.get(id, participantId) as Record<string, SQLOutputValue>);
      });
    },

    /** 手机放下举手：只处理仍处于 raised 的记录；课间/结束不可操作。 */
    lowerHand(id: string, participantId: string): boolean {
      return transaction(db, () => {
        writableMeeting(id);
        return lowerRaiseStmt.run(now(), id, participantId).changes > 0;
      });
    },

    /** 举手队列（state='raised'，按举手先后升序）。 */
    listRaises(id: string): InteractionRaise[] {
      requireVisibleMeeting(id);
      return listRaisesOf(id);
    },

    /** 控台清空当前举手（记录标记为 cleared 保留审计，不删除行）；结束后只读。 */
    clearRaises(id: string): number {
      return transaction(db, () => {
        const meeting = visibleReadMeeting(id);
        if (meeting.phase === 'ended') {
          throw new InteractionError(410, 'INTERACTION_ENDED', '本场会议已结束，不能再清空举手。');
        }
        return Number(clearRaisesStmt.run(now(), id).changes);
      });
    },

    /** 鲁宝宝回答某位举手同学后标记已回应（语音联动调用）；队列中不再显示该同学。 */
    answeredRaise(id: string, participantId: string): boolean {
      return transaction(db, () => answerRaiseStmt.run(now(), id, participantId).changes > 0);
    },

    list(id: string, after = 0): InteractionQuestionPage {
      requireSequence(after);
      requireVisibleMeeting(id);
      const limit = interactionLimits.questionPageSize;
      const rows = list.all(id, after, limit + 1);
      return { questions: rows.slice(0, limit).map(toQuestion), hasMore: rows.length > limit };
    },

    archiveQuestions(id: string): ArchiveQuestion[] {
      requireVisibleMeeting(id);
      const replies = doneBotReplies(id);
      return list.all(id, 0, maxMeetingQuestions).map(row => {
        const question = toQuestion(row);
        const { sequence, text, createdAt } = question;
        const reply = replies.get(question.id);
        return { sequence, text, createdAt, ...(reply ? { botReply: { ...reply, ai: true as const } } : {}) };
      });
    },

    frequentQuestions(id: string, offset = 0): FrequentQuestionPage {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new InteractionError(400, 'INVALID_OFFSET', '提问排行分页位置无效。');
      requireVisibleMeeting(id);
      return rankedQuestions(id, offset, interactionLimits.questionPageSize);
    },

    /**
     * 手机端提问流：附带代表问题 id 与当前参与者点赞态，供点赞与大屏互动使用。
     * 门槛与大屏一致放宽到 ≥1：单人提问也能被他人点赞，避免真机扫码后看不到点赞入口。
     */
    frequentQuestionsForParticipant(id: string, participantId: string, offset = 0): FrequentQuestionPage {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new InteractionError(400, 'INVALID_OFFSET', '提问排行分页位置无效。');
      requireVisibleMeeting(id);
      const page = rankedQuestions(id, offset, interactionLimits.questionPageSize, 1, true);
      const voted = new Set(this.votedQuestionIds(id, participantId));
      return {
        ...page,
        groups: page.groups.map(group => {
          // 鲁宝宝提问：署名鲁宝宝、不提供点赞（没有学生提问行记录），其余字段原样透出。
          if (group.bot) return { ...group, authorName: botDefaultName, voted: false };
          const representative = questionIdBySequence.get(id, group.firstSequence) as
            { id: string; authorName?: string; authorAvatar?: string } | undefined;
          const authorName = typeof representative?.authorName === 'string' ? representative.authorName.trim() : '';
          const authorAvatar = isAvatarAsset(representative?.authorAvatar) ? representative.authorAvatar : undefined;
          return { ...group, ...(representative ? { questionId: representative.id } : {}),
            ...(authorName ? { authorName } : {}), ...(authorAvatar ? { authorAvatar } : {}),
            voted: voted.has(representative?.id ?? '') };
        }),
      };
    },

    /**
     * 手机「热门心得」：按点赞人数降序、同票先发在前，隐藏内容与敏感内容不参与。
     * 与高频问题（提问意图聚合）是两条独立榜单；只返回真实心得（非问题意图）。
     */
    frequentReflectionsForParticipant(id: string, participantId: string, offset = 0): ParticipantFrequentReflectionPage {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new InteractionError(400, 'INVALID_OFFSET', '热门心得分页位置无效。');
      requireVisibleMeeting(id);
      const { hidden } = directorOf(id);
      const hiddenSet = new Set(hidden);
      const voted = new Set(votedIdsOf(id, participantId));
      const rows = frequentReflectionsStmt.all(id, 500) as Array<Record<string, SQLOutputValue>>;
      const visible = rows.filter(row => {
        const text = typeof row.text === 'string' ? row.text : '';
        return !hiddenSet.has(row.id as string) && !isReflectionHidden(text);
      });
      const page = visible.slice(offset, offset + 11);
      return {
        items: page.slice(0, 10).map(row => {
          const authorName = typeof row.authorName === 'string' ? row.authorName.trim() : '';
          const authorAvatar = isAvatarAsset(row.authorAvatar) ? row.authorAvatar : undefined;
          return {
            id: row.id as string, text: singleLine(row.text as string), createdAt: row.createdAt as number,
            participantCount: row.participantCount as number, voted: voted.has(row.id as string),
            ...(authorName ? { authorName } : {}), ...(authorAvatar ? { authorAvatar } : {}),
          };
        }),
        hasMore: visible.length > offset + 10,
        revision: activityRevision(id),
      };
    },

    /** 语义评估队列（见 question-assessment.ts）：返回时间窗内尚未评估的提问分组代表。 */
    unassessedQuestionGroups(since: number, limit: number): PendingAssessmentQuestion[] {
      if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isFinite(since)) return [];
      const rows = unassessedQuestionGroupsStmt.all({ $since: Math.floor(since), $whitespace: trimWhitespace, $limit: Math.min(limit, 100) });
      return (rows as Array<Record<string, SQLOutputValue>>).map(row => ({
        meetingId: row.meetingId as string, questionId: row.questionId as string, sequence: row.sequence as number,
        text: row.text as string, topic: typeof row.topic === 'string' ? row.topic : '',
        ...(Number(row.retry) === 1 ? { retry: true } : {}),
      }));
    },

    /** 回填语义评估：问题须真实存在；写库同时递增展示 revision，让大屏缓存及时刷新。 */
    saveQuestionAssessment(input: {
      meetingId: string; questionId: string; status: 'done' | 'failed'; assessment?: QuestionAssessment;
      model: string; promptVersion: string;
    }): void {
      if (!questionExists.get(input.meetingId, input.questionId)) return;
      const assessment = input.status === 'done' ? input.assessment : undefined;
      transaction(db, () => {
        saveAssessmentStmt.run(input.meetingId, input.questionId, input.status, assessment?.intent ?? '',
          assessment?.value ?? 0, assessment?.topic ?? '', assessment?.reason ?? '', input.model, input.promptVersion, now());
        bumpVoteRevision.run(input.meetingId);
      });
    },

    frequentSources(id: string, firstSequence: number, after = 0): InteractionQuestionPage {
      requireSequence(firstSequence, 1);
      requireSequence(after);
      return transaction(db, () => {
        requireVisibleMeeting(id);
        const group = sourceGroup.get({ $meetingId: id, $whitespace: trimWhitespace, $firstSequence: firstSequence });
        if (!group) throw new InteractionError(404, 'QUESTION_GROUP_NOT_FOUND', '找不到该组高频问题。');
        const limit = interactionLimits.questionPageSize;
        const rows = sources.all(id, after, trimWhitespace, group.groupText as string, limit + 1);
        return { questions: rows.slice(0, limit).map(toQuestion), hasMore: rows.length > limit };
      }, false);
    },

    /**
     * 讲台展示文本（整卡方案里的互动分区）：默认展示全部提问，按置顶优先、支持人数降序取前 8 组，
     * 标注支持人数；未隐藏时始终有内容，原文不改写。心得走 display() 单独读取。
     */
    frequentDisplay(id: string): Display | undefined {
      const revision = activityRevision(id);
      if (displayCache?.meetingId === id && displayCache.revision === revision) return displayCache.display;
      const items = buildDisplay(id).questions.slice(0, maxDisplayQuestions);
      const display = items.length ? {
        text: items.map(item => `${item.text}（${item.participantCount ?? 1} 人）`).join('\n'),
        revision,
      } : undefined;
      displayCache = { meetingId: id, revision, display };
      return display;
    },

    /** 讲台「互动展示」：默认展示的提问与心得（已应用置顶/隐藏）。讲台与控台镜像都轮询它。 */
    display(id: string): InteractionDisplay {
      requireVisibleMeeting(id);
      return buildDisplay(id);
    },

    director(id: string): InteractionDirector {
      requireVisibleMeeting(id);
      return directorOf(id);
    },

    /** 控台设置置顶与隐藏清单：整表写入，变化才递增版本；结束后的会议只读。 */
    setDirector(id: string, input: { pinned: unknown[]; hidden: unknown[] }): InteractionDirector {
      const pinned = cleanDirectorIds(input.pinned, '置顶');
      const hidden = cleanDirectorIds(input.hidden, '隐藏');
      const hiddenSet = new Set(hidden);
      if (pinned.some(groupId => hiddenSet.has(groupId))) {
        throw new InteractionError(400, 'INVALID_DIRECTOR', '同一条内容不能同时置顶和隐藏。');
      }
      return transaction(db, () => {
        const meeting = visibleReadMeeting(id);
        if (meeting.phase === 'ended') {
          throw new InteractionError(410, 'INTERACTION_ENDED', '本场会议已结束，不能再调整展示内容。');
        }
        for (const groupId of [...pinned, ...hidden]) {
          if (!questionExists.get(id, groupId) && !botQuestionExists.get(id, groupId)) {
            throw new InteractionError(404, 'QUESTION_NOT_FOUND', '找不到要调整的内容。');
          }
        }
        const current = directorOf(id);
        const unchanged = current.pinned.length === pinned.length && current.hidden.length === hidden.length &&
          pinned.every((groupId, index) => current.pinned[index] === groupId) &&
          hidden.every((groupId, index) => current.hidden[index] === groupId);
        if (!unchanged) writeDirectorRow.run(id, JSON.stringify(pinned), JSON.stringify(hidden), now());
        return { pinned, hidden, revision: activityRevision(id) };
      });
    },

    /** 控台「互动」页签：全部提问/心得（最新在前，附分组与支持人数），以及当前置顶、隐藏清单。 */
    feed(id: string): InteractionFeed {
      requireVisibleMeeting(id);
      const director = directorOf(id);
      const counts = new Map<string, number>();
      for (const row of questionGroupCounts.all({ $meetingId: id, $whitespace: trimWhitespace }) as Array<Record<string, SQLOutputValue>>) {
        counts.set(row.groupText as string, row.count as number);
      }
      const messages = allMessages.all(id, maxMeetingQuestions).map(row => toQuestion(row as Record<string, SQLOutputValue>));
      const replyRows = new Map<string, { authorName: string; text: string; status: string }>();
      for (const row of readBotReplies.all(id) as Array<Record<string, SQLOutputValue>>) {
        replyRows.set(row.questionId as string, { authorName: row.authorName as string, text: row.text as string, status: row.status as string });
      }
      const questions: InteractionFeedItem[] = [];
      const reflections: InteractionFeedItem[] = [];
      // 同一文本的提问：在全部消息里找最早一条作为分组 id（allMessages 倒序，反向扫描）。
      const firstByGroup = new Map<string, string>();
      for (const message of [...messages].reverse()) {
        const key = message.text.trim();
        if (isQuestionIntent(message.text) && !firstByGroup.has(key)) firstByGroup.set(key, message.id);
      }
      for (const message of messages) {
        if (isQuestionIntent(message.text)) {
          const key = message.text.trim();
          const groupId = firstByGroup.get(key) ?? message.id;
          const reply = replyRows.get(message.id);
          questions.push({
            ...message, groupId, participantCount: Math.max(1, counts.get(key) ?? 1),
            ...(reply?.status === 'done' ? { botReply: { authorName: reply.authorName, text: reply.text } }
              : reply?.status === 'failed' ? { botStatus: 'failed' as const } : {}),
          });
        } else if (!isReflectionHidden(message.text)) {
          reflections.push({ ...message, groupId: message.id });
        }
      }
      // 鲁宝宝主动提出的课堂提问也进控台「提问」列表：可像学生提问一样置顶 / 不上屏（groupId 为发文 id）。
      for (const post of botQuestionPostsOf(id)) {
        const item: InteractionFeedItem = {
          id: `post:${post.id}`, sequence: 0, text: post.text, createdAt: post.createdAt,
          ...(post.authorName ? { authorName: post.authorName } : {}),
          groupId: post.id, participantCount: 1, bot: true,
        };
        const index = questions.findIndex(question => question.createdAt <= post.createdAt);
        if (index < 0) questions.push(item); else questions.splice(index, 0, item);
      }
      // 控台列表与讲台同一展示口径：标出每题在讲台高频榜/心得区的上屏位次（隐藏、超出上限为未上屏）。
      const stage = buildDisplay(id);
      const questionRank = new Map(stage.questions.map((item, index) => [item.id, index + 1]));
      const reflectionRank = new Map(stage.reflections.map((item, index) => [item.id, index + 1]));
      for (const item of questions) {
        const rank = questionRank.get(item.groupId);
        item.onStage = rank !== undefined;
        if (rank !== undefined) item.displayRank = rank;
      }
      for (const item of reflections) {
        const rank = reflectionRank.get(item.groupId);
        item.onStage = rank !== undefined;
        if (rank !== undefined) item.displayRank = rank;
      }
      return { revision: activityRevision(id), questions, reflections, pinned: director.pinned, hidden: director.hidden,
        raises: listRaisesOf(id), raiseEnabled: raiseEnabledOf(id) };
    },

    ownQuestions(id: string, participantId: string): InteractionQuestion[] {
      publicMeeting(id);
      return own.all(id, participantId, interactionLimits.questionPageSize).reverse().map(toQuestion);
    },

    /**
     * 我的发言收纳（手机「我的」）：本场自己发出的提问与随堂心得原文，按提交顺序正序。
     * 会后仍可读（只读归档），与 ownQuestions 的「课中可提交」语义分开。
     */
    myMessages(id: string, participantId: string): InteractionQuestion[] {
      requireVisibleMeeting(id);
      return own.all(id, participantId, interactionLimits.questionPageSize).reverse().map(toQuestion);
    },

    /**
     * 随堂心得留言墙 / 结束页作业卡片互动流：全场手机原文（过滤脏话/敏感政治），最新在前。
     * 与高频问题（≥2 聚合、去问候语）是两套独立筛选契约；问候语与简短打招呼照常上墙。
     * 取最近 limit 条真实提交，原文不改写；每条附 `kind`（与高频/心得分流同一口径），
     * 供结束页卡片按真实分类统计提问与心得，不再让两个接口各自重复展示全部发言。
     */
    reflectionStream(id: string, limit = 60): InteractionQuestion[] {
      requireVisibleMeeting(id);
      const rows = list.all(id, 0, maxMeetingQuestions) as Array<Record<string, SQLOutputValue>>;
      const visible = rows.filter(row => !isReflectionHidden(typeof row.text === 'string' ? row.text : ''));
      return visible.reverse().slice(0, Math.min(limit, maxMeetingQuestions)).map(row => ({
        ...toQuestion(row),
        kind: isQuestionIntent(typeof row.text === 'string' ? row.text : '') ? 'question' : 'reflection',
      }));
    },

    /** 当前参与者已点赞的问题 id 集合，供手机端高频问题回显点赞态。 */
    votedQuestionIds(id: string, participantId: string): string[] {
      publicMeeting(id);
      return votedIdsOf(id, participantId);
    },

    /**
     * 手机「现场」实时流：最近 limit 条真实提问 / 心得（旧 → 新），过滤敏感内容，附署名、本人标记、点赞态与学伴回复。
     * 只读：会后仍可查看已发生的互动。
     */
    liveFeed(id: string, participantId: string, limit = 40): ParticipantLive {
      requireVisibleMeeting(id);
      const cap = Math.min(Math.max(1, Math.floor(limit)), 200);
      const rows = liveMessages.all(id, 600) as Array<Record<string, SQLOutputValue>>;
      const counts = new Map<string, number>();
      for (const row of questionGroupCounts.all({ $meetingId: id, $whitespace: trimWhitespace }) as Array<Record<string, SQLOutputValue>>) {
        counts.set(row.groupText as string, row.count as number);
      }
      const voteCounts = voteCountsOf(id);
      const voted = new Set(votedIdsOf(id, participantId));
      const bot = settingsOf(id);
      const awaitingAllowed = bot.enabled && bot.replyEnabled && visibleReadMeeting(id).phase === 'running';
      const replyRows = new Map<string, { authorName: string; text: string; status: string }>();
      for (const row of readBotReplies.all(id) as Array<Record<string, SQLOutputValue>>) {
        if (row.status === 'done' || row.status === 'failed') {
          replyRows.set(row.questionId as string, { authorName: row.authorName as string, text: row.text as string, status: row.status as string });
        }
      }
      const items: ParticipantLiveItem[] = [];
      for (const row of rows) {
        const text = row.text as string;
        if (isReflectionHidden(text)) continue;
        const authorName = typeof row.authorName === 'string' ? row.authorName.trim() : '';
        const authorAvatar = isAvatarAsset(row.authorAvatar) ? row.authorAvatar : undefined;
        const id = row.id as string;
        const base = {
          id, text: singleLine(text), createdAt: row.createdAt as number,
          ...(authorName ? { authorName } : {}), ...(authorAvatar ? { authorAvatar } : {}),
          mine: row.participantId === participantId,
        };
        if (isQuestionIntent(text)) {
          const reply = replyRows.get(id);
          items.push({
            ...base, kind: 'question', participantCount: Math.max(1, counts.get(text.trim()) ?? 1), voted: voted.has(id),
            ...(reply?.status === 'done' ? { botReply: { authorName: reply.authorName, text: reply.text } } : {}),
            ...(reply?.status === 'failed' ? { botStatus: 'failed' as const } : {}),
            ...(awaitingAllowed && !reply ? { awaitingBot: true } : {}),
          });
        } else {
          items.push({
            ...base, kind: 'reflection',
            participantCount: voteCounts.get(id) ?? 0, voted: voted.has(id),
          });
        }
        if (items.length >= cap) break;
      }
      items.reverse();
      const ended = visibleReadMeeting(id).phase === 'ended';
      return {
        revision: activityRevision(id), items, votedIds: [...voted], botMessages: botMessagesOf(id),
        raises: ended ? [] : listRaisesOf(id, participantId), raiseEnabled: raiseEnabledOf(id),
      };
    },

    // ---- AI 学伴：设置 / 欢迎 / 回复 ----
    botSettings(id: string): InteractionBotSettings {
      return settingsOf(id);
    },

    /** 保存学伴设置（未给出的字段保持当前值）；已结束会议只读。 */
    setBotSettings(id: string, patch: Partial<InteractionBotSettings>): InteractionBotSettings {
      return transaction(db, () => {
        const meeting = visibleReadMeeting(id);
        if (meeting.phase === 'ended') {
          throw new InteractionError(410, 'INTERACTION_ENDED', '本场会议已结束，不能再修改学伴设置。');
        }
        const next = { ...settingsOf(id), ...patch };
        writeBotSettings.run(id, next.enabled ? 1 : 0, next.name, next.welcomeEnabled ? 1 : 0, next.replyEnabled ? 1 : 0, now());
        return next;
      });
    },

    /** 本场最近 5 条学伴动态（欢迎 / 回复，最新在前），供控台展示与失败排查。 */
    recentBotActivity(id: string, limit = 5): InteractionBotActivity[] {
      const rows: InteractionBotActivity[] = [];
      for (const row of recentBotReplies.all(id, limit) as Array<Record<string, SQLOutputValue>>) {
        const status = row.status === 'failed' ? 'failed' as const : 'done' as const;
        rows.push({
          kind: 'reply', authorName: row.authorName as string, text: row.text as string, status,
          ...(typeof row.error === 'string' && row.error ? { error: row.error } : {}), createdAt: row.createdAt as number,
        });
      }
      for (const row of recentBotWelcomes.all(id, limit) as Array<Record<string, SQLOutputValue>>) {
        rows.push({ kind: 'welcome', authorName: row.authorName as string, text: row.text as string, status: 'done', createdAt: row.createdAt as number });
      }
      for (const row of recentBotSummaries.all(id, limit) as Array<Record<string, SQLOutputValue>>) {
        rows.push({ kind: 'summary', authorName: row.authorName as string, text: row.text as string, status: 'done', createdAt: row.createdAt as number });
      }
      for (const row of recentBotPostActivityStmt.all(id, limit) as Array<Record<string, SQLOutputValue>>) {
        rows.push({
          kind: row.kind === 'question' ? 'question' : 'share', authorName: row.authorName as string, text: row.text as string,
          status: 'done', createdAt: row.createdAt as number,
        });
      }
      return rows.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
    },

    /** 本场已完成的鲁宝宝主动发文（按 seq 升序）。 */
    readBotPosts(id: string): BotPostRecord[] {
      return readBotPostsOf(id);
    },

    /** 本场最近的主动发文（最新在前），供上下文、去重与重启恢复冷却。 */
    recentBotPosts(id: string, limit = 8): BotPostRecord[] {
      return (recentBotPostsStmt.all(id, Math.max(1, Math.floor(limit))) as Array<Record<string, SQLOutputValue>>).map(parseBotPostRow);
    },

    /** 此前主动发文已用过的字幕 segmentId 集合：新发文至少需要一条未用过的依据。 */
    usedBotPostEvidence(id: string): Set<string> {
      const used = new Set<string>();
      for (const post of readBotPostsOf(id)) {
        for (const item of post.evidence) for (const segmentId of item.segmentIds) used.add(segmentId);
      }
      return used;
    },

    /** 本场主动发文计数（总数 / 观点 / 提问）。 */
    botPostCounts(id: string): { total: number; share: number; question: number } {
      let share = 0;
      let question = 0;
      for (const row of botPostKindCounts.all(id) as Array<Record<string, SQLOutputValue>>) {
        if (row.kind === 'share') share = row.count as number;
        if (row.kind === 'question') question = row.count as number;
      }
      return { total: share + question, share, question };
    },

    /** 主动发文已覆盖到的最后字幕终点（重启恢复游标）；没有发文时为 0。 */
    botPostsCoveredUntil(id: string): number {
      return (botPostsCoveredUntilStmt.get(id)?.coveredUntil as number) ?? 0;
    },

    /** 写入一条主动发文（同一 meeting + kind + covered_to_ms 唯一，重复写入返回 false）。 */
    saveBotPost(input: BotPostInput): boolean {
      const id = input.id ?? randomUUID();
      const evidenceKey = input.evidenceKey
        ?? input.evidence.map(item => `${item.quote}|${item.segmentIds.join(',')}`).join('\u001f');
      const result = insertBotPost.run(id, input.meetingId, input.kind, input.authorName, input.text,
        JSON.stringify(input.evidence), evidenceKey, input.coveredFromMs, input.coveredToMs, now());
      return result.changes > 0;
    },

    /** 本场已完成的阶段小结数量（控台上限 20 条）。 */
    botSummaryCount(id: string): number {
      return (countBotSummariesStmt.get(id)?.count as number) ?? 0;
    },

    /** 最近一条阶段小结覆盖到的字幕终点与生成时间；没有时为 null，供生成器判断累计字数与最小间隔。 */
    latestBotSummary(id: string): { toMs: number; createdAt: number } | null {
      const row = latestBotSummaryStmt.get(id) as { toMs: number; createdAt: number } | undefined;
      return row ? { toMs: row.toMs, createdAt: row.createdAt } : null;
    },

    /** 写入一条阶段小结（每场同一字幕终点仅一条）；返回是否新建。 */
    saveBotSummary(input: { meetingId: string; authorName: string; text: string; fromMs: number; toMs: number }): boolean {
      return insertBotSummary.run(randomUUID(), input.meetingId, input.authorName, input.text,
        input.fromMs, input.toMs, now()).changes > 0;
    },

    /** 按 id 读取本场的一条提问（问答/语音指挥定位用）；找不到或不属于本场返回 null。 */
    question(id: string, questionId: string): InteractionQuestion | null {
      requireVisibleMeeting(id);
      const row = questionById.get({ $meetingId: id, $questionId: questionId, $whitespace: trimWhitespace }) as
        Record<string, SQLOutputValue> | undefined;
      return row ? toQuestion(row) : null;
    },

    /** 按提问序号读取本场提问（「回答第 N 条提问」）。 */
    questionBySequence(id: string, sequence: number): InteractionQuestion | null {
      requireVisibleMeeting(id);
      requireSequence(sequence, 1);
      const meta = questionIdBySequence.get(id, sequence) as { id: string } | undefined;
      if (!meta) return null;
      const row = questionById.get({ $meetingId: id, $questionId: meta.id, $whitespace: trimWhitespace }) as
        Record<string, SQLOutputValue> | undefined;
      return row ? toQuestion(row) : null;
    },

    /** 某位参与者在本场的最新一条提问（回答举手的同学时取 TA 最新问题；没提问过返回 null）。 */
    latestOwnQuestion(id: string, participantId: string): InteractionQuestion | null {
      requireVisibleMeeting(id);
      const row = own.get(id, participantId, 1) as Record<string, SQLOutputValue> | undefined;
      return row ? toQuestion(row) : null;
    },

    /** 提问的提问者 id（用于回答后把举手标记为已回应）。 */
    questionOwner(id: string, questionId: string): string | null {
      requireVisibleMeeting(id);
      const row = questionById.get({ $meetingId: id, $questionId: questionId, $whitespace: trimWhitespace }) as
        Record<string, SQLOutputValue> | undefined;
      return row ? String(row.participantId) : null;
    },

    /** 某条提问已完成的学伴回复（失败/进行中返回 null）。 */
    botReply(id: string, questionId: string): InteractionBotReply | null {
      requireVisibleMeeting(id);
      return doneBotReplies(id).get(questionId) ?? null;
    },

    hasBotReply(id: string, questionId: string): boolean {
      return !!hasBotReplyStmt.get(id, questionId);
    },

    /** 该提问的回复状态：done / failed / null（无记录）。 */
    botReplyStatus(id: string, questionId: string): 'done' | 'failed' | null {
      const row = botReplyStatusStmt.get(id, questionId) as { status: 'done' | 'failed' } | undefined;
      return row?.status ?? null;
    },

    /** 失败回复重试成功：原地更新为 done（不新增记录、不占用回复条数）。 */
    replaceFailedBotReply(input: { meetingId: string; questionId: string; authorName: string; text: string }): boolean {
      return replaceFailedBotReplyStmt.run(input.authorName, input.text, now(), input.meetingId, input.questionId).changes > 0;
    },

    botReplyCount(id: string): number {
      return (countBotReplies.get(id)?.count as number) ?? 0;
    },

    /** 写入一条学伴回复（done / failed）。同一提问仅一条：重复写入返回 false。 */
    saveBotReply(input: {
      meetingId: string; questionId: string; questionSequence: number; authorName: string;
      text: string; status: 'done' | 'failed'; error?: string;
    }): boolean {
      const at = now();
      const result = insertBotReply.run(randomUUID(), input.meetingId, input.questionId, input.questionSequence,
        input.authorName, input.text, input.status, input.error ?? null, at, at);
      return result.changes > 0;
    },

    hasBotWelcome(id: string, participantId: string): boolean {
      return !!hasWelcomeStmt.get(id, participantId);
    },

    /** 写入一条入场欢迎（每场每人仅一次）；返回是否新建。delivered_at 为空表示手机尚未确认展示。 */
    saveBotWelcome(id: string, participantId: string, authorName: string, text: string): boolean {
      return insertWelcome.run(id, participantId, authorName, text, now()).changes > 0;
    },

    /** 该参与者尚未确认展示的欢迎（供手机欢迎卡）；已确认或无欢迎时为 null。 */
    pendingBotWelcome(id: string, participantId: string): { authorName: string; text: string } | null {
      const row = pendingWelcomeStmt.get(id, participantId) as { authorName: string; text: string } | undefined;
      return row ? { authorName: row.authorName, text: row.text } : null;
    },

    ackBotWelcome(id: string, participantId: string): void {
      ackWelcomeStmt.run(now(), id, participantId);
    },

    /**
     * 对一条提问或心得点赞/取消点赞：一人对一条内容最多一票，自己也可以给自己的内容点赞并取消。
     * 提问的支持人数按「提问者 ∪ 点赞者」去重（提问者本身已计 1，自赞不会虚增人数）；
     * 心得按点赞人数计（不含默认支持）。只在状态真正变化时递增点赞 revision，让大屏轮询感知变化。
     */
    setVote(id: string, participantId: string, questionId: string, voted: boolean): { questionId: string; voted: boolean } {
      if (typeof questionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(questionId)) {
        throw new InteractionError(400, 'INVALID_QUESTION', '内容编号无效。');
      }
      if (typeof voted !== 'boolean') throw new InteractionError(400, 'INVALID_VOTE', '点赞状态无效。');
      return transaction(db, () => {
        // 课间休息（409 INTERACTION_PAUSED）与结束（410）都不接收点赞。
        writableMeeting(id);
        const question = questionById.get({ $meetingId: id, $questionId: questionId, $whitespace: trimWhitespace }) as
          Record<string, SQLOutputValue> | undefined;
        if (!question) throw new InteractionError(404, 'QUESTION_NOT_FOUND', '找不到这条内容。');
        const exists = !!voteRow.get(id, questionId, participantId);
        if (voted && !exists) {
          insertVote.run(id, questionId, participantId, now());
          bumpVoteRevision.run(id);
        } else if (!voted && exists) {
          deleteVote.run(id, questionId, participantId);
          bumpVoteRevision.run(id);
        }
        return { questionId, voted };
      });
    },

    submit(id: string, participantId: string, clientMessageId: string, value: unknown, beforeInsert?: () => void,
      authorName = '', authorAvatar?: AvatarAsset): InteractionQuestion {
      const text = questionText(value);
      const name = authorName.trim().slice(0, 24);
      const avatar = isAvatarAsset(authorAvatar) ? authorAvatar : undefined;
      return transaction(db, () => {
        // 课间可发心得感悟，提问意图返回 409 INTERACTION_PAUSED；结束一律 410。同一 clientMessageId 的重试仍走原文校验。
        submitMeeting(id, text);
        const previous = existing.get(id, participantId, clientMessageId);
        if (previous) {
          if (previous.text !== text) throw new InteractionError(409, 'QUESTION_CONFLICT', '该提问编号已用于其他内容。');
          return toQuestion(previous);
        }
        const next = (lastSequence.get(id)?.revision as number) + 1;
        if (next > maxMeetingQuestions) {
          throw new InteractionError(409, 'QUESTION_LIMIT', '本场提问已达到上限，请由主持人新建会议。');
        }
        const question: InteractionQuestion = {
          id: randomUUID(), sequence: next, text, createdAt: now(),
          ...(name ? { authorName: name } : {}), ...(avatar ? { authorAvatar: avatar } : {}),
        };
        beforeInsert?.();
        insert.run(id, question.sequence, question.id, participantId, clientMessageId, text, question.createdAt, name, avatar ?? null);
        return question;
      });
    },
  };
}
