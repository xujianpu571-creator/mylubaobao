import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

const page = readFileSync(new URL('./stage-page.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('./stage-page.css', import.meta.url), 'utf8');
const guide = readFileSync(new URL('./stage-guide.tsx', import.meta.url), 'utf8');

test('讲台待上课停在等待页：不进入放映、不弹引导，开课后自动接入', () => {
  assert.match(page, /if \(snapshot\.phase === 'draft'\) return <StageStandby onLogout=\{onLogout\} accountName=\{accountName\} \/>;/,
    '待上课阶段在放映之前分流到等待页');
  assert.ok(page.includes('<EntryShell label="讲台等待上课">'), '等待页并入入口壳（同一画布同一只鲁宝宝）');
  assert.ok(page.includes('等待上课'), '等待页标题');
  assert.ok(page.includes('管理员开始上课后，讲台会自动进入放映。'), '等待页说明');
  assert.ok(page.includes('className="standby-state"') && page.includes('<span>等待中</span>'), '等待点 + 等待中');
  assert.ok(page.includes('<SpeakerAvatar asset="student-7" />'), '账号行复用主讲人头像');
  assert.match(page, /onClick=\{\(\) => \{[\s\S]*?rememberSwitch\('speaker'[\s\S]*?onLogout\(\);[\s\S]*?\}\}>切换身份<\/button>/, '主讲人/配对讲台可切换身份');
  assert.match(page, /className="btn admin-standby-action" href="#\/admin">返回控台<\/a>/, '管理员从讲台返回控台');
  assert.ok(!css.includes('.stage-page--standby') && !css.includes('stage-standby'), '旧等待页样式已清理，等待页样式统一在入口壳');
  // 等待页在 StageView 之外，不挂载录音/引导，不出现旧 .stage-wait 气泡。
  assert.ok(!page.includes('stage-wait'), '不沿用旧等待提示气泡');
});

test('讲台真实讲课画面不再有悬浮提示气泡（语音唤醒、未选麦/转写异常、全屏失败、等待上课）', () => {
  for (const className of ['stage-wake-status', 'stage-voice-status', 'stage-error', 'stage-wait']) {
    assert.ok(!page.includes(`className="${className}"`), `讲台不再渲染 .${className}`);
    assert.ok(!css.includes(`.${className} `) && !css.includes(`.${className}{`) && !css.includes(`.${className}:`),
      `讲台不再保留 .${className} 样式`);
  }
  assert.ok(!page.includes('voiceCommandText'), '讲台不再显示语音唤醒文案');
  // 语音确认开关与 TTS 已随极简面板移除，讲台不再轮询语音状态。
  assert.ok(!page.includes('useVoiceCommandStatus'));
  assert.ok(!page.includes('重新运行设置引导'));
});

test('讲台 M 面板只留录音设备：无字幕来源/千问模型说明/长文案，且只由主窗口采音', () => {
  const controls = readFileSync(new URL('../meeting/meeting-audio-controls.tsx', import.meta.url), 'utf8');
  const panel = page + css + controls;
  for (const forbidden of ['CaptionSourceSetting', 'caption-source-setting', 'stage-caption-source',
    'stage-wake', 'stage-device-hint', 'stage-panel-status', '本机（macOS）', '千问实时流', '千问 API Key',
    '开始录音', '停止录音', 'stage-tools', 'stage-record', 'voiceConfirm', '语音确认', '重新运行设置引导']) {
    assert.ok(!panel.includes(forbidden), `M 面板不再出现 ${forbidden}`);
  }
  assert.ok(page.includes('useStageLeader'), '同讲台端多窗口选主');
  assert.ok(page.includes('ensureStageCaptureToken'), '讲台页先领取采音令牌再采音');
  assert.ok(page.includes('此设备另一窗口正在使用'), '非主窗口只读提示');
  assert.ok(page.includes('录音设备') && page.includes('退出登录'), '面板标题 + 账号退出');
  assert.ok(!controls.includes('recording.start(') && !controls.includes('recording.stop('), '无人工录音开关');
  assert.ok(controls.includes('stage-status-dot') && controls.includes('stage-mic-row') &&
    controls.includes('选择麦克风') && controls.includes('接管'), '状态行 + 设备行 + 异常时重试/接管');
});

test('讲台 M 面板提供全屏切换按钮，保留 F / 双击与首次引导', () => {
  assert.ok(page.includes('className="stage-device-tools"'), '面板有全屏工具行');
  assert.ok(page.includes("fullscreen ? '退出全屏' : '进入全屏'"), '按钮文案随全屏状态切换');
  assert.ok(page.includes('onClick={() => void toggleFullscreen()}'), '按钮调用 toggleFullscreen');
  assert.ok(page.includes("if (key === 'f')"), 'F 键仍可切换全屏');
  assert.ok(page.includes('onDoubleClick='), '双击画面仍可切换全屏');
  assert.ok(css.includes('.stage-device-tools .btn'), '全屏按钮铺满面板宽度');
});

test('进入全屏成功后自动收起讲台设置面板，不遮挡画面', () => {
  assert.match(page, /if \(active\) setDeviceOpen\(false\);/, '全屏生效时自动关闭设置面板');
  assert.match(page, /const active = document\.fullscreenElement === root\.current;\s*setFullscreen\(active\);\s*\/\/ 全屏成功即自动收起讲台设置面板/);
});

test('控台点击上课后：讲台未全屏弹一次性进入全屏提示卡，已全屏不打扰', () => {
  assert.match(page, /const \[fullscreenPrompt, setFullscreenPrompt\] = useState\(false\)/);
  assert.match(page, /if \(fullscreen \|\| phase !== 'running' \|\| guideOpen\) \{ setFullscreenPrompt\(false\); return; \}/);
  assert.match(page, /if \(previous !== 'running'\) setFullscreenPrompt\(true\);/, '由非上课态切到上课中时弹提示');
  assert.match(page, /已开始上课/, '提示卡眉题');
  assert.match(page, /进入全屏放映/, '提示卡标题');
  assert.match(page, /onClick=\{\(\) => setFullscreenPrompt\(false\)\}>暂不全屏/, '可跳过提示');
  assert.ok(page.includes('fullscreenPrompt && !fullscreen && phase === \'running\' && !guideStep'), '全屏或已有引导时不重复弹卡');
});

test('录音随课堂生命周期自动开始与停止：上课自动录、下课释放、继续续录、结束收尾', () => {
  const recorder = readFileSync(new URL('../meeting/use-meeting-recording.ts', import.meta.url), 'utf8');
  assert.ok(recorder.includes('const needRecording = !this.recording;'), '录音不再依赖手动意图');
  assert.ok(recorder.includes("if (needRecording) this.pendingResumeModes.push('recording');"), '自动排入录音');
  assert.ok(recorder.includes("if (meeting?.phase === 'running') this.resumeAfterPause(meeting.id);"), '进入 running 自动补齐');
  assert.ok(recorder.includes('!recordingBusy(status) && !captionsBusy(this.view.captions)'), '无占用时自动起录');
  assert.ok(!recorder.includes('captureIntentKey') && !recorder.includes('recallCaptureIntent'), '移除手动采集意图');
  assert.ok(!recorder.includes('startCaptureAfterMeetingStart'), '移除旧的手动启动入口');
});

test('讲台引导居中显示，只在未配置麦克风且未看过引导的电脑上自动出现', () => {
  assert.match(css, /\.stage-guide-dock \{[\s\S]*?left: 50%;[\s\S]*?top: 50%;[\s\S]*?transform: translate\(-50%, -50%\);/);
  assert.ok(!/\.stage-guide-dock \{[\s\S]*?bottom:/.test(css), '引导不再停靠底部');
  assert.ok(page.includes("const guideDoneKey = 'mylubaobao.stage.guide.v1';"));
  assert.match(page, /useState\(\(\) => phase !== 'ended' && !recallAudioDevice\(\) && !readGuideDone\(\)\)/);
  assert.match(page, /if \(guideOpen && micConfirmed && fullscreen\) finishGuide\(\);/);
  assert.ok(!page.includes('setSkipGuide'), '不再每次进讲台重置引导');
  assert.ok(page.includes('error?: string;') || guide.includes('error?: string;'), '全屏失败原因写在引导卡片内');
  assert.ok(guide.includes('error && <p className="stage-guide-error" role="alert">{error}</p>'));
});

test('讲台键盘翻页与共享游标上报：统一输入层，方向键/翻页键可用，控台监看只读跟随', () => {
  const ppt = readFileSync(new URL('../meeting/course-ppt.tsx', import.meta.url), 'utf8');
  const pdf = readFileSync(new URL('../meeting/course-pdf.tsx', import.meta.url), 'utf8');
  const keynote = readFileSync(new URL('../meeting/course-keynote.tsx', import.meta.url), 'utf8');
  const keys = readFileSync(new URL('../meeting/presenter-keys.ts', import.meta.url), 'utf8');
  assert.ok(!page.includes('locked: true'), '讲台不再锁死本地翻页');
  assert.ok(page.includes('onPage: reportCoursePage'), '讲台翻页上报共享游标');
  assert.ok(page.includes('setCoursePage'), '经 PATCH /course-page 写共享游标');
  // 统一翻页笔输入层：单一捕获监听，映射与 keyCode 兜底集中维护，四类课件共用。
  for (const key of ["PageUp: 'previous'", "PageDown: 'next'", "ArrowLeft: 'previous'", "ArrowRight: 'next'", "ArrowUp: 'previous'", "ArrowDown: 'next'"]) {
    assert.ok(keys.includes(key), '统一键盘映射 ' + key);
  }
  assert.ok(keys.includes('codeTurns') && keys.includes('33: \'previous\'') && keys.includes('34: \'next\''), 'keyCode 兜底（部分翻页笔 key 为空）');
  assert.ok(keys.includes('MediaTrackNext') && keys.includes('MediaTrackPrevious'), '媒体键兼容');
  assert.ok(keys.includes("addEventListener('keydown', handleKey, true)"), '捕获阶段单一 window 监听');
  assert.ok(keys.includes('input, textarea, select, [contenteditable]'), '输入焦点不抢键');
  for (const source of [ppt, pdf, keynote]) assert.ok(source.includes('useCourseKeys('), '课件共用统一输入层');
  assert.ok(!ppt.includes("closest('dialog')"), 'PPT 键盘不再要求 dialog 容器');
  assert.ok(ppt.includes('directorPage') && ppt.includes('canLocal = interactive && !locked && !!onPage'));
  // PDF/Word：讲台无 toolbar 时也启用方向键与手势，翻页后走 onPage 游标对象。
  assert.ok(pdf.includes('useCourseKeys(') && pdf.includes('if (navigate(next)) onPage?.({ page: next });'));
  assert.ok(pdf.includes('enabled: !locked && active && (!!toolbar || !!onPage) && count > 0 && !controlsBlocked'));
  // 控台监看仍只读（稳定引用的受控页码预览）。
  const admin = readFileSync(new URL('../admin/admin-page.tsx', import.meta.url), 'utf8');
  assert.ok(admin.includes('locked: true') && admin.includes('directorPage: monitorCoursePage'));
  assert.ok(admin.includes('pagePreview={monitorPagePreview}'));
});

test('H5 翻页与 PPT 对齐：键盘/手势经桥接进入 iframe，只有 H5 上报才写共享页码', () => {
  const h5 = readFileSync(new URL('../meeting/course-h5.tsx', import.meta.url), 'utf8');
  const panel = readFileSync(new URL('../meeting/course-panel.tsx', import.meta.url), 'utf8');
  const bridge = readFileSync(new URL('../../server/modules/assets/h5-bridge.ts', import.meta.url), 'utf8');
  const keys = readFileSync(new URL('../meeting/presenter-keys.ts', import.meta.url), 'utf8');
  assert.ok(panel.includes("case 'html': return <CourseH5") && panel.includes('h5bridge=1'), 'html 分支改用桥接视图');
  assert.equal(panel.includes("<iframe className={'course-media course-h5'"), false, '不再直接渲染裸 iframe');
  assert.ok(h5.includes('canLocal = interactive && !locked && !!onPage'), '讲台可本地翻页、控台镜像只读');
  assert.ok(h5.includes('useCourseKeys(') && keys.includes("PageDown: 'next'"), 'H5 页面内按键走统一输入层');
  assert.ok(h5.includes("type: 'turn'") && h5.includes("type: 'go-page'") && h5.includes("type: 'mode'"));
  // 桥接脚本在 iframe 内接管所有已激活 H5 的翻页键（不再只限协议型），并带 keyCode 兜底与按键上报。
  assert.ok(bridge.includes('codeKeys') && bridge.includes("post({ source: CHILD, type: 'key'"), 'iframe 内翻页键带 keyCode 兜底并回传自检');
  assert.equal(bridge.includes('!active || !api()'), false, '普通 H5 也能收到翻页笔/方向键，不再被协议判断挡住');
  assert.ok(h5.includes("data.type !== 'page'") &&
    h5.includes('onPageRef.current?.({ page, ...(typeof count === \'number\' ? { count } : {}) })'), '仅收到 H5 上报才写共享游标');
  assert.equal(h5.includes('page + 1') || h5.includes('page - 1'), false, '不按翻页次数伪造页码');
  assert.ok(h5.includes('reportedCount') && h5.includes('h5Progress'), '滚动分屏总屏数随页码上报并经统一校验');
  assert.ok(h5.includes('reportedPage.current === directorPage.page'), '自己上报触发的版本变化不回发 go-page，避免打断手滚');
  assert.ok(bridge.includes('data-h5-turn') && bridge.includes('pointerdown') && bridge.includes('pointerup'), '桥接脚本处理滑动/点击排除');
  assert.ok(bridge.includes('width * 0.3') && bridge.includes('suppressClickUntil'), '点击左右 30% 分区并抑制滑动后的 click');
  assert.ok(bridge.includes('mylubaobaoCourse') && bridge.includes('goToPage'), '支持 H5 主动上报协议');
  assert.ok(bridge.includes('data-mylubaobao-h5-bridge'));
  // 长页 H5 滚动分屏：无协议且可滚动时一屏一页，上报 page+count，滑动交给原生滚动不双跳。
  assert.ok(bridge.includes('function scrollPaged()') && bridge.includes('function scrollToPage(page)') && bridge.includes('function pageCount()'));
  assert.ok(bridge.includes('Math.ceil(maxScroll() / pageStep()) + 1') && bridge.includes("type: 'page', page: currentPage(), count: pageCount()"));
  assert.ok(bridge.includes('scrollPaged()) return;'), '滚动分屏页的滑动不额外翻页');
  const strip = readFileSync(new URL('../admin/admin-course-strip.tsx', import.meta.url), 'utf8');
  assert.ok(strip.includes("activeCourse.kind === 'html'") && strip.includes("activeCourse.kind === 'keynote'") && strip.includes('reportedCount'), '控台课件条把 H5 / Keynote 纳入翻页与总页数显示');
  assert.ok(strip.includes('coursePage.count'), 'H5 / Keynote 总页数取讲台上报的共享 count');
});

test('讲台引导界面：步骤眉题 + 图标 + 进度条 + 设备状态行 + 快捷键提示 + 返回上一步', () => {
  assert.ok(guide.includes('stage-guide-icon') && guide.includes("name={step === 'mic' ? 'mic' : 'expand'}"), '头部有麦克风/全屏图标锚点');
  assert.ok(guide.includes('stage-guide-step') && guide.includes('第 {stepNo} 步，共 2 步'), '步骤眉题说明当前进度');
  assert.ok(guide.includes('stage-guide-progress') && guide.includes('data-active={step === \'mic\'}'), '头部保留两段进度短条');
  assert.ok(guide.includes('stage-guide-label') && guide.includes('>麦克风</span>'), '设备选择有显式标签');
  assert.ok(guide.includes('stage-guide-status') && guide.includes('role="status"'), '设备状态用中性状态行输出');
  assert.ok(guide.includes('stage-guide-refresh') && guide.includes('label="刷新麦克风"'), '刷新麦克风收为可访问的图标按钮');
  assert.ok(guide.includes('stage-guide-keys') && guide.includes('<kbd>F</kbd>') && guide.includes('<kbd>Esc</kbd>'), '全屏步骤给出快捷键提示');
  assert.ok(guide.includes('onBack') && page.includes('onBack={() => setMicConfirmed(false)}'), '全屏步骤可返回上一步重选麦克风');
  assert.ok(guide.includes('暂不全屏') && guide.includes('稍后设置'), '保留跳过入口');
  assert.ok(!guide.includes('dialog') && !guide.includes('aria-modal'), '讲台引导仍非弹窗');
  assert.ok(!/var\(--danger\)/.test(css.match(/\.stage-guide \{[\s\S]*?\n\}/)?.[0] ?? ''), '引导卡片本体不使用红色');
  assert.match(css, /\.stage-guide \{[\s\S]*?border-radius:\s*var\(--r-xl\);[\s\S]*?background:\s*var\(--surface\);/, '引导卡片沿用白面 + 16px 圆角');
  assert.ok(!css.includes('.stage-guide-steps'), '旧的两段短条样式已清理');
});
