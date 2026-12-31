import { useCallback, useEffect, useRef } from 'react';
import type { CoursePageState } from '../../contracts/meeting.ts';

const hostSource = 'mylubaobao-h5-host';
const childSource = 'mylubaobao-h5';

type H5HostMessage =
  | { source: typeof hostSource; type: 'mode'; interactive: boolean }
  | { source: typeof hostSource; type: 'turn'; turn: 'previous' | 'next' }
  | { source: typeof hostSource; type: 'go-page'; page: number };

/**
 * H5 课件运行时：iframe 仍在 sandbox allow-scripts 不透明源里。
 * 讲台键盘/手势由注入脚本（h5-bridge.ts）在 iframe 内转成 H5 可识别的翻页动作；
 * 页码只在 H5 主动定义 `window.mylubaobaoCourse` 并上报时写入共享页码，不伪造。
 */
export function CourseH5({ url, name, interactive, locked, directorPage, onPage }: {
  url: string;
  name: string;
  interactive: boolean;
  locked?: boolean;
  directorPage?: CoursePageState;
  onPage?: (page: number, count?: number) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const canLocal = interactive && !locked && !!onPage;
  const canLocalRef = useRef(canLocal);
  canLocalRef.current = canLocal;
  const onPageRef = useRef(onPage);
  onPageRef.current = onPage;
  const directorRef = useRef(directorPage);
  directorRef.current = directorPage;
  const loaded = useRef(false);
  const reportedPage = useRef<number | null>(null);
  const reportedCount = useRef<number | null>(null);
  const appliedDirector = useRef<number | null>(null);

  const post = useCallback((message: H5HostMessage) => {
    frame.current?.contentWindow?.postMessage(message, '*');
  }, []);

  const handleLoad = useCallback(() => {
    loaded.current = true;
    post({ source: hostSource, type: 'mode', interactive: canLocalRef.current });
    const page = directorRef.current;
    if (page) {
      appliedDirector.current = page.revision;
      post({ source: hostSource, type: 'go-page', page: page.page });
    }
  }, [post]);

  // 编辑画布 / 只读监看与讲台之间切换时，随时开关 iframe 内的翻页接管。
  useEffect(() => {
    if (loaded.current) post({ source: hostSource, type: 'mode', interactive: canLocal });
  }, [canLocal, post]);

  // 控台共享页码变化：只读镜像与讲台同样按共享页对齐（H5 未提供协议/长页时不响应）。
  useEffect(() => {
    if (!directorPage || !loaded.current || appliedDirector.current === directorPage.revision) return;
    appliedDirector.current = directorPage.revision;
    // 自己上报触发的版本变化不回发 go-page：滚动分屏页正在手滚时不能被拉回整屏位置。
    if (reportedPage.current === directorPage.page) return;
    post({ source: hostSource, type: 'go-page', page: directorPage.page });
  }, [directorPage, post]);

  // H5 主动上报页码/总屏数（协议型或滚动分屏）：仅讲台本端翻页时写入共享页码，去重避免回环。
  useEffect(() => {
    function handleMessage(event: MessageEvent) {
      const target = frame.current?.contentWindow;
      if (!target || event.source !== target) return;
      const data = event.data as { source?: unknown; type?: unknown; page?: unknown; count?: unknown } | null;
      if (!data || data.source !== childSource || data.type !== 'page') return;
      const page = Number(data.page);
      if (!Number.isSafeInteger(page) || page < 1 || !canLocalRef.current) return;
      const rawCount = Number(data.count);
      const count = data.count !== undefined && Number.isSafeInteger(rawCount) && rawCount >= page ? rawCount : null;
      if (reportedPage.current === page && reportedCount.current === count) return;
      reportedPage.current = page;
      reportedCount.current = count;
      onPageRef.current?.(page, count ?? undefined);
    }
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, []);

  // 讲台键盘翻页与 PPT 同一套映射：←/↑/PageUp 上一页，→/↓/PageDown 下一页。
  useEffect(() => {
    if (!canLocal) return;
    function handleKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const previous = event.key === 'PageUp' || event.key === 'ArrowLeft' || event.key === 'ArrowUp';
      const next = event.key === 'PageDown' || event.key === 'ArrowRight' || event.key === 'ArrowDown';
      if (!previous && !next) return;
      const target = event.target;
      if (target instanceof Element) {
        if (target.closest('input, textarea, select, [contenteditable], [role="textbox"], audio, video')) return;
        const dialog = target.closest('dialog[open]');
        if (dialog && !dialog.contains(host.current)) return;
      }
      event.preventDefault();
      post({ source: hostSource, type: 'turn', turn: previous ? 'previous' : 'next' });
    }
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [canLocal, post]);

  return <div className="course-h5-host" ref={host}>
    <iframe ref={frame} className={'course-media course-h5' + (interactive ? '' : ' is-static')}
      src={url} title={name} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={handleLoad} />
  </div>;
}
