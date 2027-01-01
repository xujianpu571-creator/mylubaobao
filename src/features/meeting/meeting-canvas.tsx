import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent, SyntheticEvent } from 'react';
import { clampRect, isCompositeScheme, isDynamicTextId, isForcedLiveText, layoutLimits, mobileMenuLabels, moduleLabels, isRetiredDisplayModule } from '../../contracts/layout.ts';
import type { CanvasLayout, DynamicTextId, LayoutModuleId, LayoutNode, LayoutRect, MobileMenuId, TextStyle } from '../../contracts/layout.ts';
import type { Asset } from '../../contracts/assets.ts';
import type { CaptionState } from '../../contracts/captions.ts';
import type { DanmakuPlayback, InteractionMetrics } from '../../contracts/interaction.ts';
import { isConclusionText, minutesSectionLabels, type MinutesPoint, type MinutesSectionId, type MinutesSummary, type MinutesView } from '../../contracts/meeting-minutes.ts';
import { formatCountdown, type CoursePlaybackState, type DisplayOverrides, type DynamicContent, type MeetingPhase, type StageScene } from '../../contracts/meeting.ts';
import { Icon } from '../../components/ui/icon.tsx';
import type { IconName } from '../../components/ui/icon.tsx';
import { CanvasDanmaku } from './canvas-danmaku.tsx';
import { InteractionWall } from './interaction-wall.tsx';
import { PresenceBoard } from './presence-board.tsx';
import { CoursePreview } from './course-panel.tsx';
import type { VideoFollowScope } from './course-video.tsx';
import type { CourseMediaCommand } from './course-media-player.tsx';
import type { PagePreview } from './course-pdf.tsx';
import { assetContentUrl, assetKeynoteDeckUrl } from './meeting-api.ts';
import { newRect, proportionalRect, snapMoveRect, snapResizeRect, type ResizeHandle, type SnapGuide } from './resize-rect.ts';
import { BatchStreamText, BreathingCaption } from './streaming-caption.tsx';
import { CanvasMinutesSpeechButton, MinutesStructuredContent } from './minutes-summary.tsx';
import { MinutesPhasesBoard } from './minutes-phases-board.tsx';
import { ClassworkBoard } from './classwork-board.tsx';
import { preloadPptDeck } from './ppt-deck-cache.ts';
import { preloadKeynoteDeck } from './keynote-deck-cache.ts';
import './meeting-canvas.css';

type Gesture = {
  pointerId: number;
  node: LayoutModuleId;
  original: LayoutRect;
  rect: LayoutRect;
  x: number;
  y: number;
  scale: number;
  handle?: ResizeHandle;
  moved: boolean;
  /** 原始字号；角点等比缩放时按比例更新，边中点拖动保持字号不变。 */
  fontSize: number;
  /** 当前字号（拖拽中实时预览）。 */
  font: number;
  /** 媒体类锁定宽高比（课件按内容原始比例、二维码 1:1）；文本类为 undefined。 */
  ratio?: number;
  /** 文本/数据类：角点等比缩放时同步缩放字号。 */
  fontScale: boolean;
  /** 按下前该模块是否已选中：单纯再点已选模块时取消选中。 */
  wasSelected: boolean;
};

/** 课件内容原始比例：图片/视频按自然尺寸，PPT 按幻灯片 viewBox；无法判断时返回 null。 */
function courseIntrinsicRatio(element: HTMLElement | null): number | null {
  const content = element?.querySelector<HTMLElement>('.canvas-node-content');
  if (!content) return null;
  const image = content.querySelector<HTMLImageElement>('img.course-media');
  if (image && image.naturalWidth > 0 && image.naturalHeight > 0) return image.naturalWidth / image.naturalHeight;
  const video = content.querySelector<HTMLVideoElement>('video.course-media');
  if (video && video.videoWidth > 0 && video.videoHeight > 0) return video.videoWidth / video.videoHeight;
  const box = content.querySelector<SVGSVGElement>('.course-ppt-viewport svg[viewBox]')?.viewBox?.baseVal;
  if (box && box.width > 0 && box.height > 0) return box.width / box.height;
  return null;
}

const safeRatio = (ratio: number) => Math.min(5, Math.max(0.2, ratio));

/** 媒体类模块的锁定比例：课件取内容原始比例（拿不到时沿用当前选框比例），二维码恒为 1:1。 */
function lockedMediaRatio(id: LayoutModuleId, element: HTMLElement | null, rect: LayoutRect): number | undefined {
  if (id === 'qr') return 1;
  if (id !== 'course') return undefined;
  return safeRatio(courseIntrinsicRatio(element) ?? rect.width / Math.max(1, rect.height));
}

const mobileIcons: Record<MobileMenuId, IconName> = {
  minutes: 'file', transcript: 'file', questions: 'spark', learner: 'grid', 'student-profile': 'folder', classwork: 'file',
};

const handleLabels: Record<ResizeHandle, string> = {
  nw: '左上', n: '上', ne: '右上', e: '右', se: '右下', s: '下', sw: '左下', w: '左',
};
// 单行字幕展示上限；超出以省略号截断，完整文本仍进逐字稿存档。
const emptyMessages: Partial<Record<LayoutModuleId, string>> = {
  qr: '暂无互动入口', questions: '暂无互动内容',
  danmaku: '暂无弹幕', 'student-profile': '尚未关联学生档案',
  classwork: '暂无随堂作业', learner: '在手机侧栏查看本人学习生记录',
};

function weightOf(style: TextStyle) {
  return style.weight ?? (style.bold ? 700 : 500);
}

function textCss(style: TextStyle): CSSProperties {
  const weight = weightOf(style);
  return {
    fontFamily: style.family === 'serif'
      ? 'Georgia, "Songti SC", serif'
      : style.family === 'sans'
        ? 'Inter, "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif'
        : 'inherit',
    fontSize: style.size,
    color: style.color,
    fontWeight: weight,
    textDecoration: style.underline ? 'underline' : undefined,
    textShadow: style.shadow ? '0 1px 5px color-mix(in srgb, var(--t1) 35%, transparent)' : undefined,
    letterSpacing: style.spacing,
    // 排版内部用 --type-scale（相对默认正文 36px）和 --node-weight-* 跟随统一设置。
    '--type-scale': style.size / 36,
    '--node-weight': weight,
    '--node-weight-strong': Math.min(800, Math.max(600, weight + 100)),
  } as CSSProperties;
}

/** 整卡方案里的互动提问（纯文本行：问题（N 人）），无内容时给出手机提问后的空态。 */
function QuestionList({ text, interactive, label }: {
  text: string | undefined; interactive: boolean; label: string;
}) {
  const content = text ?? '';
  const rows = content.split('\n').map(line => line.trim()).filter(Boolean).map((line, index) => {
    const match = /^(.*?)（(\d+)\s*人）$/.exec(line);
    return { index, question: match ? match[1] : line, count: match ? match[2] : null };
  });
  const questions = rows.length ? (
    <ol className="canvas-question-list" role={interactive ? 'list' : undefined}>
      {rows.map(row => (
        <li key={row.index} style={{ animationDelay: (row.index * 55) + 'ms' }}>
          <span className="canvas-question-dot" aria-hidden="true" />
          <span className="canvas-question-text">{row.question}</span>
          {row.count && <span className="canvas-question-count">{row.count} 人关注</span>}
        </li>
      ))}
    </ol>
  ) : (
    <div className="canvas-question-empty">暂无互动内容 · 手机提问后会显示在这里</div>
  );
  return (
    <div className="canvas-question-board">
      <div className="canvas-question-head">{label}</div>
      <div className="canvas-question-section question-section">{questions}</div>
    </div>
  );
}

