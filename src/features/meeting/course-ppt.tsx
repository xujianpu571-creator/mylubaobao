import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { groupSteps, type Presentation } from '@web-ppt/core';
import type { Viewer } from '@web-ppt/viewer-core';
import { Button } from '../../components/ui/controls.tsx';
import { sameCursor } from '../../contracts/course-page.ts';
import type { CourseCursorReport, CoursePageState } from '../../contracts/meeting.ts';
import { usePageGestures } from './page-gestures.ts';
import { acquirePptDeck, peekPptDeck } from './ppt-deck-cache.ts';
import { useCourseKeys } from './presenter-keys.ts';
import { firstVisibleSlide, resolveSlideIndex } from './ppt-pages.ts';

type Playback = {
  page: number; count: number;
  /** 当前页已播完的动画批次数与总批次数（0 起）。 */
  step: number; steps: number;
  previous: boolean; next: boolean;
};

function playbackFrom(presentation: Presentation, index: number, firstPage = index): Pick<Playback, 'page' | 'count' | 'previous' | 'next'> {
  let nextPage = index + 1;
  while (nextPage < presentation.slides.length && presentation.slides[nextPage].hidden) nextPage += 1;
  return {
    page: index + 1, count: presentation.slides.length,
    previous: index > firstPage, next: nextPage < presentation.slides.length,
  };
}

function nextVisibleIndex(presentation: Presentation, index: number): number | null {
  for (let next = index + 1; next < presentation.slides.length; next += 1) {
    if (!presentation.slides[next].hidden) return next;
  }
  return null;
}

/**
 * 无动画地把光标收/放到目标步（0..总批次数）：先到本页终态再用 prev 逐批收回。
 * Viewer 的 page 内 prev 只回退光标并重绘终态，不重播动画；用于控台/监看对齐共享游标与挂载初始定位。
 */
function settleViewer(viewer: Viewer, step: number) {
  const total = viewer.animationTotal;
  const target = Math.max(0, Math.min(Math.trunc(step), total));
  if (viewer.animationDone === target) return;
  if (viewer.animationDone < target) viewer.finishAnimations();
  while (viewer.animationDone > target) viewer.prev();
}

