import { memo, useEffect, useState } from 'react';
import type { Asset } from '../../contracts/assets.ts';
import type { CoursePlaybackState, MeetingPhase } from '../../contracts/meeting.ts';
import { assetContentUrl } from './meeting-api.ts';
import { CourseVideo, type VideoFollowScope } from './course-video.tsx';
import { CourseAudio } from './course-audio.tsx';
import type { CourseMediaCommand } from './course-media-player.tsx';
import { CoursePages, type PagePreview } from './course-pdf.tsx';
import { CoursePpt } from './course-ppt.tsx';
import { CourseKeynote } from './course-keynote.tsx';
import { CourseH5 } from './course-h5.tsx';

function TextPreview({ url }: { url: string }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { signal: controller.signal }).then(response => {
      if (!response.ok) throw new Error('无法读取课件');
      return response.text();
    }).then(setText, () => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [url]);
  return <pre className="course-text-preview">{error ? '无法读取课件' : text ?? '正在读取课件…'}</pre>;
}

// 画布每秒按秒级时钟重渲染时，课件区域 props 稳定则直接跳过，不重复走图片/PPT/页面组件。
export const CoursePreview = memo(function CoursePreview({ asset, id, interactive, active = true, videoFollow, pagePreview, phase, aspect, playback, clockOffset, onPlayback }: {
  asset?: Asset; id: string | null; interactive: boolean;
  /** 当前是否真正显示在画面上：被覆盖场景遮住时只屏蔽翻页输入与上报，课件保持挂载不重建。 */
  active?: boolean; videoFollow?: VideoFollowScope;
  pagePreview?: PagePreview; phase?: MeetingPhase; aspect?: number;
  playback?: CoursePlaybackState | null; clockOffset?: number; onPlayback?: CourseMediaCommand;
}) {
  const [failed, setFailed] = useState(false);
  if (!id) return interactive ? null : <div className="canvas-module-placeholder">请选择并启用课件</div>;
  if (!asset?.available || failed) return <div className="canvas-module-placeholder">课件不可读取</div>;
  const url = assetContentUrl(id, asset.checksum);
  // 结束态不再写入共享播放状态：音视频回退为本地原生控件，其余类型不受影响。
  const mediaCommand = phase === 'ended' ? undefined : onPlayback;
  switch (asset.kind) {
    case 'image': return <img className="course-media" src={url} alt={asset.name} draggable={false} onError={() => setFailed(true)} />;
    case 'video': return <CourseVideo id={id} name={asset.name} interactive={interactive} follow={videoFollow} phase={phase}
      playback={playback} clockOffset={clockOffset} onCommand={mediaCommand} onError={() => setFailed(true)} />;
    case 'audio': return mediaCommand
      ? <CourseAudio id={id} name={asset.name} phase={phase} playback={playback} clockOffset={clockOffset}
          onCommand={mediaCommand} onError={() => setFailed(true)} />
      : <div className="course-audio"><div className="course-audio-label">{asset.name}</div>
        <audio className="course-media" src={url} controls playsInline onError={() => setFailed(true)}>
          当前浏览器无法播放音频
        </audio></div>;
    case 'pdf': return pagePreview ? <CoursePages id={id} name={asset.name} {...pagePreview} active={active} aspect={aspect} />
      : <object className="course-media" data={url} type="application/pdf" aria-label={asset.name} tabIndex={interactive ? 0 : -1}>
        <div className="canvas-module-placeholder">当前浏览器无法预览 PDF</div>
      </object>;
    case 'text': return <TextPreview key={url} url={url} />;
    // H5 只在无脚本同源权限的沙箱里运行；服务端同时下发 CSP sandbox 兜底。
    // 讲台/控台走带翻页桥接的视图（h5bridge=1），编辑画布上不接指针事件，避免拖拽/缩放被 iframe 吃掉。
    case 'html': return <CourseH5 key={url} assetId={id} onCount={pagePreview?.onH5Count} url={url + (url.includes('?') ? '&' : '?') + 'h5bridge=1'}
      name={asset.name} interactive={interactive} active={active} locked={pagePreview?.locked}
      directorPage={pagePreview?.directorPage} onPage={pagePreview?.onPage} />;
    case 'word': return <CoursePages id={id} name={asset.name} kind="word" {...pagePreview} active={active} aspect={aspect} />;
    case 'ppt': return <CoursePpt url={url} cacheKey={asset.checksum} name={asset.name}
      interactive={interactive} active={active} toolbar={pagePreview?.toolbar}
      locked={pagePreview?.locked} directorPage={pagePreview?.directorPage} onPage={pagePreview?.onPage} />;
    case 'keynote': return <CourseKeynote id={id} checksum={asset.checksum} name={asset.name}
      interactive={interactive} active={active} toolbar={pagePreview?.toolbar}
      locked={pagePreview?.locked} directorPage={pagePreview?.directorPage} onPage={pagePreview?.onPage} />;
  }
});
