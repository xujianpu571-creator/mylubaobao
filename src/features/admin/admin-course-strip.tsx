import { useEffect, useRef, useState } from 'react';
import type { FormEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Button, Field, IconButton } from '../../components/ui/controls.tsx';
import { Icon } from '../../components/ui/icon.tsx';
import { assetRemarkLength, canRemoveCourse, cleanAssetRemark, maxAssetRemarkLength, type Asset } from '../../contracts/assets.ts';
import type { CanvasLayout } from '../../contracts/layout.ts';
import type { CoursePageChange, CoursePageState } from '../../contracts/meeting.ts';
import { advanceCursor, retreatCursor } from '../../contracts/course-page.ts';
import { assetContentUrl, assetKeynoteDeckUrl } from '../meeting/meeting-api.ts';
import { loadCoursePage, peekCoursePage } from '../meeting/course-page-cache.ts';
import { loadPptThumb, loadTextPreview, peekPptThumb, peekTextPreview } from '../meeting/course-thumb-cache.ts';
import { pickAdjacentCourse, reorderCourseQueue, withCourse } from '../meeting/course-queue.ts';
import { pptPages, resolvePptPage, type PptPages } from '../meeting/course-pagination.ts';
import { acquirePptDeck, preloadPptDeck } from '../meeting/ppt-deck-cache.ts';
import { preloadKeynoteDeck } from '../meeting/keynote-deck-cache.ts';
import { uploadLabel } from '../meeting/upload-progress.ts';

const formatNames: Record<Asset['kind'], string> = {
  image: '图片', video: '视频', audio: '音频', pdf: 'PDF', text: '文本', ppt: 'PPT', word: 'Word', html: 'H5', keynote: 'Keynote',
};

/** 课件名过长时仅显示前 25 字，完整名称保留在 title 中。 */
function shortCourseName(name: string): string {
  const chars = [...name];
  return chars.length > 25 ? chars.slice(0, 25).join('') + '…' : name;
}

type Preview = { status: 'loading' | 'ready' | 'error'; url?: string; pageCount?: number };

type DragSession = {
  id: string;
  from: number;
  pointerId: number;
  startX: number;
  startY: number;
  /** 拖拽开始时各卡片的中线 X（滑动条会被横向滚动裁切时，只用于判定换位）。 */
  centers: number[];
  /** 卡片槽距（卡片宽 + 间距），用于让其它卡片让位。 */
  pitch: number;
  target: number;
  moved: boolean;
  card: HTMLDivElement;
  stripRect: DOMRect;
  cleanup: () => void;
};

type DragView = { id: string; dx: number; target: number; from: number; pitch: number };

/**
 * 控台导播台：讲台画布下方的课件预览条。
 * 左侧添加课件，横向卡片单选即切到讲台（16:9 缩略图：图片直读、PDF/Word 惰性取首屏、其它类型用图标）；
 * PDF、Word、PPT、Keynote 和支持跳页协议的 HTML 在条头提供翻页与页码跳转。
 * PPT 页数取解析后的 deck 并按讲台同一隐藏页规则步进；HTML 仅在 H5 上报可跳页与总页数后提供控台翻页。
 * 卡片底部备注行单击行内编辑（挂在资产上跨场保留，Enter/失焦保存、Esc 取消、清空即删除）；
 * 按住卡片拖动超过 6px 进入排序，中线换位、松手写回本场 courseQueue（不改当前课件、不重置页码）。
 */
