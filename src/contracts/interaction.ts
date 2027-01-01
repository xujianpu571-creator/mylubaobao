import type { AssetKind } from './assets.ts';
import type { NodeOptions, Surface } from './layout.ts';
import type { MeetingMinutesVersion } from './meeting-minutes.ts';
import type { CaptionSegment } from './captions.ts';
import type { AvatarAsset } from './avatars.ts';

export const interactionLimits = {
  questionLength: 500,
  questionPageSize: 100,
} as const;

/** 鲁宝宝（课堂里的 AI 伙伴）契约常量：名字、回复与阶段小结的长度、节奏与超时上限。 */
export const botLimits = {
  nameMaxLength: 12,
  /** 回复硬上限（清洗层兜底）：2027-01-01 由 320 放宽到 1200，避免详细讲解/总结被半句截断（提示词按需展开，一般不超过 600 字）。 */
  replyMaxLength: 1200,
  danmakuMaxLength: 60,
  welcomeMaxLength: 80,
  /**
   * 2026-12-31 百人同问扩容（原 20 / 10 / 2 会在第 11 条起静默丢弃、本场最多回 20 条）：
   * 回复上限 20 → 200，在途+排队 10 → 120，回复并发 2 → 8（真实上游并发由模型路由的通道并发池兜底）。
   * 2027-01-01 取消「每场 200 条即终身停回」：上限提到 1000 仅作费用安全阀，到顶写失败原因不静默丢弃。
   * 运行期可用 MYLUBAOBAO_BOT_MAX_REPLIES / MYLUBAOBAO_BOT_MAX_PENDING / MYLUBAOBAO_BOT_CONCURRENCY 覆盖。
   */
  maxRepliesPerMeeting: 1000,
  maxPending: 120,
  /** 回复（自动答复 / 语音指令）并发；与通道并发池取小值。 */
  replyConcurrency: 8,
  /** 主动发文并发（与回复分开，避免互动高峰压垮发文决策）。 */
  concurrency: 2,
  timeoutMs: 20_000,
  /**
   * 阶段小结：不再逐段复制阶段结论，而是按课堂节奏攒够一段再请模型提炼。
   * 距上一条小结的课堂时间 ≥ summaryMinIntervalMs 或期间新增定稿 ≥ summaryMinChars，任一满足即触发；
   * 课间可结算，结束时先结算剩余积压再停；输出按 summaryMaxLength 截断。
   * 2027-01-01 取消每场 12 条终身上限：节奏由间隔与字数门槛控制，会议再长也持续小结。
   */
  summaryMaxLength: 110,
  summaryMinChars: 240,
  summaryMinIntervalMs: 120_000,
  summaryInputMaxChars: 1_200,
  /** 主动发文（观点分享 / 课堂提问）：长度、节奏、滑动窗口限额与上下文窗口。 */
  postShareMaxLength: 90,
  postQuestionMaxLength: 60,
  postFirstDelayMs: 90_000,
  postMinNewChars: 180,
  postDecisionMinIntervalMs: 60_000,
  postMinIntervalMs: 150_000,
  postQuestionMinIntervalMs: 240_000,
  postCooldownAfterOtherMs: 45_000,
  /**
   * 2027-01-01 取消「每场 10 条（观点 6 + 提问 4）终身上限」：改为按滑动窗口限速，长会持续可用。
   * 任意 postWindowMs 内最多 maxPostsPerWindow 条（其中观点 ≤ maxSharesPerWindow、提问 ≤ maxQuestionsPerWindow）；
   * 观点 / 提问总量维持约 3:2（见 interaction-bot questionQuotaAllows）。
   */
  postWindowMs: 10 * 60_000,
  maxPostsPerWindow: 2,
  maxSharesPerWindow: 2,
  maxQuestionsPerWindow: 1,
  postContextSegments: 24,
  postInputMaxChars: 1_600,
  postTimeoutMs: 12_000,
} as const;

export const botDefaultName = '鲁宝宝';

export type BotLimits = { -readonly [K in keyof typeof botLimits]: number };

function envLimit(env: Record<string, string | undefined>, name: string, fallback: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw || !/^\d{1,5}$/.test(raw)) return fallback;
  const value = Number(raw);
  return value >= 1 && value <= max ? value : fallback;
}

