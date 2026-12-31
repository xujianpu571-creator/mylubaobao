import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Presentation } from '@web-ppt/core';
import type { Viewer } from '@web-ppt/viewer-core';
import { Button } from '../../components/ui/controls.tsx';
import type { CoursePageState } from '../../contracts/meeting.ts';
import { pptPages, resolvePptPage } from './course-pagination.ts';
import { usePageGestures } from './page-gestures.ts';
import { acquirePptDeck, peekPptDeck } from './ppt-deck-cache.ts';

type Playback = { page: number; count: number; previous: boolean; next: boolean };

function pageIndex(presentation: Presentation, page: number): number {
  return (resolvePptPage(pptPages(presentation.slides), page) ?? 1) - 1;
}

function playbackFrom(presentation: Presentation, index: number, firstPage = index): Playback {
  let nextPage = index + 1;
  while (nextPage < presentation.slides.length && presentation.slides[nextPage].hidden) nextPage += 1;
  return {
    page: index + 1, count: presentation.slides.length,
    previous: index > firstPage, next: nextPage < presentation.slides.length,
  };
}

export function CoursePpt({ url, cacheKey, name, interactive, toolbar, locked, directorPage, onPage }: {
  url: string;
  cacheKey: string;
  name: string;
  interactive: boolean;
  toolbar?: HTMLElement | null;
  /** 只读镜像（控台监看）：不本地翻页、不自动换片，只跟随 directorPage。 */
  locked?: boolean;
  directorPage?: CoursePageState;
  /** 本端作为页码发起端（讲台）：翻页后上报共享页码。 */
  onPage?: (page: number) => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const player = useRef<Viewer | null>(null);
  const presentationRef = useRef<Presentation | null>(null);
  const directorRef = useRef(directorPage);
  directorRef.current = directorPage;
  const appliedDirector = useRef<number | null>(null);
  const requestedIndex = useRef<number | null>(null);
  const onPageRef = useRef(onPage);
  onPageRef.current = onPage;
  // 讲台可本地翻页；控台监看与编辑画布始终只读跟随。
  const canLocal = interactive && !locked && !!onPage;
  const [playback, setPlayback] = useState<Playback>();
  // 放映失败时保留真实原因，避免一句「无法放映」掩盖解析/读取/构造哪一步出错。
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useLayoutEffect(() => {
    const container = viewport.current;
    if (!container || error) return;
    const controller = new AbortController();
    const { signal } = controller;
    let viewer: Viewer | undefined;
    let unsubscribe: (() => void) | undefined;
    let releaseLease: (() => void) | undefined;
    appliedDirector.current = null;
    requestedIndex.current = null;

    const cached = peekPptDeck(url, cacheKey);
    if (cached) {
      const start = pageIndex(cached, directorRef.current?.page ?? 1);
      setPlayback(playbackFrom(cached, start));
    } else setPlayback(undefined);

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
        const firstPage = pageIndex(presentation, 1);
        if (!presentation.slides.some(slide => !slide.hidden)) throw new Error('PPT 没有可放映的页面');
        const director = directorRef.current;
        const start = director ? pageIndex(presentation, director.page) : firstPage;
        const instance = new WebPptViewer(container, presentation, {
          index: start, skipHidden: true, animate: canLocal, autoAdvance: canLocal,
          media: canLocal ? 'player' : 'badge',
        });
        viewer = instance;
        player.current = instance;
        presentationRef.current = presentation;

        // 初始化、动画步骤和控台指令都不回写。只同步讲台真正换片的事件。
        let lastIndex = start;
        function updatePlayback() {
          const { index, animationDone, hasPendingAnimation } = instance;
          if (index !== lastIndex) {
            lastIndex = index;
            if (canLocal && index !== requestedIndex.current) onPageRef.current?.(index + 1);
            requestedIndex.current = null;
          }
          const base = playbackFrom(presentation, index, firstPage);
          setPlayback({ ...base,
            previous: animationDone > 0 || base.previous, next: hasPendingAnimation || base.next });
        }
        unsubscribe = instance.state.subscribe(updatePlayback);
        updatePlayback();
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
      controller.abort();
      player.current = null;
      presentationRef.current = null;
      unsubscribe?.();
      viewer?.destroy();
      releaseLease?.();
      container.replaceChildren();
    };
  }, [url, cacheKey, canLocal, attempt, error, name]);

  const advance = useCallback((direction: 'previous' | 'next') => {
    const viewer = player.current;
    if (!viewer || error) return;
    try {
      if (direction === 'previous') viewer.prev();
      else viewer.next();
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      console.error('[课件放映] 翻页失败', { name, reason, cause });
      setError(reason || '课件翻页失败');
    }
  }, [error, name]);

  // 控台受控页码：只读镜像与讲台都按共享页码跳页；讲台自己的翻页会经服务端回执对齐，已是该页时只记账。
  useEffect(() => {
    if (!directorPage || appliedDirector.current === directorPage.revision) return;
    const viewer = player.current;
    const presentation = presentationRef.current;
    if (!viewer || !presentation || error) return;
    const target = pageIndex(presentation, directorPage.page);
    appliedDirector.current = directorPage.revision;
    if (viewer.index === target) return;
    try {
      requestedIndex.current = target;
      viewer.goTo(target);
    } catch (cause) {
      requestedIndex.current = null;
      const reason = cause instanceof Error ? cause.message : String(cause);
      console.error('[课件放映] 同步页码失败', { name, reason, cause });
    }
  }, [directorPage, error, playback, name]);

  // 讲台键盘翻页：←/↑/PageUp 上一页，→/↓/PageDown 下一页；左右方向键与方向键上下一并支持。
  useEffect(() => {
    if (!canLocal || error) return;
    const host = viewport.current;
    if (!host) return;
    function handlePageKey(event: KeyboardEvent) {
      const previous = event.key === 'PageUp' || event.key === 'ArrowLeft' || event.key === 'ArrowUp';
      const next = event.key === 'PageDown' || event.key === 'ArrowRight' || event.key === 'ArrowDown';
      if ((!previous && !next) || event.defaultPrevented || event.isComposing || event.repeat ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !player.current) return;
      const target = event.target;
      if (target instanceof Element) {
        if (target.closest('input, textarea, select, [contenteditable], [role="textbox"], audio, video')) return;
        // 独立的模态弹窗打开时不抢方向键；兼容仍放在 dialog 里的宿主。
        const dialog = target.closest('dialog[open]');
        if (dialog && !dialog.contains(host)) return;
      }
      event.preventDefault();
      advance(previous ? 'previous' : 'next');
    }
    document.addEventListener('keydown', handlePageKey);
    return () => document.removeEventListener('keydown', handlePageKey);
  }, [canLocal, error, advance]);

  // 投屏端：滑动翻页（含纵向），点击按左右分区决定上一页/下一页。
  const turn = usePageGestures({ enabled: canLocal && !error, onTurn: advance });

  return <div className="course-ppt course-media" role="group" aria-label={name} data-page={playback?.page}>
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
    {canLocal && toolbar && playback && !error && createPortal(
      <div className="course-ppt-controls" role="group" aria-label="PPT 放映控制">
        <Button disabled={!playback.previous} aria-keyshortcuts="PageUp ArrowLeft" onClick={() => advance('previous')}>上一步</Button>
        <span aria-label={'第 ' + playback.page + ' 页，共 ' + playback.count + ' 页'}>{playback.page} / {playback.count}</span>
        <Button disabled={!playback.next} aria-keyshortcuts="PageDown ArrowRight" onClick={() => advance('next')}>下一步</Button>
      </div>, toolbar)}
  </div>;
}
