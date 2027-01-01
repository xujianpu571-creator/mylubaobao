import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, EmptyState, IconButton } from '../../components/ui/controls.tsx';
import { Icon } from '../../components/ui/icon.tsx';
import { SpeakerAvatar } from '../../components/ui/speaker-avatar.tsx';
import { EntryShell } from '../auth/entry-shell.tsx';
import { rememberSwitch } from '../auth/switch-notice.ts';
import type { Asset } from '../../contracts/assets.ts';
import type { Surface } from '../../contracts/layout.ts';
import type { CourseCursorReport, MeetingSnapshot } from '../../contracts/meeting.ts';
import { useCloudMode } from '../../app/use-cloud-mode.ts';
import { MeetingAudioControls } from '../meeting/meeting-audio-controls.tsx';
import { MeetingCanvas } from '../meeting/meeting-canvas.tsx';
import { meetingApi } from '../meeting/meeting-api.ts';
import { useDanmakuPlayback } from '../meeting/use-danmaku-playback.ts';
import { useInteractionEntrySetup } from '../meeting/use-interaction-entry-setup.ts';
import { useMeetingSession } from '../meeting/use-meeting-session.ts';
import type { MeetingSession } from '../meeting/use-meeting-session.ts';
import { useMeetingRecording } from '../meeting/use-meeting-recording.ts';
import { useSecondClock } from '../meeting/use-second-clock.ts';
import { recallAudioDevice } from '../meeting/audio-device-selection.ts';
import { clearCourseKeySample, useLastCourseKey } from '../meeting/presenter-keys.ts';
import { ensureStageCaptureToken } from '../meeting/stage-capture-token.ts';
import { useStageLeader } from './use-stage-leader.ts';
import { useStageLease } from './use-stage-lease.ts';
import { StageGuide, type StageGuideStep } from './stage-guide.tsx';
import '../meeting/meeting-page.css';
import './stage-page.css';

const surface: Surface = 'display';
const guideDoneKey = 'mylubaobao.stage.guide.v1';

function readGuideDone() {
  try { return window.localStorage.getItem(guideDoneKey) === 'done'; } catch { return false; }
}

function markGuideDone() {
  try { window.localStorage.setItem(guideDoneKey, 'done'); } catch { /* 隐私模式忽略 */ }
}

/** 讲台：纯放映画面，不常驻任何按钮。画面切换、翻页、互动与会议进程全由控台控制。 */
export default function StagePage({ onLogout, accountName }: { onLogout?: () => void; accountName?: string }) {
  // 讲台同一时刻只允许开启一个窗口/设备：新打开的讲台会顶替旧窗口，旧窗口自动停用并提示。
  // 租约生效前不建立会议会话，被占用的窗口既不连实时也不采音。
  const lease = useStageLease();
  if (lease.state === 'occupied') {
    return <StageOccupied onTakeOver={() => { void lease.takeOver(); }} onLogout={onLogout} />;
  }
  if (lease.state === 'pending') {
    return (
      <section className="stage-page stage-page--empty" aria-label="讲台放映">
        <EmptyState><p role="status">正在进入讲台…</p></EmptyState>
      </section>
    );
  }
  return <StageActive onLogout={onLogout} accountName={accountName} />;
}

/** 租约生效后的讲台正文：读取本场会议快照，待上课停在等待页，进行中进入放映。 */
function StageActive({ onLogout, accountName }: { onLogout?: () => void; accountName?: string }) {
  const session = useMeetingSession(true);
  const { snapshot, loadError, reload } = session;
  if (!snapshot) {
    return (
      <section className="stage-page stage-page--empty" aria-label="讲台放映">
        <EmptyState>
          <p role="status">{loadError || '正在读取当前会议…'}</p>
          {loadError && <Button onClick={() => void reload()}>重试</Button>}
        </EmptyState>
      </section>
    );
  }
  // 待上课（draft）不进入放映：先停在等待页，控台开始上课后经同一份实时快照自动切入讲台。
  if (snapshot.phase === 'draft') return <StageStandby onLogout={onLogout} accountName={accountName} />;
  return <StageView key={snapshot.id} session={session} snapshot={snapshot} onLogout={onLogout} accountName={accountName} />;
}