/** 解析鲁宝宝运行期上限：默认值取 botLimits，环境变量可覆盖回复上限 / 排队 / 并发。 */
export function resolveBotLimits(env: Record<string, string | undefined> = {}): BotLimits {
  return {
    ...botLimits,
    maxRepliesPerMeeting: envLimit(env, 'MYLUBAOBAO_BOT_MAX_REPLIES', botLimits.maxRepliesPerMeeting, 10_000),
    maxPending: envLimit(env, 'MYLUBAOBAO_BOT_MAX_PENDING', botLimits.maxPending, 5_000),
    replyConcurrency: envLimit(env, 'MYLUBAOBAO_BOT_CONCURRENCY', botLimits.replyConcurrency, 64),
  };
}



export interface PublicInteractionMeeting {
  id: string;
  topic: string;
  speaker: string;
  phase: 'draft' | 'running' | 'paused' | 'ended';
}

export interface ParticipantAppearance {
  backgroundColor: string;
  backgroundId: string | null;
  inputStyle: NonNullable<NodeOptions['inputStyle']>;
}

export interface ParticipantCourse {
  id: string;
  name: string;
  kind: 'image' | 'pdf' | 'word' | 'text' | 'video';
}

/**
 * 学生电脑端左栏镜像的讲台当前课件（displayCourseId + 共享页码）。
 * viewable 表示该课件能否在电脑端只读查看（image/pdf/word/ppt/text，以及走沙箱 iframe 的 html；
 * pdf/word 需对应预览器可用）；视频需讲台发布播放位点、音频不纳入，viewable 为 false 时前端如实提示。
 */
export interface ParticipantStageCourse {
  id: string;
  name: string;
  kind: AssetKind;
  page: number;
  viewable: boolean;
}

export interface ParticipantVideoPlayback {
  position: number;
  playing: boolean;
}

export interface VideoPlaybackSample extends ParticipantVideoPlayback {
  entryVersion: string;
  assetId: string;
  grantId: string;
  sourceId: string;
  sequence: number;
  release: boolean;
}

export interface PdfPageSelection {
  entryVersion: string;
  grantId: string;
  assetId: string;
  page: number;
  expectedVersion: number;
  sourceId: string;
  sequence: number;
}

export interface PdfPageResult {
  page: number;
  revision: number;
  version: number;
}

export type ParticipantSidebarStyle = NonNullable<NodeOptions['sidebarStyle']>;

export type ParticipantMinutesVersion = Pick<MeetingMinutesVersion, 'text' | 'updatedAt' | 'revision'> & {
  /** 会后成文总结（分区成文）；缺省时手机端回退到 text。 */
  summary?: MeetingMinutesVersion['summary'];
  /** 会中阶段纪要：按课堂推进整理，缺省时回退到 text。 */
  phases?: MeetingMinutesVersion['phases'];
};

export interface ParticipantMinutesSidebar {
  style: ParticipantSidebarStyle;
  revision: number | null;
}

export interface ParticipantTranscriptPage {
  segments: Pick<CaptionSegment, 'text' | 'startMs' | 'endMs'>[];
  nextAfterMs: number | null;
  incomplete: boolean;
}

export interface ParticipantStudentProfile {
  name: string;
  className: string;
  /** 按学生 id 固定分配的头像资源；列表、我的、提问快照统一使用。 */
  avatar: AvatarAsset;
}

/** 手机端首次进入时从已导入名单中选择的学生项。 */
export interface ParticipantStudentOption extends ParticipantStudentProfile {
  id: string;
  /** 该学生是否被指定为管理员：管理员可在扫码端发布课堂作业卡。 */
  admin?: boolean;
}

/** 参与者自填的互动昵称：仅用于提问署名与大屏展示，与主持人名单绑定的学生档案相互独立。 */
export interface ParticipantProfile {
  name: string;
  className: string;
}

export interface InteractionQuestion {
  id: string;
  sequence: number;
  text: string;
  createdAt: number;
  /** 发言分类：与服务端「高频问题 / 随堂心得」同一判定口径；`/reflections` 返回的每条发言均携带，供结束页作业卡片分流。 */
  kind?: 'question' | 'reflection';
  /** 提问时的自填昵称快照；未填写时为空。 */
  authorName?: string;
  /** 提问时的作者头像快照（按绑定学生 id / participant id 分配）；旧数据为空时由前端按姓名兜底。 */
  authorAvatar?: AvatarAsset;
}

/** 手机「我的」收纳：本场自己发出的发言（提问 / 随堂心得），含分类。 */
export interface ParticipantMyMessage {
  id: string;
  sequence: number;
  text: string;
  createdAt: number;
  kind: 'question' | 'reflection';
}

