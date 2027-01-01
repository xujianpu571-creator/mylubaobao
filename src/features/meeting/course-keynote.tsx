import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Deck } from '@dotkey/core';
import { KeynoteProvider, SlidePlayer, Stage, type Playback } from '@dotkey/react';
import { Button } from '../../components/ui/controls.tsx';
import { sameCursor } from '../../contracts/course-page.ts';
import type { CourseCursorReport, CoursePageState } from '../../contracts/meeting.ts';
import { assetKeynoteDeckUrl, assetKeynoteResourceUrl } from './meeting-api.ts';
import { usePageGestures } from './page-gestures.ts';
import { acquireKeynoteDeck, peekKeynoteDeck } from './keynote-deck-cache.ts';
import { useCourseKeys } from './presenter-keys.ts';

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

/** 幻灯片构建阶段总数（0 表示该页一次显示完整，无逐步构建）。 */
function stageCountAt(deck: Deck | null | undefined, index: number | null): number {
  if (!deck || index === null) return 0;
  return Math.max(0, Math.trunc(deck.slides[index]?.stageCount ?? 0));
}

export function CourseKeynote({ id, checksum, name, interactive, toolbar, locked, directorPage, onPage, active = true }: {
  id: string;
  checksum: string;
  name: string;
  interactive: boolean;
  toolbar?: HTMLElement | null;
  /** 只读镜像（控台监看 / 电脑端左栏）：不本地翻页、不播放构建动画，只跟随共享游标。 */
  locked?: boolean;
  directorPage?: CoursePageState;
  /** 讲台上报共享游标（页 + 构建阶段 + 总页数）。 */
  onPage?: (cursor: CourseCursorReport) => void;
  /** 当前是否真正显示在画面上：被覆盖场景遮住时屏蔽本地按键与上报，但保持挂载。 */
  active?: boolean;
}) {
  const deckUrl = assetKeynoteDeckUrl(id, checksum);
  const resolveResource = useCallback((resourceId: string) => assetKeynoteResourceUrl(id, resourceId), [id]);
  const host = useRef<HTMLDivElement>(null);
  const playbackRef = useRef<Playback | null>(null);
  const directorRef = useRef(directorPage);
  directorRef.current = directorPage;
  const appliedDirector = useRef<number | null>(null);
  const lastReport = useRef<CourseCursorReport | null>(null);
  // 新页挂载后要无动画定位到的中间构建阶段（0 < stage < stageCount）；首帧/末帧由 enterAtEnd 直接给定。
  const pendingStage = useRef<number | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  // 讲台可本地翻页并播放构建；控台监看与编辑画布始终只读跟随。
  const canLocal = interactive && !locked && !!onPage;
  const [deck, setDeck] = useState<Deck | null>(null);
  const [slideIndex, setSlideIndex] = useState<number | null>(null);
  const [count, setCount] = useState(0);
  // 从讲台返回（或控台跳页）进入时直接显示完成态；本地前进按 Keynote 顺序播放构建。
  const [enterAtEnd, setEnterAtEnd] = useState(true);
  const [stageInfo, setStageInfo] = useState({ stage: 0, stageCount: 0 });
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const initialPlacement = useCallback((value: Deck, index: number, director: CoursePageState | undefined) => {
    const steps = stageCountAt(value, index);
    if (director?.landing === 'terminal') return { end: true, stage: steps };
    if (director?.step !== undefined) {
      const stage = Math.max(0, Math.min(director.step, steps));
      return { end: stage === steps, stage };
    }
    // 讲台从第 0 阶段开始可逐步播放构建；只读监看无具体步数时显示整页完成态。
    return canLocal ? { end: false, stage: 0 } : { end: true, stage: steps };
  }, [canLocal]);

  useLayoutEffect(() => {
    if (error) return;
    const controller = new AbortController();
    const { signal } = controller;
    let releaseLease: (() => void) | undefined;
    appliedDirector.current = null;
    lastReport.current = null;
    pendingStage.current = null;
    playbackRef.current = null;

    const startAt = (value: Deck) => {
      const director = directorRef.current;
      return director ? pageIndex(value, director.page) : (navigableIndices(value)[0] ?? 0);
    };
    const place = (value: Deck) => {
      const index = startAt(value);
      const director = directorRef.current;
      const placement = initialPlacement(value, index, director);
      const steps = stageCountAt(value, index);
      if (placement.stage > 0 && placement.stage < steps) pendingStage.current = placement.stage;
      setDeck(value);
      setCount(value.slides.length);
      setSlideIndex(index);
      setEnterAtEnd(placement.end);
      setStageInfo({ stage: placement.stage, stageCount: steps });
      if (director) appliedDirector.current = director.revision;
      // 不预置 lastReport：由上报 effect 统一判断，落点指令 / 总页数首次上报不会被当成回声吞掉。
      lastReport.current = null;
    };
    const cached = peekKeynoteDeck(deckUrl, checksum);
    if (cached && cached.slides.length) {
      place(cached);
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
        place(value);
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
  }, [deckUrl, checksum, attempt, error, name, id, initialPlacement]);

  const stepSlide = useCallback((direction: 1 | -1) => {
    if (!deck || slideIndex === null) return;
    const navigable = navigableIndices(deck);
    const position = navigable.indexOf(slideIndex);
    const from = position === -1 ? navigable.findIndex(index => index >= slideIndex) : position;
    const next = navigable[from + direction];
    if (next === undefined) return;
    const steps = stageCountAt(deck, next);
    const end = direction < 0;
    pendingStage.current = null;
    setEnterAtEnd(end);
    setStageInfo({ stage: end ? steps : 0, stageCount: steps });
    setSlideIndex(next);
  }, [deck, slideIndex]);

  const advance = useCallback((direction: 'previous' | 'next') => {
    if (!canLocal || error || !deck || !activeRef.current) return;
    const playback = playbackRef.current;
    if (direction === 'next' && playback?.hasNext) { playback.next(); return; }
    if (direction === 'previous' && playback?.hasPrevious) { playback.previous(); return; }
    stepSlide(direction === 'next' ? 1 : -1);
  }, [canLocal, error, deck, stepSlide]);

  // 新页/中间阶段的无动画定位：SlidePlayer 挂载后把播放对象拨到目标阶段。
  useEffect(() => {
    const desired = pendingStage.current;
    if (desired === null || slideIndex === null) return;
    const playback = playbackRef.current;
    if (!playback) return;
    try {
      if (playback.stage !== desired) playback.goTo(desired, { animate: false });
    } catch { /* 播放对象尚未就绪时由 onStageChange 校正 */ }
    pendingStage.current = null;
    setStageInfo(previous => previous.stage === desired ? previous : { stage: desired, stageCount: previous.stageCount });
  }, [slideIndex, stageInfo.stage, stageInfo.stageCount, deck]);

  // 共享游标变化（控台步进/跳页或本地翻页回执）：讲台与只读镜像都对齐到目标页与目标构建阶段。
  useEffect(() => {
    if (!directorPage || !deck) return;
    if (appliedDirector.current === directorPage.revision) return;
    appliedDirector.current = directorPage.revision;
    const target = pageIndex(deck, directorPage.page);
    const steps = stageCountAt(deck, target);
    const landing = directorPage.landing === 'terminal';
    const explicit = landing ? steps
      : directorPage.step !== undefined ? Math.max(0, Math.min(directorPage.step, steps)) : undefined;
    if (target !== slideIndex) {
      const backward = slideIndex !== null && target < slideIndex;
      const desired = explicit ?? (backward || !canLocal ? steps : 0);
      const end = desired === steps;
      pendingStage.current = desired > 0 && desired < steps ? desired : null;
      setEnterAtEnd(end);
      setStageInfo({ stage: desired, stageCount: steps });
      setSlideIndex(target);
      return;
    }
    if (explicit === undefined) return;
    const playback = playbackRef.current;
    setStageInfo({ stage: explicit, stageCount: steps });
    if (!playback) return;
    try {
      if (explicit === steps) {
        if (playback.stage !== steps) playback.goTo(steps, { animate: false });
      } else if (explicit > playback.stage && canLocal && explicit === playback.stage + 1) {
        // 讲台收到控台「下一步」：照常播放这一批构建；其余跨多步或只读监看直接落位不重播。
        playback.next();
      } else if (explicit !== playback.stage) {
        playback.goTo(explicit, { animate: false });
      }
    } catch { /* 忽略无效阶段 */ }
  }, [directorPage, deck, slideIndex, canLocal]);

  const page = slideIndex === null ? null : slideIndex + 1;
  const steps = stageCountAt(deck, slideIndex);
  const stage = Math.max(0, Math.min(stageInfo.stage, steps));
  // 讲台本地构建/翻页后上报共享游标（只报真正变化的值；镜像与编辑画布不上报）。
  useEffect(() => {
    if (!canLocal || !onPage || page === null || !deck || error || !activeRef.current) return;
    if (pendingStage.current !== null) return;
    const cursor: CourseCursorReport = { page, step: stage, steps, count };
    const last = lastReport.current;
    if (last && last.page === cursor.page && (last.step ?? 0) === stage &&
        (last.steps ?? 0) === steps && (last.count ?? 0) === count) return;
    lastReport.current = cursor;
    const director = directorRef.current;
    // 具体游标回声不回写；落点指令（landing）与首次取得的总页数需要回报一次。
    if (director && appliedDirector.current === director.revision && director.landing === undefined &&
        sameCursor(director, cursor) && (director.count ?? 0) === count) return;
    onPage(cursor);
  }, [canLocal, onPage, page, stage, steps, count, deck, error, active]);

  // 统一翻页笔输入层（翻页键/方向键/媒体键与 keyCode 兜底）。
  useCourseKeys({ enabled: canLocal && active && !error, onTurn: advance, scope: host });

  // 投屏端：滑动翻页（含纵向），点击按左右分区决定上一步/下一步。
  const turn = usePageGestures({ enabled: canLocal && active && !error, onTurn: advance });

  const handleStageChange = useCallback((nextStage: number, nextCount: number) => {
    setStageInfo(previous => previous.stage === nextStage && previous.stageCount === nextCount
      ? previous : { stage: nextStage, stageCount: nextCount });
  }, []);

  const navigable = deck ? navigableIndices(deck) : [];
  const position = slideIndex === null ? -1 : navigable.indexOf(slideIndex);
  const hasPrevious = stage > 0 || position > 0;
  const hasNext = stage < steps || (position >= 0 && position < navigable.length - 1);
  const ready = deck !== null && slideIndex !== null && !error;

  return <div className="course-keynote course-media" role="group" aria-label={name} data-page={page ?? undefined} data-step={stage}>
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
        <span aria-label={'第 ' + page + ' 页，共 ' + count + ' 页' + (steps > 0 ? '，第 ' + stage + ' 步，共 ' + steps + ' 步' : '')}>
          {page} / {count}{steps > 0 ? ' · ' + stage + '/' + steps : ''}
        </span>
        <Button disabled={!hasNext} aria-keyshortcuts="PageDown ArrowRight" onClick={() => advance('next')}>下一步</Button>
      </div>, toolbar)}
  </div>;
}