/**
 * 讲台等待上课：课程未开始时只显示等待页，不放映、不弹麦克风/全屏引导。
 * 主讲人 / 讲台配对会话可「切换身份」退出并回身份选择；管理员在讲台页则「返回控台」。
 * 控台按下「上课」后，StagePage 的快照阶段变为 running，自动挂载放映画面。
 */
function StageStandby({ onLogout, accountName }: { onLogout?: () => void; accountName?: string }) {
  const accountLabel = accountName ? `${accountName} · 主讲人` : '主讲人';
  return (
    <EntryShell label="讲台等待上课">
      <div className="entry-view panel-form">
        <h1>等待上课</h1>
        <p className="entry-sub">管理员开始上课后，讲台会自动进入放映。</p>
        <div className="standby-state"><i aria-hidden="true" /><span>等待中</span></div>
        <div className="entry-account">
          <span className="entry-account-avatar" aria-hidden="true"><SpeakerAvatar asset="student-7" /></span>
          <span>{accountLabel}</span>
        </div>
        <div className="auth-actions">
          {onLogout
            ? (
              <button type="button" className="btn admin-standby-action"
                onClick={() => {
                  rememberSwitch('speaker', `已退出${accountName ? '主讲人' : '讲台'}身份，可选择其他身份登录。`);
                  onLogout();
                }}>切换身份</button>
            )
            : <a className="btn admin-standby-action" href="#/admin">返回控台</a>}
        </div>
        <p className="auth-foot">控台按下「上课」后本页自动切到放映画面，无需在此操作。</p>
      </div>
    </EntryShell>
  );
}

/**
 * 讲台被另一个窗口/设备接管：本窗口不再放映、不再采音，可一键把讲台切回本窗口。
 */
function StageOccupied({ onTakeOver, onLogout }: { onTakeOver: () => void; onLogout?: () => void }) {
  return (
    <EntryShell label="讲台已在其他窗口打开">
      <div className="entry-view panel-form">
        <h1>讲台已在其他窗口打开</h1>
        <p className="entry-sub">同一时间只允许开启一个讲台。点击下方按钮可把讲台切到本窗口，另一个窗口会自动停用。</p>
        <div className="auth-actions">
          <Button variant="primary" onClick={onTakeOver}>在此窗口继续讲台</Button>
        </div>
        {onLogout && (
          <div className="auth-actions">
            <button type="button" className="stage-link" onClick={onLogout}>退出登录</button>
          </div>
        )}
      </div>
    </EntryShell>
  );
}

type PageWrite = { meetingId: string; assetId: string; page: MeetingSnapshot['coursePage'] };

// PATCH 回执可能先于实时推送到达。始终以同一份课件最近确认的页码为准。
function confirmedPage(snapshot: MeetingSnapshot, ack: PageWrite | null) {
  return ack?.meetingId === snapshot.id && ack.assetId === snapshot.layouts.display.activeCourseId &&
    ack.page.revision > snapshot.coursePage.revision ? ack.page : snapshot.coursePage;
}

