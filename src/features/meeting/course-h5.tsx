import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { CourseCursorReport, CoursePageState } from '../../contracts/meeting.ts';
import { h5Progress } from './course-pagination.ts';
import { noteCourseKey, resolveCourseTurn, useCourseKeys } from './presenter-keys.ts';

const hostSource = 'mylubaobao-h5-host';
const childSource = 'mylubaobao-h5';
/** 等 H5 回显目标页的最长时间：超时后放行后续上报，避免单次失配把本地翻页永久静默。 */
const pendingTargetTimeoutMs = 1200;

type H5HostMessage =
  | { source: typeof hostSource; type: 'mode'; interactive: boolean }
  | { source: typeof hostSource; type: 'turn'; turn: 'previous' | 'next' }
  | { source: typeof hostSource; type: 'go-page'; page: number };

/**
 * H5 课件运行时：iframe 仍在 sandbox allow-scripts 不透明源里。
 * 讲台键盘/手势由注入脚本（h5-bridge.ts）在 iframe 内转成 H5 可识别的翻页动作；
 * 页码只在 H5 主动定义 `window.mylubaobaoCourse` 并上报，或无协议长页按滚动分屏上报时写入共享游标，不伪造。
 */
export function CourseH5({ assetId, url, name, interactive, locked, directorPage, onPage, onCount, active = true }: {
  assetId: string;
  onCount?: (assetId: string, count: number) => void;
  url: string;
  name: string;
  interactive: boolean;
  locked?: boolean;
  directorPage?: CoursePageState;
  onPage?: (cursor: CourseCursorReport) => void;
  /** 当前是否真正显示在画面上：被覆盖场景遮住时关闭桥接翻页与键盘上报，但 iframe 保持挂载不重载。 */
  active?: boolean;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const canLocal = interactive && !locked && !!onPage;
  const live = canLocal && active;
  const liveRef = useRef(live);
  liveRef.current = live;
  const onPageRef = useRef(onPage);
  onPageRef.current = onPage;
  const onCountRef = useRef(onCount);
  onCountRef.current = onCount;
  const directorRef = useRef(directorPage);
  directorRef.current = directorPage;
  const loaded = useRef(false);
  const reportedPage = useRef<number | null>(null);
  const reportedCount = useRef<number | null>(null);
  // 等待回显的目标页 + 超时定时器：只压制「默认页≠目标」的初始化噪声，不让失配永久卡住后续上报。
  const pendingTarget = useRef<{ page: number; timer: number } | null>(null);
  const appliedDirector = useRef<number | null>(null);

  const post = useCallback((message: H5HostMessage) => {
    frame.current?.contentWindow?.postMessage(message, '*');
  }, []);

  const clearPending = useCallback(() => {
    const pending = pendingTarget.current;
    if (!pending) return;
    window.clearTimeout(pending.timer);
    pendingTarget.current = null;
  }, []);

  const sendGoPage = useCallback((page: number) => {
    clearPending();
    const timer = window.setTimeout(() => {
      if (pendingTarget.current?.timer === timer) pendingTarget.current = null;
    }, pendingTargetTimeoutMs);
    pendingTarget.current = { page, timer };
    post({ source: hostSource, type: 'go-page', page });
  }, [clearPending, post]);

  useEffect(() => clearPending, [clearPending]);

  const handleLoad = useCallback(() => {
    loaded.current = true;
    const page = directorRef.current;
    if (page) {
      appliedDirector.current = page.revision;
      sendGoPage(page.page);
    }
    post({ source: hostSource, type: 'mode', interactive: liveRef.current });
  }, [post, sendGoPage]);

  // 编辑画布 / 只读监看 / 被覆盖隐藏与讲台之间切换时，随时开关 iframe 内的翻页接管。
  useEffect(() => {
    if (loaded.current) post({ source: hostSource, type: 'mode', interactive: live });
  }, [live, post]);

  // 控台共享游标变化：只读镜像与讲台同样按共享页对齐（H5 未提供协议/长页时不响应）。
  useEffect(() => {
    if (!directorPage || !loaded.current || appliedDirector.current === directorPage.revision) return;
    appliedDirector.current = directorPage.revision;
    // 自己上报触发的版本变化不回发 go-page：滚动分屏页正在手滚时不能被拉回整屏位置。
    if (reportedPage.current === directorPage.page && pendingTarget.current === null) return;
    sendGoPage(directorPage.page);
  }, [directorPage, sendGoPage]);

  // H5 主动上报页码/总屏数（协议型或滚动分屏）：仅讲台本端翻页时写入共享页码，去重避免回环。
  // 用 layout effect 尽早挂监听，避免 iframe 的 load 上报先于 effect。
  useLayoutEffect(() => {
    function handleMessage(event: MessageEvent) {
      const target = frame.current?.contentWindow;
      if (!loaded.current || !target || event.source !== target) return;
      const data = event.data as {
        source?: unknown; type?: unknown; page?: unknown; count?: unknown; canSeek?: unknown;
        key?: unknown; keyCode?: unknown; turn?: unknown;
      } | null;
      if (!data || data.source !== childSource) return;
      // 桥接在 iframe 内识别到的翻页按键：只做讲台设置面板的翻页笔自检显示。
      if (data.type === 'key') {
        const turn = data.turn === 'previous' || data.turn === 'next' ? data.turn : resolveCourseTurn(String(data.key ?? ''), Number(data.keyCode));
        if (turn) noteCourseKey({ key: String(data.key ?? ''), code: '', keyCode: Number(data.keyCode) || 0, turn, at: Date.now() });
        return;
      }
      if (data.type !== 'page') return;
      const progress = h5Progress(data.page, data.count);
      if (!progress) return;
      const { page, count } = progress;
      // 只读监看也能取得页数，不依赖讲台上线。无随机跳转能力的网页仅在讲台操作。
      if (count && data.canSeek === true) onCountRef.current?.(assetId, count);
      if (!liveRef.current) return;
      const pending = pendingTarget.current;
      if (pending) {
        if (pending.page === page) {
          clearPending();
          reportedPage.current = page;
          reportedCount.current = count ?? null;
          return;
        }
        // 等待目标页期间收到的其它页（多为 H5 初始默认页）不当作本地翻页；超时后自然放行。
        return;
      }
      if (reportedPage.current === page && reportedCount.current === (count ?? null)) return;
      reportedPage.current = page;
      reportedCount.current = count ?? null;
      onPageRef.current?.({ page, ...(typeof count === 'number' ? { count } : {}) });
    }
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [assetId, clearPending]);

  // 讲台统一翻页输入层：键在页面内时直接经桥接转成 turn；焦点在 iframe 内由桥接脚本接管。
  useCourseKeys({
    enabled: live,
    onTurn: turn => post({ source: hostSource, type: 'turn', turn }),
    scope: host,
  });

  return <div className="course-h5-host" ref={host}>
    <iframe ref={frame} className={'course-media course-h5' + (interactive ? '' : ' is-static')}
      src={url} title={name} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={handleLoad} />
  </div>;
}
