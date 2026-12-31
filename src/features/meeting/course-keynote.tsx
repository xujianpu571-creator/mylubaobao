import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Deck } from '@dotkey/core';
import { KeynoteProvider, SlidePlayer, Stage, type Playback } from '@dotkey/react';
import { Button } from '../../components/ui/controls.tsx';
import type { CoursePageState } from '../../contracts/meeting.ts';
import { assetKeynoteDeckUrl, assetKeynoteResourceUrl } from './meeting-api.ts';
import { usePageGestures } from './page-gestures.ts';
import { acquireKeynoteDeck, peekKeynoteDeck } from './keynote-deck-cache.ts';

/** 可放映的幻灯片下标（跳过 Keynote 里标记「跳过幻灯片」的页；全部跳过时退回全部页）。 */
function navigableIndices(deck: Deck): number[] {
  const slides = deck.slides;
  const indices = slides.map((_, index) => index).filter(index => !slides[index].skipped);
  return indices.length ? indices : slides.map((_, index) => index);
}

/** 共享页码 → 幻灯片下标（落在跳过页时按最近可放映页解析，与 PPT 隐藏页处理一致）。 */
function pageIndex(deck: Deck, page: number): number {
  const total = deck.slides.length;
  const navigable = navigableIndices(deck);
  const raw = Math.min(total - 1, Math.max(0, Math.trunc(page) - 1));
  if (navigable.includes(raw)) return raw;
  for (let index = raw + 1; index < total; index += 1) if (navigable.includes(index)) return index;
  for (let index = raw - 1; index >= 0; index -= 1) if (navigable.includes(index)) return index;
  return navigable[0] ?? 0;
}

