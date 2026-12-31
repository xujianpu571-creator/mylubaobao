import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Button, Field, IconButton } from '../../components/ui/controls.tsx';
import { Icon } from '../../components/ui/icon.tsx';
import { canRemoveCourse, type Asset } from '../../contracts/assets.ts';
import type { CanvasLayout } from '../../contracts/layout.ts';
import { assetContentUrl, assetKeynoteDeckUrl } from '../meeting/meeting-api.ts';
import { loadCoursePage, peekCoursePage } from '../meeting/course-page-cache.ts';
import { loadPptThumb, loadTextPreview, peekPptThumb, peekTextPreview } from '../meeting/course-thumb-cache.ts';
import { pickAdjacentCourse, withCourse } from '../meeting/course-queue.ts';
import { preloadPptDeck, loadPptDeck, peekPptDeck } from '../meeting/ppt-deck-cache.ts';
import { preloadKeynoteDeck } from '../meeting/keynote-deck-cache.ts';
import { stepVisiblePage } from '../meeting/ppt-pages.ts';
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

/**
 * 控台导播台：讲台画布下方的课件预览条。
 * 左侧添加课件，横向卡片单选即切到讲台（16:9 缩略图：图片直读、PDF/Word 惰性取首屏、其它类型用图标）；
 * 选中 PDF/Word/PPT/H5/Keynote 时在条头提供翻页与页数跳转（PPT 页数取自解析后的 deck 并按讲台同一隐藏页规则步进，H5/Keynote 的总页数来自讲台滚动分屏上报，
 * H5 未上报总页数时仍可下一页与跳页，由讲台翻页结果回报）。
 */