export interface InteractionQuestionPage {
  questions: InteractionQuestion[];
  hasMore: boolean;
}

/** 鲁宝宝挂在提问下的回复：对外明确标注 AI 学伴（不冒充真人同学）。 */
export interface InteractionBotReply {
  authorName: string;
  text: string;
}

/** 语音指挥 / 按目标让鲁宝宝回答一条提问的结果：replied=本次生成，existing=已有回复直接复用，failed=未生成。 */
export interface BotAnswerResult {
  questionId: string;
  questionSequence: number;
  status: 'replied' | 'existing' | 'failed';
  reply?: InteractionBotReply;
  error?: string;
}

/**
 * 鲁宝宝在时间流里的独立发言：回复提问（文本以 @提问人 开头）、阶段性课堂小结，
 * 或听完一段讲课后的主动发文（观点分享 share / 课堂提问 question）。
 * 讲台、手机与控台按 createdAt 把它作为独立发言插入时间流，不再嵌套在某条提问下。
 */
export interface InteractionBotMessage {
  id: string;
  /** welcome=入场欢迎（仅讲台互动展示合并，手机端仍走欢迎卡，不重复）。 */
  kind: 'welcome' | 'reply' | 'summary' | 'share' | 'question';
  authorName: string;
  text: string;
  createdAt: number;
  /** 回复对应的提问 id；阶段小结与主动发文没有。 */
  questionId?: string;
  /** 主动发文依据的原文时间点（毫秒，首条 evidence 的 startMs），仅用于展示。 */
  atMs?: number;
  /** 鲁宝宝主动提出的问题被控台置顶时为 true（与学生的置顶同一套导演清单）。 */
  pinned?: boolean;
}

/** 控台「AI 学伴」卡片可见的最近动态（欢迎 / 回复 / 阶段小结 / 观点 / 提问，含失败原因）。 */
export interface InteractionBotActivity {
  kind: 'welcome' | 'reply' | 'summary' | 'share' | 'question';
  authorName: string;
  text: string;
  status: 'done' | 'failed';
  error?: string;
  createdAt: number;
}

export interface InteractionBotSettings {
  enabled: boolean;
  name: string;
  welcomeEnabled: boolean;
  replyEnabled: boolean;
}

export interface InteractionBotSnapshot extends InteractionBotSettings {
  available: boolean;
  model: string;
  recent: InteractionBotActivity[];
}

/** 手机端读取到的学伴状态与自己尚未展示的欢迎卡。 */
export interface ParticipantBotState {
  enabled: boolean;
  name: string;
  /** 是否开启「回复提问」：手机端仅在开启时展示等待学伴回复的提示，避免虚假等待。 */
  replyEnabled: boolean;
  welcome: { authorName: string; text: string } | null;
}

/** 手机「现场」实时流条目：全场最近的真实提问 / 心得（旧 → 新），附署名、我的标记、点赞态与学伴回复。 */
export interface ParticipantLiveItem {
  id: string;
  kind: 'question' | 'reflection';
  text: string;
  createdAt: number;
  authorName?: string;
  authorAvatar?: AvatarAsset;
  mine: boolean;
  /** 提问为支持人数（提问者 + 点赞者去重）；心得为点赞人数（0 起）。 */
  participantCount?: number;
  /** 当前参与者是否已点赞这条提问 / 心得。 */
  voted?: boolean;
  botReply?: InteractionBotReply;
  botStatus?: 'failed';
  /** 学伴已开启回复且本场正在上课：该提问尚未有回复结果，客户端可显示短暂等待态。 */
  awaitingBot?: boolean;
}

export interface ParticipantLive {
  revision: number;
  items: ParticipantLiveItem[];
  votedIds: string[];
  /** 鲁宝宝的独立发言（回复提问与阶段小结），客户端按 createdAt 与 items 合并为一条时间流。 */
  botMessages: InteractionBotMessage[];
  /** 举手提问队列（按举手先后升序）；开关关闭时手机端隐藏举手按钮，此处仍保留已记录队列。 */
  raises: InteractionRaise[];
  /** 本场是否开启「举手提问」；课间/结束由服务端按阶段拒绝新的举手请求。 */
  raiseEnabled: boolean;
}

/** 举手提问队列中的一位同学：只用于现场排队展示，不进入提问、统计、纪要或档案。 */
export interface InteractionRaise {
  participantId: string;
  authorName: string;
  authorAvatar?: AvatarAsset;
  raisedAt: number;
  /** 仅手机端按身份返回：当前参与者本人是否已举手。 */
  mine?: boolean;
}