/** 实时逐字稿只进要点列表，统一标「实时转写」；绝不把半句话包装成金句/决议。 */
/** 阶段小结标签：与 server/app.ts 的 minutes 阶段条目共用同一文案，样式据此区分。 */
const stagePointLabel = '阶段小结';
function isStagePoint(point: MinutesPoint) {
  return point.label === stagePointLabel;
}

function buildLiveMinutesView(text: string): MinutesView {
  const lines = text.split(/[。！？!?；;\n]+/).map(s => s.trim()).filter(Boolean).slice(-8);
  const points: MinutesPoint[] = lines.map(line => ({ text: line, section: 'discussion', at: '', label: '实时转写' }));
  return { highlights: [], points, source: 'live' };
}

/** 真实纪要按议题→讨论→决议→行动项顺序归一；金句只取含明确结论词的决议，无结论则不出金句。 */
function normalizeGeneratedMinutes(base: MinutesView): MinutesView {
  const order: MinutesSectionId[] = ['agenda', 'discussion', 'decision', 'action', 'open'];
  const rank = (point: MinutesPoint) => {
    const index = order.indexOf(point.section);
    return index < 0 ? order.length : index;
  };
  const points = [...base.points].sort((a, b) => rank(a) - rank(b)).slice(0, 12);
  const highlights = base.highlights.filter(point =>
    point.section === 'decision' && isConclusionText(point.text)).slice(0, 1);
  return { highlights, points, source: 'generated', ...(base.phases?.length ? { phases: base.phases } : {}) };
}

/**
 * 优先级：真实结构化纪要 > 手动覆盖 > 实时逐字稿 > 空态。
 * 全部来源归一到同一个 H5 骨架；无内容时不返回示例，由 MinutesBoard 渲染「正在生成中」。
 */
function buildMinutesBoardView(base: MinutesView | undefined, override: string | undefined, liveText: string | undefined, preferLive = false): MinutesView {
  // 上课中只吃实时流：即使上一轮结束留下了成文总结，也不在演示里回放旧总结。
  const generated = !preferLive && base && (base.highlights.length || base.points.length || !!base.phases?.length);
  // 服务端已把「实时转写 + 阶段小结」按时间合并好时直接用它的顺序与阶段脉络，
  // 只在没有服务端点位时才用纯文本切句兜底。
  const liveBase = preferLive && base && (base.points.length > 0 || !!base.phases?.length || !!base.liveText || base.source === 'live');
  const live: MinutesView | undefined = generated ? undefined
    : liveBase ? {
      highlights: [], points: base!.points, source: 'live',
      ...(base!.phases?.length ? { phases: base!.phases } : {}),
      ...(base!.draft ? { draft: base!.draft } : {}),
      ...(base!.stream ? { stream: base!.stream } : {}),
      ...(base!.liveText ? { liveText: base!.liveText } : {}),
      ...(base!.pending ? { pending: true } : {}),
      ...(base!.liveStatus ? { liveStatus: base!.liveStatus } : {}),
    }
      : liveText?.trim() ? buildLiveMinutesView(liveText) : undefined;
  const source: MinutesView = generated ? normalizeGeneratedMinutes(base!) : live ?? { highlights: [], points: [] };
  const highlights = [...source.highlights];
  if (override) highlights.unshift({ text: override, section: 'decision', at: '', manual: true });
  return { ...source, highlights,
    ...(base?.liveStatus ? { liveStatus: base.liveStatus } : {}),
    ...(base?.narrative ? { narrative: base.narrative } : {}),
    ...(base?.stream ? { stream: base.stream } : {}),
    ...(!preferLive && base?.pending ? { pending: true } : {}) };
}

/** 会后成文总结视图：概述逐字入场，分区段落错峰淡入，形成有条理的流式展开。 */
function MinutesNarrativeBoard({ narrative, interactive, expanded = false, onToggleExpand, pending = false }: {
  narrative: MinutesSummary;
  interactive: boolean;
  expanded?: boolean;
  onToggleExpand?: () => void;
  /** 导语收口尚未结束：阶段回顾已在，标题区显示「正在整理本堂要点…」。 */
  pending?: boolean;
}) {
  const body = useRef<HTMLDivElement>(null);
  const narrativeKey = [narrative.overview, ...narrative.sections.flatMap(section =>
    section.points?.length
      ? section.points.flatMap(point => [point.claim, point.detail ?? ''])
      : section.paragraphs)].join('\u0000');
  useEffect(() => {
    const element = body.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [narrativeKey]);
  return (
    <div className={'canvas-minutes-board canvas-minutes-narrative' + (expanded ? ' is-expanded' : '')}
      role={interactive ? 'region' : undefined} aria-label="课堂纪要">
      <div className="minutes-board-head">
        <span className="minutes-board-title">课堂纪要</span>
        <span className="minutes-ai-tag" title="由本场定稿字幕整理，非人工逐字稿">AI 纪要</span>
        <span className="minutes-board-actions">
          <CanvasMinutesSpeechButton summary={narrative} />
          {onToggleExpand && (
            <button type="button" className="minutes-expand-toggle" aria-expanded={expanded}
              data-overlay-close={expanded || undefined}
              aria-label={expanded ? '收起课堂纪要' : '展开课堂纪要铺满画布'}
              title={expanded ? '收起（Esc）' : '展开铺满画布'}
              onPointerDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); onToggleExpand(); }}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true" focusable="false">
                {expanded
                  ? <path d="M9 9H5V5M15 9h4V5M9 15H5v4m10-4h4v4" />
                  : <path d="M4 9V4h5M20 9V4h-5M4 15v5h5m11-5v5h-5" />}
              </svg>
              <span>{expanded ? '收起' : '展开'}</span>
            </button>
          )}
        </span>
      </div>
      <div className="minutes-narrative-body" ref={body}>
        <MinutesStructuredContent summary={narrative} streaming animated pending={pending} />
      </div>
    </div>
  );
}

/**
 * 方案三·实时时间轴：时间戳 + 话题标签 + 一句事实句，增量上屏。
 * 实时态不做总结归纳、不出金句、不包装成决议；每条只挂一个新节点。
 */
