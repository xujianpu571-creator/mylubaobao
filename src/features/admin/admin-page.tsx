import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { ResizablePane } from '../../components/layout/resizable-pane.tsx'
import { Button, EmptyState, IconButton, Segmented } from '../../components/ui/controls.tsx'
import { Drawer } from '../../components/ui/drawer.tsx'
import { Icon } from '../../components/ui/icon.tsx'
import type { IconName } from '../../components/ui/icon.tsx'
import { isMeetingActionAllowed, meetingLifecycleActions, type MeetingLifecycleAction } from '../../contracts/actions.ts'
import { paneWidths } from '../../contracts/settings.ts'
import { maxAssetBytes } from '../../contracts/assets.ts'
import type { Asset, AssetPurpose } from '../../contracts/assets.ts'
import type { CanvasLayout, DynamicTextId, LayoutModuleId, LayoutRect, Surface } from '../../contracts/layout.ts'
import { stageSceneLabels } from '../../contracts/meeting.ts'
import type { MeetingAction, MeetingSnapshot, StageScene } from '../../contracts/meeting.ts'
import { useCloudMode } from '../../app/use-cloud-mode.ts'
import { withCourse } from '../meeting/course-queue.ts'
import { applyScheme, setLayoutModuleEnabled } from '../meeting/layout-tools.ts'
import { createMeetingActionRunner } from '../meeting/meeting-actions.ts'
import { layoutSchemesApi, meetingApi, meetingErrorText, MeetingRequestError, type SavedLayoutScheme } from '../meeting/meeting-api.ts'
import { MeetingCanvas } from '../meeting/meeting-canvas.tsx'
import { useCaptionFeed } from '../meeting/use-caption-feed.ts'
import { useDanmakuPlayback } from '../meeting/use-danmaku-playback.ts'
import { useInteractionEntrySetup } from '../meeting/use-interaction-entry-setup.ts'
import { useSecondClock } from '../meeting/use-second-clock.ts'
import type { MeetingSession } from '../meeting/use-meeting-session.ts'
import { uploadPercentOf } from '../meeting/upload-progress.ts'
import { AdminClassworkPanel } from './admin-classwork-panel.tsx'
import { AdminCourseStrip } from './admin-course-strip.tsx'
import { AdminDirectorPanel } from './admin-director-panel.tsx'
import { AdminInteractPanel } from './admin-interact-panel.tsx'
import { StagePairingDialog } from './stage-pairing-dialog.tsx'
import '../meeting/meeting-page.css'
import './admin-page.css'

const { min: inspectorMin, max: inspectorMax } = paneWidths.inspector
const canvasMin = 320
const narrowScreen = '(max-width: 899px)'

type PanelTab = 'live' | 'interact' | 'work'

const panelTabs = [
  { value: 'live', label: '现场', icon: 'layers' },
  { value: 'interact', label: '互动', icon: 'message' },
  { value: 'work', label: '作业', icon: 'grid' },
] as const satisfies readonly { value: PanelTab; label: string; icon: IconName }[]

const sceneOptions: readonly { value: StageScene; icon: IconName }[] = [
  { value: 'layout', icon: 'layers' },
  { value: 'course', icon: 'screen' },
  { value: 'interaction', icon: 'message' },
  { value: 'summary', icon: 'file' },
  { value: 'work', icon: 'grid' },
  { value: 'break', icon: 'pause' },
]

type PageProps = {
  inspectorWidth: number
  onInspectorWidthChange: (width: number) => void
  session: MeetingSession
}

export default function AdminPage(props: PageProps) {
  const { snapshot, loadError, reload } = props.session
  if (!snapshot) return (
    <EmptyState>
      <p role="status">{loadError || '正在读取当前会议…'}</p>
      {loadError && <Button onClick={() => void reload()}>重试</Button>}
    </EmptyState>
  )
  return <AdminEditor key={snapshot.id} {...props} snapshot={snapshot} />
}