export function CourseKeynote({ id, checksum, name, interactive, toolbar, locked, directorPage, onPage }: {
  id: string;
  checksum: string;
  name: string;
  interactive: boolean;
  toolbar?: HTMLElement | null;
  /** 只读镜像（控台监看 / 电脑端左栏）：不本地翻页、不播放构建动画，只跟随 directorPage。 */
  locked?: boolean;
  directorPage?: CoursePageState;
  /** 本端作为页码发起端（讲台）：翻页后上报共享页码与总页数。 */
  onPage?: (page: number, count?: number) => void;
}) {
  const deckUrl = assetKeynoteDeckUrl(id, checksum);
  const resolveResource = useCallback((resourceId: string) => assetKeynoteResourceUrl(id, resourceId), [id]);
  const host = useRef<HTMLDivElement>(null);
  const playbackRef = useRef<Playback | null>(null);
  const directorRef = useRef(directorPage);
  directorRef.current = directorPage;
  const appliedDirector = useRef<number | null>(null);
  const reportedPage = useRef<number | null>(null);
  // 讲台可本地翻页并播放对象构建；控台监看与编辑画布始终只读跟随。
  const canLocal = interactive && !locked && !!onPage;
  const [deck, setDeck] = useState<Deck | null>(null);
  const [slideIndex, setSlideIndex] = useState<number | null>(null);
  const [count, setCount] = useState(0);
  // 从讲台返回（或控台跳页）进入时直接显示完成态；本地前进按 Keynote 顺序播放构建。
  const [enterAtEnd, setEnterAtEnd] = useState(true);
  const [stageInfo, setStageInfo] = useState({ stage: 0, stageCount: 0 });
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useLayoutEffect(() => {
    if (error) return;
    const controller = new AbortController();
    const { signal } = controller;
    let releaseLease: (() => void) | undefined;
    reportedPage.current = null;
    appliedDirector.current = null;
    playbackRef.current = null;

    const startAt = (value: Deck) => {
      const director = directorRef.current;
      return director ? pageIndex(value, director.page) : (navigableIndices(value)[0] ?? 0);
    };
    const cached = peekKeynoteDeck(deckUrl, checksum);
    if (cached && cached.slides.length) {
      setDeck(cached);
      setCount(cached.slides.length);
      setSlideIndex(startAt(cached));
      setEnterAtEnd(true);
    } else {
      setDeck(null);
      setSlideIndex(null);
      setCount(0);
    }

    void (async () => {
      try {
        const lease = await acquireKeynoteDeck(deckUrl, checksum, signal);
        releaseLease = lease.release;
        if (signal.aborted) {
          lease.release();
          releaseLease = undefined;
          return;
        }
        const value = lease.deck;
        if (!value.slides.length) throw new Error('Keynote 没有可放映的幻灯片');
        setDeck(value);
        setCount(value.slides.length);
        setSlideIndex(startAt(value));
        setEnterAtEnd(true);
      } catch (cause) {
        // 组件卸载、StrictMode 复挂载或切换预览都会主动取消等待，属于正常控制流。
        if (signal.aborted || (cause instanceof Error && cause.name === 'AbortError')) return;
        const reason = cause instanceof Error ? cause.message : String(cause);
        console.error('[课件放映] Keynote 初始化失败', { name, id, reason, cause });
        setError(reason || '课件解析失败');
      }
    })();

    return () => {
      controller.abort();
      playbackRef.current = null;
      releaseLease?.();
    };
  }, [deckUrl, checksum, attempt, error, name, id]);

  const stepSlide = useCallback((direction: 1 | -1) => {
    if (!deck || slideIndex === null) return;
    const navigable = navigableIndices(deck);
    const position = navigable.indexOf(slideIndex);
    const from = position === -1 ? navigable.findIndex(index => index >= slideIndex) : position;
    const next = navigable[from + direction];
    if (next === undefined) return;
    setEnterAtEnd(direction < 0);
    setStageInfo({ stage: 0, stageCount: 0 });
    setSlideIndex(next);
  }, [deck, slideIndex]);

  const advance = useCallback((direction: 'previous' | 'next') => {
    if (!canLocal || error || !deck) return;
    const playback = playbackRef.current;
    if (direction === 'next' && playback?.hasNext) { playback.next(); return; }
    if (direction === 'previous' && playback?.hasPrevious) { playback.previous(); return; }
    stepSlide(direction === 'next' ? 1 : -1);
  }, [canLocal, error, deck, stepSlide]);

  // 控台/讲台共享页码：受控页码变化时跳页（只读镜像与讲台都跟随），已是该页时只记账。
  useEffect(() => {
    if (!directorPage || !deck) return;
    if (appliedDirector.current === directorPage.revision) return;
    appliedDirector.current = directorPage.revision;
    const target = pageIndex(deck, directorPage.page);
    setEnterAtEnd(true);
    setStageInfo({ stage: 0, stageCount: 0 });
    setSlideIndex(previous => previous === target ? previous : target);
  }, [directorPage, deck]);

  const page = slideIndex === null ? null : slideIndex + 1;
  // 讲台本地翻页后上报共享页码与总页数（只报真正变化的页；镜像与编辑画布不上报）。
  useEffect(() => {
    if (!canLocal || !onPage || page === null || !deck || error) return;
    if (reportedPage.current === page) return;
    reportedPage.current = page;
    onPage(page, count);
  }, [canLocal, onPage, page, count, deck, error]);

  // 讲台键盘翻页：←/↑/PageUp 上一页，→/↓/PageDown 下一页（与 PPT 一致）。
  useEffect(() => {
    if (!canLocal || error) return;
    const element = host.current;
    if (!element) return;
    function handlePageKey(event: KeyboardEvent) {
      const previous = event.key === 'PageUp' || event.key === 'ArrowLeft' || event.key === 'ArrowUp';
      const next = event.key === 'PageDown' || event.key === 'ArrowRight' || event.key === 'ArrowDown';
      if ((!previous && !next) || event.defaultPrevented || event.isComposing || event.repeat ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target;
      if (target instanceof Element) {
        if (target.closest('input, textarea, select, [contenteditable], [role="textbox"], audio, video')) return;
        const dialog = target.closest('dialog[open]');
        if (dialog && !dialog.contains(element)) return;
      }
      event.preventDefault();
      advance(previous ? 'previous' : 'next');
    }
    document.addEventListener('keydown', handlePageKey);
    return () => document.removeEventListener('keydown', handlePageKey);
  }, [canLocal, error, advance]);

  // 投屏端：滑动翻页（含纵向），点击按左右分区决定上一页/下一页。
  const turn = usePageGestures({ enabled: canLocal && !error, onTurn: advance });

  const handleStageChange = useCallback((stage: number, stageCount: number) => {
    setStageInfo(previous => previous.stage === stage && previous.stageCount === stageCount
      ? previous : { stage, stageCount });
  }, []);

  const navigable = deck ? navigableIndices(deck) : [];
  const position = slideIndex === null ? -1 : navigable.indexOf(slideIndex);
  const hasPrevious = stageInfo.stage > 0 || position > 0;
  const hasNext = stageInfo.stage < stageInfo.stageCount || (position >= 0 && position < navigable.length - 1);
  const ready = deck !== null && slideIndex !== null && !error;

  return <div className="course-keynote course-media" role="group" aria-label={name}>
    {/* 容器必须始终参与布局：Stage 依赖容器实测尺寸缩放，解析完成前保持占位尺寸、仅隐藏内容。 */}
    <div ref={host} className="course-keynote-viewport"
      style={{ visibility: ready ? 'visible' : 'hidden', ...turn.style }}
      aria-hidden={!ready}
      onPointerDown={turn.onPointerDown} onPointerUp={turn.onPointerUp}
      onPointerCancel={turn.onPointerCancel} onClick={canLocal ? turn.onClick : undefined}>
      {ready && <KeynoteProvider deck={deck} source={resolveResource} playMedia={false}>
        <Stage fit="contain" containerStyle={{ width: '100%', height: '100%' }}>
          <SlidePlayer slide={deck.slides[slideIndex]} animate={canLocal} enterAtEnd={enterAtEnd}
            playbackRef={playbackRef} onStageChange={handleStageChange} />
        </Stage>
      </KeynoteProvider>}
    </div>
    {error ? <div className="canvas-module-placeholder course-ppt-error" role="alert">
      <span>无法放映 Keynote</span>
      <em title={error}>{error}</em>
      {interactive && <Button onClick={() => { setDeck(null); setSlideIndex(null); setError(null); setAttempt(value => value + 1); }}>重试</Button>}
    </div> : !ready && <div className="canvas-module-placeholder" role="status">正在读取 Keynote…</div>}
    {canLocal && toolbar && ready && page !== null && createPortal(
      <div className="course-ppt-controls" role="group" aria-label="Keynote 放映控制">
        <Button disabled={!hasPrevious} aria-keyshortcuts="PageUp ArrowLeft" onClick={() => advance('previous')}>上一步</Button>
        <span aria-label={'第 ' + page + ' 页，共 ' + count + ' 页'}>{page} / {count}</span>
        <Button disabled={!hasNext} aria-keyshortcuts="PageDown ArrowRight" onClick={() => advance('next')}>下一步</Button>
      </div>, toolbar)}
  </div>;
}