function LiveTimeline({ points, live }: { points: MinutesPoint[]; live: boolean }) {
  const listRef = useRef<HTMLOListElement>(null);
  const pointsKey = points.map(point => point.text).join('\u0000');
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (list.scrollHeight - list.scrollTop - list.clientHeight > 120) return;
    const frame = requestAnimationFrame(() => {
      list.scrollTo({ top: list.scrollHeight, behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
  }, [pointsKey]);
  // 用内容前缀做稳定 key：窗口只保留最近 8 条时旧条目不会因下标前移而重挂载；
  // 最后一条逐字稿会持续增长，若把全文放进 key，每次追加都会整条销毁重建（重播入场动画 + 滚动抖动）。
  const seen = new Map<string, number>();
  const keyed = points.map(item => {
    const base = (item.at ?? '') + '\u0000' + item.text.slice(0, 20);
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return { item, key: base + '#' + occurrence };
  });
  return (
    <ol className="ms-timeline" ref={listRef}>
      {keyed.map(({ item, key }, index) => {
        // 最新一条（仅记录中）做轻量强调：浅蓝底 + 左侧蓝条，让远处观众一眼看到「讲到这里」。
        const latest = live && index === keyed.length - 1;
        return (
          <li className={'ms-tl-item' + (isStagePoint(item) ? ' is-stage' : '') + (latest ? ' is-latest' : '')}
            data-section={item.section} key={key}>
            <time className="ms-tl-time" dateTime={/^\d{1,2}:\d{2}/.test(item.at ?? '') ? item.at : undefined}>{item.at || '--:--'}</time>
            <span className="ms-tl-rail" aria-hidden="true"><i /></span>
            <div className="ms-tl-body">
              <div className="ms-tl-meta">
                <span className="ms-tl-tag">{item.label ?? minutesSectionLabels[item.section as MinutesSectionId]}</span>
              </div>
              <BatchStreamText text={item.text} className="ms-tl-text" />
            </div>
          </li>
        );
      })}
      {live && <li className="ms-tl-item ms-tl-live" aria-hidden="true">
        <span className="ms-tl-time" />
        <span className="ms-tl-rail"><i /></span>
        <span className="ms-tl-live-hint">
          <span className="ms-tl-dots"><i /><i /><i /></span>正在记录…
        </span>
      </li>}
    </ol>
  );
}

function MinutesBoard({ view, interactive, expanded = false, onToggleExpand, allowNarrative = true, recording = true, phase }: {
  view: MinutesView;
  interactive: boolean;
  expanded?: boolean;
  onToggleExpand?: () => void;
  allowNarrative?: boolean;
  /** 是否处于现场记录中：只影响「逐字上屏 / 正在记录」提示，不改变实时时间轴内容。 */
  recording?: boolean;
  /** 会议阶段：驱动记录状态（正在记录 / 课间暂停 / 已结束）。 */
  phase?: MeetingPhase;
}) {
  const pointsRef = useRef<HTMLDivElement>(null);
  // 服务端已按时间合并「实时转写 + 阶段小结」，这里给足窗口，避免归纳被切掉。
  const points = view.points.slice(0, 16);
  const live = view.source === 'live' && recording;
  const empty = points.length === 0;
  const status = phase === 'paused' ? 'paused' : phase === 'ended' ? 'ended' : phase === 'running' || recording ? 'recording' : null;
  const statusLabel = status === 'paused' ? '课间暂停' : status === 'ended' ? '已结束' : '正在记录';
  // 增量新增要点时滚到最新一条，避免长内容停在顶部、最新输出被底框遮住。
  const pointsKey = points.map(point => point.text).join('\u0000');
  // 读屏只用一个原子状态位播报：状态切换或新增一条要点时更新，不逐字重复念。
  const [announcement, setAnnouncement] = useState('');
  const lastPointCount = useRef(points.length);
  useEffect(() => {
    if (status) setAnnouncement('纪要状态：' + statusLabel);
  }, [status, statusLabel]);
  useEffect(() => {
    if (points.length > lastPointCount.current) {
      const last = points[points.length - 1]!;
      setAnnouncement('纪要更新：' + (last.label ?? minutesSectionLabels[last.section as MinutesSectionId]) + '，' + last.text);
    }
    lastPointCount.current = points.length;
  }, [points.length]);
  useEffect(() => {
    const list = pointsRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [pointsKey]);
  // 定稿成文总结只在结束态呈现；上课中一律显示阶段纪要（课间休息由整屏课间画面接管）。
  if (allowNarrative && view.narrative) return <MinutesNarrativeBoard narrative={view.narrative} pending={view.pending}
    interactive={interactive} expanded={expanded} onToggleExpand={onToggleExpand} />;
  // 会中阶段纪要（阶段脉络 + 底部单行定稿字幕）；没有阶段数据时仍回退旧时间轴兜底。
  if ((view.phases?.length ?? 0) > 0 || live || recording || phase === 'running' || phase === 'paused' || phase === 'ended') {
    return <MinutesPhasesBoard view={view} interactive={interactive} expanded={expanded}
      phase={phase} recording={recording} />;
  }
  return (
    <div className={'canvas-minutes-board canvas-minutes-timeline' + (expanded ? ' is-expanded' : '')}
      role={interactive ? 'region' : undefined} aria-label={interactive ? '投影实时课堂纪要' : undefined}>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
      <div className="minutes-board-head">
        <span className="minutes-board-title">实时纪要</span>
        {status && <span className="minutes-status" data-status={status}><i aria-hidden="true" />{statusLabel}</span>}
      </div>
      <div className="ms-timeline-scroll" ref={pointsRef}>
        {empty ? <div className="minutes-empty">上课后，定稿字幕将整理为纪要要点</div>
          : <LiveTimeline points={points} live={live} />}
      </div>
    </div>
  );
}

/** 旧快照可能还没有 composite 标记；standard 方案下按同一套比例兜底成整卡。 */
function standardCompositeRect(layout: CanvasLayout): LayoutRect {
  return clampRect({ x: .68 * layout.width, y: .04 * layout.height,
    width: .28 * layout.width, height: .82 * layout.height }, layout);
}

/** 倒计时读数：课时剩余 / 超时；课间整屏倒计时由 CanvasBreak 独立呈现，不在模块内换文案。 */
function clockFace(label: string, remainingMs: number, overtimeMs: number) {
  const overtime = overtimeMs > 0;
  return { label: overtime ? '已超时' : label, ms: overtime ? overtimeMs : remainingMs, overtime };
}

/** 课间休息整屏倒计时：仅课间休息画面档（scene = 'break'）呈现；不受「显示倒计时」开关控制。 */
function CanvasBreak({ remainingMs }: { remainingMs: number }) {
  const ended = remainingMs <= 0;
  return (
    <div className="canvas-break" role="status" aria-live="polite" aria-atomic="true">
      <span className="canvas-break-label">{ended ? '休息结束' : '课间休息'}</span>
      <strong className="canvas-break-time">{formatCountdown(remainingMs)}</strong>
      {!ended && <span className="canvas-break-hint">上课后继续</span>}
    </div>
  );
}

/** standard 方案的右侧信息整卡：标题、倒计时、高频问题、纪要同框，分隔线分区。 */
function InfoBoard({ meetingId, title, phase, remainingMs, overtimeMs, questionsText, minutesView, enabled, dividerColor, interactive, baseFont, allowNarrative = true }: {
  meetingId?: string;
  title: string;
  phase?: MeetingPhase;
  remainingMs: number;
  overtimeMs: number;
  questionsText?: string;
  minutesView?: MinutesView;
  enabled: Record<'title' | 'clock' | 'questions' | 'minutes', boolean>;
  dividerColor: string;
  interactive: boolean;
  baseFont: number;
  allowNarrative?: boolean;
}) {
  const clock = clockFace('剩余时间', remainingMs, overtimeMs);
  return (
    // 整卡字号钳制在安全区间，脱离被旧缩放逻辑放大并持久化的 node.style.size，
    // 避免它成为 em 基准后把金句/倒计时撑出卡片被裁切；缩放只改 rect，字号恒定。
    <div className="canvas-info-board" style={{ '--info-divider': dividerColor, fontSize: baseFont } as CSSProperties}>
      {enabled.title && <section className="info-section info-title">
        <span>{title}</span>
        {phase && <em className="canvas-title-badge" data-phase={phase}>{phase === 'running' ? '上课中' : phase === 'paused' ? '课间休息' : phase === 'ended' ? '已结束' : '待上课'}</em>}
      </section>}
      {enabled.clock && <section className={'info-section info-clock' + (clock.overtime ? ' is-overtime' : '')}>
        <span>{clock.label}</span><strong>{formatCountdown(clock.ms)}</strong>
      </section>}
      {enabled.questions && <section className="info-section info-questions">
        {meetingId
          ? <InteractionWall meetingId={meetingId} interactive={interactive} phase={phase} mode="tight" />
          : <QuestionList text={questionsText} interactive={interactive} label={moduleLabels.questions} />}
      </section>}
      {enabled.minutes && <section className="info-section info-minutes">
        <MinutesBoard view={minutesView ?? { highlights: [], points: [] }} interactive={interactive}
          allowNarrative={allowNarrative} recording={phase === 'running'} phase={phase} />
      </section>}
    </div>
  );
}

function ModuleContent({ node, course, activeCourseId, meetingId, text, remainingMs, overtimeMs, interactive, courseInteractive = interactive, courseActive = true, qrUrl, interactionMetrics, danmakuPlayback, captions, captionFallback, videoFollow, pagePreview, minutesView, phase, composite, compositeTitle, compositeQuestionsText, compositeEnabled, dividerColor, wallMode, coursePlayback, clockOffset, onCoursePlayback }: {
  node: LayoutNode;
  course?: Asset;
  activeCourseId: string | null;
  meetingId?: string;
  text: string | undefined;
  remainingMs: number;
  overtimeMs: number;
  interactive: boolean;
  /** 课件节点自身的交互权限与可见状态：被覆盖场景遮住时只停输入，不降级本地控制模式。 */
  courseInteractive?: boolean;
  courseActive?: boolean;
  qrUrl?: string;
  interactionMetrics?: InteractionMetrics | null;
  danmakuPlayback?: DanmakuPlayback | null;
  captions?: CaptionState | null;
  captionFallback?: string;
  videoFollow?: VideoFollowScope;
  pagePreview?: PagePreview;
  minutesView?: MinutesView;
  phase?: MeetingPhase;
  composite?: boolean;
  compositeTitle?: string;
  compositeQuestionsText?: string;
  compositeEnabled?: Record<'title' | 'clock' | 'questions' | 'minutes', boolean>;
  dividerColor?: string;
  wallMode?: 'page' | 'window';
  coursePlayback?: CoursePlaybackState;
  clockOffset?: number;
  onCoursePlayback?: CourseMediaCommand;
}) {
  const options = node.options;
  if (node.id === 'qr' && qrUrl && text === undefined) {
    return <img className="canvas-qr" src={qrUrl} alt="互动码" />;
  }
  switch (node.id) {
    case 'course':
      return <CoursePreview key={activeCourseId ?? 'empty'} asset={course} id={activeCourseId} interactive={courseInteractive}
        active={courseActive} videoFollow={videoFollow} pagePreview={pagePreview} phase={phase}
        playback={coursePlayback} clockOffset={clockOffset} onPlayback={onCoursePlayback}
        aspect={node.rect.width > 0 && node.rect.height > 0 ? node.rect.width / node.rect.height : undefined} />;
    case 'title':
      return <div className="canvas-module-text canvas-title-bar">
        <span>{node.text}</span>
        {phase && <em className="canvas-title-badge" data-phase={phase}>{phase === 'running' ? '上课中' : phase === 'paused' ? '课间休息' : phase === 'ended' ? '已结束' : '待上课'}</em>}
      </div>;
    case 'clock': {
      const clock = clockFace(node.text, remainingMs, overtimeMs);
      return <div className={'canvas-clock' + (clock.overtime ? ' is-overtime' : '')}>
        <span>{clock.label}</span><strong>{formatCountdown(clock.ms)}</strong>
      </div>;
    }
    case 'mobile-input':
      return (
        <div className={'canvas-phone-input input-' + (options.inputStyle ?? 'rounded')}>
          <input aria-label="手机端问题输入框" placeholder={node.text} tabIndex={interactive ? 0 : -1} readOnly={!interactive} />
          <button type="button" disabled title="发送请使用手机加入页面" aria-label="发送请使用手机加入页面"><Icon name="arrow" /></button>
        </div>
      );
    case 'mobile-sidebar':
      return <div className={'canvas-phone-menu menu-' + (options.sidebarStyle ?? 'icons')}>
        {(options.menu ?? []).map(item => <span key={item}>{options.sidebarStyle !== 'text' && <Icon name={mobileIcons[item]} />}{mobileMenuLabels[item]}</span>)}
      </div>;
    case 'questions':
      return meetingId
        ? <InteractionWall meetingId={meetingId} interactive={interactive} phase={phase} mode={wallMode ?? 'window'} />
        : <QuestionList text={text} interactive={interactive} label={moduleLabels.questions} />;
    case 'presence':
      // 现场同学：在线同学头像队列 + 举手动画合一，由控台「模块显示」开关，不再挤进互动墙标题栏。
      return <PresenceBoard meetingId={meetingId} phase={phase} interactive={interactive} metrics={interactionMetrics} />;
    case 'data':
      // 实时互动数据已下线：历史布局保留节点数据兼容旧契约，画布不再渲染。
      return null;
    case 'captions': {
      // 未定稿的中间字幕优先上屏；逐字入场与呼吸动效交给 BreathingCaption。
      // 会议未开始时完全静态，不用演示文案、不呼吸、不滚动。
      const raw = text ?? captions?.partial?.text ?? captions?.final?.text ?? captionFallback;
      if (!raw) return <div className="canvas-module-placeholder">
        {phase === 'draft' ? '上课后显示实时字幕' : '暂无实时字幕'}
      </div>;
      const streaming = !captions?.final && !!captions?.partial;
      return <BreathingCaption text={raw} style={node.style} streaming={streaming}
        stablePrefixLen={streaming ? captions?.partial?.stablePrefixLen : undefined}
        final={text === undefined && !streaming && !!captions?.final} />;
    }
    case 'minutes':
      if (composite) return <InfoBoard meetingId={meetingId} title={compositeTitle ?? ''} phase={phase} remainingMs={remainingMs} overtimeMs={overtimeMs}
        questionsText={compositeQuestionsText} minutesView={minutesView} dividerColor={dividerColor ?? 'var(--paper-line)'}
        baseFont={node.style.size}
        enabled={compositeEnabled ?? { title: true, clock: true, questions: true, minutes: true }}
        interactive={interactive} allowNarrative={false} />;
      // 画布上的纪要模块恒为实时态：总结只在展开层出现，绝不顶替这块正在被注视的位置。
      return <MinutesBoard view={minutesView ?? { highlights: [], points: [] }} interactive={interactive}
        allowNarrative={false} recording={phase === 'running'} phase={phase} />;
    case 'danmaku': {
      const live = text === undefined && danmakuPlayback && danmakuPlayback.elapsedMs < danmakuPlayback.durationMs ? danmakuPlayback : null;
      const content = text ?? live?.message.text;
      return content !== undefined
        ? <CanvasDanmaku key={live?.message.sequence ?? 'manual'} style={options.danmakuStyle} text={content} playback={live}
            system={live?.message.system} />
        : <div className="canvas-module-placeholder">{emptyMessages[node.id]}</div>;
    }
    default:
      return <div className={text === undefined ? 'canvas-module-placeholder' : 'canvas-module-text'}>{text ?? emptyMessages[node.id]}</div>;
  }
}

/**
 * 结束态的 30/70 分栏：左侧纪要总结，右侧本场作业卡片流。
 * 字号由 CSS 在 overlay 内统一收一档，内容靠各自滚动区完整呈现，不截断原文。
 * 结束态总结是最终落点，不提供收起/关闭，直到控台开始新课程。
 */
function SummarySplitOverlay({ meetingId, narrative, minutesView }: {
  meetingId: string;
  narrative: MinutesSummary | undefined;
  minutesView: MinutesView;
}) {
  const [wide, setWide] = useState(false);
  const hasMinutes = !!minutesView.highlights.length || !!minutesView.points.length || !!minutesView.phases?.length;
  return (
    <div className={'minutes-expand-overlay summary-split-overlay' + (wide ? ' is-wide' : '')}
      role="dialog" aria-modal="true" aria-label="课堂纪要与课堂作业" tabIndex={-1}
      onPointerDown={event => event.stopPropagation()}>
      <div className="summary-minutes-pane">
        {narrative ? <MinutesNarrativeBoard narrative={narrative} pending={minutesView.pending === true} interactive={false}
            expanded={wide} onToggleExpand={() => setWide(open => !open)} />
          : hasMinutes ? <MinutesBoard view={minutesView} interactive={false} />
            : (
              <div className="canvas-minutes-board canvas-minutes-narrative is-expanded">
                <div className="minutes-board-head">课堂纪要</div>
                <div className="minutes-empty">课堂纪要正在生成中…</div>
              </div>
            )}
      </div>
      {!wide && <ClassworkBoard meetingId={meetingId} />}
    </div>
  );
}

function MeetingCanvasView({ label, meetingId, layout, assets, overrides, dynamicContent, remainingMs, overtimeMs, breakRemainingMs = 0, qrUrl, interactionMetrics, danmakuPlayback, captions, selected, onSelect, onRect, onEditText, onOverrideText, videoFollow, pagePreview, phase, scene = 'layout', coursePlayback, clockOffset = 0, onCoursePlayback }: {
  label: string;
  meetingId?: string;
  layout: CanvasLayout;
  assets: Asset[];
  overrides: DisplayOverrides;
  dynamicContent: DynamicContent;
  remainingMs: number;
  overtimeMs: number;
  /** 课间休息剩余毫秒；课间浮层显示 mm:ss，0 表示休息时间到。 */
  breakRemainingMs?: number;
  qrUrl?: string;
  interactionMetrics?: InteractionMetrics | null;
  danmakuPlayback?: DanmakuPlayback | null;
  captions?: CaptionState | null;
  selected?: LayoutModuleId | 'dividers' | null;
  onSelect?: (id: LayoutModuleId | null) => void;
  /** fontSize 仅在角点等比缩放改变字号时给出；边中点拖动 / 媒体类锁比例不传。 */
  onRect?: (id: LayoutModuleId, rect: LayoutRect, fontSize?: number) => void;
  onEditText?: (id: LayoutModuleId, text: string) => void;
  onOverrideText?: (id: DynamicTextId, text: string | null) => void;
  videoFollow?: VideoFollowScope;
  pagePreview?: PagePreview;
  phase?: MeetingPhase;
  /** 讲台画面预设：完整画布 / 课件占满 / 互动占满 / 纪要总结占满（控台切换，不改模块配置）。 */
  scene?: StageScene;
  /** 当前课件（音频/视频）的共享播放状态与上报入口；讲台与控台都按它同步播放。 */
  coursePlayback?: CoursePlaybackState;
  clockOffset?: number;
  onCoursePlayback?: CourseMediaCommand;
}) {
  const outer = useRef<HTMLDivElement>(null);
  const active = useRef<Gesture | null>(null);
  const suppressClick = useRef(false);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const nodeRefs = useRef(new Map<LayoutModuleId, HTMLDivElement>());
  const guideX = useRef<HTMLDivElement>(null);
  const guideY = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [editing, setEditing] = useState<{ id: LayoutModuleId; value: string; dynamic: boolean } | null>(null);
  // 只有结束态默认铺开总结；课间休息不走总结，讲台整屏显示课间画面。
  const previousFocus = useRef<HTMLElement | null>(null);
  const { width, height } = viewport;
  // 画布容器与布局同比例时按宽缩放；讲台铺满视口后容器比例可能不同，按宽高较小值等比居中。
  const scale = width > 0 && height > 0 ? Math.min(width / layout.width, height / layout.height) : 1;
  const offsetX = width > 0 ? (width - layout.width * scale) / 2 : 0;
  const offsetY = height > 0 ? (height - layout.height * scale) / 2 : 0;
  // 结束时的成文视图（展开层与内嵌板共用同一份数据）。
  const summaryPhase = phase === 'ended';
  const livePhase = phase === 'running';
  const endNarrative = summaryPhase ? dynamicContent.minutes?.minutesView?.narrative : undefined;
  const minutesPending = summaryPhase && dynamicContent.minutes?.minutesView?.pending === true;
  // 无成文总结时用实时纪要铺满：优先级与内嵌节点一致（结构化 > 逐字稿 > 空态）。
  // 进行中只铺实时流式，结束才切到成文总结。
  const expandedMinutesView = summaryPhase || livePhase
    ? buildMinutesBoardView(dynamicContent.minutes?.minutesView, undefined, dynamicContent.minutes?.text, livePhase)
    : undefined;
  // 课间休息档由独立分支整屏呈现；其它档位保活不卸载，按当前画面档位直接显示（视频仍暂停在课间处）。
  // 结束态默认停在「纪要」档的作业+纪要分栏；切到其它档位即按对应画面显示，再切回「纪要」回到分栏。
  const splitOverlay = scene === 'summary' && summaryPhase;
  // 总结层打开：焦点落到层内（有可聚焦控件时优先）；关闭后归还到之前的焦点。
  useEffect(() => {
    if (!splitOverlay) return;
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => {
      const overlay = outer.current?.querySelector<HTMLElement>('.minutes-expand-overlay');
      if (!overlay) return;
      const target = overlay.querySelector<HTMLElement>('[data-overlay-close]') ?? overlay;
      target.focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(frame);
      const previous = previousFocus.current;
      previousFocus.current = null;
      if (previous && previous.isConnected && previous !== document.body && previous !== document.documentElement) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [splitOverlay]);

  useLayoutEffect(() => {
    const element = outer.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setViewport({
      width: entry.contentRect.width, height: entry.contentRect.height,
    }));
    observer.observe(element);
    return () => observer.disconnect();
    // 根节点与画布平面始终挂载（覆盖场景只叠在上层），不再随画面档位重挂或重新观察。
  }, []);

  useEffect(() => {
    if (editing) { editRef.current?.focus(); editRef.current?.select(); }
  }, [editing?.id]);

  const editable = !!onSelect;
  function beginEdit(node: LayoutNode, currentText: string | undefined) {
    if (!editable) return;
    // 强制实时节点不接受人工覆盖：画布双击也不进入编辑。
    if (isDynamicTextId(node.id) && isForcedLiveText(node.id)) return;
    if (!isDynamicTextId(node.id) && !onEditText) return;
    if (isDynamicTextId(node.id) && !onOverrideText) return;
    const dynamic = isDynamicTextId(node.id);
    setEditing({ id: node.id, value: currentText ?? '', dynamic });
  }
  function commitEdit() {
    if (!editing) return;
    const value = editing.value.trim();
    if (editing.dynamic) onOverrideText?.(editing.id as DynamicTextId, value || null);
    else onEditText?.(editing.id, value);
    setEditing(null);
  }
  function cancelEdit() { setEditing(null); }
  // 点击画布空白处：结束文本编辑并取消选中，选框与缩放手柄随之消失。
  // pointerdown 与 click 都挂同一处理，空白处点击不因事件时序漏掉。
  function clearOnBackdrop(event: SyntheticEvent<HTMLDivElement>) {
    if (!onSelect || interactive || active.current) return;
    const target = event.target as Element | null;
    if (target?.closest('.canvas-node, button, input, textarea, select, a, .minutes-expand-overlay')) return;
    if (editing) commitEdit();
    onSelect(null);
  }

  function paintGuides(guides: SnapGuide[]) {
    const vertical = guides.find(guide => guide.axis === 'x');
    const horizontal = guides.find(guide => guide.axis === 'y');
    if (guideX.current) {
      guideX.current.style.display = vertical ? 'block' : 'none';
      if (vertical) guideX.current.style.left = vertical.at + 'px';
    }
    if (guideY.current) {
      guideY.current.style.display = horizontal ? 'block' : 'none';
      if (horizontal) guideY.current.style.top = horizontal.at + 'px';
    }
  }

  function clearDragChrome() {
    paintGuides([]);
    if (measureRef.current) measureRef.current.style.display = 'none';
  }

  function restoreNode(gesture: Gesture, rect: LayoutRect) {
    const element = nodeRefs.current.get(gesture.node);
    if (!element) return;
    element.style.left = rect.x + 'px';
    element.style.top = rect.y + 'px';
    element.style.width = rect.width + 'px';
    element.style.height = rect.height + 'px';
    delete element.dataset.dragging;
    // 拖拽中的字号预览一并还原，提交成功后由 React 按新 layout 重绘。
    const content = element.querySelector<HTMLElement>('.canvas-node-content');
    if (content) {
      content.style.fontSize = gesture.fontSize + 'px';
      content.style.setProperty('--type-scale', String(gesture.fontSize / 36));
    }
  }

  function start(event: PointerEvent<HTMLButtonElement>, node: LayoutNode, handle?: ResizeHandle) {
    if (!onRect || !event.isPrimary || event.button !== 0 || active.current) return;
    suppressClick.current = false;
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    active.current = { pointerId: event.pointerId, node: node.id, original: node.rect, rect: node.rect,
      x: event.clientX, y: event.clientY, scale, handle, moved: false,
      fontSize: node.style.size, font: node.style.size,
      ratio: lockedMediaRatio(node.id, nodeRefs.current.get(node.id) ?? null, node.rect),
      fontScale: node.id !== 'course' && node.id !== 'qr',
      wasSelected: selected === node.id && !!onSelect };
    onSelect?.(node.id);
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const gesture = active.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const movedX = event.clientX - gesture.x;
    const movedY = event.clientY - gesture.y;
    if (!gesture.moved && Math.hypot(movedX, movedY) < 2) return;
    gesture.moved = true;
    const dx = movedX / gesture.scale;
    const dy = movedY / gesture.scale;
    const threshold = Math.min(24, Math.max(4, 8 / gesture.scale));
    const enabled = layout.nodes.filter(node => node.enabled);
    let rect: LayoutRect;
    let guides: SnapGuide[] = [];
    let font = gesture.font;
    const handle = gesture.handle;
    const corner = !!handle && handle.length === 2;
    if (!handle) {
      const snapped = snapMoveRect(gesture.original, dx, dy, layout, enabled, gesture.node, threshold);
      rect = snapped.rect;
      guides = snapped.guides;
    } else if (gesture.ratio !== undefined) {
      // 课件 / 二维码：任何手柄都按内容原始比例等比缩放，框与内容始终贴合、不留白不漂移。
      rect = proportionalRect(gesture.original, dx, dy, layout, handle, { ratio: gesture.ratio }).rect;
    } else if (gesture.fontScale && corner) {
      // 文本 / 数据类角点：整块等比缩放，字号随框同步（框变大画面一起变大）。
      const res = proportionalRect(gesture.original, dx, dy, layout, handle,
        { minScale: layoutLimits.textSize.min / gesture.fontSize, maxScale: layoutLimits.textSize.max / gesture.fontSize });
      rect = res.rect;
      font = Math.min(layoutLimits.textSize.max, Math.max(layoutLimits.textSize.min, Math.round(gesture.fontSize * res.scale)));
    } else if (event.altKey) {
      // Alt：临时关闭吸附，适合微调（边中点自由拉伸，字号不变）。
      rect = newRect(gesture.original, dx, dy, layout, handle);
    } else {
      // 边中点：只改该维尺寸，字号不变、内容按新宽高重排。
      const snapped = snapResizeRect(gesture.original, dx, dy, layout, enabled, gesture.node, handle, threshold);
      rect = snapped.rect;
      guides = snapped.guides;
    }
    gesture.rect = rect;
    gesture.font = font;
    // 直接写 DOM，不触发整棵画布重渲染，拖拽和缩放保持 60fps 跟手。
    const element = nodeRefs.current.get(gesture.node);
    if (element) {
      element.style.left = rect.x + 'px';
      element.style.top = rect.y + 'px';
      element.style.width = rect.width + 'px';
      element.style.height = rect.height + 'px';
      element.dataset.dragging = 'true';
      if (gesture.fontScale) {
        const content = element.querySelector<HTMLElement>('.canvas-node-content');
        if (content) {
          content.style.fontSize = font + 'px';
          content.style.setProperty('--type-scale', String(font / 36));
        }
      }
    }
    paintGuides(guides);
    const badge = measureRef.current;
    if (badge) {
      const controlScale = 1 / gesture.scale;
      const gap = 6 * controlScale;
      badge.style.display = 'block';
      badge.textContent = Math.round(rect.width) + ' × ' + Math.round(rect.height)
        + (gesture.fontScale && font !== gesture.fontSize ? ' · ' + font + 'px' : '');
      badge.style.left = (rect.x + gap) + 'px';
      badge.style.top = (rect.y + gap) + 'px';
      badge.style.transform = 'scale(' + controlScale + ')';
    }
  }

  function finish(event: PointerEvent<HTMLButtonElement>, cancelled = false) {
    const gesture = active.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    active.current = null;
    const moved = gesture.moved;
    const finalRect = gesture.rect;
    if (!moved) {
      // 单纯点击选中：DOM 没被改动过，绝不重写坐标（整卡兜底尺寸与 node.rect 可能不同）。
      clearDragChrome();
      // 再点一次已选模块：取消选中，并抑制随后的 click 又把它选回来。
      if (!cancelled && gesture.wasSelected) {
        suppressClick.current = true;
        onSelect?.(null);
      }
      return;
    }
    // 先恢复 React 上一次渲染的坐标：提交成功后父级会用新 layout 立即重绘；
    // 若被拒绝或取消，DOM 不会残留只能在这块屏幕上看到的假位置。
    restoreNode(gesture, gesture.original);
    clearDragChrome();
    if (!cancelled) {
      onRect?.(gesture.node, finalRect, gesture.font !== gesture.fontSize ? gesture.font : undefined);
    }
  }

  function moveKey(event: KeyboardEvent<HTMLButtonElement>, node: LayoutNode, handle?: ResizeHandle) {
    const arrows: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const direction = arrows[event.key];
    if (!direction || !onRect) return;
    event.preventDefault();
    const step = event.shiftKey ? 1 : 8;
    onSelect?.(node.id);
    const dx = direction[0] * step;
    const dy = direction[1] * step;
    if (handle) {
      const ratio = lockedMediaRatio(node.id, nodeRefs.current.get(node.id) ?? null, node.rect);
      if (ratio !== undefined) {
        onRect(node.id, proportionalRect(node.rect, dx, dy, layout, handle, { ratio }).rect);
        return;
      }
      if (handle.length === 2) {
        const res = proportionalRect(node.rect, dx, dy, layout, handle,
          { minScale: layoutLimits.textSize.min / node.style.size, maxScale: layoutLimits.textSize.max / node.style.size });
        const font = Math.min(layoutLimits.textSize.max, Math.max(layoutLimits.textSize.min, Math.round(node.style.size * res.scale)));
        onRect(node.id, res.rect, font !== node.style.size ? font : undefined);
        return;
      }
    }
    onRect(node.id, newRect(node.rect, dx, dy, layout, handle));
  }

  function gestureHandlers(node: LayoutNode, handle?: ResizeHandle) {
    return {
      onPointerDown: (event: PointerEvent<HTMLButtonElement>) => start(event, node, handle),
      onPointerMove: move,
      onPointerUp: finish,
      onPointerCancel: (event: PointerEvent<HTMLButtonElement>) => finish(event, true),
      onLostPointerCapture: (event: PointerEvent<HTMLButtonElement>) => finish(event, true),
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => moveKey(event, node, handle),
    };
  }

  const background = assets.find(asset => asset.id === layout.background.assetId && asset.available);
  // 背景图铺在画布容器上（与底色一起）；讲台铺满视口后留边也延续同一背景，不会出现截断接缝。
  const backgroundImage = background ? 'url("' + assetContentUrl(background.id) + '")' : undefined;
  const canvasBackdrop: CSSProperties = {
    backgroundColor: layout.background.color,
    ...(backgroundImage ? { backgroundImage, backgroundSize: 'cover', backgroundPosition: 'center' } : {}),
  };
  const course = assets.find(asset => asset.id === layout.activeCourseId);
  useEffect(() => {
    // 右栏课件面板可能折叠；画布始终预取当前 PPT，切换回预览时直接命中缓存。
    if (course?.kind === 'ppt' && course.available) {
      preloadPptDeck(assetContentUrl(course.id, course.checksum), course.checksum);
    }
    if (course?.kind === 'keynote' && course.available) {
      preloadKeynoteDeck(assetKeynoteDeckUrl(course.id, course.checksum), course.checksum);
    }
  }, [course?.id, course?.checksum, course?.kind, course?.available]);
  const interactive = !onSelect;
  const { frames, radius, dividers } = layout.decorations;
  const frame = frames ? `1px solid ${dividers.color}` : undefined;
  // 课件、实时字幕、二维码不加边框与圆角，其余模块沿用 decorations 设置。
  const borderless = (id: LayoutModuleId) => id === 'course' || id === 'captions' || id === 'qr';
  // standard 方案把标题/倒计时/高频问题/纪要合到一张整卡；子模块开关仍决定分区是否出现。
  const compositeActive = isCompositeScheme(layout.scheme) && layout.nodes.some(node => node.id === 'minutes' && node.enabled);
  const compositeEnabled = {
    title: layout.nodes.some(node => node.id === 'title' && node.enabled),
    clock: layout.nodes.some(node => node.id === 'clock' && node.enabled),
    questions: layout.nodes.some(node => node.id === 'questions' && node.enabled),
    minutes: true,
  };
  const compositeTitle = layout.nodes.find(node => node.id === 'title')?.text ?? '';
  const compositeQuestionsText = dynamicContent.questions?.text;
  // 画面档由控台切换：主画布始终挂载（保活），课间/纪要/作业作为覆盖层叠在上面；
  // 被覆盖时底层仅隐藏并 inert，不卸载课件/视频/互动墙，切回时不重新解析、不重新请求、不重挂载。
  const liveCanvas = scene !== 'break' && scene !== 'work' && scene !== 'summary';
  const focusTarget: LayoutModuleId | null = scene === 'course' ? 'course' : scene === 'interaction' ? 'questions' : null;
  const focusNode = focusTarget ? layout.nodes.find(node => node.id === focusTarget) : undefined;
  const focusRect: LayoutRect = { x: 0, y: 0, width: layout.width, height: layout.height };
  const activeNodes = layout.nodes.filter(node => node.enabled && !isRetiredDisplayModule(node.id) &&
    !(compositeActive && ['title', 'clock', 'questions'].includes(node.id)));
  // 聚焦档（课件/互动）只把目标模块铺满显示：其它模块照常挂载、仅隐藏不卸载，
  // 切档时不重挂课件/视频/互动墙（DOM 保活），切回即恢复原位置与尺寸。
  const visibleNodes = focusNode && !activeNodes.some(node => node.id === focusNode.id)
    ? [...activeNodes, focusNode] : activeNodes;
  // 课件保持本地控制仅当画布可见且当前档位没有切走课件；被覆盖/隐藏时只屏蔽输入与上报。
  const courseVisible = liveCanvas && (focusTarget === null || focusTarget === 'course');
  const canvasInteractive = interactive && liveCanvas;
  const liveLike = livePhase || phase === 'paused';
  const summaryView = summaryPhase || liveLike
    ? buildMinutesBoardView(dynamicContent.minutes?.minutesView, undefined, dynamicContent.minutes?.text, liveLike)
    : undefined;
  return (
    <div ref={outer} className={'meeting-canvas live-canvas' + (liveCanvas ? '' : ' scene-' + scene)}
      role="region" aria-label={label}
      onPointerDown={liveCanvas ? clearOnBackdrop : undefined}
      onClick={liveCanvas ? clearOnBackdrop : undefined}
      style={{ '--meeting-canvas-ratio': layout.width / layout.height, '--canvas-bg': layout.background.color,
        ...canvasBackdrop } as CSSProperties}>
      <div className="canvas-plane" data-canvas-live={liveCanvas ? 'true' : 'false'}
        aria-hidden={liveCanvas ? undefined : true}
        inert={liveCanvas ? undefined : true}
        style={{ width: layout.width, height: layout.height,
          transform: 'translate(' + offsetX + 'px, ' + offsetY + 'px) scale(' + scale + ')',
          visibility: liveCanvas ? undefined : 'hidden',
          '--canvas-control-scale': scale > 0 ? 1 / scale : 1 } as CSSProperties}>
        {visibleNodes.map(node => {
          // 聚焦档里目标模块铺满，其余模块保留挂载但隐藏（不可见、不可交互、不参与命中）。
          const focused = focusTarget !== null && focusNode?.id === node.id;
          const hidden = focusTarget !== null && !focused;
          const box = focused ? focusRect
            : node.id === 'minutes' && compositeActive && !node.options.composite
              ? standardCompositeRect(layout) : node.rect;
          // 强制实时节点忽略历史人工覆盖，始终取现场数据；其余动态节点保留覆盖能力。
          const overrideText = isDynamicTextId(node.id) && !isForcedLiveText(node.id) ? overrides[node.id]?.text : undefined;
          const text = overrideText ?? (isDynamicTextId(node.id) &&
            node.id !== 'data' && node.id !== 'danmaku' && node.id !== 'captions'
            ? dynamicContent[node.id]?.text : undefined);
          const current = selected === node.id && !!onSelect;
          // 纪要始终走结构化组件；手动覆盖文本作为置顶金句并入，空视图由组件渲染骨架微动效。
          // 恒走实时态：暂停/结束后这块仍是实时时间轴，成文总结只在展开层呈现。
          const minutesView = node.id === 'minutes' && editing?.id !== node.id
            ? buildMinutesBoardView(dynamicContent.minutes?.minutesView, overrideText, dynamicContent.minutes?.text, true) : undefined;
          return (
            <div key={node.id} className={'canvas-node' + (focused ? ' canvas-node-focus' : '')}
              data-module={node.id} data-selected={current}
              aria-hidden={hidden || undefined}
              inert={hidden ? true : undefined}
              ref={element => {
                if (element) nodeRefs.current.set(node.id, element);
                else nodeRefs.current.delete(node.id);
              }}
              style={{ left: box.x, top: box.y, width: box.width, height: box.height,
                ...(hidden ? { visibility: 'hidden' as const, pointerEvents: 'none' as const } : {}),
                '--danmaku-travel': box.width + 'px',
                '--text-corner-inset': frames && (node.id === 'minutes' || node.id === 'questions')
                  ? Math.min(radius, box.width / 2, box.height / 2) * .3 + 'px' : undefined } as CSSProperties}>
              <div className="canvas-node-content" style={{ ...textCss(node.style),
                borderTop: borderless(node.id) ? undefined : frame,
                borderRight: borderless(node.id) ? undefined : frame,
                borderLeft: borderless(node.id) ? undefined : frame,
                borderRadius: frames && !borderless(node.id) ? radius : undefined,
                borderBottom: borderless(node.id) ? undefined
                  : dividers.enabled ? dividers.width + 'px ' + dividers.style + ' ' + dividers.color : frame }}
                onDoubleClick={(event) => {
                  if (!editable || ['course', 'qr', 'mobile-input', 'mobile-sidebar', 'data', 'danmaku', 'presence'].includes(node.id)) return;
                  event.preventDefault();
                  beginEdit(node, text ?? node.text);
                }}>
                <ModuleContent node={node} course={course} activeCourseId={layout.activeCourseId} meetingId={meetingId}
                  text={editing?.id === node.id ? undefined : text} remainingMs={remainingMs} overtimeMs={overtimeMs}
                  interactive={canvasInteractive && !hidden} courseInteractive={interactive && liveCanvas && !hidden} courseActive={courseVisible}
                  qrUrl={qrUrl}
                  interactionMetrics={interactionMetrics} danmakuPlayback={danmakuPlayback}
                  captions={captions} captionFallback={dynamicContent.captions?.text} videoFollow={videoFollow}
                  pagePreview={pagePreview} minutesView={minutesView} phase={phase}
                  composite={compositeActive && node.id === 'minutes'} compositeTitle={compositeTitle}
                  compositeQuestionsText={compositeQuestionsText} compositeEnabled={compositeEnabled}
                  dividerColor={dividers.color}
                  wallMode={focused ? 'page' : 'window'}
                  coursePlayback={coursePlayback} clockOffset={clockOffset} onCoursePlayback={onCoursePlayback} />
                {editing?.id === node.id && (
                  <textarea ref={editRef} className="canvas-node-editor" value={editing.value}
                    onChange={(event) => setEditing({ ...editing, value: event.currentTarget.value })}
                    onBlur={commitEdit}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') { event.preventDefault(); cancelEdit(); }
                      else if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); commitEdit(); }
                    }} />
                )}
              </div>
              {onSelect && <button type="button" className="canvas-node-target" aria-label={'选择' + moduleLabels[node.id]}
                aria-pressed={current} onClick={() => {
                  if (suppressClick.current) { suppressClick.current = false; return; }
                  onSelect(node.id);
                }} {...gestureHandlers(node)} />}
              {current && onRect && (Object.keys(handleLabels) as ResizeHandle[]).map(handle => (
                <button key={handle} type="button" className={'canvas-node-handle handle-' + handle}
                  aria-label={moduleLabels[node.id] + handleLabels[handle] + '缩放'} {...gestureHandlers(node, handle)} />
              ))}
            </div>
          );
        })}
        <div className="canvas-guides" aria-hidden="true">
          <div ref={guideX} className="canvas-guide canvas-guide-x" />
          <div ref={guideY} className="canvas-guide canvas-guide-y" />
        </div>
        <div ref={measureRef} className="canvas-measure" aria-hidden="true" />
      </div>
      {scene === 'break' && <CanvasBreak remainingMs={breakRemainingMs} />}
      {scene === 'work' && meetingId && <ClassworkBoard meetingId={meetingId} />}
      {scene === 'summary' && (splitOverlay && meetingId ? (
        <SummarySplitOverlay meetingId={meetingId} narrative={endNarrative}
          minutesView={expandedMinutesView ?? { highlights: [], points: [] }} />
      ) : endNarrative ? (
        <MinutesNarrativeBoard narrative={endNarrative} pending={minutesPending} interactive={false} expanded />
      ) : summaryView && (liveLike || summaryView.highlights.length || summaryView.points.length) ? (
        // 会中/课间切到总结档时仍按阶段纪要呈现（含记录中空态与底部定稿字幕），不显示未生成的“本堂总结”。
        <MinutesBoard view={summaryView} interactive={false} expanded phase={phase} recording={livePhase} />
      ) : (
        <div className="canvas-minutes-board canvas-minutes-narrative is-expanded">
          <div className="minutes-board-head">课堂纪要</div>
          <div className="minutes-empty">课堂纪要正在生成中…</div>
        </div>
      ))}
    </div>
  );
}

/** 画布体量大，仅在真正相关的显示属性变化时重渲染，避免入口状态/轮询刷新拖动整块监看。 */
export const MeetingCanvas = memo(MeetingCanvasView);