function StageView({ session, snapshot, onLogout, accountName }: {
  session: MeetingSession; snapshot: MeetingSnapshot; onLogout?: () => void; accountName?: string;
}) {
  const cloudMode = useCloudMode();
  const root = useRef<HTMLElement>(null);
  const latest = useRef(snapshot);
  latest.current = snapshot;
  const phase = snapshot.phase;
  const layout = snapshot.layouts[surface];
  const meetingInProgress = phase === 'running' || phase === 'paused';

  const [assets, setAssets] = useState<Asset[]>([]);
  const [fullscreenError, setFullscreenError] = useState('');
  const [deviceOpen, setDeviceOpen] = useState(false);
  const lastKey = useLastCourseKey();
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenPrompt, setFullscreenPrompt] = useState(false);
  // 引导式设置（选麦克风 → 全屏）只对没配置过的电脑自动出现：
  // 本机已记住麦克风或已走完过引导，之后进入/刷新/退出全屏都不再重复打扰；设置面板可手动重开。
  const [guideOpen, setGuideOpen] = useState(() => phase !== 'ended' && !recallAudioDevice() && !readGuideDone());
  const [micConfirmed, setMicConfirmed] = useState(false);

  // 采音与字幕只属于讲台端：同一讲台端多标签只选一个主窗口实际采集；其余窗口只读。
  // 管理员同机打开讲台页时先领取采音令牌，再启动采音 hook（控台页面没有令牌，服务端直接拒绝）。
  const leader = useStageLeader();
  const [captureReady, setCaptureReady] = useState(false);
  useEffect(() => {
    let alive = true;
    void ensureStageCaptureToken().finally(() => { if (alive) setCaptureReady(true); });
    return () => { alive = false; };
  }, []);
  const recording = useMeetingRecording({ id: snapshot.id, phase }, leader && captureReady, false);
  const captions = recording.captions?.meetingId === snapshot.id ? recording.captions : null;

  // 课件资源只在进入讲台与引用的课件缺失时读取；不再跟每次会议 revision 重拉整份 assets。
  useEffect(() => {
    let alive = true;
    void meetingApi.assets().then(catalog => {
      if (alive) setAssets(catalog);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [snapshot.id]);
  const activeCourseId = layout.activeCourseId;
  useEffect(() => {
    if (!activeCourseId || assets.some(asset => asset.id === activeCourseId)) return;
    let alive = true;
    void meetingApi.assets().then(catalog => {
      if (alive) setAssets(catalog);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [activeCourseId, assets]);

  // 倒计时对齐服务端时钟，与控台同一套公式；秒级时钟只在秒数变化时触发重渲染。
  const { countdown } = snapshot;
  const clockActive = countdown.deadlineAt !== null || countdown.breakDeadlineAt !== null ||
    (phase === 'running' && countdown.overtimeSince !== null);
  const now = useSecondClock(clockActive,
    `${phase}:${countdown.deadlineAt}:${countdown.breakDeadlineAt}:${countdown.overtimeSince}`);
  const overtimeMs = phase === 'running' && countdown.overtimeSince !== null
    ? Math.max(0, now - countdown.overtimeSince - session.clockOffset) : 0;
  const remainingMs = countdown.deadlineAt === null ? countdown.remainingMs
    : Math.min(countdown.durationMs, Math.max(0, countdown.deadlineAt - now - session.clockOffset));
  const breakRemainingMs = countdown.breakDeadlineAt === null ? countdown.breakRemainingMs
    : Math.min(countdown.breakDurationMs, Math.max(0, countdown.breakDeadlineAt - now - session.clockOffset));

  // 课件模块启用或控台切到「课件」画面时，讲台都需要跟随受控页码。
  const courseShown = layout.nodes.some(node => node.id === 'course' && node.enabled) || snapshot.stageScene === 'course';
  const pagedAsset = courseShown
    ? assets.find(asset => asset.id === layout.activeCourseId && asset.available && (asset.kind === 'pdf' || asset.kind === 'word'))
    : undefined;
  const livePagePreview = meetingInProgress && !!pagedAsset;
  // 只在「哪块屏 + 哪份课件」变化时重读入口状态；
  // 早先拼入 snapshot.revision 会让每次翻页/命令都重置入口与同步态，导致课件镜像反复重载。
  const pageReadKey = livePagePreview ? `${surface}:${pagedAsset.id}` : undefined;
  // 放映端持有手机入口状态：互动码地址、在线人数与 PDF 翻页同步都取同一份快照。
  const entrySetup = useInteractionEntrySetup(snapshot.id, cloudMode, phase !== 'ended', pageReadKey);
  const { entry, metrics, courseSurface, videoGrantId, pdfEntry: pageEntry, refreshPdfEntry: refreshPageEntry } = entrySetup;
  const pageCourseSurface = pageEntry?.courseSurface ?? (pageEntry?.courseFollowing ? 'display' : undefined);
  const sharingPage = pageCourseSurface === surface;
  const followMeetingId = snapshot.id;
  const followEntryVersion = pageEntry?.entry?.qrVersion;
  const followAssetId = pageEntry?.pdfAssetId;
  const followGrantId = pageEntry?.pdfGrantId;
  const followPage = pageEntry?.pdfPage;
  const followRevision = pageEntry?.pdfPageRevision;
  const followVersion = pageEntry?.pdfWriteVersion;
  const pageFollow = useMemo(() => (
    followEntryVersion && sharingPage && followAssetId === pagedAsset?.id &&
    followGrantId && followPage !== undefined && followRevision !== undefined && followVersion !== undefined
      ? { meetingId: followMeetingId, entryVersion: followEntryVersion, grantId: followGrantId,
        page: followPage, revision: followRevision, version: followVersion }
      : undefined
  ), [followEntryVersion, sharingPage, followAssetId, pagedAsset?.id, followGrantId, followPage, followRevision,
    followVersion, followMeetingId]);
  const wordFollowUnavailable = pagedAsset?.kind === 'word' && sharingPage && !pageEntry?.pdfAssetId;
  const pageSyncError = livePagePreview ? pageEntry?.error : undefined;
  const pageSyncPending = livePagePreview &&
    (!pageEntry || !!pageSyncError || (sharingPage && !pageFollow && !wordFollowUnavailable));
  const videoEntryVersion = entry?.qrVersion;
  const videoFollow = useMemo(() => (
    courseSurface === surface && videoEntryVersion && videoGrantId
      ? { meetingId: followMeetingId, entryVersion: videoEntryVersion, grantId: videoGrantId } : undefined
  ), [courseSurface, videoEntryVersion, videoGrantId, followMeetingId]);

  const danmakuPlayback = useDanmakuPlayback(snapshot.id, surface, phase,
    layout.nodes.some(node => node.id === 'danmaku' && node.enabled));

  // 跟随控台推进的会议阶段：暂停/结束时把本端采集收尾。
  // 上课中只要已选麦克风，后台转写由采音编排器自动开启与恢复（不需要「开启字幕」动作）。
  const previousPhase = useRef(phase);
  useEffect(() => {
    const previous = previousPhase.current;
    previousPhase.current = phase;
    if (previous === phase) return;
    if (previous === 'running' && (phase === 'paused' || phase === 'ended')) {
      void recording.transition(snapshot.id, async () => latest.current);
    }
    // recording 句柄每次渲染都会变，只按会议阶段变化触发。
  }, [snapshot.id, phase]);

  useEffect(() => {
    const sync = () => {
      const active = document.fullscreenElement === root.current;
      setFullscreen(active);
      // 全屏成功即自动收起讲台设置面板：从 M 面板按钮、F 或双击进入全屏都不再遮挡画面。
      if (active) setDeviceOpen(false);
    };
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    setFullscreenError('');
    try {
      if (document.fullscreenElement === root.current) {
        await document.exitFullscreen();
      } else if (root.current?.requestFullscreen) {
        await root.current.requestFullscreen();
      } else {
        throw new Error('unsupported');
      }
    } catch {
      setFullscreenError('浏览器未允许全屏，可用浏览器全屏菜单（F11 或 Control+Command+F）。');
    }
  }, []);

  // 讲台不常驻控件：按 M 开关「讲台设置」面板，按 F 或双击画面切换全屏。
  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable], [role="textbox"]')) return;
      const key = event.key.toLowerCase();
      if (key === 'm') {
        event.preventDefault();
        setDeviceOpen(open => {
          if (!open) clearCourseKeySample();
          return !open;
        });
      } else if (key === 'f') {
        event.preventDefault();
        void toggleFullscreen();
      } else if (key === 'escape' && deviceOpen) {
        setDeviceOpen(false);
      }
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [deviceOpen, toggleFullscreen]);

  // 固定两步：① 录音设备（确认/改选）→ ② 进入全屏；结束态展示总结时不弹引导。
  const guideStep: StageGuideStep | null = !guideOpen || phase === 'ended'
    ? null
    : !micConfirmed ? 'mic'
      : !fullscreen ? 'fullscreen'
        : null;
  const finishGuide = useCallback(() => {
    setGuideOpen(false);
    setMicConfirmed(false);
    setFullscreenPrompt(false);
    markGuideDone();
  }, []);
  // 全屏成功即视为走完引导；不再在 Esc 退出全屏后重复弹出。
  useEffect(() => {
    if (guideOpen && micConfirmed && fullscreen) finishGuide();
  }, [guideOpen, micConfirmed, fullscreen, finishGuide]);
  // 控台点击「上课」→ 讲台进入上课中：未全屏时自动弹一次「进入全屏」提示卡（点一下就全屏或选择暂不全屏）；
  // 已经全屏不打扰，退出全屏（Esc）后不重复弹，只在下次再点「上课」时出现。
  const promptPhase = useRef(phase);
  useEffect(() => {
    const previous = promptPhase.current;
    promptPhase.current = phase;
    if (fullscreen || phase !== 'running' || guideOpen) { setFullscreenPrompt(false); return; }
    if (previous !== 'running') setFullscreenPrompt(true);
  }, [phase, fullscreen, guideOpen]);
  // 引导第一步已记住麦克风但还没枚举设备时，自动读取设备名称（首次访问仍需用户点「选择麦克风」授权）。
  const deviceAutoListed = useRef(false);
  useEffect(() => {
    if (guideStep !== 'mic' || recording.devices !== null || !recording.deviceId || recording.listing) return;
    if (deviceAutoListed.current) return;
    deviceAutoListed.current = true;
    recording.listDevices(snapshot.id);
  }, [guideStep, recording.devices, recording.deviceId, recording.listing, snapshot.id]);

  // 连续翻页串行提交，以上次成功回执为基准。中间回执不能把本地画面拉回上一页。
  const meetingId = snapshot.id;
  const assetId = layout.activeCourseId;
  const pageSyncQueue = useRef<Promise<void>>(Promise.resolve());
  const lastAck = useRef<PageWrite | null>(null);
  const [pendingPage, setPendingPage] = useState<PageWrite | null>(null);
  const reportCoursePage = useCallback((cursor: CourseCursorReport) => {
    const current = latest.current;
    if (!assetId || current.id !== meetingId || current.layouts.display.activeCourseId !== assetId) return;
    const page = confirmedPage(current, lastAck.current);
    setPendingPage(before => before?.assetId === assetId && before.meetingId === meetingId
      ? before : { meetingId, assetId, page });
    const write = pageSyncQueue.current.then(async () => {
      if (latest.current.id !== meetingId || latest.current.layouts.display.activeCourseId !== assetId) return;
      // 只沿用本队列的回执，不用后来收到的控台跳页版本替旧操作放行。
      const expected = confirmedPage(current, lastAck.current);
      const result = await meetingApi.setCoursePage(meetingId, assetId, cursor, expected.revision);
      lastAck.current = { meetingId, assetId, page: result.coursePage };
    }).catch(error => {
      console.error('[课件翻页] 同步控台失败', error);
    }).finally(() => {
      if (pageSyncQueue.current === write) setPendingPage(null);
    });
    pageSyncQueue.current = write;
  }, [meetingId, assetId]);
  // 讲台操作音视频播放/暂停/定位：同样按顺序上报共享播放状态，控台与讲台的播放器按快照对齐。
  const playbackSyncQueue = useRef<Promise<void>>(Promise.resolve());
  const reportCoursePlayback = useCallback((playing: boolean, positionMs: number) => {
    const current = latest.current;
    const assetId = current.layouts[surface].activeCourseId;
    if (!assetId || current.phase === 'ended' || current.phase === 'paused') return;
    const meetingId = current.id;
    playbackSyncQueue.current = playbackSyncQueue.current
      .then(async () => { await meetingApi.setCoursePlayback(meetingId, { assetId, playing, positionMs }); })
      .catch(error => { console.error('[课件播放] 同步控台失败', error); });
  }, []);
  // 课件页预览句柄保持稳定引用：无关的讲台风渲染不再让 PDF/Word 镜像重跑 effect。
  const displayed = pendingPage?.meetingId === meetingId && pendingPage.assetId === assetId
    ? pendingPage.page : confirmedPage(snapshot, lastAck.current);
  const directorCoursePage = useMemo(() => ({
    page: displayed.page, revision: displayed.revision,
    ...(displayed.step === undefined ? {} : { step: displayed.step }),
    ...(displayed.steps === undefined ? {} : { steps: displayed.steps }),
    ...(displayed.landing === undefined ? {} : { landing: displayed.landing }),
  }), [displayed.page, displayed.revision, displayed.step, displayed.steps, displayed.landing]);
  const pageSyncNotice = wordFollowUnavailable ? '手机暂不能跟随此 Word 课件。' : undefined;
  const stagePagePreview = useMemo(() => ({
    toolbar: null as HTMLDivElement | null,
    directorPage: directorCoursePage,
    onPage: reportCoursePage,
    sync: {
      follow: pageFollow,
      syncPending: pageSyncPending,
      syncError: pageSyncError,
      syncNotice: pageSyncNotice,
      refreshEntry: refreshPageEntry,
    },
  }), [directorCoursePage, reportCoursePage, pageFollow, pageSyncPending, pageSyncError, pageSyncNotice, refreshPageEntry]);

  return (
    <section className={fullscreen ? 'stage-page is-fullscreen' : 'stage-page'} ref={root} aria-label="讲台放映"
      style={{ backgroundColor: layout.background.color }}>
      <div className="stage-dialog">
        <div className="stage-surface"
          onDoubleClick={event => {
            if (event.target instanceof Element && event.target.closest('.stage-device-panel')) return;
            void toggleFullscreen();
          }}>
          <div className="meeting-stage stage-canvas">
            <MeetingCanvas label="讲台" meetingId={snapshot.id} layout={layout} assets={assets}
              overrides={snapshot.displayOverrides[surface]} dynamicContent={snapshot.dynamicContent}
              remainingMs={remainingMs} overtimeMs={overtimeMs} breakRemainingMs={breakRemainingMs} interactionMetrics={metrics}
              danmakuPlayback={danmakuPlayback} captions={captions} qrUrl={entrySetup.activeQrUrl}
              phase={phase} videoFollow={videoFollow} scene={snapshot.stageScene}
              pagePreview={stagePagePreview} coursePlayback={snapshot.coursePlayback}
              clockOffset={session.clockOffset} onCoursePlayback={reportCoursePlayback} />
          </div>
        </div>
        {deviceOpen && (
          <div className="stage-device-panel" role="region" aria-label="讲台设置">
            <div className="stage-device-head">
              <span>录音设备</span>
              <IconButton icon="close" label="关闭" className="stage-device-close" onClick={() => setDeviceOpen(false)} />
            </div>
            {leader
              ? <MeetingAudioControls recording={recording} snapshot={snapshot} />
              : <p className="stage-status" role="status"><span className="stage-status-dot" data-tone="idle" />此设备另一窗口正在使用</p>}
            {lastKey && (
              <p className="stage-status stage-key-check" role="status">
                <span className="stage-status-dot" data-tone="idle" />
                翻页笔：{lastKey.key || '按键 ' + lastKey.keyCode}（{lastKey.turn === 'next' ? '下一步' : '上一步'}）
              </p>
            )}
            <div className="stage-device-tools">
              <Button icon="expand" aria-pressed={fullscreen} onClick={() => void toggleFullscreen()}>
                {fullscreen ? '退出全屏' : '进入全屏'}
              </Button>
            </div>
            {fullscreenError && guideStep !== 'fullscreen' && (
              <p className="stage-error-line" role="alert">{fullscreenError}</p>
            )}
            {onLogout && (
              <div className="stage-device-account">
                <span className="stage-account-name">{accountName ? accountName + ' · 主讲人' : '主讲人'}</span>
                <button type="button" className="stage-link" onClick={onLogout}>退出登录</button>
              </div>
            )}
          </div>
        )}
      </div>
      {guideStep && (
        <StageGuide step={guideStep} recording={recording} meetingId={snapshot.id}
          error={guideStep === 'fullscreen' ? fullscreenError : ''}
          onNext={() => setMicConfirmed(true)} onFullscreen={() => void toggleFullscreen()}
          onBack={() => setMicConfirmed(false)}
          onSkip={() => { if (guideStep === 'mic') setMicConfirmed(true); else finishGuide(); }} />
      )}
      {fullscreenPrompt && !fullscreen && phase === 'running' && !guideStep && (
        <div className="stage-guide-dock">
          <div className="stage-guide" role="region" aria-label="进入全屏提示">
            <div className="stage-guide-head">
              <span className="stage-guide-icon" aria-hidden="true"><Icon name="expand" /></span>
              <div className="stage-guide-heading">
                <p className="stage-guide-step">已开始上课</p>
                <p className="stage-guide-title">进入全屏放映</p>
              </div>
            </div>
            <p className="stage-guide-note">全屏后隐藏浏览器栏与鼠标指针，只保留讲台画面。</p>
            {fullscreenError && <p className="stage-guide-error" role="alert">{fullscreenError}</p>}
            <div className="stage-guide-actions">
              <div className="stage-guide-links">
                <button type="button" className="stage-guide-link" onClick={() => setFullscreenPrompt(false)}>暂不全屏</button>
              </div>
              <Button variant="primary" icon="expand" onClick={() => void toggleFullscreen()}>进入全屏</Button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