export function AdminCourseStrip({
  assets, layout, coursePage, h5Count, disabled, uploading, uploadPercent, loadError,
  onCoursePage, onSelectCourse, onChangeLayout, onRemark, onUpload, onRemove, onReload,
}: {
  assets: Asset[];
  layout: CanvasLayout;
  coursePage: CoursePageState;
  h5Count?: number;
  disabled: boolean;
  uploading: boolean;
  uploadPercent: number | null;
  loadError: string;
  onCoursePage: (change: CoursePageChange) => void;
  onSelectCourse: (assetId: string) => void;
  onChangeLayout: (layout: CanvasLayout) => void;
  onRemark: (assetId: string, remark: string) => void;
  onUpload: (files: File[]) => void;
  onRemove: (asset: Asset) => void;
  onReload: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  // 课件条只认本场队列：顺序与讲台一致，移除后立即消失，不依赖资产列表的 removedFromList 兜底。
  const courses = layout.courseQueue
    .map(id => assets.find(asset => asset.id === id))
    .filter((asset): asset is Asset => Boolean(asset));
  const unavailable = layout.courseQueue.filter(id => !assets.some(asset => asset.id === id));
  const activeCourseId = layout.activeCourseId;
  const activeCourse = assets.find(asset => asset.id === activeCourseId);
  const pagedKind = activeCourse?.available &&
    (activeCourse.kind === 'pdf' || activeCourse.kind === 'word' || activeCourse.kind === 'html' ||
      activeCourse.kind === 'keynote' || activeCourse.kind === 'ppt')
    ? activeCourse.kind : null;

  // 只预取当前与相邻课件：切换课件时解析结果已在内存中，重复进出不再重新解析。
  const prefetchSignature = [layout.activeCourseId ?? '', layout.courseQueue.join(','),
    courses.filter(asset => (asset.kind === 'ppt' || asset.kind === 'keynote') && asset.available)
      .map(asset => asset.id + ':' + asset.checksum).join('|')].join('~');
  useEffect(() => {
    const ids = new Set<string>();
    if (layout.activeCourseId) ids.add(layout.activeCourseId);
    for (const direction of ['previous-course', 'next-course'] as const) {
      const neighbour = pickAdjacentCourse(layout, courses, direction);
      if (neighbour.status === 'selected') ids.add(neighbour.asset.id);
    }
    for (const id of ids) {
      const asset = courses.find(candidate => candidate.id === id);
      if (asset?.kind === 'ppt' && asset.available) {
        preloadPptDeck(assetContentUrl(asset.id, asset.checksum), asset.checksum);
      } else if (asset?.kind === 'keynote' && asset.available) {
        preloadKeynoteDeck(assetKeynoteDeckUrl(asset.id, asset.checksum), asset.checksum);
      }
    }
  }, [prefetchSignature]);

  // PDF / Word 首屏缩略图与页数：复用模块级课件页图缓存（与讲台/监看共享），刷新与重进直接命中。
  const [previews, setPreviews] = useState<Record<string, Preview>>({});
  const [pageAttempt, setPageAttempt] = useState(0);
  const pagedCourses = courses.filter(asset => asset.available && (asset.kind === 'pdf' || asset.kind === 'word'));
  const pagedKey = pagedCourses.map(asset => `${asset.id}:${asset.kind}:${asset.checksum}`).join('|');
  const cachedPreview = (asset: Asset): Preview => {
    if (asset.kind !== 'pdf' && asset.kind !== 'word') return { status: 'error' };
    const cached = peekCoursePage(asset.id, asset.kind, 1, 16 / 9);
    return cached ? { status: 'ready', url: cached.url, pageCount: cached.pageCount }
      : previews[asset.id] ?? { status: 'loading' };
  };
  useEffect(() => {
    const controllers: AbortController[] = [];
    for (const asset of pagedCourses) {
      const kind = asset.kind as 'pdf' | 'word';
      if (peekCoursePage(asset.id, kind, 1, 16 / 9)) continue;
      const controller = new AbortController();
      controllers.push(controller);
      void loadCoursePage(asset.id, kind, 1, 16 / 9, controller.signal).then(() => {
        // 共享请求完成即刷新，不负责释放 blob URL（由缓存按 LRU 管理）。
        setPreviews(previous => ({ ...previous, [asset.id]: { status: 'ready' } }));
      }, (cause: unknown) => {
        if (controller.signal.aborted || (cause as Error)?.name === 'AbortError') return;
        setPreviews(previous => ({ ...previous, [asset.id]: { status: 'error' } }));
      });
    }
    return () => controllers.forEach(controller => controller.abort());
  }, [pagedKey, pageAttempt]);

  // PPT 首页与文本开头：与 PDF/Word 首屏同一目标——卡片显示真实封面而不是文件图标。
  const [, setThumbTick] = useState(0);
  const thumbSignature = courses.filter(asset => asset.available && (asset.kind === 'ppt' || asset.kind === 'text'))
    .map(asset => `${asset.id}:${asset.kind}:${asset.checksum}`).join('|');
  useEffect(() => {
    let active = true;
    for (const asset of courses) {
      if (!asset.available || (asset.kind !== 'ppt' && asset.kind !== 'text')) continue;
      const key = asset.id + ':' + asset.checksum;
      const url = assetContentUrl(asset.id, asset.checksum);
      if (asset.kind === 'ppt' && !peekPptThumb(key)) {
        void loadPptThumb(url, key, asset.checksum).then(() => { if (active) setThumbTick(value => value + 1); });
      } else if (asset.kind === 'text' && peekTextPreview(key) === undefined) {
        void loadTextPreview(url, key).then(() => { if (active) setThumbTick(value => value + 1); });
      }
    }
    return () => { active = false; };
  }, [thumbSignature]);

  // PPT：与放映和缩略图共用同一份解析结果（租约保护解析不被淘汰中止）。
  // 只保留页码快照，切换课件后不持有旧课件资源；旧请求晚到由 controller.abort() 丢弃。
  const [ppt, setPpt] = useState<{ url: string; pages: PptPages | null }>();
  const pptKey = pagedKind === 'ppt' ? activeCourse?.checksum : undefined;
  const pptUrl = activeCourseId && pptKey ? assetContentUrl(activeCourseId, pptKey) : undefined;
  useEffect(() => {
    if (!pptUrl || !pptKey) return;
    const controller = new AbortController();
    void acquirePptDeck(pptUrl, pptKey, controller.signal).then(({ presentation, release }) => {
      const pages = pptPages(presentation.slides);
      release();
      if (!controller.signal.aborted) setPpt({ url: pptUrl, pages: pages.visible.length ? pages : null });
    }, () => {
      if (!controller.signal.aborted) setPpt({ url: pptUrl, pages: null });
    });
    return () => controller.abort();
  }, [pptUrl, pptKey, pageAttempt]);

  const pages = ppt && ppt.url === pptUrl ? ppt.pages : undefined;
  const activePreview = activeCourse && (pagedKind === 'pdf' || pagedKind === 'word') ? cachedPreview(activeCourse) : undefined;
  // Keynote 没有服务端页数接口：总页数由讲台随共享页码上报（coursePage.count）；未上报前显示 n/…。
  const reportedCount = typeof coursePage.count === 'number' && Number.isSafeInteger(coursePage.count) && coursePage.count >= 1
    ? coursePage.count : null;
  const total = pagedKind === 'ppt' ? pages?.count ?? null
    : pagedKind === 'html' ? h5Count ?? null
    : pagedKind === 'keynote' ? reportedCount
    : activePreview?.status === 'ready' ? activePreview.pageCount ?? null : null;
  const pageError = pages === null || activePreview?.status === 'error' ? '无法读取课件页数。' : '';
  const currentPage = (pages && resolvePptPage(pages, coursePage.page)) ?? coursePage.page;
  const index = pages?.visible.indexOf(currentPage) ?? -1;
  const previousPage = pages ? pages.visible[index - 1] : currentPage > 1 ? currentPage - 1 : undefined;
  const nextPage = pages ? pages.visible[index + 1] : total !== null && currentPage < total ? currentPage + 1 : undefined;
  // 共享游标：本页还有动画批（PPT 点击批次 / Keynote 构建阶段）时，控台上一页/下一页先推进一批；
  // 批次数归零或到头才翻页（回退到上一页落终态，前进到下一页从第 0 步开始）。
  const currentStep = Math.max(0, coursePage.step ?? 0);
  const steps = Math.max(0, coursePage.steps ?? 0);
  const previousChange = retreatCursor({ page: currentPage, step: currentStep, steps }, previousPage);
  const nextChange = advanceCursor({ page: currentPage, step: currentStep, steps }, nextPage);
  const [pageDraft, setPageDraft] = useState<string | null>(null);
  const pageDone = useRef(false);

  useEffect(() => {
    setPageDraft(null);
    pageDone.current = false;
  }, [currentPage, activeCourseId]);

  function startPageEdit() {
    if (disabled || total === null) return;
    pageDone.current = false;
    setPageDraft(String(currentPage));
  }

  function commitPage() {
    if (pageDraft === null || pageDone.current) return;
    pageDone.current = true;
    const value = Number(pageDraft);
    setPageDraft(null);
    if (disabled || total === null || !Number.isSafeInteger(value) || value < 1 || value > total) return;
    const target = pages ? resolvePptPage(pages, value) : value;
    if (!target) return;
    // 控台直接跳页落该页终态（完整页面），讲台与监看不再停在第 0 步虚线动画态。
    if (target !== currentPage || currentStep < steps) onCoursePage({ page: target, landing: 'terminal' });
  }

  function submitPage(event: FormEvent) {
    event.preventDefault();
    commitPage();
  }

  // 备注行内编辑：独立于「选课件」按钮，不会误触切换；保存后挂在资产上，跨场保留。
  const interactive = disabled || uploading;
  const [remarkEdit, setRemarkEdit] = useState<{ id: string; draft: string } | null>(null);
  const remarkDone = useRef(false);

  useEffect(() => {
    if (!interactive) return;
    remarkDone.current = true;
    setRemarkEdit(null);
  }, [interactive]);

  function startRemarkEdit(asset: Asset) {
    if (interactive) return;
    remarkDone.current = false;
    setRemarkEdit({ id: asset.id, draft: asset.remark ?? '' });
  }

  function commitRemark() {
    const edit = remarkEdit;
    if (!edit || remarkDone.current) return;
    remarkDone.current = true;
    setRemarkEdit(null);
    if (interactive) return;
    const next = cleanAssetRemark(edit.draft);
    if (assetRemarkLength(next) > maxAssetRemarkLength) return;
    const current = assets.find(asset => asset.id === edit.id)?.remark ?? '';
    if (next === current) return;
    onRemark(edit.id, next);
  }

  function cancelRemarkEdit() {
    remarkDone.current = true;
    setRemarkEdit(null);
  }

  // 拖拽排序：按住卡片移动超过 6px 才进入拖拽（区分单击选课件）；
  // 拖动时 DOM 顺序保持不动，被拖卡片跟手平移、其余卡片按槽位让开，松手一次写回新顺序。
  const strip = useRef<HTMLDivElement>(null);
  const drag = useRef<DragSession | null>(null);
  const [dragView, setDragView] = useState<DragView | null>(null);
  const suppressClick = useRef(false);

  function endDrag() {
    const session = drag.current;
    if (!session) return;
    drag.current = null;
    session.cleanup();
    if (session.card.hasPointerCapture?.(session.pointerId)) {
      try { session.card.releasePointerCapture(session.pointerId); } catch { /* 指针可能已释放 */ }
    }
    setDragView(null);
  }

  function releaseClickGuard() {
    suppressClick.current = true;
    window.setTimeout(() => { suppressClick.current = false; }, 150);
  }

  function cancelDrag() {
    if (!drag.current) return;
    endDrag();
  }

  function startDrag(event: ReactPointerEvent<HTMLDivElement>, asset: Asset, index: number) {
    if (interactive || remarkEdit || drag.current || courses.length < 2) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if ((event.target as Element).closest('input, .course-card-remove, .course-card-remark')) return;
    const container = strip.current;
    if (!container) return;
    const nodes = Array.from(container.querySelectorAll<HTMLElement>('.course-strip-cards > .course-card[data-course-id]'));
    if (nodes.length < 2) return;
    const centers = nodes.map(node => {
      const rect = node.getBoundingClientRect();
      return rect.left + rect.width / 2;
    });
    const pitch = centers[1] - centers[0];
    if (!(pitch > 0)) return;
    const card = event.currentTarget;
    const session: DragSession = {
      id: asset.id, from: index, pointerId: event.pointerId,
      startX: event.clientX, startY: event.clientY,
      centers, pitch, target: index, moved: false, card,
      stripRect: container.getBoundingClientRect(), cleanup: () => {},
    };
    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== session.pointerId || drag.current !== session) return;
      const dx = move.clientX - session.startX;
      const dy = move.clientY - session.startY;
      if (!session.moved) {
        if (Math.hypot(dx, dy) < 6) return;
        session.moved = true;
        try { session.card.setPointerCapture(session.pointerId); } catch { /* 仍可由 window 事件接管 */ }
      }
      move.preventDefault();
      const rect = session.stripRect;
      const margin = 32;
      // 拖出课件条（超出留边）视为取消，不写回顺序。
      if (move.clientX < rect.left - margin || move.clientX > rect.right + margin ||
          move.clientY < rect.top - margin || move.clientY > rect.bottom + margin) {
        releaseClickGuard();
        cancelDrag();
        return;
      }
      let target = 0;
      for (let i = 0; i < session.centers.length; i += 1) {
        if (i !== session.from && session.centers[i] < move.clientX) target += 1;
      }
      session.target = target;
      setDragView({ id: session.id, dx, target, from: session.from, pitch: session.pitch });
    };
    const onUp = (up: PointerEvent) => {
      if (up.pointerId !== session.pointerId || drag.current !== session) return;
      const { moved, from, target } = session;
      if (moved) releaseClickGuard();
      endDrag();
      if (!moved || target === from) return;
      const ids = courses.map(course => course.id);
      const [moving] = ids.splice(from, 1);
      if (moving === undefined) return;
      ids.splice(target, 0, moving);
      const courseQueue = reorderCourseQueue(layout.courseQueue, ids);
      if (!courseQueue.every((id, position) => id === layout.courseQueue[position])) {
        onChangeLayout({ ...layout, courseQueue });
      }
    };
    const onCancel = (canceled: PointerEvent) => {
      if (canceled.pointerId !== session.pointerId || drag.current !== session) return;
      releaseClickGuard();
      endDrag();
    };
    const onKey = (key: KeyboardEvent) => {
      if (key.key !== 'Escape' || drag.current !== session) return;
      key.preventDefault();
      releaseClickGuard();
      cancelDrag();
    };
    session.cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey);
    };
    drag.current = session;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey);
  }

  useEffect(() => () => { drag.current?.cleanup(); drag.current = null; }, []);

  return (
    <section className="course-strip" aria-label="课件">
      <input type="file" ref={input} multiple hidden
        accept="image/*,video/*,audio/mpeg,audio/wav,.mp3,.wav,.pdf,.txt,.ppt,.pptx,.doc,.docx,.html,.htm,.key"
        onChange={event => {
          onUpload(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = '';
        }} />
      <div className="course-strip-bar">
        <h3 className="console-heading">课件</h3>
        <Button icon="plus" disabled={disabled || uploading} onClick={() => input.current?.click()}>
          {uploading ? uploadLabel(uploadPercent, '正在保存文件…') : '添加课件'}
        </Button>
        {pagedKind === 'html' && total === null ? (
          <span role="status">未获取 HTML 翻页信息，请在讲台操作</span>
        ) : activeCourse && pagedKind && (
          <div className="console-pager" role="group" aria-label="课件翻页">
            <Button disabled={disabled || !previousChange} onClick={() => previousChange && onCoursePage(previousChange)}>
              {previousChange && previousChange.page === currentPage ? '上一步' : '上一页'}
            </Button>
            {pageDraft === null ? (
              <button type="button" className="console-page" disabled={disabled || total === null}
                aria-label={`第 ${currentPage} 页，共 ${total ?? '未知'} 页` +
                  (steps > 0 ? `，第 ${currentStep} 步，共 ${steps} 步` : '') + '，点击跳页'}
                title={total === null ? '正在读取页数' : '点击输入页码'}
                onClick={startPageEdit}>
                <span className="console-page-current">{currentPage}</span>
                <span className="console-page-total">/ {total ?? '…'}</span>
              </button>
            ) : (
              <form className="console-page-edit" onSubmit={submitPage}>
                <Field className="console-page-input" aria-label="跳转到课件页" type="number" inputMode="numeric"
                  min={1} max={total ?? undefined} step={1} autoFocus value={pageDraft}
                  onChange={event => setPageDraft(event.currentTarget.value)} onBlur={commitPage}
                  onKeyDown={event => {
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      pageDone.current = true;
                      setPageDraft(null);
                    }
                  }} />
                <span className="console-page-total">/ {total ?? '…'}</span>
              </form>
            )}
            {steps > 0 && (
              <span className="console-page-step" title="讲台当前页动画进度"
                aria-label={`本页第 ${currentStep} 步，共 ${steps} 步`}>{currentStep}/{steps} 步</span>
            )}
            <Button disabled={disabled || !nextChange} onClick={() => nextChange && onCoursePage(nextChange)}>
              {nextChange && nextChange.page === currentPage ? '下一步' : '下一页'}
            </Button>
          </div>
        )}
        {pageError && (
          <div className="console-inline-error">
            <span role="alert">{pageError}</span>
            <Button className="ghost" onClick={() => setPageAttempt(value => value + 1)}>重试</Button>
          </div>
        )}
        {loadError && (
          <div className="console-inline-error">
            <span role="alert">{loadError}</span>
            <Button className="ghost" onClick={onReload}>重试</Button>
          </div>
        )}
      </div>
      {!courses.length && !unavailable.length ? (
        <p className="course-strip-empty">还没有课件，添加后点击卡片即可在讲台显示。</p>
      ) : (
        <div ref={strip} className="course-strip-cards" role="group" aria-label="课件列表"
          data-reordering={dragView ? 'true' : undefined}
          onDragStart={event => event.preventDefault()}
          onClickCapture={event => {
            if (!suppressClick.current) return;
            suppressClick.current = false;
            event.preventDefault();
            event.stopPropagation();
          }}>
          {courses.map((asset, index) => {
            const active = activeCourseId === asset.id;
            const preview = cachedPreview(asset);
            const thumbKey = asset.id + ':' + asset.checksum;
            const pptThumb = asset.available && asset.kind === 'ppt' ? peekPptThumb(thumbKey) : undefined;
            const textPreview = asset.available && asset.kind === 'text' ? peekTextPreview(thumbKey) : undefined;
            const dragging = dragView?.id === asset.id;
            let shift = 0;
            if (dragView && !dragging) {
              if (dragView.from < dragView.target && index > dragView.from && index <= dragView.target) shift = -dragView.pitch;
              else if (dragView.target < dragView.from && index >= dragView.target && index < dragView.from) shift = dragView.pitch;
            }
            const style = dragging ? { transform: `translateX(${dragView.dx}px)` }
              : shift ? { transform: `translateX(${shift}px)` } : undefined;
            const remark = asset.remark ?? '';
            const editingRemark = remarkEdit?.id === asset.id;
            return (
              <div key={asset.id} className="course-card" data-active={active}
                data-course-id={asset.id} data-dragging={dragging ? 'true' : undefined} style={style}
                onPointerDown={event => startDrag(event, asset, index)}>
                <button type="button" className="course-card-select" aria-pressed={active}
                  aria-label={'在讲台显示课件 ' + asset.name} disabled={disabled || !asset.available}
                  onClick={() => { if (!active) onSelectCourse(asset.id); }}>
                  <span className="course-card-thumb">
                    {asset.available && asset.kind === 'image' ? (
                      <img src={assetContentUrl(asset.id)} alt="" loading="lazy" draggable={false} />
                    ) : asset.available && asset.kind === 'video' ? (
                      // 只取元数据与首帧：不自动播放，失败时浏览器保持空白并显示下方视频图标由 CSS 兜底。
                      <video src={assetContentUrl(asset.id, asset.checksum) + '#t=0.1'} muted playsInline preload="metadata" />
                    ) : asset.available && (asset.kind === 'pdf' || asset.kind === 'word') && preview?.status === 'ready' && preview.url ? (
                      <img src={preview.url} alt="" draggable={false} />
                    ) : pptThumb ? (
                      <img src={pptThumb} alt="" draggable={false} />
                    ) : textPreview ? (
                      <span className="course-card-text" aria-hidden="true">{textPreview}</span>
                    ) : (
                      <Icon name="file" />
                    )}
                  </span>
                  <span className="course-card-name" title={asset.name}>{shortCourseName(asset.name)}</span>
                  <span className="course-card-kind">{asset.available ? formatNames[asset.kind] : '文件缺失'}{active ? ' · 讲台中' : ''}</span>
                </button>
                {editingRemark ? (
                  <input className="course-card-remark course-card-remark-input"
                    aria-label={'编辑课件备注 ' + asset.name} placeholder="备注（如：张三的演讲文件）"
                    maxLength={maxAssetRemarkLength} autoFocus value={remarkEdit.draft}
                    onChange={event => {
                      const draft = event.currentTarget.value;
                      setRemarkEdit(current => current && current.id === asset.id ? { ...current, draft } : current);
                    }}
                    onBlur={commitRemark}
                    onKeyDown={event => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        event.currentTarget.blur();
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        cancelRemarkEdit();
                      }
                    }} />
                ) : interactive ? (
                  remark ? <span className="course-card-remark course-card-remark--readonly" title={remark}>{remark}</span> : null
                ) : (
                  <button type="button" className="course-card-remark" data-empty={remark ? undefined : 'true'}
                    title={remark ? remark + '（点击修改）' : '添加备注（如：张三的演讲文件）'}
                    aria-label={remark ? '修改课件备注 ' + asset.name : '添加课件备注 ' + asset.name}
                    onClick={() => startRemarkEdit(asset)}>
                    {remark || '+ 备注'}
                  </button>
                )}
                {canRemoveCourse(asset) && (
                  <IconButton icon="close" className="course-card-remove" label={'移除课件 ' + asset.name}
                    disabled={disabled || uploading} onClick={() => onRemove(asset)} />
                )}
              </div>
            );
          })}
          {unavailable.map(id => (
            <div key={id} className="course-card course-card--missing">
              <span className="course-card-thumb"><Icon name="file" /></span>
              <span className="course-card-name">找不到引用的课件</span>
              <span className="course-card-kind">已缺失</span>
              <IconButton icon="close" className="course-card-remove" label="移除缺失课件引用" disabled={disabled}
                onClick={() => onChangeLayout(withCourse(layout, id, false, assets))} />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
