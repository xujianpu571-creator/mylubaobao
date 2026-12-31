import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Field, IconButton, Switch } from '../../components/ui/controls.tsx';
import type { PdfPageResult } from '../../contracts/interaction.ts';
import type { CoursePageState } from '../../contracts/meeting.ts';
import { useVoiceCommandCapture } from '../voice-command/use-agent-voice.ts';
import { matchPdfPageVoiceCommand } from './meeting-actions.ts';
import { usePageGestures } from './page-gestures.ts';
import { interactionApi, meetingErrorText, MeetingRequestError } from './meeting-api.ts';
import { loadCoursePage, peekCoursePage, prefetchCoursePage } from './course-page-cache.ts';

type PageFollowScope = PdfPageResult & {
  meetingId: string; entryVersion: string; grantId: string;
};

type PagePreviewSync = {
  follow?: PageFollowScope; syncPending: boolean;
  syncError?: string; syncNotice?: string; refreshEntry: () => void;
};

export type PagePreview = {
  toolbar?: HTMLDivElement | null;
  sync: PagePreviewSync;
  /** 锁定本端翻页操作：控台镜像只跟随受控页码，不接受本地翻页。 */
  locked?: boolean;
  /** 控台受控页码：讲台跟随它翻页；无同步句柄时镜像用它本地渲染当前页（不会发布）。 */
  directorPage?: CoursePageState;
  onH5Count?: (assetId: string, count: number) => void;
  /** 本端作为页码发起端（讲台）：本地翻页成功后上报共享页码，控台监看随之同步；H5 滚动分屏另带总屏数。 */
  onPage?: (page: number, count?: number) => void;
  /** 课件选框宽高比（Word 按它重排；PDF 忽略）。变化时防抖后再取新图，旧图保留到新图返回。 */
  aspect?: number;
  voice?: { scope: string; microphoneBusy: boolean; isCurrent: () => boolean };
};

type PageImage = { page: number; pageCount: number; url: string };
type PageRequest = { grantId?: string; page: number; expectedVersion: number; sequence: number };
const presenterKeyIntervalMs = 500;

const clampAspect = (value: number) => Math.min(4, Math.max(0.3, Math.round(value * 1000) / 1000));