export function AdminCourseStrip({
  assets, layout, coursePage, disabled, uploading, uploadPercent, loadError,
  onCoursePage, onSelectCourse, onChangeLayout, onUpload, onRemove, onReload,
}: {
  assets: Asset[];
  layout: CanvasLayout;
  coursePage: { page: number; revision: number; count?: number };
  disabled: boolean;
  uploading: boolean;
  uploadPercent: number | null;
  loadError: string;
  onCoursePage: (page: number) => void;
  onSelectCourse: (assetId: string) => void;
  onChangeLayout: (layout: CanvasLayout) => void;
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
        void loadPptThumb(url, key).then(() => { if (active) setThumbTick(value => value + 1); });
      } else if (asset.kind === 'text' && peekTextPreview(key) === undefined) {
        void loadTextPreview(url, key).then(() => { if (active) setThumbTick(value => value + 1); });
      }
    }
    return () => { active = false; };
  }, [thumbSignature]);

  // PPT：总页数与可见页步进取自解析好的 deck（与讲台共用 ppt-deck-cache，预取命中即可同步读取）。
  const pptUrl = activeCourse && pagedKind === 'ppt' ? assetContentUrl(activeCourse.id, activeCourse.checksum) : '';
  const pptKey = activeCourse && pagedKind === 'ppt' ? activeCourse.checksum : '';
  const [pptStatus, setPptStatus] = useState<{ key: string; state: 'loading' | 'ready' | 'error' } | null>(null);
  useEffect(() => {
    if (!pptUrl) return;
    if (peekPptDeck(pptUrl, pptKey)) {
      setPptStatus({ key: pptUrl, state: 'ready' });
      return;
    }
    let active = true;
    setPptStatus({ key: pptUrl, state: 'loading' });
    void loadPptDeck(pptUrl, pptKey).then(
      () => { if (active) setPptStatus({ key: pptUrl, state: 'ready' }); },
      () => { if (active) setPptStatus({ key: pptUrl, state: 'error' }); },
    );
    return () => { active = false; };
  }, [pptUrl, pptKey, pageAttempt]);
  const pptDeck = pptUrl && pptStatus?.key === pptUrl && pptStatus.state === 'ready' ? peekPptDeck(pptUrl, pptKey) : undefined;

  const activePreview = activeCourseId && activeCourse ? cachedPreview(activeCourse) : undefined;
  // H5 / Keynote 没有服务端页数接口：总页数由讲台随共享页码上报；未上报前显示 n/…。PPT 总页数取 decks slides.length。
  const reportedCount = typeof coursePage.count === 'number' && Number.isSafeInteger(coursePage.count) && coursePage.count >= 1
    ? coursePage.count : null;
  const total = pagedKind === 'html' || pagedKind === 'keynote' ? reportedCount
    : pagedKind === 'ppt' ? (pptDeck ? pptDeck.slides.length : null)
    : pagedKind && activePreview?.status === 'ready' ? activePreview.pageCount ?? null : null;
  const pageError = pagedKind === 'ppt'
    ? (pptUrl && pptStatus?.key === pptUrl && pptStatus.state === 'error' ? '无法读取 PPT 页数。' : '')
    : pagedKind && pagedKind !== 'html' && pagedKind !== 'keynote' && activePreview?.status === 'error' ? '无法读取课件页数。' : '';
  const currentPage = coursePage.page;
  // H5 在总页数未上报（无协议且不足一屏的固定分页 H5）或上报前不能只因未知页数就锁死翻页：
  // 下一页照常发 page+1 由讲台桥接实际翻页，能回报时再按真实页数/总页数约束。
  const h5Blind = pagedKind === 'html' && total === null;
  // PPT 按讲台同一规则跳过隐藏页；其它类型逐页加减。deck 未就绪时按钮置灰。
  const previousPage = pagedKind === 'ppt'
    ? (pptDeck ? stepVisiblePage(pptDeck, currentPage, 'previous') : null)
    : currentPage > 1 ? currentPage - 1 : null;
  const nextPage = pagedKind === 'ppt'
    ? (pptDeck ? stepVisiblePage(pptDeck, currentPage, 'next') : null)
    : h5Blind ? currentPage + 1
    : total !== null && currentPage < total ? currentPage + 1 : null;
  const canJump = total !== null || pagedKind === 'html';
  const [pageDraft, setPageDraft] = useState<string | null>(null);
  const pageDone = useRef(false);

  useEffect(() => {
    setPageDraft(null);
    pageDone.current = false;
  }, [currentPage, activeCourseId]);

  function startPageEdit() {
    if (disabled || !canJump) return;
    pageDone.current = false;
    setPageDraft(String(currentPage));
  }

  function commitPage() {
    if (pageDraft === null || pageDone.current) return;
    pageDone.current = true;
    const value = Number(pageDraft);
    setPageDraft(null);
    if (!Number.isSafeInteger(value) || value < 1 || (total !== null && value > total) || value === currentPage) return;
    onCoursePage(value);
  }

  function submitPage(event: FormEvent) {
    event.preventDefault();
    commitPage();
  }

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
        {activeCourse && pagedKind && (
          <div className="console-pager" role="group" aria-label="课件翻页">
            <Button disabled={disabled || previousPage === null}
              onClick={() => { if (previousPage !== null) onCoursePage(previousPage); }}>上一页</Button>
            {pageDraft === null ? (
              <button type="button" className="console-page" disabled={disabled || !canJump}
                aria-label={`第 ${currentPage} 页，共 ${total ?? '未知'} 页，点击跳页`}
                title={total === null && !canJump ? '正在读取页数' : '点击输入页码'}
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
            <Button disabled={disabled || nextPage === null}
              onClick={() => { if (nextPage !== null) onCoursePage(nextPage); }}>下一页</Button>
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
        <div className="course-strip-cards" role="group" aria-label="课件列表">
          {courses.map(asset => {
            const active = activeCourseId === asset.id;
            const preview = cachedPreview(asset);
            const thumbKey = asset.id + ':' + asset.checksum;
            const pptThumb = asset.available && asset.kind === 'ppt' ? peekPptThumb(thumbKey) : undefined;
            const textPreview = asset.available && asset.kind === 'text' ? peekTextPreview(thumbKey) : undefined;
            return (
              <div key={asset.id} className="course-card" data-active={active}>
                <button type="button" className="course-card-select" aria-pressed={active}
                  aria-label={'在讲台显示课件 ' + asset.name} disabled={disabled || !asset.available}
                  onClick={() => { if (!active) onSelectCourse(asset.id); }}>
                  <span className="course-card-thumb">
                    {asset.available && asset.kind === 'image' ? (
                      <img src={assetContentUrl(asset.id)} alt="" loading="lazy" />
                    ) : asset.available && asset.kind === 'video' ? (
                      // 只取元数据与首帧：不自动播放，失败时浏览器保持空白并显示下方视频图标由 CSS 兜底。
                      <video src={assetContentUrl(asset.id, asset.checksum) + '#t=0.1'} muted playsInline preload="metadata" />
                    ) : asset.available && (asset.kind === 'pdf' || asset.kind === 'word') && preview?.status === 'ready' && preview.url ? (
                      <img src={preview.url} alt="" />
                    ) : pptThumb ? (
                      <img src={pptThumb} alt="" />
                    ) : textPreview ? (
                      <span className="course-card-text" aria-hidden="true">{textPreview}</span>
                    ) : (
                      <Icon name="file" />
                    )}
                  </span>
                  <span className="course-card-name" title={asset.name}>{shortCourseName(asset.name)}</span>
                  <span className="course-card-kind">{asset.available ? formatNames[asset.kind] : '文件缺失'}{active ? ' · 讲台中' : ''}</span>
                </button>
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
