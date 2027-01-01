import type { MeetingLifecycleAction } from './actions.ts';
import type { CanvasLayout, DynamicTextId, Surface } from './layout.ts';
import type { MinutesView } from './meeting-minutes.ts';

export type MeetingPhase = 'draft' | 'running' | 'paused' | 'ended';
export type ArchiveStatus = 'none' | 'partial';
export const countdownLimits = { min: 60_000, max: 36_000_000, default: 900_000 } as const;
/** 课间休息时长：1–120 分钟，默认 10 分钟。 */
export const breakCountdownLimits = { min: 60_000, max: 7_200_000, default: 600_000 } as const;

export function formatCountdown(remainingMs: number) {
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
}

export interface CountdownState {
  durationMs: number;
  remainingMs: number;
  deadlineAt: number | null;
  resumeOnContinue: boolean;
  /** 倒计时到点的绝对时刻，供前端在会议进行中持续累加「已超时」；未到点为 null。 */
  overtimeSince: number | null;
  /** 课间休息时长；暂停（下课）时按它起算课间倒计时。 */
  breakDurationMs: number;
  /** 课间剩余毫秒；课间到点后停在 0，不自动开始上课。 */
  breakRemainingMs: number;
  /** 课间截止时刻；非课间为 null。 */
  breakDeadlineAt: number | null;
}

export type CountdownOperation = 'configure' | 'start' | 'pause' | 'reset';
/** 讲台画面预设：完整画布 / 课件占满 / 互动占满 / 纪要总结占满 / 作业卡片流 / 课间休息倒计时，由控台切换，不改动模块配置。 */
export type StageScene = 'layout' | 'course' | 'interaction' | 'summary' | 'work' | 'break';
export const stageSceneLabels: Record<StageScene, string> = {
  layout: '画布',
  course: '课件',
  interaction: '互动',
  summary: '纪要',
  work: '作业',
  break: '课间休息',
};
export interface CoursePageState {
  page: number;
  revision: number;
  /**
   * 当前页已完成的动画批次（0 起）：PPT 为动画点击批次数，Keynote 为构建阶段；
   * 无动画课件或尚未上报时缺省，按 0 处理。
   */
  step?: number;
  /** 当前页动画总批次数；无动画或未知时缺省。 */
  steps?: number;
  /**
   * 受控跳页的落点指令：'terminal' 表示落到该页终态（控台直接跳页、回退到上一页）。
   * 讲台落位并回报具体 step 后清除，不长期留在状态里。
   */
  landing?: 'terminal';
  /** H5 滚动分屏课件上报的总屏数（一屏一页）；其它课件或尚未上报时缺省。 */
  count?: number;
}
/** 讲台/控台推进共享课件游标时提交的变更（未给的字段表示保持或按换页规则清空）。 */
export type CoursePageChange = {
  page: number;
  step?: number;
  steps?: number;
  landing?: 'terminal';
  count?: number;
};
/** 讲台渲染器向共享游标上报的当前位置（不含跳页落点指令）。 */
export type CourseCursorReport = {
  page: number;
  step?: number;
  steps?: number;
  count?: number;
};
/** 当前课件（音频/视频）的共享播放状态：讲台与控台都按它播放/暂停/定位。 */
export interface CoursePlaybackState {
  /** 状态所属课件；与当前课件不一致时视为过期。 */
  assetId: string | null;
  playing: boolean;
  /** 最近一次状态变更时的播放位置（毫秒）；playing 时真实位置在此基础上按时钟推进。 */
  positionMs: number;
  /** 最近一次状态变更的服务端时间戳（毫秒）。 */
  updatedAt: number;
  /** 课间暂停前正在播放，继续上课时自动续播。 */
  resumeOnContinue: boolean;
  revision: number;
}
export type DisplayOverrides = Partial<Record<DynamicTextId, { text: string; sourceVersion: number | null }>>;
export type DynamicContent = Partial<Record<DynamicTextId, { text: string; revision: number; minutesView?: MinutesView }>>;

export interface MeetingSummary {
  id: string;
  phase: MeetingPhase;
  topic: string;
  speaker: string;
  startedAt: number | null;
  endedAt: number | null;
  archiveStatus: ArchiveStatus;
}

/** 课堂记录列表项：在摘要基础上带上当前课程是否可删除，列表卡片无需进入详情即可操作。 */
export interface MeetingArchiveSummary extends MeetingSummary {
  canDelete: boolean;
}

export interface MeetingSnapshot extends MeetingSummary {
  revision: number;
  layouts: Record<Surface, CanvasLayout>;
  displayOverrides: Record<Surface, DisplayOverrides>;
  dynamicContent: DynamicContent;
  stageScene: StageScene;
  coursePage: CoursePageState;
  coursePlayback: CoursePlaybackState;
  countdown: CountdownState;
  serverTime: number;
}

export type MeetingAction =
  | { action: MeetingLifecycleAction }
  | { action: 'update-metadata'; topic: string; speaker: string }
  | { action: 'replace-layout'; surface: Surface; layout: CanvasLayout }
  | { action: 'select-course'; assetId: string }
  | { action: 'remove-course'; assetId: string }
  | { action: 'remove-ppt-course'; assetId: string }
  | { action: 'set-display-override'; surface: Surface; module: DynamicTextId; text: string | null }
  | { action: 'countdown'; operation: CountdownOperation; durationMs?: number; breakDurationMs?: number }
  | { action: 'set-stage-scene'; scene: StageScene }
  | { action: 'course-page'; page: number; step?: number; steps?: number; landing?: 'terminal'; count?: number }
  | { action: 'course-playback'; assetId: string; playing: boolean; positionMs: number };

export type MeetingCommand = MeetingAction & { requestId: string; expectedRevision: number };

/** 讲台配对：控台生成 6 位码，另一台设备凭码换取只够讲台放映的会话。 */
export interface StagePairingStatus {
  active: boolean;
  code: string | null;
  createdAt: number | null;
}