export function CoursePages({
  id, name, kind = 'pdf', toolbar, sync, voice: voiceOptions, locked = false, directorPage, onPage, aspect,
}: Partial<PagePreview> & { id: string; name: string; kind?: 'pdf' | 'word' }) {
  const { follow, syncPending = false, syncError, syncNotice, refreshEntry } = sync ?? {};
  // 用 ref 持有 refreshEntry：父组件每次渲染新建回调也不会重启取页 effect。
  const refreshEntryRef = useRef(refreshEntry);
  refreshEntryRef.current = refreshEntry;
  const format = kind === 'word' ? 'Word' : 'PDF';
  const voiceCommandLabel = `${format} 翻页指令`;
  // 选框拖拽缩放时比例连续变化：停手 400ms 后才按新比例取图，期间继续显示旧图。
  const [settledAspect, setSettledAspect] = useState<number | undefined>(
    () => (aspect === undefined ? undefined : clampAspect(aspect)));
  useEffect(() => {
    const next = aspect === undefined ? undefined : clampAspect(aspect);
    if (next === settledAspect) return;
    const timer = setTimeout(() => setSettledAspect(next), 400);
    return () => clearTimeout(timer);
  }, [aspect, settledAspect]);
  const [requested, setRequested] = useState<PageRequest>();
  const [confirmed, setConfirmed] = useState<PdfPageResult & { grantId: string }>();
  const [recovery, setRecovery] = useState<{ grantId: string; pending: boolean }>();
  const [sourceId] = useState(() => crypto.randomUUID());
  const sequence = useRef(0);
  const [image, setImage] = useState<PageImage>();
  const preview = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<{ page: number; value: string }>();
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [grantChanged, setGrantChanged] = useState(false);
  const [voiceFeedback, setVoiceFeedback] = useState('');
  const [presenterKeys, setPresenterKeys] = useState(false);
  const lastPresenterKeyAt = useRef<number | null>(null);
  const voiceStatusId = useId();
  const { meetingId, entryVersion, grantId } = follow ?? {};
  const selection = !syncPending && requested?.grantId === grantId ? requested : undefined;
  const acknowledged = follow && confirmed?.grantId === follow.grantId && confirmed.version >= follow.version ? confirmed : follow;
  const page = selection?.page ?? acknowledged?.page ?? image?.page ?? 1;
  const conflict = !syncPending && recovery && recovery.grantId === grantId ? recovery : undefined;
  const recovering = conflict?.pending === true;
  const navigationBlocked = syncPending || recovering;
  const controlsBlocked = navigationBlocked || locked;

  useLayoutEffect(() => {
    if (!syncPending) return;
    setRequested(undefined);
    setRecovery(undefined);
    setDraft(undefined);
  }, [syncPending]);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    // 已取过的页直接命中本地页图缓存：翻页、重挂载、讲台/控台切换都不再重新请求或渲染。
    const cached = recovering ? undefined : peekCoursePage(id, kind, page, settledAspect);
    if (cached) {
      setImage(previous => previous && previous.page === page && previous.pageCount === cached.pageCount && previous.url === cached.url
        ? previous : { page, pageCount: cached.pageCount, url: cached.url });
      prefetchCoursePage(id, kind, page + 1, settledAspect, cached.pageCount);
      if (page > 1) prefetchCoursePage(id, kind, page - 1, settledAspect, cached.pageCount);
      if (!selection) {
        setLoading(false);
        setError('');
        return;
      }
    }
    setLoading(true);
    setError('');
    void (async () => {
      try {
        if (recovering && meetingId && entryVersion && grantId) {
          const latest = await interactionApi.entry(meetingId, signal);
          if (signal.aborted) return;
          if (latest.entry?.qrVersion !== entryVersion || latest.pdfGrantId !== grantId || latest.pdfAssetId !== id) {
            setRecovery(undefined);
            setGrantChanged(true);
            refreshEntryRef.current?.();
            return;
          }
          if (latest.pdfPage === undefined || latest.pdfPageRevision === undefined || latest.pdfWriteVersion === undefined) {
            setError('无法确认当前共享页码，请重试。');
            return;
          }
          setConfirmed({ grantId, page: latest.pdfPage, revision: latest.pdfPageRevision, version: latest.pdfWriteVersion });
          setRecovery({ grantId, pending: false });
          return;
        }
        const preview = await loadCoursePage(id, kind, page, settledAspect, signal);
        if (signal.aborted) return;
        if (selection && meetingId && entryVersion && grantId) {
          const { expectedVersion, sequence } = selection;
          const result = await interactionApi.publishCoursePage(meetingId,
            { entryVersion, grantId, assetId: id, page, expectedVersion, sourceId, sequence }, kind, signal);
          if (signal.aborted) return;
          if (result.page !== page || !Number.isSafeInteger(result.revision) || result.revision < 0 ||
              !Number.isSafeInteger(result.version) || result.version < result.revision || result.version <= expectedVersion) {
            throw new Error('课件页码确认回执无效。');
          }
          setConfirmed({ grantId, ...result });
        }
        setImage(previous => previous && previous.page === page && previous.pageCount === preview.pageCount && previous.url === preview.url
          ? previous : { page, pageCount: preview.pageCount, url: preview.url });
        prefetchCoursePage(id, kind, page + 1, settledAspect, preview.pageCount);
        if (page > 1) prefetchCoursePage(id, kind, page - 1, settledAspect, preview.pageCount);
        if (selection) setRequested(undefined);
      } catch (failure) {
        if (signal.aborted) return;
        if (selection && grantId && failure instanceof MeetingRequestError && failure.code === 'PDF_PAGE_CHANGED') {
          setDraft(undefined);
          setRequested(undefined);
          setRecovery({ grantId, pending: true });
        } else if (selection && grantId && failure instanceof MeetingRequestError &&
            ['COURSE_UNAVAILABLE', 'INTERACTION_ENTRY_CHANGED', 'INTERACTION_CLOSED'].includes(failure.code)) {
          setDraft(undefined);
          setRequested(undefined);
          setGrantChanged(true);
          refreshEntryRef.current?.();
        } else {
          const fallback = `无法${grantId ? '读取或同步' : '读取'} ${format} 页面，请重试。`;
          setError(meetingErrorText(failure, recovering ? '无法确认当前共享页码，请重试。' : fallback));
        }
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [id, kind, format, page, selection, meetingId, entryVersion, grantId, sourceId, retry, recovering, settledAspect]);

  const count = image?.pageCount ?? 0;
  const navigate = useCallback((next: number) => {
    if (navigationBlocked || !Number.isSafeInteger(next) || next < 1 || next > count) return false;
    setDraft(undefined);
    setRecovery(undefined);
    setGrantChanged(false);
    if (next !== page || error || grantId) {
      setRequested({ grantId, page: next, expectedVersion: acknowledged?.version ?? 0, sequence: ++sequence.current });
    }
    return true;
  }, [acknowledged?.version, navigationBlocked, count, error, grantId, page]);

  // 控台受控页码：讲台跟随翻页（有手机同步句柄时顺带发布给手机），控台镜像无同步句柄时本地渲染。
  // 等页数就绪且目标页与当前页不同才翻页；已在该页时只记账，避免重复发布或刷新后停在旧页。
  const appliedDirector = useRef<number | null>(null);
  useEffect(() => {
    if (!directorPage) return;
    if (appliedDirector.current === directorPage.revision) return;
    if (navigationBlocked) return;
    // 在途翻页请求（selection）也算当前目标页，避免把本端刚发起的翻页当成外部指令再发一次。
    const currentPage = selection?.page ?? acknowledged?.page ?? image?.page ?? 1;
    if (directorPage.page === currentPage) {
      appliedDirector.current = directorPage.revision;
      return;
    }
    if (!count || directorPage.page < 1 || directorPage.page > count) return;
    appliedDirector.current = directorPage.revision;
    navigate(directorPage.page);
  }, [directorPage, count, navigationBlocked, selection?.page, acknowledged?.page, image?.page, navigate]);

  const microphoneBlocked = voiceOptions?.microphoneBusy ? '录音或实时字幕正在使用麦克风，请手动翻页。'
    : loading || controlsBlocked || !!error ? `请等待 ${format} 页码确认后再使用语音。` : '';
  const voice = useVoiceCommandCapture({
    scopeKey: JSON.stringify([voiceOptions?.scope, id, entryVersion, grantId, acknowledged?.version, page, microphoneBlocked]),
    commandLabel: voiceCommandLabel,
    onFinal(text) {
      if (!voiceOptions || voiceBlocked || !preview.current?.closest('dialog')?.open || !voiceOptions.isCurrent()) return;
      const direction = matchPdfPageVoiceCommand(text);
      if (direction === null) {
        setVoiceFeedback('未识别到翻页指令，请说「上一页」或「下一页」。');
        return;
      }
      const next = page + direction;
      if (next < 1 || next > count) {
        setVoiceFeedback(next < 1 ? '已是第一页。' : '已是最后一页。');
        return;
      }
      navigate(next);
    },
  });
  const voiceBlocked = microphoneBlocked || (voice.otherActive ? '其他语音指令正在进行，请先结束后再翻页。' : '');
  const voiceActive = voice.state !== 'idle';
  const voiceStatus = voiceActive
    ? voice.state === 'starting' ? '正在准备翻页指令…' : '请说「上一页」或「下一页」'
    : voice.error || voiceFeedback;

  function toggleVoice() {
    if (!voiceOptions) return;
    setVoiceFeedback('');
    if (voiceActive) voice.close();
    else if (voiceBlocked) setVoiceFeedback(voiceBlocked);
    else if (preview.current?.closest('dialog')?.open && voiceOptions.isCurrent()) voice.start();
  }

  function navigateManually(next: number) {
    if (voiceActive) voice.close();
    setVoiceFeedback('');
    if (navigate(next)) onPage?.(next);
  }

  useLayoutEffect(() => {
    const host = preview.current;
    if (!host) return;
    const dialog = host.closest('dialog');
    // 讲台（无 toolbar、有 onPage、未锁定）同样接受键盘翻页；旧 toolbar 路径保留。
    const stage = !toolbar && !locked && onPage ? host.closest('.stage-page') : null;
    const root = dialog ?? stage;
    if (!toolbar && !stage) return;
    function handlePageKey(event: KeyboardEvent) {
      const pageKey = event.key === 'PageUp' || event.key === 'PageDown';
      const presenterKey = presenterKeys && (event.key === 'ArrowUp' || event.key === 'ArrowDown');
      const stageArrow = !!stage && (event.key === 'ArrowUp' || event.key === 'ArrowDown' ||
        event.key === 'ArrowLeft' || event.key === 'ArrowRight');
      if ((dialog && !dialog.open) || (!pageKey && !presenterKey && !stageArrow) ||
          event.defaultPrevented || event.isComposing || (event.repeat && !presenterKey) ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target;
      if (target instanceof Element) {
        // A focused page button can become disabled at the first or last page, moving focus to the body.
        const inScope = root ? root.contains(target) : false;
        if (!inScope && target !== document.body && target !== document.documentElement) return;
        if (target.closest('input, textarea, select, [role="textbox"]') ||
            (target instanceof HTMLElement && target.isContentEditable)) return;
        // 独立的模态弹窗（如控件确认框）打开时不抢方向键。
        if (stage && target.closest('dialog[open]')) return;
      }
      if (presenterKey) {
        const previous = lastPresenterKeyAt.current;
        lastPresenterKeyAt.current = event.timeStamp;
        if (event.repeat || (previous !== null && event.timeStamp - previous < presenterKeyIntervalMs)) {
          event.preventDefault();
          return;
        }
      }
      if (!count || controlsBlocked) return;
      event.preventDefault();
      const previous = event.key === 'PageUp' || event.key === 'ArrowUp' || event.key === 'ArrowLeft';
      navigateManually(page + (previous ? -1 : 1));
    }
    document.addEventListener('keydown', handlePageKey);
    return () => document.removeEventListener('keydown', handlePageKey);
  });

  const loadStatus = syncPending ? '正在确认手机同步状态…' : recovering ? '正在读取当前共享页码…' : `正在读取 ${format} 第 ${page} 页…`;
  // 投屏端：滑动翻页（含纵向），点击按左右分区决定上一页/下一页；页码未就绪或同步中被拦时不接管。
  const turn = usePageGestures({
    enabled: (!!toolbar || !!onPage) && count > 0 && !controlsBlocked,
    onTurn: direction => navigateManually(direction === 'previous' ? page - 1 : page + 1),
  });
  return <div className="course-pdf" ref={preview} style={turn.style}
    onPointerDown={turn.onPointerDown} onPointerUp={turn.onPointerUp}
    onPointerCancel={turn.onPointerCancel} onClick={turn.onClick}>
    {image && <img className="course-media" src={image.url} alt={`${name}，第 ${image.page} 页`} draggable={false} />}
    {!toolbar && !image && (error || loading) && <div className="canvas-module-placeholder" role={error ? 'alert' : 'status'}>{error || loadStatus}</div>}
    {!toolbar && image && error && <div className="course-pdf-mirror-error" role="alert">
      <span>{error}</span><Button onClick={() => setRetry(value => value + 1)}>重试</Button>
    </div>}
    {toolbar && createPortal(<>
      {count > 0 && <form className="course-pdf-controls" aria-label={`${format} 翻页`} onSubmit={event => {
        event.preventDefault();
        navigateManually(Number(new FormData(event.currentTarget).get('page')));
      }}>
        <Button aria-keyshortcuts={presenterKeys ? 'PageUp ArrowUp' : 'PageUp'}
          disabled={controlsBlocked || page <= 1} onClick={() => navigateManually(page - 1)}>上一页</Button>
        <div className="course-pdf-jump">
          <Field aria-label={`${format} 页码`} name="page" type="number" min={1} max={count} step={1} required
            disabled={controlsBlocked}
            value={draft?.page === page ? draft.value : String(page)}
            onChange={event => setDraft({ page, value: event.currentTarget.value })} />
          <span aria-label={`共 ${count} 页`}>/ {count}</span>
          <Button type="submit" disabled={controlsBlocked}>跳转</Button>
        </div>
        <Button aria-keyshortcuts={presenterKeys ? 'PageDown ArrowDown' : 'PageDown'}
          disabled={controlsBlocked || page >= count} onClick={() => navigateManually(page + 1)}>下一页</Button>
        {voiceOptions && <IconButton icon="mic" label={voiceActive ? `取消 ${voiceCommandLabel}` : `说一条 ${voiceCommandLabel}`}
          title={!voiceActive && voiceBlocked ? voiceBlocked : undefined} className="meeting-voice-command"
          aria-pressed={voiceActive} aria-disabled={!voiceActive && !!voiceBlocked || undefined}
          aria-describedby={voiceStatus ? voiceStatusId : undefined} onClick={toggleVoice} />}
        <div className="course-pdf-presenter">
          <span>翻页笔方向键</span>
          <Switch label="翻页笔方向键" checked={presenterKeys} onChange={enabled => {
            lastPresenterKeyAt.current = null;
            setPresenterKeys(enabled);
          }} />
        </div>
      </form>}
      {voiceStatus && <p id={voiceStatusId} className="course-pdf-status" role={voice.error ? 'alert' : 'status'}>{voiceStatus}</p>}
      {!syncPending && !error && (grantChanged || (conflict && !recovering)) &&
        <p className="course-pdf-status" role="status">共享页码已更新，请从当前页重新翻页。</p>}
      {!syncError && (loading || syncPending) && <p className="course-pdf-status" role="status">{loadStatus}</p>}
      {syncNotice && !loading && !syncError && !error && <p className="course-pdf-status" role="status">{syncNotice}</p>}
      {(syncError || error) && <div className="course-pdf-status" role="alert">
        <span>{syncError || error}</span><Button onClick={syncError ? refreshEntry : () => setRetry(value => value + 1)}>重试</Button>
      </div>}
    </>, toolbar)}
  </div>;
}