function AdminEditor({ inspectorWidth, onInspectorWidthChange, session, snapshot }: PageProps & { snapshot: MeetingSnapshot }) {
  const meetingInProgress = snapshot.phase === 'running' || snapshot.phase === 'paused'
  const cloudMode = useCloudMode()
  const page = useRef<HTMLElement>(null)
  const latest = useRef(snapshot)
  const mounted = useRef(false)
  const actionDialog = useRef<HTMLDialogElement>(null)
  const lifecycleInFlight = useRef(false)
  const surface: Surface = 'display'
  const [selected, setSelected] = useState<LayoutModuleId | 'dividers' | null>(null)
  // Esc 取消画布选中并收起模块设置：编辑文字或弹窗打开时让位给它们自己的 Esc 处理。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const target = event.target
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable], dialog')) return
      setSelected(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const [tab, setTab] = useState<PanelTab>('live')
  const [pairingOpen, setPairingOpen] = useState(false)
  const [pairingActive, setPairingActive] = useState(false)
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [resizingWidth, setResizingWidth] = useState<number | null>(null)
  const [{ narrow, maxWidth }, setLayout] = useState<{ narrow: boolean; maxWidth: number }>(() => ({
    narrow: window.matchMedia(narrowScreen).matches, maxWidth: inspectorMax,
  }))
  const [assets, setAssets] = useState<Asset[]>([])
  const assetRequest = useRef(0)
  const [assetError, setAssetError] = useState('')
  const [uploading, setUploading] = useState(false)
  const [uploadPercent, setUploadPercent] = useState<number | null>(null)
  const uploadingRef = useRef(false)
  const [backgroundError, setBackgroundError] = useState<{ surface: Surface; message: string }>()
  const [notice, setNotice] = useState('')
  const [savedSchemes, setSavedSchemes] = useState<SavedLayoutScheme[]>([])
  const [schemeBusy, setSchemeBusy] = useState(false)
  const [schemeError, setSchemeError] = useState('')
  const [lifecyclePending, setLifecyclePending] = useState(false)
  const [lifecycleError, setLifecycleError] = useState('')
  // 兜底自动换场只对同一场 ended 课程触发一次（按课程 id 记录）。
  const endedAutoClosed = useRef<string | null>(null)
  const [dialogKind, setDialogKind] = useState<'end' | 'remove-course' | null>(null)
  const [courseToRemove, setCourseToRemove] = useState<Asset | null>(null)
  const [dialogError, setDialogError] = useState('')
  const layout = snapshot.layouts[surface]
  // 控台只观察，不采集：实时大屏字幕取讲台上传的定稿/临时结果，不占用麦克风。
  const captions = useCaptionFeed(snapshot.id, meetingInProgress, 600)
  // draft 阶段也读取互动入口，供「上课」前置校验判断互动码是否已配置。
  const entrySetup = useInteractionEntrySetup(snapshot.id, cloudMode, meetingInProgress || snapshot.phase === 'draft')
  const { entry, metrics } = entrySetup

  useLayoutEffect(() => { latest.current = snapshot }, [snapshot])
  useLayoutEffect(() => {
    const dialog = actionDialog.current
    if (dialogKind && dialog && !dialog.open) dialog.showModal()
  }, [dialogKind])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    const element = page.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      const available = Math.floor(entry.contentRect.width) - canvasMin - 1
      const compact = window.matchMedia(narrowScreen).matches || available < inspectorMin
      setLayout({ narrow: compact, maxWidth: Math.max(inspectorMin, Math.min(inspectorMax, available)) })
      if (compact) setResizingWidth(null)
      else setInspectorOpen(false)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const refreshAssets = useCallback(async () => {
    const request = ++assetRequest.current
    try {
      const catalog = await meetingApi.assets()
      if (!mounted.current || request !== assetRequest.current) return
      setAssets(catalog)
      setAssetError('')
      return catalog
    } catch (error) {
      if (!mounted.current || request !== assetRequest.current) return
      setAssetError(meetingErrorText(error, '无法读取本地课件。'))
      return null
    }
  }, [])
  // 课件/背景只在进入页面、窗口重新聚焦与上传后主动刷新；
  // 不再跟随 snapshot.revision（翻页、切画面、改倒计时都会变）重复拉取并整页替换 assets。
  useEffect(() => {
    void refreshAssets()
  }, [refreshAssets])
  // 自定义布局方案库与会议解耦，进入控台时读取一次；保存/删除后本地同步列表。
  useEffect(() => {
    let active = true
    void layoutSchemesApi.list().then(result => {
      if (active) setSavedSchemes(result.schemes)
    }).catch(() => { /* 方案库暂不可用时仍保留系统两项，不阻塞控台 */ })
    return () => { active = false }
  }, [])
  useEffect(() => {
    const onFocus = () => void refreshAssets()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshAssets])

  const { countdown, phase } = snapshot
  const visiblePhase = phase
  // 秒级时钟：只在秒数变化时重算，避免 200ms 一次整页重渲染。
  const clockActive = countdown.deadlineAt !== null || countdown.breakDeadlineAt !== null
    || (phase === 'running' && countdown.overtimeSince !== null)
  const now = useSecondClock(clockActive,
    `${phase}:${countdown.deadlineAt}:${countdown.breakDeadlineAt}:${countdown.overtimeSince}`)
  const overtimeMs = phase === 'running' && countdown.overtimeSince !== null
    ? Math.max(0, now - countdown.overtimeSince - session.clockOffset) : 0
  const remainingMs = countdown.deadlineAt === null ? countdown.remainingMs
    : Math.min(countdown.durationMs, Math.max(0, countdown.deadlineAt - now - session.clockOffset))
  const breakRemainingMs = countdown.breakDeadlineAt === null ? countdown.breakRemainingMs
    : Math.min(countdown.breakDurationMs, Math.max(0, countdown.breakDeadlineAt - now - session.clockOffset))

  const preferredWidth = Math.max(inspectorMin, Math.min(inspectorWidth, maxWidth))
  const width = Math.min(resizingWidth ?? preferredWidth, maxWidth)
  const danmakuPlayback = useDanmakuPlayback(snapshot.id, surface, snapshot.phase, layout.nodes.some(node => node.id === 'danmaku' && node.enabled))
  const layoutDisabled = phase === 'ended' || lifecyclePending || session.commandPending
  // 画面档位只锁在命令在途：结束态仍可切作业/画布/课件/互动，点「纪要」回到纪要与作业分栏。
  const sceneDisabled = lifecyclePending || session.commandPending
  // 监看区显示讲台当前实际画面；只有「画布」档可点选、拖拽、改文字，其它档位只读监看。
  // 进行中不锁编辑；设置抽屉里的画布、模块、排版细节会在导出的新布局上立即生效。
  const sceneEditable = snapshot.stageScene === 'layout' && !layoutDisabled

  // 互动码开关亮起后自动补齐手机入口，与画布二维码节点保持一致。
  const qrEnabled = snapshot.layouts.display.nodes.some(node => node.id === 'qr' && node.enabled)
  const autoConfigureRef = useRef(entrySetup.autoConfigure)
  autoConfigureRef.current = entrySetup.autoConfigure
  const autoQrState = useRef('')
  useEffect(() => {
    if (!qrEnabled) { autoQrState.current = ''; return }
    const busy = entrySetup.loading || entrySetup.pending || entrySetup.publicEntry.pending
    if (layoutDisabled || busy || entrySetup.activeEntry) return
    const key = `${phase}:${entrySetup.cloudMode}:${entrySetup.interfaces?.length ?? -1}:${entrySetup.scanError}:${entrySetup.error}:${entrySetup.publicEntry.readError}`
    if (autoQrState.current === key) return
    autoQrState.current = key
    void autoConfigureRef.current(true)
  }, [qrEnabled, layoutDisabled, phase, entrySetup.loading, entrySetup.pending,
    entrySetup.publicEntry.pending, entrySetup.activeEntry, entrySetup.cloudMode,
    entrySetup.interfaces?.length, entrySetup.scanError, entrySetup.error, entrySetup.publicEntry.readError])
  // 主控按钮与输入框只跟「生命周期命令在途」走：会话层的 busy 表示任意命令（切课件、翻页、改排版等）在途，
  // 若纳入这里，每次切课件都会让「上课」按钮和本场信息输入框短暂 disabled 闪一下（与 layoutDisabled 同口径）。
  const commandDisabled = lifecyclePending || session.commandPending || uploading
  // 兜底：当前课程停在 ended（旧版本结束态、语音「结束会议」或接口直调）时自动归档并换新课程，
  // 避免刷新/重新进入仍看到上一场。命令在途时先不置标记，等空闲后重试。
  useEffect(() => {
    if (phase !== 'ended' || endedAutoClosed.current === snapshot.id || commandDisabled) return
    endedAutoClosed.current = snapshot.id
    void runLifecycle('exit')
  }, [phase, commandDisabled, snapshot.id])
  const activeCourse = assets.find(asset => asset.id === layout.activeCourseId)
  async function toggleQr(enabled: boolean) {
    if (layoutDisabled) return
    const display = snapshot.layouts.display
    changeLayout(setLayoutModuleEnabled(display, 'qr', enabled))
    await entrySetup.autoConfigure(enabled)
  }

  function changeLayout(next: CanvasLayout, expectedRevision?: number) {
    if (!layoutDisabled) void send({ action: 'replace-layout', surface, layout: next }, expectedRevision)
  }

  // 课件备注挂在资产上（跨场保留）：先落库再更新目录，失败时提示且保留原备注。
  async function saveRemark(assetId: string, remark: string) {
    setNotice('')
    try {
      const saved = await meetingApi.setAssetRemark(assetId, remark)
      if (!mounted.current) return
      const next = saved.remark ?? ''
      setAssets(current => current.map(asset => asset.id === assetId ? { ...asset, remark: next } : asset))
      void refreshAssets()
    } catch (error) {
      if (!mounted.current) return
      setNotice(meetingErrorText(error, '备注保存失败，请重试。'))
    }
  }

  async function saveScheme(name: string) {
    setSchemeBusy(true)
    setSchemeError('')
    try {
      const { scheme } = await layoutSchemesApi.create(name, layout)
      setSavedSchemes(current => [...current, scheme])
    } catch (error) {
      setSchemeError(meetingErrorText(error, '保存方案失败，请重试。'))
      throw error
    } finally {
      setSchemeBusy(false)
    }
  }

  async function deleteScheme(id: string) {
    setSchemeBusy(true)
    setSchemeError('')
    try {
      await layoutSchemesApi.remove(id)
      setSavedSchemes(current => current.filter(item => item.id !== id))
    } catch (error) {
      setSchemeError(meetingErrorText(error, '删除方案失败，请重试。'))
    } finally {
      setSchemeBusy(false)
    }
  }

  function send(action: Exclude<MeetingAction, { action: MeetingLifecycleAction }>, expectedRevision?: number) {
    setNotice('')
    return session.dispatch(action, snapshot.id, expectedRevision)
  }

  /** 现场模块显隐：互动码由互动视图统一控制入口，其余直接改画布模块并即时生效。 */
  function toggleModule(id: LayoutModuleId, enabled: boolean) {
    if (id === 'qr') { void toggleQr(enabled); return }
    const node = layout.nodes.find(entry => entry.id === id)
    const next = setLayoutModuleEnabled(layout, id, enabled)
    // 整卡方案里首次开启纪要：直接套用方案位置与 composite 标记，整卡可拖可缩。
    if (id === 'minutes' && enabled && surface === 'display'
        && (layout.scheme === 'standard' || layout.scheme === 'speech') && !node?.options.composite) {
      changeLayout(applyScheme(next, surface, layout.scheme))
    } else changeLayout(next)
  }

  async function upload(files: File[], purpose: AssetPurpose) {
    if (!files.length || uploadingRef.current || layoutDisabled) return
    const meetingId = snapshot.id
    uploadingRef.current = true
    setUploading(true)
    setUploadPercent(null)
    setNotice('')
    if (purpose === 'background') setBackgroundError(undefined)
    const added: Asset[] = []
    const errors: string[] = []
    const totalBytes = files.reduce((sum, file) => sum + (file.size > maxAssetBytes ? 0 : file.size), 0)
    let finishedBytes = 0
    try {
      for (const file of files) {
        if (file.size > maxAssetBytes) {
          errors.push(file.name + '：单文件上限为 ' + maxAssetBytes / (1024 * 1024) + ' MB。')
          continue
        }
        try {
          const done = finishedBytes
          added.push(await meetingApi.upload(file, purpose,
            sent => setUploadPercent(uploadPercentOf(done + sent, totalBytes))))
        } catch (error) {
          const message = meetingErrorText(error, '上传未得到确认。')
          const formats = purpose === 'background' && error instanceof MeetingRequestError && error.status === 415
            ? '请选择 PNG、JPEG 或 WebP 图片。' : ''
          errors.push(file.name + '：' + message + formats)
        }
        finishedBytes += file.size
      }
      if (added.length && mounted.current) {
        setAssets(current => [...current, ...added.filter(asset => !current.some(item => item.id === asset.id))])
        void refreshAssets()
        const current = latest.current
        if (current.id === meetingId && current.phase !== 'ended') {
          let next = current.layouts[surface]
          if (purpose === 'background') next = { ...next, background: { ...next.background, assetId: added[0].id } }
          else {
            const catalog = [...assets, ...added]
            for (const asset of added) next = withCourse(next, asset.id, true, catalog)
          }
          const result = await session.dispatch({ action: 'replace-layout', surface, layout: next }, meetingId)
          if (!result) errors.push('文件已保存，画布引用尚未保存。')
        } else errors.push('文件已保存，当前会议已切换。')
      }
      if (errors.length) {
        const message = errors.join(' ')
        if (purpose === 'background') setBackgroundError({ surface, message })
        else setNotice(message)
      }
    } finally {
      uploadingRef.current = false
      setUploading(false)
      setUploadPercent(null)
    }
  }

  function closeActionDialog() {
    setCourseToRemove(null)
    setDialogKind(null)
    actionDialog.current?.close()
  }

  function openEndDialog() {
    setDialogError('')
    setDialogKind('end')
  }

  function showRemoveCourse(asset: Asset) {
    setCourseToRemove(asset)
    setDialogKind('remove-course')
  }

  function confirmRemoveCourse() {
    if (!courseToRemove || commandDisabled || phase === 'ended') return
    const assetId = courseToRemove.id
    closeActionDialog()
    void send({ action: 'remove-course', assetId }).then(result => {
      if (result) void refreshAssets()
    })
  }

  // 控台不采音：会议进程只切服务端状态，录音与字幕采集由讲台自己收尾。
  // 结束课程 = exit：一步归档本场并新建待上课课程；本页弹窗已确认，runner 的二次确认直接接着执行。
  async function runLifecycle(action: MeetingLifecycleAction) {
    if (commandDisabled || lifecycleInFlight.current) return
    lifecycleInFlight.current = true
    setLifecyclePending(true)
    setLifecycleError('')
    setNotice('')
    try {
      const runner = createMeetingActionRunner({
        readCurrent: session.readCurrent,
        dispatch: (request, meetingId, revision) => session.dispatch(request, meetingId, revision),
        transitionRecording: (_meetingId, commit) => commit(),
      })
      let result = await runner.run({ id: meetingLifecycleActions[action].id, params: { meetingId: snapshot.id } })
      if (action === 'exit' && result.status === 'confirmation-required') result = await result.confirm()
      if (!mounted.current) return
      if (result.status === 'confirmation-required') {
        setLifecycleError('操作需要确认，请重试。')
      } else if (result.status === 'rejected') {
        if (actionDialog.current?.open) setDialogError(result.message)
        else setLifecycleError(result.message)
      } else if (actionDialog.current?.open) {
        closeActionDialog()
      }
    } catch (error) {
      if (!mounted.current) return
      const message = meetingErrorText(error, '会议操作未得到确认，请重试。')
      if (actionDialog.current?.open) setDialogError(message)
      else setLifecycleError(message)
    } finally {
      lifecycleInFlight.current = false
      if (mounted.current) setLifecyclePending(false)
    }
  }

  function confirmEnd() {
    void runLifecycle('exit')
  }

  const entryPending = entrySetup.pending || entrySetup.publicEntry.pending
  // 传给画布的回调保持稳定引用：入口轮询/秒级时钟等状态变化不会拖着整块监看画布重渲染。
  const dispatchRef = useRef(session.dispatch)
  dispatchRef.current = session.dispatch
  const stableSend = useCallback((action: Exclude<MeetingAction, { action: MeetingLifecycleAction }>) => {
    setNotice('')
    return dispatchRef.current(action, latest.current.id)
  }, [])
  const canvasSelect = useCallback((id: LayoutModuleId | null) => setSelected(id), [])
  const canvasRect = useCallback((id: LayoutModuleId, rect: LayoutRect, fontSize?: number) => {
    const current = latest.current.layouts[surface]
    const node = current.nodes.find(entry => entry.id === id)
    if (!node) return
    void stableSend({ action: 'replace-layout', surface, layout: {
      ...current,
      nodes: current.nodes.map(entry => entry.id === id
        ? { ...entry, rect, ...(fontSize === undefined ? {} : { style: { ...entry.style, size: fontSize } }) } : entry),
    } })
  }, [stableSend])
  const canvasEditText = useCallback((id: LayoutModuleId, text: string) => {
    const current = latest.current.layouts[surface]
    void stableSend({ action: 'replace-layout', surface, layout: {
      ...current, nodes: current.nodes.map(entry => entry.id === id ? { ...entry, text } : entry),
    } })
  }, [stableSend])
  const canvasOverrideText = useCallback((module: DynamicTextId, text: string | null) => {
    void stableSend({ action: 'set-display-override', surface, module, text })
  }, [stableSend])
  // 监看区页面预览保持稳定引用：避免每次控台重渲染都让 PDF/Word 镜像重跑同步 effect。
  const refreshMonitorEntry = useCallback(() => undefined, [])
  const monitorCoursePage = useMemo(() => ({
    page: snapshot.coursePage.page, revision: snapshot.coursePage.revision,
    ...(snapshot.coursePage.step === undefined ? {} : { step: snapshot.coursePage.step }),
    ...(snapshot.coursePage.steps === undefined ? {} : { steps: snapshot.coursePage.steps }),
    ...(snapshot.coursePage.landing === undefined ? {} : { landing: snapshot.coursePage.landing }),
  }), [snapshot.coursePage.page, snapshot.coursePage.revision, snapshot.coursePage.step,
    snapshot.coursePage.steps, snapshot.coursePage.landing])
  const [h5, setH5] = useState<{ assetId: string; count: number }>()
  const onH5Count = useCallback((assetId: string, count: number) => {
    setH5(last => last?.assetId === assetId && last.count === count ? last : { assetId, count })
  }, [])
  const monitorPagePreview = useMemo(() => ({
    onH5Count,
    toolbar: null as HTMLDivElement | null,
    locked: true,
    directorPage: monitorCoursePage,
    sync: { syncPending: false, refreshEntry: refreshMonitorEntry },
  }), [monitorCoursePage, refreshMonitorEntry, onH5Count])
  const entryNotice = visiblePhase === 'ended' ? '本课程已结束'
    : phase === 'draft' ? '请先上课' : entryPending ? '更新中…' : ''
  const panel = (
    <div className="admin-panel">
      <div className="admin-panel-tabs">
        <Segmented label="控台视图" value={tab} options={panelTabs} onChange={setTab} />
      </div>
      <div className="admin-panel-body" role="tabpanel" aria-label={panelTabs.find(item => item.value === tab)?.label}>
        {tab === 'live' && (
          <AdminDirectorPanel snapshot={snapshot} layout={layout} assets={assets}
            phase={visiblePhase} remainingMs={remainingMs} overtimeMs={overtimeMs} breakRemainingMs={breakRemainingMs}
            disabled={layoutDisabled} commandDisabled={commandDisabled}
            selected={selected} overrides={snapshot.displayOverrides[surface]}
            uploading={uploading} uploadPercent={uploadPercent}
            backgroundError={backgroundError?.surface === surface ? backgroundError.message : undefined}
            onCountdown={(operation, options) => void send({ action: 'countdown', operation, ...options })}
            onToggleModule={toggleModule}
            onSelect={setSelected}
            onChangeLayout={changeLayout}
            savedSchemes={savedSchemes} onSaveScheme={saveScheme} onDeleteScheme={deleteScheme}
            schemeBusy={schemeBusy} schemeError={schemeError}
            onMetadata={(topic, speaker) => void send({ action: 'update-metadata', topic, speaker })}
            onBackgroundFile={file => void upload([file], 'background')}
            onOverride={(module, text) => void send({ action: 'set-display-override', surface, module, text })} />
        )}
        {tab === 'interact' && (
          <AdminInteractPanel meetingId={snapshot.id} phase={visiblePhase} metrics={metrics}
            setup={entrySetup} entryEnabled={qrEnabled} blocked={layoutDisabled}
            onToggleEntry={enabled => void toggleQr(enabled)} />
        )}
        {tab === 'work' && (
          <AdminClassworkPanel meeting={snapshot} session={session} entrySetup={entrySetup}
            entryVersion={entryPending ? null : entry?.qrVersion ?? null}
            entryNotice={entryNotice} blocked={!!session.failure || session.commandPending} />
        )}
      </div>
    </div>
  )
  const mainAction = phase === 'running' ? 'pause' : phase === 'paused' ? 'resume' : 'start'
  const mainLabel = phase === 'ended' ? '课程已结束' : meetingLifecycleActions[mainAction].label
  const endCourseDisabled = commandDisabled || phase === 'draft' || !isMeetingActionAllowed('exit', phase)
  // 课程主控：右栏「本场设置」下第一块，与下方现场分组同一套滑块语言，但独立成块、间距更大。
  const master = (
    <div className="console-master" role="group" aria-label="课堂主控">
      <button type="button" className="console-master-end" disabled={endCourseDisabled}
        title={phase === 'draft' ? '尚未上课' : undefined}
        onClick={() => { if (phase === 'ended') void runLifecycle('exit'); else openEndDialog() }}>
        {phase === 'ended' ? '开始新课程' : meetingLifecycleActions.exit.label}
      </button>
      <button type="button" className="console-master-main" disabled={commandDisabled || !isMeetingActionAllowed(mainAction, phase)}
        onClick={() => void runLifecycle(mainAction)}>
        {phase !== 'ended' && <Icon name={phase === 'running' ? 'pause' : 'play'} />}
        <span>{mainLabel}</span>
      </button>
    </div>
  )
  const feedback = (!session.online || notice || lifecycleError || session.failure) && (
    <div className="meeting-inspector-feedback">
      {!session.online && <span role="status">网络已断开，恢复后会自动补发未完成的操作。</span>}
      {notice && <span role="status">{notice}</span>}
      {lifecycleError && !session.failure && <span role="alert">{lifecycleError}</span>}
      {session.failure && <div className="meeting-error" role="alert">
        <span>{session.failure.text}</span>
        {session.failure.retryable && <Button onClick={() => { setLifecycleError(''); session.retry() }}>立即补发</Button>}
        <Button onClick={() => { setLifecycleError(''); void session.reload() }}>读取最新并放弃未保存修改</Button>
      </div>}
    </div>
  )

  return (
    <section className={narrow ? 'meeting-page admin-page meeting-page--narrow' : 'meeting-page admin-page'} ref={page}
      aria-label="控台" style={{ '--meeting-inspector-width': width + 'px' } as CSSProperties}>
      <div className="meeting-editor">
        <div className="meeting-editor-center admin-monitor">
          {narrow && (
            <header className="admin-head admin-head--narrow">
              <IconButton icon="panel" label="显示控台面板" aria-haspopup="dialog" aria-expanded={inspectorOpen}
                onClick={() => setInspectorOpen(true)} />
            </header>
          )}
          {narrow && !inspectorOpen && feedback}
          <div className="admin-monitor-bar">
            <div className="admin-monitor-status">
              <span className="admin-monitor-title">讲台</span>
              <div className="admin-monitor-tiles" role="group" aria-label="讲台画面">
                {sceneOptions.map(option => {
                  const active = snapshot.stageScene === option.value;
                  const unavailable = (option.value === 'course' && !activeCourse?.available) ||
                    (option.value === 'break' && visiblePhase !== 'paused');
                  const unavailableTitle = option.value === 'course' ? '还没有可用的课件'
                    : option.value === 'break' ? '下课后可切换到课间休息画面' : undefined;
                  return (
                    <button key={option.value} type="button" className="console-tile" aria-pressed={active}
                      disabled={sceneDisabled || unavailable}
                      title={unavailable ? unavailableTitle : undefined}
                      onClick={() => { if (!active && !unavailable) void send({ action: 'set-stage-scene', scene: option.value }); }}>
                      <Icon name={option.icon} />
                      <span>{stageSceneLabels[option.value]}</span>
                    </button>
                  );
                })}
              </div>
              <span className="admin-monitor-mode">{sceneEditable ? '可编辑' : '只读监看'}</span>
            </div>
            <div className="admin-monitor-actions">
              <Button className="ghost console-pair" icon="link" aria-haspopup="dialog"
                onClick={() => setPairingOpen(true)}>{pairingActive ? '讲台已配对' : '配对讲台'}</Button>
            </div>
          </div>
          <div className="meeting-stage">
            <MeetingCanvas label="讲台" meetingId={snapshot.id} layout={layout} assets={assets}
              overrides={snapshot.displayOverrides[surface]} dynamicContent={snapshot.dynamicContent}
              remainingMs={remainingMs} overtimeMs={overtimeMs} breakRemainingMs={breakRemainingMs}
              interactionMetrics={metrics}
              danmakuPlayback={danmakuPlayback} captions={captions} qrUrl={entrySetup.activeQrUrl}
              phase={visiblePhase} scene={snapshot.stageScene}
              {...(sceneEditable ? {
                selected,
                onSelect: canvasSelect,
                onRect: canvasRect,
                onEditText: canvasEditText,
                onOverrideText: canvasOverrideText,
              } : {})}
              pagePreview={monitorPagePreview} coursePlayback={snapshot.coursePlayback}
              clockOffset={session.clockOffset}
              onCoursePlayback={(playing, positionMs) => {
                const assetId = layout.activeCourseId
                if (assetId) void send({ action: 'course-playback', assetId, playing, positionMs })
              }} />
          </div>
          <AdminCourseStrip assets={assets} layout={layout} coursePage={snapshot.coursePage}
            h5Count={h5 && h5.assetId === layout.activeCourseId ? h5.count : undefined}
            disabled={layoutDisabled} uploading={uploading} uploadPercent={uploadPercent} loadError={assetError}
            onCoursePage={change => void send({ action: 'course-page', ...change })}
            onSelectCourse={assetId => void send({ action: 'select-course', assetId })}
            onChangeLayout={changeLayout}
            onRemark={(assetId, remark) => void saveRemark(assetId, remark)}
            onUpload={files => void upload(files, 'course')}
            onRemove={showRemoveCourse}
            onReload={() => void refreshAssets()} />
        </div>
        {narrow ? (
          <Drawer label="控台面板" open={inspectorOpen} onClose={() => setInspectorOpen(false)} className="meeting-inspector-drawer">
            <div className="meeting-inspector admin-inspector">
              <div className="overview-head"><h2>本场设置</h2></div>
              {master}
              {inspectorOpen && feedback}
              {panel}
            </div>
          </Drawer>
        ) : (
          <>
            <ResizablePane className="meeting-inspector-divider" label="调整控台面板宽度"
              min={inspectorMin}
              max={maxWidth}
              value={width} direction="left"
              onResize={(next) => setResizingWidth(next === preferredWidth ? null : next)}
              onResizeCancel={() => setResizingWidth(null)}
              onResizeEnd={(next) => {
                setResizingWidth(null)
                const savedWidth = Math.round(next)
                if (savedWidth !== preferredWidth) onInspectorWidthChange(savedWidth)
              }} />
            <aside className="meeting-inspector admin-inspector" aria-label="控台面板">
              <div className="overview-head"><h2>本场设置</h2></div>
              {master}
              {feedback}
              {panel}
            </aside>
          </>
        )}
      </div>
      <StagePairingDialog open={pairingOpen} onClose={() => setPairingOpen(false)} onActiveChange={setPairingActive} />
      <dialog ref={actionDialog} className="meeting-action-dialog"
        aria-label={dialogKind === 'end' ? '结束课程' : '移除课件'}
        onCancel={event => {
          event.preventDefault()
          if (dialogKind !== 'end' || !lifecycleInFlight.current) closeActionDialog()
        }} onClose={event => {
          if (event.currentTarget.open) return
          setCourseToRemove(null)
          setDialogKind(null)
        }}>
        {dialogKind === 'remove-course' && courseToRemove ? (
          <>
            <h2>移除课件？</h2>
            <p style={{ overflowWrap: 'anywhere' }}>{courseToRemove.name}</p>
            <div className="meeting-dialog-actions">
              <Button autoFocus onClick={closeActionDialog}>取消</Button>
              <Button variant="primary" disabled={commandDisabled || phase === 'ended'} onClick={confirmRemoveCourse}>移除</Button>
            </div>
          </>
        ) : dialogKind === 'end' && (
          <>
            <h2>结束本课程？</h2>
            <p>结束后本场归档到「课堂记录」，并自动新建一堂待上课课程（沿用排版、模块与背景，不继承本场课件）。</p>
            {dialogError && <p className="meeting-hint" role="alert">{dialogError}</p>}
            <div className="meeting-dialog-actions">
              <Button autoFocus disabled={lifecyclePending || session.commandPending} onClick={closeActionDialog}>取消</Button>
              <Button variant="primary" disabled={commandDisabled || !!dialogError} onClick={confirmEnd}>结束课程</Button>
            </div>
          </>
        )}
      </dialog>
    </section>
  )
}