/** 手机举手/放下后的即时状态：以服务端队列为准，position 为 1 起的排队位次。 */
export interface ParticipantRaiseState {
  raised: boolean;
  position: number | null;
  raises: InteractionRaise[];
}

/** 互动展示条目：默认展示全部提问与心得，控台可置顶或隐藏（同一文本的提问归为一组）。 */
export interface InteractionDisplayItem {
  id: string;
  kind: 'question' | 'reflection';
  /** 展示文本：压成单行并去掉首尾空白，原记录不改写。 */
  text: string;
  createdAt: number;
  authorName?: string;
  authorAvatar?: AvatarAsset;
  /** 提问为支持人数（提问者 + 点赞者去重）；心得为点赞人数（0 起）。 */
  participantCount?: number;
  pinned: boolean;
  /** 鲁宝宝主动提出的问题：进入高频问题，可像学生提问一样被控台置顶 / 不上屏。 */
  bot?: true;
  /** 学伴对该提问的已完成回复（失败 / 生成中不展示）。 */
  botReply?: InteractionBotReply;
}

export interface InteractionDisplay {
  revision: number;
  /** 未隐藏的提问组总数（高频榜最多展示前 8 组；「共 N 个」用此真实总数）。 */
  questionTotal: number;
  questions: InteractionDisplayItem[];
  reflections: InteractionDisplayItem[];
  /** 鲁宝宝的独立发言（已展示提问的回复 + 阶段小结）；按 createdAt 与发言合并成时间流。 */
  botMessages: InteractionBotMessage[];
  /** 现场互动聊天流：最近的学生发言（提问 / 心得，旧 → 新），含关注/点赞人数；不受高频与心得展示上限影响。 */
  stream?: InteractionDisplayItem[];
  /** 聊天流使用的全部鲁宝宝发言（含入场欢迎，旧 → 新），与 stream 按 createdAt 合并。 */
  streamBotMessages?: InteractionBotMessage[];
  /** 举手提问队列（按举手先后升序）；开关关闭时画布立即隐藏，记录保留。 */
  raises: InteractionRaise[];
  /** 本场是否开启「举手提问」；结束后画布不再展示举手区。 */
  raiseEnabled: boolean;
  /** 语音唤醒鲁宝宝的只读状态（不落库）：画布轻提示与控台状态行共用；过期后由服务端省略。 */
  voiceCommand?: VoiceCommandDisplay;
}

/**
 * 语音唤醒鲁宝宝的状态：listening=等待命令，command=已识别正在请鲁宝宝回答，
 * answered=已回复，none=未匹配/已取消，error=调用失败。只读、不落库。
 */
export interface VoiceCommandDisplay {
  state: 'listening' | 'command' | 'answered' | 'none' | 'error';
  text?: string;
  message?: string;
  at: number;
}

/** 控台「互动」页签条目：每条手机消息附所属分组（提问同文本归组，心得即自身）。 */
export interface InteractionFeedItem extends InteractionQuestion {
  groupId: string;
  participantCount?: number;
  /** 鲁宝宝主动提出的问题（groupId 为主动发文 id，可置顶 / 不上屏；手机端不提供点赞）。 */
  bot?: true;
  botReply?: InteractionBotReply;
  botStatus?: 'failed';
  /** 是否进入讲台当前展示（提问 = 高频榜前 8 组；心得 = 展示区）；隐藏或超出上限为 false。 */
  onStage?: boolean;
  /** 讲台展示位次（从 1 开始）；仅 onStage 为 true 时存在。 */
  displayRank?: number;
}

export interface InteractionDirector {
  pinned: string[];
  hidden: string[];
  revision: number;
}

/** 控台「互动」页签的实时数据：全部提问与心得，以及当前置顶、隐藏清单与举手队列。 */
export interface InteractionFeed {
  revision: number;
  questions: InteractionFeedItem[];
  reflections: InteractionFeedItem[];
  pinned: string[];
  hidden: string[];
  raises: InteractionRaise[];
  raiseEnabled: boolean;
  voiceCommand?: VoiceCommandDisplay;
}

export interface InteractionInterface {
  name: string;
  address: string;
}

export interface InteractionEntry {
  address: string;
  url: string;
  qrVersion: string;
}

export interface PublicInteractionEntrySnapshot {
  entry: InteractionEntry | null;
  origin: string | null;
}