export function CoursePpt({ url, cacheKey, name, interactive, toolbar, locked, directorPage, onPage, active = true }: {
  url: string;
  cacheKey: string;
  name: string;
  interactive: boolean;
  toolbar?: HTMLElement | null;
  /** 只读镜像（控台监看）：不本地翻页、不自动播放，只跟随共享游标。 */
  locked?: boolean;
  directorPage?: CoursePageState;
  /** 讲台渲染器上报共享游标（页 + 动画步）；控台镜像不传。 */
  onPage?: (cursor: CourseCursorReport) => void;
  /** 当前是否真正显示在画面上：被课间/纪要/作业覆盖时屏蔽本地翻页与上报，但保持挂载不重建。 */
  active?: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const player = useRef<Viewer | null>(null);
  const presentationRef = useRef<Presentation | null>(null);
  const directorRef = useRef(directorPage);
  directorRef.current = directorPage;
  const appliedDirector = useRef<number | null>(null);
  const onPageRef = useRef(onPage);
  onPageRef.current = onPage;
  const activeRef = useRef(active);
  activeRef.current = active;
  // 讲台可本地翻页；控台监看与编辑画布始终只读跟随。
  const canLocal = interactive && !locked && !!onPage;
  const [playback, setPlayback] = useState<Playback>();
  // 放映失败时保留真实原因，避免一句「无法放映」掩盖解析/读取/构造哪一步出错。
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // 上次已上报或已对齐的游标：用来去重与抑制「应用控台指令」产生的回写。
  const lastReport = useRef<CourseCursorReport | null>(null);
  // 程序内正把画面无动画对齐到共享游标：期间的中间状态不上报。
  const syncing = useRef(false);
  const refreshRef = useRef<() => void>(() => {});
  const warmRef = useRef<(instance: Viewer) => void>(() => {});

  // 订阅与外部指令都经由这个函数刷新本地播放状态；讲台真实游标变化时才上报共享游标。
  refreshRef.current = () => {
    const instance = player.current;
    const presentation = presentationRef.current;
    if (!instance || !presentation) return;
    const { index, animationDone, animationTotal, hasPendingAnimation } = instance;
    const base = playbackFrom(presentation, index, firstVisibleSlide(presentation));
    setPlayback({
      ...base, step: animationDone, steps: animationTotal,
      previous: animationDone > 0 || base.previous,
      next: hasPendingAnimation || base.next,
    });
    if (!canLocal || syncing.current || !activeRef.current) return;
    const cursor: CourseCursorReport = { page: index + 1, step: animationDone, steps: animationTotal };
    if (lastReport.current && sameCursor(lastReport.current, cursor)) return;
    lastReport.current = cursor;
    const director = directorRef.current;
    // 对齐到具体游标的回执不回写，避免控台/讲台互相回声；
    // 落点指令（landing）没有具体步数，讲台按终态落位后要把实际游标（含无动画页的 0/0）回报一次以清除 landing。
    if (director && appliedDirector.current === director.revision && director.landing === undefined &&
        sameCursor(director, cursor)) return;
    onPageRef.current?.(cursor);
  };

  useLayoutEffect(() => {
    const container = viewport.current;
    if (!container || error) return;
    const controller = new AbortController();
    const { signal } = controller;
    let viewer: Viewer | undefined;
    let unsubscribe: (() => void) | undefined;
    let releaseLease: (() => void) | undefined;
    let warmTimer = 0;
    let onPlaybackError: ((event: Event) => void) | undefined;
    appliedDirector.current = null;
    lastReport.current = null;

    const cached = peekPptDeck(url, cacheKey);
    if (cached) {
      const start = directorRef.current ? resolveSlideIndex(cached, directorRef.current.page) : firstVisibleSlide(cached);
      const base = playbackFrom(cached, start);
      const steps = groupSteps(cached.slides[start]?.animations).length;
      setPlayback({ ...base, step: 0, steps, previous: base.previous, next: steps > 0 || base.next });
    } else setPlayback(undefined);

    // 空闲预热下一页 SVG：翻到下一页时不再现场渲染大页。
    warmRef.current = (instance: Viewer) => {
      window.clearTimeout(warmTimer);
      warmTimer = window.setTimeout(() => {
        if (signal.aborted || player.current !== instance) return;
        try {
          const next = nextVisibleIndex(instance.presentation, instance.index);
          if (next !== null) instance.slideSvg(next);
        } catch { /* 预热失败不影响当前页 */ }
      }, 180);
    };

    void (async () => {
      try {
        const { presentation, release } = await acquirePptDeck(url, cacheKey, signal);
        releaseLease = release;
        if (signal.aborted) {
          release();
          releaseLease = undefined;
          return;
        }
        const { Viewer: WebPptViewer } = await import('@web-ppt/viewer-core');
        if (signal.aborted) return;
        const firstPage = firstVisibleSlide(presentation);
        if (!presentation.slides.some(slide => !slide.hidden)) throw new Error('PPT 没有可放映的页面');
        const director = directorRef.current;
        const start = director ? resolveSlideIndex(presentation, director.page) : firstPage;
        const instance = new WebPptViewer(container, presentation, {
          index: start, skipHidden: true, animate: true,
          // 自动换片计时会让讲台在无人操作时自行跳步，与共享游标/翻页笔节奏冲突，改由放映者逐步驱动。
          autoAdvance: false,
          media: canLocal ? 'player' : 'badge',
        });
        viewer = instance;
        player.current = instance;
        presentationRef.current = presentation;

        onPlaybackError = (event: Event) => {
          const reason = (event as CustomEvent).detail;
          console.error('[课件放映] 动画播放失败', { name, url, reason });
          setWarning('动画播放失败，已跳到该步完成状态。');
          try { instance.finishAnimations(); refreshRef.current(); } catch { /* 状态机已不可用 */ }
        };
        container.addEventListener('web-ppt-playback-error', onPlaybackError);

        // 初始落位：按共享游标无动画定位（含步数与落点）；控台镜像没有步数信息时显示整页终态。
        syncing.current = true;
        if (director) {
          const total = instance.animationTotal;
          const targetStep = director.landing === 'terminal' ? total
            : director.step !== undefined ? Math.min(director.step, total)
              : canLocal ? 0 : total;
          settleViewer(instance, targetStep);
          appliedDirector.current = director.revision;
        } else if (!canLocal) {
          instance.finishAnimations();
        }
        syncing.current = false;

        // 不预置 lastReport：由 refreshRef 统一判断——与具体共享游标一致时跳过，
        // 落点指令落成的步数或页内步数信息则上报一次（挂载本身无变化不写共享游标）。
        lastReport.current = null;
        unsubscribe = instance.state.subscribe(() => refreshRef.current());
        refreshRef.current();
        warmRef.current(instance);
      } catch (cause) {
        // 组件卸载、StrictMode 复挂载或切换预览都会主动取消等待；
        // 这属于正常控制流，不能把「已取消」当成放映失败展示给用户。
        if (signal.aborted || (cause instanceof Error && cause.name === 'AbortError')) return;
        const reason = cause instanceof Error ? cause.message : String(cause);
        console.error('[课件放映] 初始化失败', { name, url, reason, cause });
        setError(reason || '课件解析失败');
      }
    })();

    return () => {
      window.clearTimeout(warmTimer);
      controller.abort();
      player.current = null;
      presentationRef.current = null;
      if (onPlaybackError) container.removeEventListener('web-ppt-playback-error', onPlaybackError);
      unsubscribe?.();
      viewer?.destroy();
      releaseLease?.();
      container.replaceChildren();
    };
  }, [url, cacheKey, canLocal, attempt, error, name]);

  // 讲台本地翻页：只走 Viewer 原生的「有待播动画先播动画，否则翻页」；不再整页自动播完动画。
  const advance = useCallback((direction: 'previous' | 'next') => {
    const viewer = player.current;
    if (!viewer || error || !activeRef.current) return;
    setWarning(null);
    try {
      if (direction === 'previous') viewer.prev();
      else viewer.next();
      warmRef.current(viewer);
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      console.error('[课件放映] 翻页失败', { name, reason, cause });
      setError(reason || '课件翻页失败');
    }
  }, [error, name]);

  // 共享游标变化（控台步进/跳页或本地翻页回执）：讲台与只读镜像都对齐到目标页与目标步。
  useEffect(() => {
    if (!directorPage) return;
    if (appliedDirector.current === directorPage.revision) return;
    const viewer = player.current;
    const presentation = presentationRef.current;
    if (!viewer || !presentation || error) return;
    const target = resolveSlideIndex(presentation, directorPage.page);
    const landing = directorPage.landing === 'terminal';
    appliedDirector.current = directorPage.revision;
    syncing.current = true;
    try {
      if (target !== viewer.index) {
        const forward = target > viewer.index;
        viewer.goTo(target, forward ? 'forward' : 'backward');
        const total = viewer.animationTotal;
        const targetStep = landing || !forward ? total
          : directorPage.step !== undefined ? Math.min(directorPage.step, total) : 0;
        settleViewer(viewer, targetStep);
        warmRef.current(viewer);
      } else {
        const total = viewer.animationTotal;
        if (landing) {
          viewer.finishAnimations();
        } else if (directorPage.step !== undefined) {
          const goal = Math.min(directorPage.step, total);
          const current = viewer.animationDone;
          if (goal > current) {
            // 讲台收到控台「下一步」时照常播放这一批动画；一次跨多步或只读监看直接落位不重播。
            if (canLocal && goal === current + 1) viewer.next();
            else settleViewer(viewer, goal);
          } else if (goal < current) {
            settleViewer(viewer, goal);
          }
        }
      }
      setWarning(null);
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      console.error('[课件放映] 同步游标失败', { name, reason, cause });
    }
    syncing.current = false;
    refreshRef.current();
  }, [directorPage, error, playback, name, canLocal]);

  // 统一翻页笔输入层（捕获阶段单一监听）：翻页键、方向键、媒体键与 keyCode 兜底。
  useCourseKeys({ enabled: canLocal && active && !error, onTurn: advance, scope: viewport });

  // 投屏端：滑动翻页（含纵向），点击按左右分区决定上一步/下一步。
  const turn = usePageGestures({ enabled: canLocal && active && !error, onTurn: advance });

  return <div className="course-ppt course-media" role="group" aria-label={name} data-page={playback?.page} data-step={playback?.step}>
    {/* 容器必须始终参与布局：Viewer 在 display:none / 0 尺寸容器里初始化会拿不到尺寸，
        首次挂载时保持占位尺寸、仅隐藏可视内容，解析完成后再显示，避免白屏与错位。 */}
    <div key={attempt} ref={viewport} className="course-ppt-viewport"
      style={{ visibility: playback && !error ? 'visible' : 'hidden', ...turn.style }}
      aria-hidden={!playback || !!error}
      onPointerDown={turn.onPointerDown} onPointerUp={turn.onPointerUp}
      onPointerCancel={turn.onPointerCancel} onClick={canLocal ? turn.onClick : undefined} />
    {error ? <div className="canvas-module-placeholder course-ppt-error" role="alert">
      <span>无法放映 PPT</span>
      <em title={error}>{error}</em>
      {interactive && <Button onClick={() => { setPlayback(undefined); setError(null); setAttempt(value => value + 1); }}>重试</Button>}
    </div> : !playback && <div className="canvas-module-placeholder" role="status">正在读取 PPT…</div>}
    {warning && !error && <div className="course-ppt-warning" role="status">{warning}</div>}
    {canLocal && toolbar && playback && !error && createPortal(
      <div className="course-ppt-controls" role="group" aria-label="PPT 放映控制">
        <Button disabled={!playback.previous} aria-keyshortcuts="PageUp ArrowLeft" onClick={() => advance('previous')}>上一步</Button>
        <span aria-label={'第 ' + playback.page + ' 页，共 ' + playback.count + ' 页' +
          (playback.steps > 0 ? '，第 ' + playback.step + ' 步，共 ' + playback.steps + ' 步' : '')}>
          {playback.page} / {playback.count}{playback.steps > 0 ? ' · ' + playback.step + '/' + playback.steps : ''}
        </span>
        <Button disabled={!playback.next} aria-keyshortcuts="PageDown ArrowRight" onClick={() => advance('next')}>下一步</Button>
      </div>, toolbar)}
  </div>;
}