/** 在线同学：30 秒活跃窗口内已确认姓名或绑定学生的参与者（匿名只计入 online 数字）。 */
export interface InteractionOnlineParticipant {
  participantId: string;
  name: string;
  avatar: AvatarAsset;
  studentId?: string;
  /** 互动分：本场发言（提问+心得）条数 + 收到的他人点赞数 + 本场曾举手 1 分；仅在有活动数据时返回。 */
  interactionScore?: number;
  /** 互动率：互动分 ÷ 本场参与者互动分总和（0–100 整数），仅用于排序。 */
  interactionRate?: number;
}

export interface InteractionMetrics {
  online: number;
  interacting: number;
  /** 本场已提交作业的去重人数（学习生 + 随堂作业，按学生去重）。 */
  submitted: number;
  /** 在线同学名单（按互动率降序、同分按最近活跃，最多 24 人）；无人满足条件时省略以兼容旧快照。 */
  onlineParticipants?: InteractionOnlineParticipant[];
}

export interface InteractionEntrySnapshot {
  entry: InteractionEntry | null;
  publicEntryOpen?: boolean;
  metrics: InteractionMetrics | null;
  transcriptShared?: boolean;
  learnerEnabled?: boolean;
  courseFollowing?: boolean;
  courseSurface?: Surface;
  raiseEnabled?: boolean;
  videoGrantId?: string;
  pdfGrantId?: string;
  pdfAssetId?: string;
  pdfPage?: number;
  pdfPageRevision?: number;
  pdfWriteVersion?: number;
}

export type DanmakuSpeed = NonNullable<NodeOptions['speed']>;
export type DanmakuSpeeds = Record<Surface, DanmakuSpeed>;

export interface DanmakuMessage {
  sequence: number;
  text: string;
  /** 学伴 / 欢迎系统弹幕标记，供讲台弹幕区分样式。 */
  system?: 'reply' | 'welcome';
}

export interface DanmakuPlayback {
  message: DanmakuMessage;
  durationMs: number;
  elapsedMs: number;
  paused: boolean;
}

export interface FrequentQuestionGroup {
  firstSequence: number;
  text: string;
  /** 去重后的支持人数：提问者与其它点赞者合并计数。 */
  participantCount: number;
  /** 该组代表问题（firstSequence）的 id，供手机端点赞定位。 */
  questionId?: string;
  /** 当前参与者是否已为这条问题点赞；仅手机端按身份返回。 */
  voted?: boolean;
  /** 该组代表问题的提问者真名；仅手机端按身份返回，用于显示「是谁的问题」。 */
  authorName?: string;
  /** 该组代表问题的提问者头像快照；仅手机端按身份返回。 */
  authorAvatar?: AvatarAsset;
  /** 鲁宝宝主动提出的问题：进入高频问题列表，但没有学生提问的行记录（不提供点赞）。 */
  bot?: true;
}

/**
 * 大屏单行展示条目：原文与展示文本分离，语义精简只作用于展示文本。
 * 原文永不改写（存档、手机端、点赞来源详情仍用原文）；仅大屏这一份展示文本被内化精炼。
 */
export interface FrequentQuestionDisplayItem {
  /** 大屏单行展示文本（已精炼，≤ 展示字数上限，且不含换行），供 QuestionList 渲染。 */
  text: string;
  /** 完整原文（未改写，可含换行），供档案 / 详情 / 无障碍读取。 */
  original: string;
  /** 去重后的支持人数。 */
  participantCount: number;
  /** 原文是否经过精炼（含换行归一）。 */
  condensed: boolean;
}

export interface FrequentQuestionPage {
  groups: FrequentQuestionGroup[];
  hasMore: boolean;
  revision: number;
}

export interface ParticipantFrequentQuestionPage {
  groups: Pick<FrequentQuestionGroup, 'text' | 'participantCount' | 'questionId' | 'voted' | 'authorName' | 'authorAvatar' | 'bot'>[];
  hasMore: boolean;
}

/** 热门心得：按点赞人数降序排列的随堂心得（与热门问题并列展示）。 */
export interface FrequentReflectionItem {
  id: string;
  text: string;
  createdAt: number;
  /** 点赞人数（不含默认支持；≥1 才上榜）。 */
  participantCount: number;
  /** 当前参与者是否已点赞；仅手机端按身份返回。 */
  voted: boolean;
  authorName?: string;
  authorAvatar?: AvatarAsset;
}

export interface ParticipantFrequentReflectionPage {
  items: FrequentReflectionItem[];
  hasMore: boolean;
  revision: number;
}
