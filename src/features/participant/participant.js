import { setupAdmin } from './participant-admin.js';
import { setupClasswork } from './participant-classwork.js';
import { setupQuestionnaire } from './participant-questionnaire.js';
import { setupCaptions } from './participant-captions.js';
import { setupCourse } from './participant-course.js';
import { setupLearner } from './participant-learner.js';
import { setupStudyCourse } from './participant-study-course.js';

// 参会身份与互动码分开存：邀请码可能因入口重建/换地址而轮换，但同一场会议的 token 仍然有效。
// 把它固定存一份，刷新、断线重进、甚至重新扫码后都能回到同一身份，不必重复认证。
const identityKey = 'mylubaobao:participant:identity';
const hashInvite = location.hash.slice(1);
const invitePattern = /^[A-Za-z0-9_-]{24}$/;
// 部分浏览器/微信打开链接会丢掉 hash：用上次记住的互动码兜底，避免「刷新一下就要重新扫码」。
const invite = invitePattern.test(hashInvite) ? hashInvite : rememberedInvite();
if (!invitePattern.test(hashInvite) && invite) {
  // 回填地址栏，保证下一次刷新仍然带着同一个互动码。
  window.history.replaceState(null, '', location.pathname + location.search + '#' + invite);
}
function rememberedInvite() {
  try {
    const value = JSON.parse(localStorage.getItem(identityKey) || '{}');
    return typeof value.invite === 'string' && invitePattern.test(value.invite) ? value.invite : '';
  } catch {
    return '';
  }
}
// 发布平台网关要求每条请求带 sharecode（或 __wb_rsc Cookie）。本脚本的 fetch 使用
// credentials:'omit' 不带 Cookie，因此从页面查询串取出票据并逐条 API 请求透传。
const shareCode = new URLSearchParams(location.search).get('sharecode') || '';
const ticketQuery = shareCode ? 'sharecode=' + encodeURIComponent(shareCode) : '';
const publicEntry = document.documentElement.dataset.participantScope === 'public';
const validInvite = invitePattern.test(invite);
const tokenPattern = /^[A-Za-z0-9_-]{32}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const backgroundColorPattern = /^#[0-9a-f]{6}$/i;
const backgroundMimePattern = /^image\/(png|jpeg|gif|webp)$/i;
const storageKey = 'mylubaobao:participant:' + invite;
const pollInterval = 1500;
const pendingLimit = 16;
const frequentPageSize = 100;
const transcriptPageSize = 50;

const backgroundImage = document.getElementById('meeting-background');
const homeShell = document.getElementById('home-shell');
const roomView = document.getElementById('room-view');
const roomBack = document.getElementById('room-back');
const roomMain = document.getElementById('room-main');
const roomTitle = document.getElementById('room-title');
const raiseBar = document.getElementById('room-raise-bar');
const raiseButton = document.getElementById('raise-hand');
const raiseLabel = document.getElementById('raise-label');
const homeMeetingMeta = document.getElementById('home-meeting-meta');
const homeBannerEl = document.getElementById('home-banner');
const homeLiveEntry = document.getElementById('home-live-entry');
const homeLiveTime = document.getElementById('home-live-time');
const homeLiveSummary = document.getElementById('home-live-summary');
const homeLiveUnread = document.getElementById('home-live-unread');
const homeBotPreview = document.getElementById('home-bot-preview');
const homeBotList = document.getElementById('home-bot-list');
const mineClasswork = document.getElementById('mine-classwork');
const mineQuestionnaire = document.getElementById('mine-questionnaire');
const questionnaireEntryEl = document.getElementById('questionnaire-open');
const questionnaireOpenHint = document.getElementById('questionnaire-open-hint');
const questionnaireOpenBadge = document.getElementById('questionnaire-open-badge');
const mineLearner = document.getElementById('mine-learner');
const mineMinutes = document.getElementById('mine-minutes');
const mineEmpty = document.getElementById('mine-empty');
const mineFootnote = document.getElementById('mine-footnote');
const mineMessages = document.getElementById('mine-messages');
const mineMessagesList = document.getElementById('mine-messages-list');
const mineMessagesEmpty = document.getElementById('mine-messages-empty');
const connectionStatus = document.getElementById('connection-status');
const storageStatus = document.getElementById('storage-status');
const questionPanel = document.getElementById('questions');
const empty = document.getElementById('questions-empty');
const list = document.getElementById('question-list');
const liveBadge = document.getElementById('live-badge');
const profileAvatar = document.getElementById('profile-avatar');
const profileHeroName = document.getElementById('profile-hero-name');
const profileHeroNote = document.getElementById('profile-hero-note');
const profileHeroAvatar = document.getElementById('profile-hero-avatar');
const questionCount = document.getElementById('question-count');
const frequentMainWrap = document.getElementById('frequent-main-wrap');
const frequentMainList = document.getElementById('frequent-main-list');
const hotReflectionsWrap = document.getElementById('hot-reflections-wrap');
const hotReflectionsList = document.getElementById('hot-reflections-list');
const hotReflectionsEmpty = document.getElementById('hot-reflections-empty');
const minutesState = document.getElementById('minutes-state');
const minutesReplay = document.getElementById('minutes-replay');
const toastEl = document.getElementById('toast');
const minutesStatus = document.getElementById('minutes-status');
const minutesContent = document.getElementById('minutes-content');
const minutesViewport = document.getElementById('minutes-viewport');
const minutesText = document.getElementById('minutes-text');
const minutesSummary = document.getElementById('minutes-summary');
const minutesUpdated = document.getElementById('minutes-updated');
const minutesSectionLabels = { agenda: '议题', discussion: '讨论要点', decision: '决议', action: '行动项', open: '待确认' };
const transcriptTitle = document.getElementById('transcript-title');
const transcriptStatus = document.getElementById('transcript-status');
const transcriptGap = document.getElementById('transcript-gap');
const transcriptSegments = document.getElementById('transcript-segments');
const transcriptPages = document.getElementById('transcript-pages');
const transcriptPrevious = document.getElementById('transcript-prev');
const transcriptNext = document.getElementById('transcript-next');
const transcriptPageNumber = document.getElementById('transcript-page-number');
const frequentTitle = document.getElementById('frequent-title');
const frequentStatus = document.getElementById('frequent-status');
const frequentGroups = document.getElementById('frequent-groups');
const frequentPages = document.getElementById('frequent-pages');
const frequentPrevious = document.getElementById('frequent-prev');
const frequentNext = document.getElementById('frequent-next');
const frequentPageNumber = document.getElementById('frequent-page-number');
const studentProfileFields = document.getElementById('student-profile-fields');
const studentProfileStatus = document.getElementById('student-profile-status');
const studentProfileName = document.getElementById('student-profile-name');
const studentProfileClass = document.getElementById('student-profile-class');
// 我的档案平铺的三类真实记录容器。
const archiveLearnerStatus = document.getElementById('archive-learner-status');
const archiveLearnerBody = document.getElementById('archive-learner-body');
const archiveLearnerValues = document.getElementById('archive-learner-values');
const archiveLearnerUpdated = document.getElementById('archive-learner-updated');
const archiveClassworkStatus = document.getElementById('archive-classwork-status');
const archiveClassworkList = document.getElementById('archive-classwork-list');
const archiveMinutesStatus = document.getElementById('archive-minutes-status');
const archiveMinutesSummary = document.getElementById('archive-minutes-summary');
const identityTrigger = document.getElementById('identity-open');
const identityLabel = document.getElementById('identity-label');
const identityDialog = document.getElementById('identity-sidebar');
const identityName = document.getElementById('identity-name');
const identityClose = document.getElementById('identity-close');
const gateMeetingTitle = document.getElementById('gate-meeting-title');
const gateResult = document.getElementById('gate-result');
const gateClear = document.getElementById('gate-clear');
const gateFormScreen = document.getElementById('gate-form-screen');
const gateDoneScreen = document.getElementById('gate-done-screen');
const gateDoneName = document.getElementById('gate-done-name');
const gateDoneClass = document.getElementById('gate-done-class');
const gateFoot = document.getElementById('gate-foot');
const gateSpeaker = document.getElementById('gate-speaker');
const gateLive = document.getElementById('gate-live');
const gateLiveText = document.getElementById('gate-live-text');
const appMain = document.getElementById('content');
const liveFeedEl = document.getElementById('live-feed');
const liveEmptyEl = document.getElementById('live-empty');
const liveUnseenBtn = document.getElementById('live-unseen');
const liveBannerEl = document.getElementById('live-banner');
const hotPanel = document.getElementById('hot-panel');
const hotEmpty = document.getElementById('hot-empty');
const livePanel = document.getElementById('live-panel');
const feedLatestBtn = document.getElementById('feed-latest-btn');
const feedHotBtn = document.getElementById('feed-hot-btn');
const welcomeCardEl = document.getElementById('welcome-card');
const welcomeCloseBtn = document.getElementById('welcome-close');
const minutesTabsEl = document.getElementById('minutes-tabs');
const minutesTabBtn = document.getElementById('minutes-tab-btn');
const transcriptTabBtn = document.getElementById('transcript-tab-btn');
const minutesViewEl = document.getElementById('minutes-view');
const transcriptViewEl = document.getElementById('transcript-view');
const classworkEntryEl = document.getElementById('classwork-open');
const learnerEntryEl = document.getElementById('learner-open');
const adminEntryEl = document.getElementById('admin-open');
const classEmptyEl = document.getElementById('class-empty');
const tabButtons = [...document.querySelectorAll('.tab-btn')];
// 电脑端（≥1024px）外壳：左栏身份卡与右栏速览（.desk-only，手机端隐藏、不参与布局）。
const deskMe = document.getElementById('desk-me');
const deskMeAvatar = document.getElementById('desk-me-avatar');
const deskMeName = document.getElementById('desk-me-name');
const deskMeNote = document.getElementById('desk-me-note');
const deskOverview = document.getElementById('desk-overview');
const deskOvLive = document.getElementById('desk-ov-live');
const deskOvLiveTime = document.getElementById('desk-ov-live-time');
const deskOvLiveBadge = document.getElementById('desk-ov-live-badge');
const deskOvClasswork = document.getElementById('desk-ov-classwork');
const deskOvClassworkBadge = document.getElementById('desk-ov-classwork-badge');
const deskOvQuestionnaire = document.getElementById('desk-ov-questionnaire');
const deskOvQuestionnaireBadge = document.getElementById('desk-ov-questionnaire-badge');
const deskOvMinutesItem = document.getElementById('desk-ov-minutes-item');
const deskOvMine = document.getElementById('desk-ov-mine');
const deskClassworkBadge = document.getElementById('classwork-open-badge');
const tabPanels = {
  live: document.getElementById('tab-live'),
  minutes: document.getElementById('tab-minutes'),
  class: document.getElementById('tab-class'),
  mine: document.getElementById('tab-mine'),
};
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const minutesTimeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });
const connectionMessages = {
  joining: '正在加入会议…',
  offline: '连接中断，正在重试。草稿会保留。',
  restricted: publicEntry ? '当前地址无法访问本场入口。请使用主持人提供的链接。' : '当前网络无法访问本场入口。请切回主持人所在的局域网。',
  full: publicEntry ? '本次公网入口已达到临时加入上限。请联系主持人。' : '本次局域网入口已达到临时加入上限。请联系主持人。',
  // 入口临时关闭、服务重启、网络切换都会落到这里：保持页面与草稿，自动重连，不要求重新扫码。
  waiting: '互动入口暂时不可用，正在自动重连（无需重新扫码）。',
};
let storageAvailable = true;
let toastTimer;

// 轻量操作反馈：发送、点赞、身份保存等真实动作的结果提示。
function toast(message) {
  if (!toastEl || typeof message !== 'string' || !message.trim()) return;
  toastEl.textContent = message;
  toastEl.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('on'), 1900);
}

// 首字母头像：中文取首字，英文取首字母。
function avatarInitial(name) {
  const value = typeof name === 'string' ? name.trim() : '';
  return value ? Array.from(value)[0].toUpperCase() : '参';
}

// 发言人真实头像：与讲台 / 控台共用同一套 FNV-1a 哈希，同名稳定落到同一张学生头像。
const speakerBotNames = new Set(['鲁宝宝', '鲁班宝宝']);
function speakerAvatarIndex(name) {
  const clean = String(name ?? '').trim();
  if (!clean) return 1;
  let hash = 2166136261;
  for (const char of clean) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return (hash % 8) + 1;
}
const avatarAssetPattern = /^(bot|student-[1-8])$/;
/** 头像资源：已知 authorAvatar / 学生 avatar 优先，其次鲁宝宝，最后按姓名稳定哈希。 */
function avatarAssetFor(name, { bot = false, asset } = {}) {
  if (typeof asset === 'string' && avatarAssetPattern.test(asset)) return asset;
  const clean = String(name ?? '').trim();
  if (bot || speakerBotNames.has(clean)) return 'bot';
  return 'student-' + speakerAvatarIndex(clean);
}
function avatarImg(asset, fallbackName) {
  const img = document.createElement('img');
  img.className = 'avatar-img';
  img.src = '/avatars/' + asset + '-128.webp';
  img.srcset = '/avatars/' + asset + '-128.webp 1x, /avatars/' + asset + '-256.webp 2x';
  img.width = 128;
  img.height = 128;
  img.alt = '';
  img.setAttribute('aria-hidden', 'true');
  img.draggable = false;
  img.decoding = 'async';
  // 图片加载失败（离线 / 资源缺失）才退回文字首字，正常展示一律用图片头像。
  img.addEventListener('error', () => {
    const host = img.parentElement;
    if (!host) return;
    host.classList.add('is-fallback');
    host.textContent = avatarInitial(fallbackName);
  }, { once: true });
  return img;
}
function speakerAvatarElement(name, { bot = false, asset, className = 'feed-avatar', tag = 'span' } = {}) {
  const host = document.createElement(tag);
  host.className = 'avatar speaker-avatar' + (className ? ' ' + className : '');
  host.setAttribute('aria-hidden', 'true');
  host.append(avatarImg(avatarAssetFor(name, { bot, asset }), name));
  return host;
}
/** 把已有容器（如档案头像占位）刷新为图片头像。 */
function paintAvatar(host, { name, asset, bot = false } = {}) {
  if (!host) return;
  host.classList.add('avatar');
  host.replaceChildren(avatarImg(avatarAssetFor(name, { bot, asset }), name));
}

// 会议进行中且已连接时才显示直播标记。
function setLiveBadge() {
  if (!liveBadge) return;
  const live = connection === 'live' && meeting?.phase === 'running';
  liveBadge.hidden = !live;
}

function storageUnavailable() {
  storageAvailable = false;
  storageStatus.hidden = false;
}

function readStored(key) {
  try {
    return localStorage.getItem(key) ?? sessionStorage.getItem(key);
  } catch {
    storageUnavailable();
    return null;
  }
}

function writeStored(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    try {
      sessionStorage.setItem(key, value);
    } catch {
      storageUnavailable();
    }
  }
}

function savedSession() {
  if (!validInvite) return {};
  const stored = readStored(storageKey);
  try {
    return JSON.parse(stored) ?? {};
  } catch {
    return {};
  }
}

function restorePending(value, limit) {
  // Previous versions saved one { id, text } record.
  const entries = Array.isArray(value) ? value : [[value?.text, value?.id]];
  const restored = new Map();
  for (const entry of entries) {
    if (!Array.isArray(entry)) continue;
    const [text, id] = entry;
    if (typeof text === 'string' && text.length <= limit * 2 && typeof id === 'string' && uuidPattern.test(id)) {
      restored.set(text, id);
    }
    if (restored.size === pendingLimit) break;
  }
  return restored;
}

function createComposer(id, { label, path, limit, draft, pending, onSent }) {
  const form = document.getElementById(id + '-form');
  return {
    label, path, limit, onSent, form,
    input: document.getElementById(id),
    length: document.getElementById(id + '-length'),
    submit: document.getElementById('send-' + id),
    status: form.querySelector('[role="status"]'),
    draft: typeof draft === 'string' ? draft : '',
    pending: restorePending(pending, limit),
  };
}

const saved = savedSession();
const questionComposer = createComposer('question', {
  label: '提问', path: 'questions', limit: 500, draft: saved.draft, pending: saved.pending,
  onSent: question => updateQuestions([...questions.filter(item => item.id !== question.id), question]),
});
const composers = [questionComposer];
const savedIdentity = (() => {
  try { return JSON.parse(readStored(identityKey) || '{}'); } catch { return {}; }
})();
// 优先用本互动码下的 token；没有再退回固定身份键（入口换码后仍能恢复同一身份）。
let token = typeof saved.token === 'string' && tokenPattern.test(saved.token) ? saved.token
  : typeof savedIdentity.token === 'string' && tokenPattern.test(savedIdentity.token) ? savedIdentity.token
    : null;
let meeting = null;
let questions = [];
// 「我的」页我的发言收纳：本场自己发出的提问与随堂心得（state.myMessages）。
let myMessages = [];
let profile = null;
let connection = 'joining';
let closedMessage = '';
let checking = false;
let pageActive = true;
let sending = null;
let submission = 0;
let timer;
let backgroundId = null;
let backgroundLoad = null;
let backgroundUrl = null;
let backgroundRetryAt = 0;
let minutesRequest = null;
let minutesRevision;
let summaryStream = null;
let transcriptRequest = null;
let transcriptPage = 0;
const transcriptCursors = [0];
let frequentRequest = null;
let frequentOffset = 0;
let studentProfileRequest = null;
// 档案里三类记录的独立读取控制器，关闭面板时一并中止、重读时先中止旧的，避免请求回填错乱。
let archiveLearnerRequest = null;
let archiveClassworkRequest = null;
let archiveMinutesRequest = null;
let archiveMinutesRevision;
let studentRequest = null;
let studentOptions = [];
let boundStudent = null;
let studentPrompted = false;
// 身份门：扫码后必须确认身份才能进入互动。服务端 profile / 绑定学生是唯一可信来源，
// 因此二次扫码（同一 localStorage token → 同一 participant）可凭服务端身份免填。
let identityConfirmed = false;
let gateRequired = false;
let gateLoading = true;
let gateAutoRelease = 0;

// ---- 学伴 / 现场流 / App 壳状态 ----
const tabs = ['live', 'minutes', 'class', 'mine'];
let activeTab = 'live';
// 现场房间（全屏二级页）开关与首页未读数：房间独立于 Tab 壳，返回键用 history 状态承接。
let roomOpen = false;
// 电脑布局（≥1024px）：左栏常驻讲台课件镜像，右栏「现场」直接承载现场房间（不隐藏首页壳与 Tab 栏）。
const desktopQuery = matchMedia('(min-width: 1024px)');
let desktop = desktopQuery.matches;
document.body.dataset.layout = desktop ? 'desktop' : 'mobile';
let homeUnread = 0;
let feedFilter = 'latest';
let liveData = null;
let liveSignature = '';
let raisePending = false;
let liveIds = [];
let liveUnseenCount = 0;
let liveRendered = false;
let pendingLive = [];
let botState = { enabled: false, name: '鲁宝宝', replyEnabled: false, welcome: null };
let welcomeTimer = 0;
let botPendingTimer = 0;
let mineLoaded = false;
let mineVersion = 0;
let minutesEnabled = false;
let transcriptEnabled = false;
let transcriptActive = false;
let transcriptVersion = 0;
let transcriptStyle = '';

function clearBackground() {
  backgroundLoad?.abort();
  backgroundLoad = null;
  backgroundImage.hidden = true;
  backgroundImage.removeAttribute('src');
  if (backgroundUrl) URL.revokeObjectURL(backgroundUrl);
  backgroundUrl = null;
}

async function loadBackground(id) {
  const controller = new AbortController();
  backgroundLoad = controller;
  try {
    const blob = await request('background/' + id, undefined, { controller, image: true });
    if (backgroundLoad !== controller) return;
    backgroundUrl = URL.createObjectURL(blob);
    backgroundImage.src = backgroundUrl;
    await backgroundImage.decode();
    if (backgroundLoad === controller) backgroundImage.hidden = false;
  } catch {
    if (backgroundLoad !== controller) return;
    clearBackground();
    backgroundRetryAt = performance.now() + 5000;
  } finally {
    if (backgroundLoad === controller) backgroundLoad = null;
  }
}

function applyAppearance(appearance) {
  const { backgroundColor, backgroundId: id, inputStyle } = appearance ?? {};
  document.body.style.setProperty('--participant-background-color',
    typeof backgroundColor === 'string' && backgroundColorPattern.test(backgroundColor) ? backgroundColor : '');
  document.body.dataset.inputStyle = ['pill', 'underline'].includes(inputStyle) ? inputStyle : 'rounded';

  const nextId = typeof id === 'string' && uuidPattern.test(id) ? id : null;
  if (nextId !== backgroundId) {
    clearBackground();
    backgroundId = nextId;
    backgroundRetryAt = 0;
  }
  if (backgroundId && !backgroundUrl && !backgroundLoad && performance.now() >= backgroundRetryAt) {
    void loadBackground(backgroundId);
  }
}

function setSidebarStatus(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

// 全屏面板统一关闭：先播放退出动效再真正 close，遵循 reduced-motion。
// 非全屏抽屉（兼容旧节点）或不支持动画时立即关闭，避免卡住。
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
function closeFullPanel(dialog, restoreFocus) {
  if (!dialog || !dialog.open) return;
  const finish = () => {
    dialog.classList.remove('closing');
    dialog.close();
    if (restoreFocus) restoreFocus();
  };
  if (!dialog.classList.contains('full-panel') || reduceMotion()) { finish(); return; }
  if (dialog.classList.contains('closing')) return;
  dialog.classList.add('closing');
  let done = false;
  const once = () => { if (done) return; done = true; dialog.removeEventListener('animationend', once); finish(); };
  dialog.addEventListener('animationend', once);
  setTimeout(once, 200); // 动画未触发时的兜底（与 180ms 收起动效匹配）
}

// resident（常驻入口）：dock 里的「我的档案 / 学习生」是固定按钮，显隐由连接状态
// 明确控制，不随服务端 sidebarStyle 变化。轮询传入 null 时不得关闭用户已打开的抽屉，
// 否则会出现「点开立刻被轮询关掉」的闪动。仅真正退出（closeEntry/页面隐藏/换码）才 revoke。
function setupSidebar(id, onOpen, clear, resident = false) {
  const trigger = document.getElementById(id + '-open');
  const dialog = document.getElementById(id + '-sidebar');
  // 页面已移除该侧栏入口时返回兼容的哑对象，避免初始化中断。
  if (!trigger || !dialog || !document.getElementById(id + '-close')) {
    return { trigger: { hidden: true, focus() {} }, dialog: { open: false }, apply() {},
      revoke() {}, version: 0 };
  }
  let version = 0;

  function close(restoreFocus = true) {
    clear();
    if (!dialog.open) return;
    closeFullPanel(dialog, () => {
      if (restoreFocus) (trigger.hidden ? connectionStatus : trigger).focus({ preventScroll: true });
    });
  }

  function apply(style, restoreFocus = true) {
    if (resident) {
      // 只同步样式标记；显隐交给 setResidentVisible，关闭交给 revoke。
      if (typeof style === 'string' && style) trigger.dataset.sidebarStyle = dialog.dataset.sidebarStyle = style;
      return;
    }
    const enabled = ['icons', 'text', 'cards'].includes(style);
    const triggerFocused = document.activeElement === trigger;
    trigger.hidden = !enabled;
    trigger.dataset.sidebarStyle = dialog.dataset.sidebarStyle = enabled ? style : '';
    if (!enabled) {
      close(restoreFocus);
      if (restoreFocus && triggerFocused) connectionStatus.focus({ preventScroll: true });
    }
  }

  trigger.addEventListener('click', () => {
    if (trigger.hidden || dialog.open) return;
    dialog.showModal();
    onOpen();
  });
  document.getElementById(id + '-close').addEventListener('click', () => close());
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
  });

  return {
    trigger, dialog, apply,
    revoke(restoreFocus = true) {
      version += 1;
      if (resident) {
        close(restoreFocus);
        trigger.hidden = true;
        return;
      }
      apply(null, restoreFocus);
    },
    get version() { return version; },
  };
}

function stopSummaryStream() {
  if (summaryStream) {
    summaryStream.cancelled = true;
    if (summaryStream.timer) cancelAnimationFrame(summaryStream.timer);
    summaryStream = null;
  }
}

// ---- 纪要纯文本流式打字：增量累积 + 逐字揭示 + 光标 + 可重播 ----
// 已吐出的段落完整保留，新内容只追加到末尾；滚动视口自动跟随最新，不做整体覆盖重播。
let textStream = null;
let lastMinutesText = '';
let renderedBlocks = []; // 已落地的块文本，用于增量 diff

function stopTextStream() {
  if (textStream) {
    textStream.cancelled = true;
    if (textStream.timer) clearTimeout(textStream.timer);
    textStream = null;
  }
}

function scrollMinutesToLatest() {
  if (minutesViewport) minutesViewport.scrollTop = minutesViewport.scrollHeight;
}

function setMinutesState(label, done) {
  if (!minutesState) return;
  minutesState.classList.toggle('done', !!done);
  const text = minutesState.querySelector('span:last-child');
  if (text) text.textContent = label;
}

function splitMinutesBlocks(text) {
  // 纪要原文按 Markdown 列表存（每行以「- 」开头），手机端已用圆点/导语排版，去掉重复的行首符号。
  return String(text).split(/\n+/).map(line => line.trim().replace(/^[-*•·]\s+/, '')).filter(Boolean);
}

// 结构化渲染：首段作为导语，其余以要点形式；只有一段时按导语呈现。
// 增量策略：与已渲染块求最长公共前缀，公共部分 DOM 原样保留，只对新增块逐字打字。
function streamMinutesText(text, { instant = false, reset = false } = {}) {
  stopTextStream();
  lastMinutesText = typeof text === 'string' ? text : '';
  const blocks = splitMinutesBlocks(lastMinutesText);
  if (reset) {
    minutesText.replaceChildren();
    renderedBlocks = [];
  }
  minutesText.hidden = false;
  if (!blocks.length) {
    if (!minutesText.childElementCount) return;
    setMinutesState('已更新 · 刚刚', true);
    return;
  }

  const reduceMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  // 求公共前缀：这些块已完整落地，不再重播。
  let common = 0;
  const keep = Math.min(renderedBlocks.length, blocks.length);
  while (common < keep && renderedBlocks[common] === blocks[common]) common++;
  // 移除超出新内容的尾部块（纪要被重写时）。
  while (minutesText.childElementCount > common) minutesText.lastElementChild.remove();
  renderedBlocks = renderedBlocks.slice(0, common);

  const build = (className, withDot) => {
    const el = document.createElement('div');
    el.className = className;
    if (withDot) el.dataset.point = '1';
    minutesText.append(el);
    return el;
  };
  const classFor = (index) => 'm-block ' + (index === 0 && blocks.length > 1 ? 'lead' : 'point');

  if (instant || reduceMotion || common === blocks.length) {
    for (let i = common; i < blocks.length; i++) {
      const el = build(classFor(i), i > 0 || blocks.length === 1);
      el.textContent = blocks[i];
      renderedBlocks.push(blocks[i]);
    }
    setMinutesState('已更新 · 刚刚', true);
    scrollMinutesToLatest();
    return;
  }

  // 若首块内容变化导致后续块语义改变，common=0 时整体重建。
  if (common === 0 && minutesText.childElementCount) {
    minutesText.replaceChildren();
    renderedBlocks = [];
  }
  setMinutesState('正在随字幕生成…', false);
  scrollMinutesToLatest();
  const stream = { cancelled: false, timer: 0 };
  textStream = stream;
  let bi = common;
  function nextBlock() {
    if (stream.cancelled || textStream !== stream) return;
    if (bi >= blocks.length) {
      textStream = null;
      renderedBlocks = blocks.slice();
      setMinutesState('已更新 · 刚刚', true);
      scrollMinutesToLatest();
      return;
    }
    const line = blocks[bi++];
    const el = build(classFor(bi - 1), bi - 1 > 0 || blocks.length === 1);
    const caret = document.createElement('span');
    caret.className = 'caret';
    el.append(caret);
    let ci = 0;
    const chars = Array.from(line);
    function typeChar() {
      if (stream.cancelled || textStream !== stream) return;
      if (ci < chars.length) {
        caret.insertAdjacentText('beforebegin', chars[ci++]);
        const ch = chars[ci - 1];
        const delay = /[，。、；：！？,.!?]/.test(ch) ? 95 : 16;
        stream.timer = setTimeout(typeChar, delay);
        scrollMinutesToLatest();
      } else {
        caret.remove();
        renderedBlocks.push(line);
        stream.timer = setTimeout(nextBlock, 90);
      }
    }
    stream.timer = setTimeout(typeChar, 140);
  }
  nextBlock();
}

/**
 * 成文总结逐字入场：段落按序出现，字符用 rAF 分批揭示，容器随内容增长向上滚动。
 * 每条段落独立成段，稳定引用 DOM；重复渲染（revision 变化）会取消上一段动画。
 */
let lastSummaryData = null;
let lastPhasesData = null;

function minutesClock(milliseconds) {
  const total = Math.max(0, Math.floor(Number(milliseconds) / 1000));
  const hours = Math.floor(total / 3600);
  const pad = value => String(value).padStart(2, '0');
  const clock = pad(Math.floor(total / 60) % 60) + ':' + pad(total % 60);
  return hours ? pad(hours) + ':' + clock : clock;
}
function minutesPhaseRangeText(phase) {
  return minutesClock(phase.startMs) + '–' + minutesClock(phase.endMs);
}
function hasClassSummary(summary) {
  if (!summary || typeof summary !== 'object') return false;
  return ['keyPoints', 'phases', 'quotes', 'actions', 'openQuestions']
    .some(key => Array.isArray(summary[key]) && summary[key].length > 0);
}
function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}
function appendTextElement(parent, tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = text;
  parent.append(element);
  return element;
}
function phaseQuoteKey(text) { return textOf(text).replace(/\s+/g, '').replace(/[，。！？、；：,.!?;:"“”'‘’]/g, ''); }

function buildPhasesFragment(phases, withLabel = true, summaryQuotes = []) {
  const valid = (Array.isArray(phases) ? phases : []).filter(phase =>
    phase && typeof phase === 'object' && textOf(phase.title) && textOf(phase.conclusion) &&
    Number.isFinite(phase.startMs) && Number.isFinite(phase.endMs));
  const wrap = document.createElement('div');
  wrap.className = 'minutes-phases';
  if (!valid.length) return wrap;
  if (withLabel) appendTextElement(wrap, 'p', 'minutes-class-label', '本堂脉络');
  const list = document.createElement('ol');
  list.className = 'minutes-phase-list';
  for (const phase of valid) {
    const item = document.createElement('li');
    item.className = 'minutes-phase-item';
    const top = document.createElement('div');
    top.className = 'minutes-phase-top';
    appendTextElement(top, 'span', 'minutes-phase-no', String(phase.sequence ?? '').padStart(2, '0'));
    appendTextElement(top, 'strong', 'minutes-phase-title', textOf(phase.title));
    const range = appendTextElement(top, 'time', 'minutes-phase-range', minutesPhaseRangeText(phase));
    range.dateTime = 'PT' + Math.floor(phase.startMs / 1000) + 'S';
    item.append(top);
    appendTextElement(item, 'p', 'minutes-phase-conclusion', textOf(phase.conclusion));
    const points = (Array.isArray(phase.points) ? phase.points : [])
      .filter(point => point && textOf(point.text));
    if (points.length) {
      const pointList = document.createElement('ul');
      pointList.className = 'minutes-phase-points';
      for (const point of points) {
        const row = document.createElement('li');
        appendTextElement(row, 'span', 'minutes-phase-at', textOf(point.at) || '--:--');
        appendTextElement(row, 'span', 'minutes-phase-text', textOf(point.text));
        pointList.append(row);
      }
      item.append(pointList);
    }
    const quoteKey = phaseQuoteKey(phase.quote);
    const quoteRepeated = !!quoteKey && (Array.isArray(summaryQuotes) ? summaryQuotes : [])
      .some(entry => entry && phaseQuoteKey(entry.text) === quoteKey);
    if (textOf(phase.quote) && !quoteRepeated) {
      const quote = document.createElement('blockquote');
      quote.className = 'minutes-phase-quote';
      appendTextElement(quote, 'span', '', textOf(phase.quote));
      if (textOf(phase.quoteAt)) appendTextElement(quote, 'cite', '', textOf(phase.quoteAt));
      item.append(quote);
    }
    list.append(item);
  }
  wrap.append(list);
  return wrap;
}
function buildClassSummaryFragment(summary) {
  const wrap = document.createDocumentFragment();
  const title = textOf(summary.title);
  const deck = textOf(summary.standfirst) || textOf(summary.overview);
  if (title || deck) {
    const head = document.createElement('div');
    head.className = 'minutes-class-head';
    appendTextElement(head, 'p', 'minutes-eyebrow', '课堂纪要');
    if (title) appendTextElement(head, 'h4', 'minutes-class-title', title);
    if (deck) appendTextElement(head, 'p', 'minutes-class-deck', deck);
    wrap.append(head);
  }
  const keyPoints = (Array.isArray(summary.keyPoints) ? summary.keyPoints : []).map(textOf).filter(Boolean).slice(0, 3);
  if (keyPoints.length) {
    const section = document.createElement('section');
    section.className = 'minutes-class-section';
    appendTextElement(section, 'h4', 'minutes-class-label', '核心摘要');
    const list = document.createElement('ol');
    list.className = 'minutes-key-list';
    keyPoints.forEach((point, index) => {
      const item = document.createElement('li');
      appendTextElement(item, 'span', 'minutes-key-no', String(index + 1));
      appendTextElement(item, 'p', '', point);
      list.append(item);
    });
    section.append(list);
    wrap.append(section);
  }
  const phases = Array.isArray(summary.phases) ? summary.phases : [];
  if (phases.length) {
    const section = document.createElement('section');
    section.className = 'minutes-class-section';
    appendTextElement(section, 'h4', 'minutes-class-label', '阶段回顾');
    section.append(buildPhasesFragment(phases, false, summary.quotes));
    wrap.append(section);
  }
  const quotes = (Array.isArray(summary.quotes) ? summary.quotes : [])
    .filter(quote => quote && textOf(quote.text)).slice(0, 3);
  if (quotes.length) {
    const section = document.createElement('section');
    section.className = 'minutes-class-section';
    appendTextElement(section, 'h4', 'minutes-class-label', '课堂原话');
    const list = document.createElement('ul');
    list.className = 'minutes-quote-list';
    for (const quote of quotes) {
      const item = document.createElement('li');
      appendTextElement(item, 'span', '', textOf(quote.text));
      if (textOf(quote.at)) appendTextElement(item, 'cite', '', textOf(quote.at));
      list.append(item);
    }
    section.append(list);
    wrap.append(section);
  }
  for (const [key, label] of [['actions', '课后行动'], ['openQuestions', '待确认']]) {
    const entries = (Array.isArray(summary[key]) ? summary[key] : []).map(textOf).filter(Boolean);
    if (!entries.length) continue;
    const section = document.createElement('section');
    section.className = 'minutes-class-section';
    appendTextElement(section, 'h4', 'minutes-class-label', label);
    const list = document.createElement('ul');
    list.className = 'minutes-plain-list';
    for (const entry of entries) appendTextElement(list, 'li', '', entry);
    section.append(list);
    wrap.append(section);
  }
  appendTextElement(wrap, 'p', 'minutes-source', '依据本场定稿字幕整理，时间从开课起算');
  return wrap;
}

function renderMinutesSummary(summary) {
  if (!minutesSummary) return false;
  stopSummaryStream();
  lastSummaryData = summary;
  minutesSummary.replaceChildren();
  if (hasClassSummary(summary)) {
    minutesSummary.append(buildClassSummaryFragment(summary));
    minutesSummary.hidden = false;
    minutesText.hidden = true;
    scrollMinutesToLatest();
    return true;
  }
  const paragraphs = [];
  if (typeof summary.overview === 'string' && summary.overview.trim()) {
    const overview = document.createElement('p');
    overview.className = 'minutes-summary-overview';
    paragraphs.push({ parent: minutesSummary, element: overview, text: summary.overview });
  }
  for (const section of Array.isArray(summary.sections) ? summary.sections : []) {
    const valid = (Array.isArray(section.paragraphs) ? section.paragraphs : [])
      .filter(paragraph => typeof paragraph === 'string' && paragraph.trim());
    if (!valid.length) continue;
    const block = document.createElement('section');
    block.className = 'minutes-summary-section';
    const heading = document.createElement('h4');
    heading.textContent = minutesSectionLabels[section.id] ?? '要点';
    block.append(heading);
    minutesSummary.append(block);
    for (const paragraph of valid) {
      const item = document.createElement('p');
      paragraphs.push({ parent: block, element: item, text: paragraph });
    }
  }
  if (!paragraphs.length) return false;
  minutesSummary.hidden = false;
  minutesText.hidden = true;

  const reduceMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduceMotion) {
    for (const entry of paragraphs) {
      entry.parent.append(entry.element);
      entry.element.textContent = entry.text;
    }
    scrollMinutesToLatest();
    return true;
  }

  const stream = { cancelled: false, timer: 0 };
  summaryStream = stream;
  let paragraphIndex = -1;
  let cursor = 0;
  let lastFrame = 0;
  const charsPerSecond = 90;
  function tick(timestamp) {
    if (stream.cancelled || summaryStream !== stream) return;
    let entry = paragraphs[paragraphIndex];
    if (!entry || cursor >= Array.from(entry.text).length) {
      paragraphIndex += 1;
      entry = paragraphs[paragraphIndex];
      if (!entry) { summaryStream = null; return; }
      entry.parent.append(entry.element);
      cursor = 0;
      lastFrame = timestamp;
    }
    const chars = Array.from(entry.text);
    if (!lastFrame) lastFrame = timestamp;
    const step = Math.max(1, Math.floor((timestamp - lastFrame) / 1000 * charsPerSecond));
    cursor = Math.min(cursor + step, chars.length);
    entry.element.textContent = chars.slice(0, cursor).join('');
    lastFrame = timestamp;
    scrollMinutesToLatest();
    stream.timer = requestAnimationFrame(tick);
  }
  stream.timer = requestAnimationFrame(tick);
  return true;
}

function clearMinutesSidebar() {
  stopSummaryStream();
  stopTextStream();
  lastSummaryData = null;
  lastPhasesData = null;
  lastMinutesText = '';
  renderedBlocks = [];
  minutesRequest?.abort();
  minutesRequest = null;
  minutesRevision = undefined;
  minutesContent.hidden = true;
  minutesText.replaceChildren();
  minutesUpdated.textContent = '';
  minutesText.hidden = false;
  setMinutesState('', true);
  if (minutesSummary) { minutesSummary.replaceChildren(); minutesSummary.hidden = true; }
  minutesUpdated.removeAttribute('datetime');
  setSidebarStatus(minutesStatus, '');
}

function isMinutesRevision(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function applyMinutesSidebar(access) {
  if (!access || document.hidden || !navigator.onLine || (access.revision !== null && !isMinutesRevision(access.revision))) {
    clearMinutesSidebar();
    return;
  }
  // 纪要与成文总结首屏常驻、免共享开关；style 仅用于兼容旧数据结构，不再控制抽屉入口。
  if (access.revision !== minutesRevision) void loadMinutes();
}

async function loadMinutes() {
  // 纪要在首屏常驻，随 state 轮询自动刷新，不再依赖抽屉打开。
  if (minutesRequest) return;
  const controller = new AbortController();
  minutesRequest = controller;
  if (minutesRevision === undefined) setSidebarStatus(minutesStatus, '正在读取课堂纪要…');
  try {
    const { version } = await request('minutes', undefined, { controller });
    if (minutesRequest !== controller) return;
    if (version === null) {
      clearMinutesSidebar();
      minutesRevision = null;
      setSidebarStatus(minutesStatus, '暂无课堂纪要。');
      return;
    }
    const date = new Date(version?.updatedAt);
    if (typeof version?.text !== 'string' || !isMinutesRevision(version.revision) || !Number.isFinite(date.getTime())) {
      setSidebarStatus(minutesStatus, '无法读取课堂纪要，正在重试。');
      return;
    }
    const isFirstLoad = minutesRevision === undefined;
    minutesRevision = version.revision;
    const summaryChanged = JSON.stringify(version.summary ?? null) !== JSON.stringify(lastSummaryData);
    const hasSummary = version.summary && (summaryChanged || !minutesSummary?.hidden
      ? renderMinutesSummary(version.summary) : true);
    const phases = Array.isArray(version.phases) ? version.phases : [];
    const phasesKey = phases.length ? JSON.stringify(phases) : '';
    if (hasSummary) {
      stopTextStream();
      lastPhasesData = null;
      // 已拿到成文总结即视为更新完成，不再停留在初始的「正在随字幕生成…」转圈。
      setMinutesState('已更新 · 刚刚', true);
    } else if (phasesKey) {
      stopTextStream();
      const changed = phasesKey !== lastPhasesData;
      if (changed) {
        lastPhasesData = phasesKey;
        if (minutesSummary) {
          minutesSummary.replaceChildren(buildPhasesFragment(phases));
          minutesSummary.hidden = false;
        }
        minutesText.hidden = true;
        scrollMinutesToLatest();
      }
      // 阶段纪要与大屏同源，拿到即在屏上呈现，状态改为已更新并停掉初始转圈。
      setMinutesState('已更新 · 刚刚', true);
    } else {
      stopTextStream();
      lastPhasesData = null;
      if (minutesSummary) { minutesSummary.replaceChildren(); minutesSummary.hidden = true; }
      // 仅首次加载全量重建；后续轮询用增量 diff，已吐出内容完整保留、不从头重播。
      const textChanged = lastMinutesText !== version.text;
      if (!textChanged && !isFirstLoad) {
        scrollMinutesToLatest();
        setMinutesState('已更新 · 刚刚', true);
      } else {
        streamMinutesText(version.text, { instant: isFirstLoad, reset: isFirstLoad });
      }
    }
    minutesUpdated.dateTime = date.toISOString();
    minutesUpdated.textContent = minutesTimeFormat.format(date);
    minutesContent.hidden = false;
    setSidebarStatus(minutesStatus, '');
  } catch (error) {
    if (minutesRequest !== controller) return;
    if (lostIdentity(error)) void recover();
    else if (!(error instanceof RequestError) || [403, 404].includes(error.status)) {
      clearMinutesSidebar();
      void refresh();
    } else setSidebarStatus(minutesStatus, '无法读取课堂纪要，正在重试。');
  } finally {
    if (minutesRequest === controller) minutesRequest = null;
  }
}

function clearTranscriptContent() {
  transcriptSegments.replaceChildren();
  transcriptGap.hidden = true;
  transcriptPages.hidden = true;
  transcriptPageNumber.textContent = '';
}

function clearTranscriptSidebar() {
  transcriptRequest?.abort();
  transcriptRequest = null;
  transcriptPage = 0;
  transcriptCursors.length = 1;
  clearTranscriptContent();
  setSidebarStatus(transcriptStatus, '');
}

function transcriptTime(milliseconds) {
  const seconds = Math.floor(milliseconds / 1_000);
  const minutes = Math.floor(seconds / 60);
  const clock = [Math.floor(minutes / 60), minutes % 60, seconds % 60].map(part => String(part).padStart(2, '0')).join(':');
  const time = document.createElement('time');
  time.dateTime = `PT${milliseconds / 1_000}S`;
  time.textContent = clock + '.' + String(milliseconds % 1_000).padStart(3, '0');
  return time;
}

async function loadTranscriptPage(page) {
  const { dialog, trigger } = transcriptDrawer;
  const after = transcriptCursors[page];
  if (!dialog.open || trigger.hidden || transcriptRequest || after === undefined) return;
  const controller = new AbortController();
  transcriptRequest = controller;
  if (page !== transcriptPage) transcriptTitle.focus({ preventScroll: true });
  clearTranscriptContent();
  setSidebarStatus(transcriptStatus, '正在读取会议实录…');
  dialog.scrollTop = 0;

  try {
    const { segments, nextAfterMs, incomplete } = await request('transcript?after=' + after, undefined, { controller });
    if (transcriptRequest !== controller) return;
    if (!Array.isArray(segments) || segments.length > transcriptPageSize || typeof incomplete !== 'boolean' ||
        segments.some((segment, index) => !Number.isSafeInteger(segment?.startMs) ||
          segment.startMs < (index ? segments[index - 1].endMs : after) || !Number.isSafeInteger(segment.endMs) ||
          segment.endMs <= segment.startMs || typeof segment.text !== 'string') ||
        (nextAfterMs !== null && (segments.length === 0 || nextAfterMs !== segments.at(-1).endMs))) {
      setSidebarStatus(transcriptStatus, '无法读取会议实录，请关闭后重试。');
      return;
    }
    const items = document.createDocumentFragment();
    for (const { startMs, endMs, text } of segments) {
      const item = document.createElement('li');
      const range = document.createElement('p');
      range.className = 'muted transcript-range';
      range.append(transcriptTime(startMs), ' 至 ', transcriptTime(endMs));
      const content = document.createElement('p');
      content.textContent = text;
      item.append(range, content);
      items.append(item);
    }
    transcriptSegments.replaceChildren(items);
    transcriptPage = page;
    transcriptCursors.length = page + 1;
    if (nextAfterMs !== null) transcriptCursors.push(nextAfterMs);
    transcriptPrevious.disabled = page === 0;
    transcriptNext.disabled = nextAfterMs === null;
    transcriptPages.hidden = page === 0 && nextAfterMs === null;
    transcriptPageNumber.textContent = '第 ' + (page + 1) + ' 页';
    transcriptGap.hidden = !incomplete;
    setSidebarStatus(transcriptStatus, segments.length ? '' : '暂无已定稿的会议实录。');
  } catch (error) {
    if (transcriptRequest !== controller) return;
    if (lostIdentity(error)) void recover();
    else if (!(error instanceof RequestError) || [403, 404].includes(error.status)) {
      transcriptDrawer.revoke();
      void refresh();
    } else setSidebarStatus(transcriptStatus, '无法读取会议实录，请关闭后重试。');
  } finally {
    if (transcriptRequest === controller) transcriptRequest = null;
  }
}

function clearFrequentSidebar() {
  frequentRequest?.abort();
  frequentRequest = null;
  frequentOffset = 0;
  frequentGroups.replaceChildren();
  frequentPages.hidden = true;
  frequentPageNumber.textContent = '';
  setSidebarStatus(frequentStatus, '');
}

// ---- 主区「高频提问」：全场聚合、可点赞（真实接口），与侧栏次数互不干扰 ----
let frequentMainRequest = null;
let lastFrequentMainLoad = 0;
const frequentMainInterval = 8000;

async function loadFrequentMain(force = false) {
  if (!frequentMainWrap || !frequentMainList || frequentMainRequest) return;
  if (connection !== 'live' || !meeting) {
    frequentMainWrap.hidden = true; questionPanel.classList.remove('has-feed');
    if (hotEmpty) hotEmpty.hidden = false;
    return;
  }
  const now = Date.now();
  if (!force && now - lastFrequentMainLoad < frequentMainInterval) return;
  lastFrequentMainLoad = now;
  const controller = new AbortController();
  frequentMainRequest = controller;
  try {
    const { groups } = await request('frequent-questions?offset=0', undefined, { controller });
    if (frequentMainRequest !== controller || !Array.isArray(groups)) return;
    const rows = groups
      .filter(group => group && typeof group.text === 'string' && group.text.trim() &&
        Number.isSafeInteger(group.participantCount) && group.participantCount > 0)
      .slice(0, 6);
    if (!rows.length) {
      frequentMainWrap.hidden = true;
      if (hotEmpty) hotEmpty.hidden = false;
      questionPanel.classList.remove('has-feed');
      return;
    }
    const fragment = document.createDocumentFragment();
    rows.forEach((group, index) => {
      const item = document.createElement('li');
      const rank = document.createElement('span');
      rank.className = 'q-rank' + (index < 3 ? ' is-top' : '');
      rank.setAttribute('aria-hidden', 'true');
      rank.textContent = String(index + 1).padStart(2, '0');
      const authorName = (typeof group.authorName === 'string' && group.authorName.trim()) || '同学提问';
      const avatar = speakerAvatarElement(authorName, { className: 'q-av', asset: group.authorAvatar });
      const main = document.createElement('div');
      main.className = 'q-main';
      const meta = document.createElement('div');
      meta.className = 'q-meta';
      const label = document.createElement('b');
      label.className = 'question-author';
      label.textContent = authorName;
      const count = document.createElement('span');
      count.className = 'q-count';
      // 鲁宝宝提问进入高频问题：署名鲁宝宝（机器人头像），没有学生提问的关注人数口径。
      count.textContent = group.bot === true ? '提问' : group.participantCount + ' 人关注';
      meta.append(label, count);
      const text = document.createElement('p');
      text.textContent = group.text;
      main.append(meta, text);
      item.append(rank, avatar, main);
      // 只有服务端给出可点赞的问题编号时才显示按钮；公网入口不提供，则如实不显示。
      if (typeof group.questionId === 'string' && uuidPattern.test(group.questionId)) {
        const like = document.createElement('button');
        like.type = 'button';
        like.className = 'q-like';
        like.setAttribute('aria-pressed', String(!!group.voted));
        like.setAttribute('aria-label', (group.voted ? '取消点赞：' : '点赞：') + group.text + '，当前 ' + group.participantCount + ' 人关注');
        like.append(heartIcon());
        like.addEventListener('click', () => void voteFrequentMain(group.questionId, group.text, like));
        item.append(like);
      }
      fragment.append(item);
    });
    frequentMainList.replaceChildren(fragment);
    frequentMainWrap.hidden = false;
    if (hotEmpty) hotEmpty.hidden = true;
    questionPanel.classList.add('has-feed');
  } catch (error) {
    if (lostIdentity(error)) void recover();
    frequentMainWrap.hidden = true;
    if (hotEmpty) hotEmpty.hidden = false;
    questionPanel.classList.remove('has-feed');
  } finally {
    if (frequentMainRequest === controller) frequentMainRequest = null;
  }
}

async function voteFrequentMain(questionId, text, button) {
  if (button.disabled || connection !== 'live') return;
  if (meeting?.phase !== 'running') {
    toast(meeting?.phase === 'paused' ? '课间休息中，上课后可点赞。' : '上课后才能点赞。');
    return;
  }
  button.disabled = true;
  const wasVoted = button.getAttribute('aria-pressed') === 'true';
  try {
    await request('questions/' + questionId + '/vote', { voted: !wasVoted });
    toast(wasVoted ? '已取消点赞' : '已点赞 · 同步到大屏');
    void loadFrequentMain(true);
  } catch (error) {
    if (lostIdentity(error)) void recover();
    else if (error instanceof RequestError && error.code === 'INTERACTION_PAUSED') {
      pauseObserved();
      toast('课间休息中，上课后可点赞。');
    } else toast('点赞未成功，请重试');
    button.disabled = false;
  }
}

// ---- 主区「热门心得」：按点赞人数排序，与热门问题并列 ----
let hotReflectionsRequest = null;
let lastHotReflectionsLoad = 0;
const hotReflectionsInterval = 8000;

async function loadHotReflections(force = false) {
  if (!hotReflectionsWrap || !hotReflectionsList) return;
  if (connection !== 'live' || !meeting) {
    hotReflectionsWrap.hidden = true;
    if (hotReflectionsEmpty) hotReflectionsEmpty.hidden = false;
    return;
  }
  if (hotReflectionsRequest) return;
  const now = Date.now();
  if (!force && now - lastHotReflectionsLoad < hotReflectionsInterval) return;
  lastHotReflectionsLoad = now;
  const controller = new AbortController();
  hotReflectionsRequest = controller;
  try {
    const { items } = await request('frequent-reflections?offset=0', undefined, { controller });
    if (hotReflectionsRequest !== controller || !Array.isArray(items)) return;
    const rows = items
      .filter(item => item && typeof item.id === 'string' && typeof item.text === 'string' && item.text.trim() &&
        Number.isSafeInteger(item.participantCount) && item.participantCount > 0)
      .slice(0, 10);
    if (!rows.length) {
      hotReflectionsList.replaceChildren();
      hotReflectionsWrap.hidden = true;
      if (hotReflectionsEmpty) hotReflectionsEmpty.hidden = false;
      return;
    }
    const fragment = document.createDocumentFragment();
    rows.forEach((item, index) => {
      const row = document.createElement('li');
      row.dataset.kind = 'reflection';
      const rank = document.createElement('span');
      rank.className = 'q-rank' + (index < 3 ? ' is-top' : '');
      rank.setAttribute('aria-hidden', 'true');
      rank.textContent = String(index + 1).padStart(2, '0');
      const authorName = (typeof item.authorName === 'string' && item.authorName.trim()) || '同学心得';
      const avatar = speakerAvatarElement(authorName, { className: 'q-av', asset: item.authorAvatar });
      const main = document.createElement('div');
      main.className = 'q-main';
      const meta = document.createElement('div');
      meta.className = 'q-meta';
      const label = document.createElement('b');
      label.className = 'question-author';
      label.textContent = authorName;
      const count = document.createElement('span');
      count.className = 'q-count';
      count.textContent = item.participantCount + ' 人点赞';
      meta.append(label, count);
      const text = document.createElement('p');
      text.textContent = item.text;
      main.append(meta, text);
      row.append(rank, avatar, main);
      const like = document.createElement('button');
      like.type = 'button';
      like.className = 'q-like';
      like.setAttribute('aria-pressed', String(!!item.voted));
      like.setAttribute('aria-label', (item.voted ? '取消点赞：' : '点赞：') + item.text + '，当前 ' + item.participantCount + ' 人点赞');
      like.append(heartIcon());
      like.addEventListener('click', () => void voteHotReflection(item, like));
      row.append(like);
      fragment.append(row);
    });
    hotReflectionsList.replaceChildren(fragment);
    hotReflectionsWrap.hidden = false;
    if (hotReflectionsEmpty) hotReflectionsEmpty.hidden = true;
  } catch (error) {
    if (lostIdentity(error)) void recover();
    else if (error instanceof RequestError && error.status === 403) connection = 'restricted';
    hotReflectionsWrap.hidden = true;
    if (hotReflectionsEmpty) hotReflectionsEmpty.hidden = false;
  } finally {
    if (hotReflectionsRequest === controller) hotReflectionsRequest = null;
  }
}

async function voteHotReflection(item, button) {
  if (button.disabled || connection !== 'live') return;
  if (meeting?.phase !== 'running') {
    toast(meeting?.phase === 'paused' ? '课间休息中，上课后可点赞。' : '上课后才能点赞。');
    return;
  }
  button.disabled = true;
  const nextVoted = !item.voted;
  try {
    await request('questions/' + item.id + '/vote', { voted: nextVoted });
    item.voted = nextVoted;
    item.participantCount = Math.max(0, item.participantCount + (nextVoted ? 1 : -1));
    if (liveData && Array.isArray(liveData.items)) {
      const live = liveData.items.find(entry => entry.id === item.id);
      if (live) { live.voted = nextVoted; live.participantCount = item.participantCount; }
    }
    toast(nextVoted ? '已点赞 · 同步到大屏' : '已取消点赞');
    void loadHotReflections(true);
  } catch (error) {
    if (lostIdentity(error)) void recover();
    else if (error instanceof RequestError && error.code === 'INTERACTION_PAUSED') {
      pauseObserved();
      toast('课间休息中，上课后可点赞。');
    } else toast('点赞未成功，请重试');
    button.disabled = false;
  }
}

async function castVote(questionId, voted, offset) {
  if (frequentRequest) return;
  if (meeting?.phase !== 'running') {
    setSidebarStatus(frequentStatus, meeting?.phase === 'paused' ? '课间休息中，上课后可点赞。' : '上课后才能点赞。');
    return;
  }
  setSidebarStatus(frequentStatus, '正在提交点赞…');
  try {
    await request('questions/' + questionId + '/vote', { voted });
    await loadFrequentPage(offset);
  } catch (error) {
    if (lostIdentity(error)) {
      void recover();
    } else if (error instanceof RequestError && error.code === 'INTERACTION_PAUSED') {
      pauseObserved();
      setSidebarStatus(frequentStatus, '课间休息中，上课后可点赞。');
    } else if (!(error instanceof RequestError) || [403, 404].includes(error.status)) {
      frequentDrawer.revoke();
      void refresh();
    } else {
      setSidebarStatus(frequentStatus, '点赞未成功，请重试。');
    }
  }
}

async function loadFrequentPage(offset) {
  const { dialog, trigger } = frequentDrawer;
  if (!dialog.open || trigger.hidden || frequentRequest) return;
  const controller = new AbortController();
  frequentRequest = controller;
  if (offset !== frequentOffset) frequentTitle.focus({ preventScroll: true });
  frequentGroups.replaceChildren();
  frequentPages.hidden = true;
  setSidebarStatus(frequentStatus, '正在读取高频问题…');
  dialog.scrollTop = 0;

  try {
    const { groups, hasMore } = await request('frequent-questions?offset=' + offset, undefined, { controller });
    if (frequentRequest !== controller) return;
    if (typeof hasMore !== 'boolean' || !Array.isArray(groups) || groups.length > frequentPageSize ||
        groups.some(group => typeof group?.text !== 'string' || !Number.isSafeInteger(group.participantCount) || group.participantCount < 1 ||
          (group.questionId !== undefined && !uuidPattern.test(group.questionId)))) {
      setSidebarStatus(frequentStatus, '无法读取高频问题，请关闭后重试。');
      return;
    }
    const items = document.createDocumentFragment();
    for (const group of groups) {
      const item = document.createElement('li');
      const text = document.createElement('span');
      const count = document.createElement('span');
      text.textContent = group.text;
      if (typeof group.authorName === 'string' && group.authorName.trim()) {
        const author = document.createElement('b');
        author.className = 'question-author';
        author.textContent = group.authorName.trim();
        item.append(author);
      }
      count.textContent = group.bot === true ? '提问' : group.participantCount + ' 人';
      count.className = 'muted';
      item.append(text, count);
      if (group.questionId) {
        const like = document.createElement('button');
        like.type = 'button';
        like.className = 'frequent-vote';
        like.dataset.voted = String(!!group.voted);
        like.textContent = group.voted ? '已赞' : '点赞';
        like.setAttribute('aria-pressed', String(!!group.voted));
        like.setAttribute('aria-label', (group.voted ? '取消点赞：' : '点赞：') + group.text);
        like.addEventListener('click', () => void castVote(group.questionId, !group.voted, offset));
        item.append(like);
      }
      items.append(item);
    }
    frequentGroups.replaceChildren(items);
    frequentOffset = offset;
    frequentPrevious.disabled = offset === 0;
    frequentNext.disabled = !hasMore;
    frequentPages.hidden = !offset && !hasMore;
    frequentPageNumber.textContent = '第 ' + (offset / frequentPageSize + 1) + ' 页';
    setSidebarStatus(frequentStatus, groups.length ? '' : '暂无高频问题。');
  } catch (error) {
    if (frequentRequest !== controller) return;
    if (lostIdentity(error)) {
      void recover();
    } else if (!(error instanceof RequestError) || [403, 404].includes(error.status)) {
      frequentDrawer.revoke();
      void refresh();
    } else {
      setSidebarStatus(frequentStatus, '无法读取高频问题，请关闭后重试。');
    }
  } finally {
    if (frequentRequest === controller) frequentRequest = null;
  }
}

function clearProfileArchive() {
  archiveLearnerRequest?.abort();
  archiveClassworkRequest?.abort();
  archiveMinutesRequest?.abort();
  archiveLearnerRequest = archiveClassworkRequest = archiveMinutesRequest = null;
  archiveMinutesRevision = undefined;
  if (archiveLearnerStatus) setSidebarStatus(archiveLearnerStatus, '');
  if (archiveLearnerBody) archiveLearnerBody.hidden = true;
  if (archiveLearnerValues) archiveLearnerValues.replaceChildren();
  if (archiveLearnerUpdated) { archiveLearnerUpdated.hidden = true; archiveLearnerUpdated.textContent = ''; }
  if (archiveClassworkStatus) setSidebarStatus(archiveClassworkStatus, '');
  if (archiveClassworkList) { archiveClassworkList.hidden = true; archiveClassworkList.replaceChildren(); }
  if (archiveMinutesStatus) setSidebarStatus(archiveMinutesStatus, '');
  if (archiveMinutesSummary) { archiveMinutesSummary.hidden = true; archiveMinutesSummary.replaceChildren(); }
}

function clearStudentProfile() {
  studentProfileRequest?.abort();
  studentProfileRequest = null;
  // 新版「我的」页已删除重复的姓名 / 班级字段，这里仅保留旧档案区块的清理兼容。
  if (studentProfileFields) studentProfileFields.hidden = true;
  if (studentProfileName) studentProfileName.textContent = '';
  if (studentProfileClass) studentProfileClass.textContent = '';
  if (studentProfileStatus) setSidebarStatus(studentProfileStatus, '');
  clearProfileArchive();
}



function renderArchiveMinutes(summary) {
  if (!summary || typeof summary !== 'object') return false;
  if (hasClassSummary(summary)) {
    archiveMinutesSummary.replaceChildren(buildClassSummaryFragment(summary));
    archiveMinutesSummary.hidden = false;
    return true;
  }
  const blocks = document.createDocumentFragment();
  if (typeof summary.overview === 'string' && summary.overview.trim()) {
    const overview = document.createElement('p');
    overview.className = 'minutes-summary-overview';
    overview.textContent = summary.overview;
    blocks.append(overview);
  }
  for (const section of Array.isArray(summary.sections) ? summary.sections : []) {
    const paragraphs = (Array.isArray(section.paragraphs) ? section.paragraphs : [])
      .filter(paragraph => typeof paragraph === 'string' && paragraph.trim());
    if (!paragraphs.length) continue;
    const block = document.createElement('section');
    block.className = 'minutes-summary-section';
    const heading = document.createElement('h4');
    heading.textContent = minutesSectionLabels[section.id] ?? '要点';
    block.append(heading);
    for (const paragraph of paragraphs) {
      const item = document.createElement('p');
      item.textContent = paragraph;
      block.append(item);
    }
    blocks.append(block);
  }
  if (!blocks.childNodes.length) return false;
  archiveMinutesSummary.replaceChildren(blocks);
  archiveMinutesSummary.hidden = false;
  return true;
}



async function loadArchiveMinutes() {
  if (!archiveMinutesSummary) return;
  archiveMinutesRequest?.abort();
  const controller = new AbortController();
  archiveMinutesRequest = controller;
  setSidebarStatus(archiveMinutesStatus, '正在读取课堂纪要…');
  try {
    const result = await request('minutes', undefined, { controller });
    if (archiveMinutesRequest !== controller || !archiveMinutesSummary) return;
    const version = result?.version;
    archiveMinutesRevision = version?.revision;
    const summary = version?.summary;
    if (renderArchiveMinutes(summary)) setSidebarStatus(archiveMinutesStatus, '');
    else setSidebarStatus(archiveMinutesStatus, meeting?.phase === 'ended'
      ? '本场尚未生成课堂纪要。' : '会议结束后将在此显示课堂纪要。');
  } catch (error) {
    if (archiveMinutesRequest !== controller || !archiveMinutesSummary) return;
    if (lostIdentity(error)) { void recover(); return; }
    setSidebarStatus(archiveMinutesStatus, '课堂纪要暂不可读，请关闭后重试。');
  }
}

async function loadStudentProfile() {
  // 新版「我的」页直接由 state 中的 profile / student 渲染单一身份块（头像 + 姓名 + 班级 + 切换身份），
  // 不再读取重复的姓名班级字段；本场事项通过分组行进入对应抽屉 / Tab。
  studentProfileRequest?.abort();
  studentProfileRequest = null;
  if (studentProfileStatus) setSidebarStatus(studentProfileStatus, '');
}

function remember() {
  if (!validInvite || !storageAvailable) return;
  try {
    // 同一台手机再次扫码沿用本场 token 和身份，不重复填写。
    // 课堂作业草稿公网入口同样持久化：退出重进按 storageKey（invite）原样恢复。
    writeStored(storageKey, JSON.stringify({
      token, draft: questionComposer.draft, pending: [...questionComposer.pending],
      classwork: classwork.draft(),
    }));
    // 固定身份键只记凭证与互动码：入口重建后即便链接换了码，这台手机也不需要重新认证。
    if (token) writeStored(identityKey, JSON.stringify({ token, invite, at: Date.now() }));
  } catch {
    storageUnavailable();
  }
}

function pendingFull(pending, text) {
  return pending.size >= pendingLimit && !pending.has(text);
}

function autoGrowComposer(composer) {
  const input = composer?.input;
  if (!input || input.tagName !== 'TEXTAREA') return;
  const line = Math.round(parseFloat(getComputedStyle(input).lineHeight) || 24);
  const max = line * 4 + 18;
  input.style.height = 'auto';
  const next = Math.min(Math.max(input.scrollHeight, 46), max);
  input.style.height = next + 'px';
}

let sentFlashTimer = 0;
function flashSent(composer) {
  const { form } = composer;
  if (!form) return;
  form.classList.remove('is-sent');
  void form.offsetWidth;
  form.classList.add('is-sent');
  clearTimeout(sentFlashTimer);
  sentFlashTimer = setTimeout(() => form.classList.remove('is-sent'), 360);
}

function updateComposer(composer) {
  const { form, input, length, submit, draft, label, limit, pending } = composer;
  // 课间可继续发心得感悟（提问由服务端按意图拒绝并提示）；结束后只读，草稿保留。
  const phase = meeting?.phase;
  const writable = connection === 'live' && (phase === 'running' || phase === 'paused') && !sending;
  const count = Array.from(input.value).length;
  const atLimit = pendingFull(pending, input.value);
  form.hidden = !roomOpen || (!meeting && !draft);
  // 发送中也不锁输入框：连续发送时用户可以接着输入下一条，只由提交逻辑防重复发送。
  input.readOnly = !meeting || phase === 'ended';
  input.setAttribute('aria-disabled', String(input.readOnly));
  const placeholder = !meeting ? '等待上课…'
    : phase === 'paused' ? '课间休息中，可继续发心得感悟…'
      : phase === 'ended' ? '本场已结束，提问已关闭'
        : '提问或分享心得…';
  if (input.placeholder !== placeholder) input.placeholder = placeholder;
  submit.disabled = !writable || !input.value.trim() || count > limit || atLimit;
  const busy = sending === composer;
  submit.dataset.state = busy ? 'sending' : 'idle';
  submit.setAttribute('aria-busy', String(busy));
  const hint = count > limit ? '，请缩短' + label : atLimit ? '，请先重试一条未确认的' + label + '原文' : '';
  length.textContent = count + ' / ' + limit + hint;
  length.hidden = !(count >= 480 || count > limit);
  autoGrowComposer(composer);
}

function identityText() {
  const name = typeof profile?.name === 'string' ? profile.name.trim() : '';
  return name || boundStudent ? '切换身份' : '选择身份';
}

// 「我的」页我的发言收纳：本场自己发出的提问 / 随堂心得，最新在前，与大屏同口径分类。
function renderMineMessages() {
  if (!mineMessages || !mineMessagesList) return;
  const connected = connection === 'live' && !!meeting;
  mineMessages.hidden = !connected;
  if (!connected) {
    mineMessagesList.replaceChildren();
    if (mineMessagesEmpty) mineMessagesEmpty.hidden = true;
    return;
  }
  const ordered = myMessages
    .filter(entry => entry && typeof entry.text === 'string' && entry.text.trim())
    .slice()
    .sort((a, b) => (b.sequence ?? 0) - (a.sequence ?? 0));
  const items = document.createDocumentFragment();
  for (const entry of ordered) {
    const item = document.createElement('li');
    item.className = 'mine-message';
    const meta = document.createElement('div');
    meta.className = 'mine-message-meta';
    const tag = document.createElement('span');
    tag.className = 'mine-message-tag';
    tag.dataset.kind = entry.kind === 'question' ? 'question' : 'reflection';
    tag.textContent = entry.kind === 'question' ? '提问' : '随堂心得';
    meta.append(tag);
    const date = new Date(entry.createdAt);
    if (Number.isFinite(date.getTime())) {
      const time = document.createElement('time');
      time.dateTime = date.toISOString();
      time.textContent = timeFormat.format(date);
      meta.append(time);
    }
    const body = document.createElement('p');
    body.className = 'mine-message-text';
    body.textContent = entry.text;
    item.append(meta, body);
    items.append(item);
  }
  mineMessagesList.replaceChildren(items);
  if (mineMessagesEmpty) mineMessagesEmpty.hidden = ordered.length > 0;
}

// 「我的」页本场分组行：与「课堂」Tab 的入口同源，管理员与随堂作业互斥由服务端下发控制。
function renderMineEntries() {
  const connected = connection === 'live' && !!meeting;
  const showClasswork = connected && !!classworkTrigger && !classworkTrigger.hidden;
  const showQuestionnaire = connected && !!questionnaireTrigger && !questionnaireTrigger.hidden;
  const showLearner = connected && !!learnerEntryEl && !learnerEntryEl.hidden;
  const showMinutes = connected && minutesEnabled;
  if (mineClasswork) mineClasswork.hidden = !showClasswork;
  if (mineQuestionnaire) mineQuestionnaire.hidden = !showQuestionnaire;
  if (mineLearner) mineLearner.hidden = !showLearner;
  if (mineMinutes) mineMinutes.hidden = !showMinutes;
  if (mineEmpty) mineEmpty.hidden = showClasswork || showQuestionnaire || showLearner || showMinutes;
  renderMineMessages();
  if (mineFootnote) {
    mineFootnote.textContent = profile?.name?.trim() || boundStudent
      ? '名单由主持人从档案库导入'
      : (studentOptions.length ? '在「选择身份」里找到你的名字即可加入课堂' : '名单由主持人从档案库导入');
  }
}

let gateError = '';
let gateBinding = false;

// 姓名匹配：按输入从名单实时筛选，严格对齐 v3 登录原型。
// 保留 renderStudentChoice 名称，供 refresh / closeEntry 等既有调用点复用。
function renderStudentChoice() {
  const query = (identityName.value || '').trim();
  gateClear.hidden = query.length === 0;
  gateResult.replaceChildren();

  if (gateError) {
    const e = document.createElement('p');
    e.className = 'gate-empty';
    e.textContent = gateError;
    gateResult.append(e);
    return;
  }
  if (gateLoading) {
    const p = document.createElement('p');
    p.className = 'gate-hint';
    p.textContent = '正在读取名单…';
    gateResult.append(p);
    return;
  }
  if (!studentOptions.length) {
    const box = document.createElement('div');
    box.className = 'gate-empty';
    const t = document.createElement('p'); t.className = 't'; t.textContent = '本场尚未导入名单';
    const s = document.createElement('p'); s.className = 's'; s.textContent = '请联系主持人先在档案库导入学生名单。';
    box.append(t, s);
    gateResult.append(box);
    return;
  }
  if (!query) {
    const hint = document.createElement('p');
    hint.className = 'gate-hint';
    hint.textContent = '输入姓名后，会自动从本场名单中匹配。匹配到即可直接进入。';
    gateResult.append(hint);
    return;
  }

  const hits = studentOptions.filter(student =>
    student.name.indexOf(query) !== -1 || (student.className && student.className.indexOf(query) !== -1));
  if (!hits.length) {
    const box = document.createElement('div');
    box.className = 'gate-empty';
    const t = document.createElement('p'); t.className = 't'; t.textContent = '名单里没有找到「' + query + '」';
    const s = document.createElement('p'); s.className = 's'; s.textContent = '请确认姓名，或联系主持人核对名单。';
    box.append(t, s);
    gateResult.append(box);
    return;
  }

  const duplicateNames = new Set(hits
    .map(student => student.name)
    .filter((name, index, all) => all.indexOf(name) !== index));
  const count = document.createElement('p');
  count.className = 'gate-count';
  count.textContent = hits.length > 1 ? '找到 ' + hits.length + ' 位，请选择' : '找到 1 位';
  const list = document.createElement('ul');
  list.className = 'gate-options';
  for (const student of hits) {
    const item = document.createElement('li');
    item.className = 'gate-option';
    item.setAttribute('role', 'button');
    item.tabIndex = 0;
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = student.name;
    const cl = document.createElement('span'); cl.className = 'cl'; cl.textContent = student.className || '';
    cl.hidden = !student.className;
    const av = speakerAvatarElement(student.name, { className: 'gate-av', asset: student.avatar });
    item.append(av, nm, cl);
    if (duplicateNames.has(student.name)) {
      const tag = document.createElement('span'); tag.className = 'tag'; tag.textContent = '同名不同班';
      item.append(tag);
    }
    const go = document.createElement('span'); go.className = 'go';
    go.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 6l6 6-6 6"/></svg>';
    item.append(go);
    item.addEventListener('click', () => void saveStudent(student.id));
    item.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      void saveStudent(student.id);
    });
    list.append(item);
  }
  gateResult.append(count, list);
}

// 名单防御性去重：同名同班只保留首位（服务端已按身份合并，这里兜底旧缓存与多端回包）。
function uniqueStudents(list) {
  const seen = new Set();
  const result = [];
  for (const student of list) {
    const name = student.name.trim();
    const className = student.className.trim();
    const identity = name + '\u001f' + className;
    if (seen.has(student.id) || seen.has(identity)) continue;
    seen.add(student.id);
    seen.add(identity);
    result.push({ ...student, name, className });
  }
  return result;
}

async function loadStudents() {
  if (studentRequest) return;
  const controller = new AbortController();
  studentRequest = controller;
  gateError = '';
  gateLoading = true;
  renderStudentChoice();
  try {
    const result = await request('students', undefined, { controller });
    if (studentRequest !== controller || !Array.isArray(result.students)) return;
    studentOptions = uniqueStudents(result.students.filter(student =>
      typeof student?.id === 'string' && uuidPattern.test(student.id) &&
      typeof student.name === 'string' && typeof student.className === 'string'));
  } catch (error) {
    if (studentRequest !== controller) return;
    if (ended(error)) { void recover(); return; }
    gateError = '名单暂时无法读取，请重试。';
  } finally {
    if (studentRequest === controller) studentRequest = null;
    gateLoading = false;
    renderStudentChoice();
  }
}

async function saveStudent(studentId) {
  if (!studentId || gateBinding) return;
  if (!studentOptions.some(student => student.id === studentId)) return;
  gateBinding = true;
  gateError = '';
  try {
    const result = await request('student', { studentId }, { method: 'PUT' });
    if (!result?.student || typeof result.student.name !== 'string') throw new Error('绑定回执无效');
    boundStudent = result.student;
    profile = { name: result.student.name, className: result.student.className };
    if (identityLabel) identityLabel.textContent = identityText();
    gateDoneName.textContent = result.student.name;
    gateDoneClass.textContent = result.student.className || '';
    gateDoneClass.hidden = !result.student.className;
    gateFormScreen.hidden = true;
    gateDoneScreen.hidden = false;
    gateFoot.hidden = true;
    setTimeout(releaseGate, 480);
  } catch (error) {
    if (ended(error)) { void recover(); return; }
    gateError = error instanceof RequestError ? (error.message || '绑定失败，请重试。') : '绑定失败，请重试。';
    renderStudentChoice();
  } finally {
    gateBinding = false;
  }
}

// 服务端身份为准：服务端已绑定学生或已有身份即放行（二次扫码免填）。
function hasServerIdentity(source) {
  return !!(source?.student?.id || (typeof source?.profile?.name === 'string' && source.profile.name.trim()));
}

function updateGateMeeting() {
  gateMeetingTitle.textContent = meeting?.topic || '会议互动';
  if (gateSpeaker) {
    gateSpeaker.textContent = meeting?.speaker ? '主讲 · ' + meeting.speaker : '';
    gateSpeaker.hidden = !meeting?.speaker;
  }
}

// 身份门控：每次拿到最新 state 都重新判定。
// 扫码首屏已同步打开身份门；服务端已有身份时走门内「已确认身份」过渡再放行，
// 保证进入顺序永远是「身份确认 → 互动」，不会先露出互动界面。
function gateIdentity(source) {
  if (identityConfirmed) return;
  if (hasServerIdentity(source)) {
    if (identityDialog.open) {
      const name = String(source?.student?.name || source?.profile?.name || '').trim();
      gateDoneName.textContent = name;
      const cls = String(source?.student?.className || source?.profile?.className || '').trim();
      gateDoneClass.textContent = cls;
      gateDoneClass.hidden = !cls;
      gateFormScreen.hidden = true;
      gateDoneScreen.hidden = false;
      gateFoot.hidden = true;
      clearTimeout(gateAutoRelease);
      gateAutoRelease = window.setTimeout(releaseGate, 360);
    } else {
      releaseGate();
    }
    return;
  }
  document.body.dataset.identityGate = 'required';
  if (!identityDialog.open) openIdentity(true);
  else updateGateMeeting();
}

// 身份门：未确认身份时强制展示；已确认时作为「我的身份」抽屉可自由开关。
function openIdentity(required = false) {
  if (identityDialog.open) return;
  gateRequired = required;
  gateError = '';
  identityName.value = '';
  gateClear.hidden = true;
  gateFormScreen.hidden = false;
  gateDoneScreen.hidden = true;
  gateFoot.hidden = false;
  identityClose.hidden = required;
  updateGateMeeting();
  renderStudentChoice();
  identityDialog.showModal();
  identityName.focus({ preventScroll: true });
}

function closeIdentity() {
  if (!identityDialog.open || gateRequired) return;
  identityDialog.close();
  identityTrigger.focus({ preventScroll: true });
}

// 身份确认成功：解开门控、关闭门、恢复互动入口。
function releaseGate() {
  clearTimeout(gateAutoRelease);
  gateAutoRelease = 0;
  identityConfirmed = true;
  gateRequired = false;
  gateDoneScreen.hidden = true;
  gateFormScreen.hidden = false;
  gateFoot.hidden = false;
  if (identityDialog.open) identityDialog.close();
  document.body.dataset.identityGate = 'confirmed';
}

identityTrigger.addEventListener('click', () => openIdentity(false));
identityClose.addEventListener('click', closeIdentity);
identityName.addEventListener('input', () => { gateError = ''; renderStudentChoice(); });
identityName.addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  const first = gateResult.querySelector('.gate-option');
  if (first) first.click();
});
gateClear.addEventListener('click', () => {
  identityName.value = '';
  gateError = '';
  renderStudentChoice();
  identityName.focus({ preventScroll: true });
});
identityDialog.addEventListener('cancel', event => { event.preventDefault(); closeIdentity(); });
identityDialog.addEventListener('click', event => {
  if (event.target !== identityDialog) return;
  const rect = identityDialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeIdentity();
});

/** 电脑端外壳镜像：左栏身份卡 + 右栏速览，全部取自现有面板与状态，不新增数据源。 */
function renderDeskChrome() {
  if (!deskMe) return;
  const selfAvatar = { name: profile?.name || '', asset: boundStudent?.avatar };
  paintAvatar(deskMeAvatar, selfAvatar);
  if (deskMeName) deskMeName.textContent = profile?.name?.trim() || (boundStudent ? '已确认身份' : '未确认身份');
  if (deskMeNote) {
    deskMeNote.textContent = boundStudent?.className
      ? boundStudent.className
      : (profile?.name?.trim() ? '已确认身份' : '选择身份后可参与互动');
  }
  if (deskOvLive && homeLiveSummary) deskOvLive.textContent = homeLiveSummary.textContent || '';
  if (deskOvLiveTime && homeLiveTime) {
    deskOvLiveTime.textContent = homeLiveTime.textContent || '';
    const stamp = homeLiveTime.getAttribute('datetime');
    if (stamp) deskOvLiveTime.dateTime = stamp; else deskOvLiveTime.removeAttribute('datetime');
  }
  if (deskOvLiveBadge && homeLiveUnread) {
    deskOvLiveBadge.hidden = homeLiveUnread.hidden;
    deskOvLiveBadge.textContent = homeLiveUnread.textContent || '';
  }
  const classworkAvailable = !!classworkEntryEl && !classworkEntryEl.hidden;
  if (deskOvClasswork) {
    deskOvClasswork.textContent = classworkAvailable ? '查看要求并提交本次作业' : '本场暂未开放课堂任务';
  }
  if (deskOvClassworkBadge) {
    const pending = classworkAvailable && deskClassworkBadge && !deskClassworkBadge.hidden
      ? deskClassworkBadge.textContent.trim() : '';
    deskOvClassworkBadge.hidden = !pending;
    if (pending) deskOvClassworkBadge.textContent = pending;
  }
  const questionnaireAvailable = !!questionnaireEntryEl && !questionnaireEntryEl.hidden;
  if (deskOvQuestionnaire) {
    deskOvQuestionnaire.textContent = questionnaireAvailable
      ? (questionnaireOpenHint?.textContent || '查看并填写本场问卷') : '本场暂无问卷';
  }
  if (deskOvQuestionnaireBadge) {
    const pending = questionnaireAvailable && questionnaireOpenBadge && !questionnaireOpenBadge.hidden
      ? questionnaireOpenBadge.textContent.trim() : '';
    deskOvQuestionnaireBadge.hidden = !pending;
    if (pending) deskOvQuestionnaireBadge.textContent = pending;
  }
  if (deskOvMinutesItem) deskOvMinutesItem.hidden = !minutesEnabled;
  if (deskOvMine) {
    const count = myMessages.filter(entry => entry && typeof entry.text === 'string' && entry.text.trim()).length;
    deskOvMine.textContent = count + ' 条';
  }
}

function render() {
  // 每个 Tab 一个页面标题；首页只在「现场」标题下给一行会议主题与主讲。
  const topic = typeof meeting?.topic === 'string' ? meeting.topic.trim() : '';
  if (homeMeetingMeta) {
    const meta = meeting
      ? (topic || '会议主题待定') + (meeting.speaker ? ' · 主讲 ' + meeting.speaker : '')
      : '';
    homeMeetingMeta.textContent = meta;
    homeMeetingMeta.hidden = !meta;
  }
  const meetingStatus = meeting?.phase === 'draft' ? '等待上课'
    : meeting?.phase === 'paused' ? '课间休息中'
      : meeting?.phase === 'ended' ? '课程已结束 · 纪要总结可继续查看' : '';
  // 顶部正常上课中不再显示状态文字；仅异常/课间休息/结束/待上课时给出必要提示。
  const status = connection === 'closed' ? closedMessage : connectionMessages[connection] ?? meetingStatus;
  if (connectionStatus.textContent !== status) connectionStatus.textContent = status;
  connectionStatus.dataset.empty = status ? 'false' : 'true';
  connectionStatus.dataset.state = connection === 'live' && meeting?.phase === 'paused' ? 'paused' : connection;
  setLiveBadge();

  // 「我的」单一身份块：头像 + 姓名（只出现一次）+ 班级 / 状态 + 切换身份。
  const selfAvatar = { name: profile?.name || '', asset: boundStudent?.avatar };
  paintAvatar(profileAvatar, selfAvatar);
  paintAvatar(profileHeroAvatar, selfAvatar);
  if (profileHeroName) {
    profileHeroName.textContent = profile?.name?.trim() || (boundStudent ? '已确认身份' : '未确认身份');
  }
  if (profileHeroNote) {
    const confirmed = !!(profile?.name?.trim() || boundStudent);
    profileHeroNote.textContent = boundStudent?.className
      ? boundStudent.className + ' · 已确认身份'
      : (confirmed ? '已确认身份 · 现场参与者'
        : (studentOptions.length ? '选择身份后可参与提问与互动' : '请等待主持人导入名单'));
  }
  if (identityTrigger) identityTrigger.hidden = connection !== 'live' || !meeting;
  if (identityLabel) identityLabel.textContent = identityText();
  renderMineEntries();
  renderStudentChoice();
  questionPanel.hidden = !meeting;
  composers.forEach(updateComposer);
  updateRaiseUI();
  syncShell();
  renderDeskChrome();
}

function showSendStatus({ status }, message, hideAfterMs = 0) {
  clearTimeout(status._hideTimer);
  status.textContent = message;
  status.hidden = !message;
  // 成功类提示短暂展示后自动收起：空闲时底部状态行不占位，输入框与键盘之间不出现空隙跳动。
  if (message && hideAfterMs > 0) {
    status._hideTimer = setTimeout(() => {
      if (status.textContent !== message) return;
      status.textContent = '';
      status.hidden = true;
    }, hideAfterMs);
  }
}

function updateQuestions(next) {
  const ordered = [...next].sort((a, b) => a.sequence - b.sequence);
  if (ordered.length === questions.length && ordered.every((question, i) =>
    question.id === questions[i].id && (question.authorName ?? '') === (questions[i].authorName ?? ''))) return;
  questions = ordered;
  const items = document.createDocumentFragment();
  for (const question of questions) {
    const item = document.createElement('li');
    const authorName = typeof question.authorName === 'string' && question.authorName.trim()
      ? question.authorName.trim() : (profile?.name || '我');
    const avatar = speakerAvatarElement(authorName, { className: 'q-av', asset: question.authorAvatar });
    const main = document.createElement('div');
    main.className = 'q-main';
    const meta = document.createElement('div');
    meta.className = 'q-meta';
    const author = document.createElement('b');
    author.className = 'question-author';
    author.textContent = authorName;
    meta.append(author);
    const text = document.createElement('p');
    text.textContent = question.text;
    main.append(meta, text);
    const date = new Date(question.createdAt);
    if (Number.isFinite(date.getTime())) {
      const time = document.createElement('time');
      time.dateTime = date.toISOString();
      time.textContent = timeFormat.format(date);
      meta.append(time);
    }
    item.append(avatar, main);
    items.append(item);
  }
  list.replaceChildren(items);
  empty.hidden = questions.length > 0;
  if (questionCount) questionCount.textContent = String(questions.length);
}

function closeEntry(message = '会议已结束或互动入口已关闭。请向主持人获取新的互动码。') {
  clearTimeout(timer);
  clearTimeout(gateAutoRelease);
  gateAutoRelease = 0;
  if (identityDialog.open) identityDialog.close();
  connection = 'closed';
  closedMessage = message;
  // 终态只停轮询，不销毁凭证：会议结束后主持人重新开放、或只是服务重启时，
  // 刷新一下就能回到同一身份，不必重新扫码。真正的失效由服务端和浏览器存储决定。
  meeting = null;
  boundStudent = null;
  studentOptions = [];
  studentPrompted = false;
  gateLoading = false;
  renderStudentChoice();
  applyAppearance();
  minutesDrawer.revoke();
  transcriptDrawer.revoke();
  frequentDrawer.revoke();
  studentProfileDrawer.revoke();
  classwork.revoke();
  classworkTrigger.hidden = true;
  closeClasswork();
  questionnaire.revoke();
  questionnaireTrigger.hidden = true;
  closeQuestionnaire();
  captions.revoke();
  course.revoke();
  studyCourse.revoke();
  learner.revoke();
  frequentMainRequest?.abort();
  frequentMainRequest = null;
  if (frequentMainWrap) frequentMainWrap.hidden = true;
  questionPanel.classList.remove('has-feed');
  if (frequentMainList) frequentMainList.replaceChildren();
  if (hotEmpty) hotEmpty.hidden = true;
  hotReflectionsRequest?.abort();
  hotReflectionsRequest = null;
  if (hotReflectionsWrap) hotReflectionsWrap.hidden = true;
  if (hotReflectionsList) hotReflectionsList.replaceChildren();
  if (hotReflectionsEmpty) hotReflectionsEmpty.hidden = true;
  resetLiveAndBot();
  for (const composer of composers) showSendStatus(composer, '');
  if (roomOpen && !desktop) {
    roomOpen = false;
    homeUnread = 0;
    syncRoom();
  }
  render();
}

let recovering = false;
/**
 * 身份自愈：入口被关掉、服务重启、邀请码轮换、网络切换都会让某个请求返回 401/404/410。
 * 这些都不是「会议结束」，以前一律关掉整页并清掉凭证，只能重新扫码才能回来。
 * 现在保留 token 与草稿，静默用互动码重新加入；还不行就进入等待态持续重试，
 * 主持人把入口重新打开后手机自动恢复，不需要任何操作。
 */
async function recover() {
  if (recovering || connection === 'closed' || !validInvite) return;
  recovering = true;
  try {
    const joined = await request('join', { invite });
    if (typeof joined.token === 'string' && tokenPattern.test(joined.token)) {
      token = joined.token;
      remember();
      closedMessage = '';
      connection = 'joining';
      render();
      return;
    }
    connection = 'waiting';
    render();
  } catch {
    // 入口仍关闭（410）或网络仍不通：保持等待，按轮询节奏继续尝试。
    connection = 'waiting';
    render();
  } finally {
    recovering = false;
    // 等待态放慢重试：入口可能关很久，不能让手机每 1.5 秒空转。
    schedulePoll(connection === 'waiting' ? 5_000 : pollInterval);
  }
}

class RequestError extends Error {
  constructor(status, code, message) {
    super(message || '互动请求失败');
    this.status = status;
    this.code = code;
  }
}

async function request(path, body, { controller = new AbortController(), image = false, file = false,
  timeoutMs = image ? 60_000 : 5000, maxFileBytes = Infinity,
  method = body === undefined ? 'GET' : 'POST' } = {}) {
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const headers = {};
  if (token) {
    headers.Authorization = 'Bearer ' + token;
    // 部分发布平台反代会剥离 Authorization，自定义头可透传，服务端两者都接受。
    headers['X-Participant-Token'] = token;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  try {
    const separator = path.includes('?') ? '&' : '?';
    const ticket = ticketQuery ? separator + ticketQuery : '';
    const response = await fetch('/api/participant/' + path + ticket, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'omit',
      mode: 'same-origin',
      redirect: 'error',
      // WebKit sends a null Origin on same-origin writes with no-referrer.
      referrerPolicy: method === 'GET' || method === 'HEAD' ? 'no-referrer' : 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (response.ok && image) {
      const mime = response.headers.get('Content-Type')?.split(';')[0].trim();
      if (!mime || !backgroundMimePattern.test(mime)) throw new Error('背景图片格式无效');
      return await response.blob();
    }
    if (response.ok && file) {
      if (Number(response.headers.get('Content-Length')) > maxFileBytes) {
        controller.abort();
        throw new Error('课件超出读取大小限制');
      }
      const blob = await response.blob();
      if (blob.size > maxFileBytes) throw new Error('课件超出读取大小限制');
      return { blob, headers: response.headers };
    }
    const value = await response.json().catch(() => null);
    if (!response.ok) throw new RequestError(response.status, value?.code, value?.message);
    if (value === null) throw new Error('互动服务响应无效');
    return value;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * 只有「身份或入口本身失效」才需要自愈重连。
 * 功能级不可用（实录/字幕/学习生/作业）同样会返回 404/410，那只是这块内容不可看，
 * 不能把整页判成会议结束并逼用户重新扫码。
 */
function lostIdentity(error) {
  return error instanceof RequestError &&
    (error.status === 401 || (error.status === 410 && error.code === 'INTERACTION_CLOSED'));
}

function ended(error) {
  return lostIdentity(error);
}

function canPoll() {
  return connection !== 'closed' && connection !== 'full';
}

function schedulePoll(delay = pollInterval) {
  clearTimeout(timer);
  if (canPoll()) timer = setTimeout(() => void refresh(), delay);
}

function startRealtime() {
  if (!realtimeTimer) realtimeTimer = setTimeout(() => void realtimePump(), 0);
}

function captureBefore() {
  return {
    beforeSend: submission,
    beforeMinutesRevoke: minutesDrawer.version,
    beforeTranscriptRevoke: transcriptDrawer.version,
    beforeFrequentRevoke: frequentDrawer.version,
    beforeClasswork: classwork.version,
    beforeQuestionnaire: questionnaire.version,
    beforeAdmin: admin.version,
    beforeCaptionRevoke: captions.version,
    beforeCourseRevoke: course.version,
    beforeStudyRevoke: studyCourse.version,
    beforeLearnerRevoke: learner.version,
  };
}

/** 应用一份 /state（轮询或实时推送）返回的状态。 */
function applyState(result, before) {
  const { beforeSend, beforeMinutesRevoke, beforeTranscriptRevoke, beforeFrequentRevoke,
    beforeClasswork, beforeQuestionnaire, beforeAdmin, beforeCaptionRevoke, beforeCourseRevoke, beforeStudyRevoke, beforeLearnerRevoke } = before;
  if (connection === 'closed') return;
  if (!result.minutesSidebar) clearMinutesSidebar();
  if (!result.transcriptSidebar && !transcriptDrawer.trigger.hidden) transcriptDrawer.revoke();
  if (result.captionsEnabled !== true) captions.apply(false);
  if (beforeSend !== submission) {
    if (beforeCourseRevoke === course.version) course.apply(undefined);
    return;
  }
  if (!result.meeting || !['draft', 'running', 'paused', 'ended'].includes(result.meeting.phase) || !Array.isArray(result.questions)) {
    throw new Error('互动状态无效');
  }
  meeting = result.meeting;
  if (result.profile && typeof result.profile === 'object') {
    profile = { name: String(result.profile.name ?? ''), className: String(result.profile.className ?? '') };
  } else profile = null;
  boundStudent = result.student && typeof result.student.id === 'string' ? result.student : null;
  if (!boundStudent && !studentRequest && !studentPrompted && connection !== 'closed') void loadStudents();
  renderStudentChoice();
  applyAppearance(result.appearance);
  if (beforeMinutesRevoke === minutesDrawer.version) applyMinutesSidebar(result.minutesSidebar);
  if (result.transcriptSidebar && beforeTranscriptRevoke === transcriptDrawer.version && !document.hidden && navigator.onLine) {
    transcriptDrawer.apply(result.transcriptSidebar);
  }
  if (beforeFrequentRevoke === frequentDrawer.version) frequentDrawer.apply(result.frequentSidebar);
  // 我的档案常驻右下角：显隐只看连接与会议状态，不随 sidebarStyle 变化；
  // 未绑定学生也能点开，抽屉内会显示绑定引导，不会被轮询关掉。
  studentProfileDrawer.apply(result.studentProfileSidebar);
  if (studentProfileDrawer.trigger) studentProfileDrawer.trigger.hidden = connection !== 'live' || !meeting;
  // 档案面板开着时，纪要版本变化（含会议结束推送的成文总结）即刷新档案里的总结。
  if (studentProfileDrawer.dialog.open &&
      (result.minutesSidebar?.revision ?? null) !== (archiveMinutesRevision ?? null)) {
    void loadArchiveMinutes();
  }
  // 管理员同时保留发布作业卡与随堂作业：管理员绑定不占学生名额，可收到电脑发布的题目。
  const isAdmin = result.isAdmin === true;
  adminTrigger.hidden = !isAdmin;
  if (beforeAdmin === admin.version) admin.apply(isAdmin, meeting.phase);
  classworkTrigger.hidden = !result.classwork;
  if (classworkTrigger.hidden) closeClasswork();
  if (beforeAdmin === admin.version && adminTrigger.hidden) closeAdmin();
  if (beforeClasswork === classwork.version) classwork.apply(result.classwork, meeting.phase);
  const qState = result.questionnaire;
  questionnaireTrigger.hidden = !qState || (qState.bound === true && qState.items.length === 0);
  if (questionnaireTrigger.hidden) closeQuestionnaire();
  if (beforeQuestionnaire === questionnaire.version) questionnaire.apply(qState, meeting.phase);
  if (beforeLearnerRevoke === learner.version && !document.hidden && navigator.onLine) {
    // 学习生卡片只在服务端确认可填（已绑定学生且本场开放）时出现。
    learner.apply(result.learnerProfile === true, result.learnerSidebar, meeting.phase, result.learnerProfile === true);
  }
  minutesEnabled = !!result.minutesSidebar;
  updateBot(result.bot);
  updateLive(result.live);
  updateQuestions(result.questions);
  myMessages = Array.isArray(result.myMessages) ? result.myMessages : [];
  connection = 'live';
  startRealtime();
  void loadFrequentMain();
  void loadHotReflections();
  if (result.captionsEnabled === true && beforeCaptionRevoke === captions.version) captions.apply(true);
  if (beforeCourseRevoke === course.version) course.apply(result.course, result.videoPlayback, result.pdfPage, result.pdfPageRevision);
  // 电脑端左栏：讲台当前课件只读镜像；手机端由 setupStudyCourse 自行忽略（不请求课件）。
  if (beforeStudyRevoke === studyCourse.version) studyCourse.apply(result.stageCourse ?? null);
  gateIdentity(result);
  render();
}

async function refresh() {
  if (checking || !canPoll()) return;
  if (sending) return schedulePoll();
  clearTimeout(timer);
  checking = true;
  const before = captureBefore();
  try {
    if (!token) {
      const joined = await request('join', { invite });
      if (typeof joined.token !== 'string' || !tokenPattern.test(joined.token)) throw new Error('加入凭据无效');
      token = joined.token;
      remember();
    }
    const result = await request('state');
    if (connection === 'closed') return;
    if (!result.meeting || !['draft', 'running', 'paused', 'ended'].includes(result.meeting.phase) || !Array.isArray(result.questions)) {
      throw new Error('互动状态无效');
    }
    applyState(result, before);
  } catch (error) {
    if (connection === 'closed') return;
    minutesDrawer.revoke();
    transcriptDrawer.revoke();
    captions.revoke();
    course.revoke();
    learner.suspend();
    if (before.beforeSend !== submission) return;
    // 401/404/410 不再当作「会议结束」：先尝试用互动码自愈，失败则等待入口恢复。
    if (ended(error)) {
      await recover();
      return;
    } else {
      clearBackground();
      frequentDrawer.revoke();
      studentProfileDrawer.revoke();
      classwork.revoke();
      classworkTrigger.hidden = true;
      closeClasswork();
      questionnaire.revoke();
      questionnaireTrigger.hidden = true;
      closeQuestionnaire();
      admin.revoke();
      adminTrigger.hidden = true;
      closeAdmin();
      if (error instanceof RequestError && error.status === 403) connection = 'restricted';
      else if (error instanceof RequestError && error.code === 'INTERACTION_CAPACITY') connection = 'full';
      else connection = 'offline';
      render();
    }
  } finally {
    checking = false;
    // 等待入口恢复时放慢节奏，其余状态保持毫秒级跟随；实时通道连通时轮询只做兜底。
    schedulePoll(connection === 'waiting' ? 5_000 : realtimeAlive ? 5_000 : pollInterval);
  }
}

// ---- 手机端实时推送（长轮询）：状态/字幕有变化立即下发，失败自动退回轮询 ----
let realtimeSeq = -1;
let realtimeAlive = false;
let realtimeTimer = 0;

function canRealtime() {
  return !!token && connection === 'live' && !sending;
}

async function realtimePump() {
  clearTimeout(realtimeTimer);
  if (!canRealtime()) {
    if (canPoll() && token) realtimeTimer = setTimeout(() => void realtimePump(), 500);
    return;
  }
  const controller = new AbortController();
  try {
    const data = await request('realtime?since=' + realtimeSeq, undefined, { controller, timeoutMs: 30000 });
    if (connection === 'closed') return;
    if (typeof data.seq === 'number') realtimeSeq = data.seq;
    realtimeAlive = true;
    if (data.state) {
      const before = captureBefore();
      if (sending || before.beforeSend !== submission) {
        // 发送中的响应以提交结果为准，等下一轮推送。
      } else {
        applyState(data.state, before);
      }
    } else if (data.reset) {
      void refresh();
    }
    if (data.captions && captions.push) captions.push(data.captions);
    realtimeTimer = setTimeout(() => void realtimePump(), 0);
  } catch (error) {
    if (connection === 'closed') return;
    if (error instanceof RequestError && (error.status === 401 || error.status === 410)) {
      realtimeTimer = 0;
      void recover();
      return;
    }
    realtimeAlive = false;
    realtimeSeq = -1;
    realtimeTimer = setTimeout(() => void realtimePump(), 1_500);
  }
}

function messageId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function pauseObserved() {
  if (!meeting) return;
  submission += 1;
  meeting = { ...meeting, phase: 'paused' };
  classwork.pause();
  questionnaire.pause();
  learner.pause();
  render();
}

async function sendComposer(event, composer) {
  event.preventDefault();
  const { input, label, limit, onSent, path, pending } = composer;
  const text = input.value;
  const phaseWritable = meeting?.phase === 'running' || meeting?.phase === 'paused';
  if (!text.trim() || Array.from(text).length > limit || pendingFull(pending, text) ||
      sending || connection !== 'live' || !phaseWritable) return;

  const previousId = pending.get(text);
  const id = previousId ?? messageId();
  pending.set(text, id);
  remember();
  sending = composer;
  submission += 1;
  let confirmed = false;
  const pausedSend = meeting?.phase === 'paused';
  const pendingItem = composer === questionComposer
    ? { id: 'local-' + id, kind: pausedSend ? 'reflection' : 'question', text, createdAt: Date.now(), authorName: profile?.name || '',
      ...(boundStudent?.avatar ? { authorAvatar: boundStudent.avatar } : {}),
      mine: true, participantCount: pausedSend ? 0 : 1, voted: false, pending: true }
    : null;
  if (pendingItem) {
    pendingLive = [...pendingLive.filter(item => item.id !== pendingItem.id), pendingItem];
    renderLiveFeed();
  }
  composers.forEach(updateComposer);
  showSendStatus(composer, '正在发送' + label + '…');

  try {
    onSent(await request(path, { clientMessageId: id, text }));
    confirmed = true;
    // 发送期间用户可能已开始输入下一条：只有输入框仍是刚发出的原文时才清空，
    // 否则保留新输入，避免连续发送时把下一条内容误清掉。
    if (input.value === text) {
      composer.draft = '';
      input.value = '';
      autoGrowComposer(composer);
    } else {
      composer.draft = input.value;
    }
    pending.delete(text);
    remember();
    showSendStatus(composer, (composer === questionComposer && pausedSend ? '心得' : label) + '已发送。', 1400);
    // 发送完成后主动失焦收起键盘：页面高度回到未输入时的状态，避免抬起的输入区遮挡刚发出的消息；
    // 若发送期间用户已接着输入下一条（输入框非空），保留焦点不打断连续输入。
    if (roomOpen && !input.readOnly && !input.value) input.blur();
    if (composer === questionComposer) {
      flashSent(composer);
      toast(pausedSend ? '心得已发送' : '已发送 · 同学可以点赞了');
    }
  } catch (error) {
    if (error instanceof RequestError && ([400, 409].includes(error.status) ||
        (!previousId && [403, 429].includes(error.status)))) {
      // An access rejection can arrive before the server checks a previous attempt.
      pending.delete(text);
      remember();
    }
    if (ended(error)) void recover();
    else if (error instanceof RequestError && error.status === 403) {
      connection = 'restricted';
      clearBackground();
      minutesDrawer.revoke();
      transcriptDrawer.revoke();
      frequentDrawer.revoke();
      studentProfileDrawer.revoke();
      classwork.revoke();
      questionnaire.revoke();
      captions.revoke();
      course.revoke();
      learner.suspend();
      showSendStatus(composer, '未收到发送确认，请在恢复连接后重试。');
      render();
    } else if (error instanceof RequestError && error.code === 'INTERACTION_PAUSED') {
      pauseObserved();
      showSendStatus(composer, '课间休息中，提问上课后再发；心得感悟可继续发送，草稿已保留。');
    } else if (error instanceof RequestError && [400, 409, 429].includes(error.status)) {
      showSendStatus(composer, error.message);
    } else {
      if (!(error instanceof RequestError)) {
        minutesDrawer.revoke();
        transcriptDrawer.revoke();
        frequentDrawer.revoke();
        studentProfileDrawer.revoke();
        captions.revoke();
        course.revoke();
        learner.suspend();
      }
      showSendStatus(composer, '发送结果未确认，草稿已保留。请重试。');
    }
  } finally {
    // 成功时保留乐观卡片，等下一轮 state 带回服务端记录后由 updateLive 精确替换，避免卡片闪退再出现。
    if (pendingItem && !confirmed && pendingLive.some(item => item.id === pendingItem.id)) {
      pendingLive = pendingLive.filter(item => item.id !== pendingItem.id);
      renderLiveFeed();
    }
    if (pendingItem && confirmed) {
      const localId = pendingItem.id;
      setTimeout(() => {
        if (!pendingLive.some(item => item.id === localId)) return;
        pendingLive = pendingLive.filter(item => item.id !== localId);
        renderLiveFeed();
      }, 4000);
    }
    sending = null;
    composers.forEach(updateComposer);
    void refresh();
  }
}

for (const composer of composers) {
  const { input, form } = composer;
  input.value = composer.draft;
  let composing = false;
  input.addEventListener('input', () => {
    composer.draft = input.value;
    remember();
    showSendStatus(composer, '');
    updateComposer(composer);
  });
  // 中文输入法选词上屏的回车不能误发：组合态期间忽略 Enter。
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; });
  // 键盘「发送」键/回车直接提交；Shift+Enter 保留换行。输入法组合态与 keyCode 229 一律放行给输入法。
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    if (composing || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (typeof form.requestSubmit === 'function') form.requestSubmit();
    else form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  // 点发送按钮不把焦点从输入框抢走：移动端键盘保持展开，连续发送不断档。
  if (composer.submit) composer.submit.addEventListener('mousedown', event => event.preventDefault());
  form.addEventListener('submit', event => void sendComposer(event, composer));
}
if (questionComposer.input) {
  questionComposer.input.addEventListener('focus', () => document.body.classList.add('is-composing'));
  questionComposer.input.addEventListener('blur', () => document.body.classList.remove('is-composing'));
}

if (minutesReplay) {
  minutesReplay.addEventListener('click', () => {
    if (!lastMinutesText || minutesContent.hidden) {
      toast('暂无可重播的纪要');
      return;
    }
    // 成文总结与纯文本均重新逐字呈现。
    const summaryData = minutesRevision !== undefined && minutesSummary && !minutesSummary.hidden
      ? lastSummaryData : null;
    if (summaryData) renderMinutesSummary(summaryData);
    else streamMinutesText(lastMinutesText, { reset: true });
    toast('正在重新播放纪要');
  });
}

const minutesDrawer = setupSidebar('minutes', () => void loadMinutes(), clearMinutesSidebar);
const frequentDrawer = setupSidebar('frequent', () => void loadFrequentPage(0), clearFrequentSidebar);

// 实录内联在「纪要」Tab：分段切换，不占独立弹层；版本号与 clear/revoke 语义沿用旧侧栏约定。
const transcriptDrawer = {
  trigger: { hidden: false },
  dialog: {
    get open() { return transcriptActive; },
    set scrollTop(_) { if (appMain) appMain.scrollTop = 0; },
  },
  apply(style) {
    const enabled = typeof style === 'string' && ['icons', 'text', 'cards'].includes(style);
    transcriptStyle = enabled ? style : '';
    transcriptDrawer.trigger.hidden = !enabled;
    if (transcriptEnabled !== enabled) {
      transcriptEnabled = enabled;
      if (!enabled) {
        transcriptActive = false;
        clearTranscriptSidebar();
      }
    }
    renderMinutesMode();
  },
  revoke() {
    transcriptVersion += 1;
    transcriptEnabled = false;
    transcriptActive = false;
    transcriptStyle = '';
    transcriptDrawer.trigger.hidden = true;
    clearTranscriptSidebar();
    renderMinutesMode();
  },
  get version() { return transcriptVersion; },
};

// 「我的」Tab：顶部头像与底部 Tab 都进入同一面板；档案数据按需首次读取，之后由版本号刷新纪要总结。
const studentProfileDrawer = {
  trigger: document.getElementById('student-profile-open'),
  dialog: {
    get open() { return activeTab === 'mine' && connection === 'live'; },
    set scrollTop(_) { if (appMain) appMain.scrollTop = 0; },
  },
  apply() {},
  setActive(next) {
    if (!next) return;
    if (!mineLoaded) {
      mineLoaded = true;
      void loadStudentProfile();
    }
  },
  revoke() {
    mineVersion += 1;
    mineLoaded = false;
    clearStudentProfile();
  },
  get version() { return mineVersion; },
};
transcriptPrevious.addEventListener('click', () => void loadTranscriptPage(transcriptPage - 1));
transcriptNext.addEventListener('click', () => void loadTranscriptPage(transcriptPage + 1));
frequentPrevious.addEventListener('click', () => void loadFrequentPage(frequentOffset - frequentPageSize));
frequentNext.addEventListener('click', () => void loadFrequentPage(frequentOffset + frequentPageSize));

const classworkTrigger = document.getElementById('classwork-open');
const classworkDialog = document.getElementById('classwork-sidebar');
const classworkCloseButton = document.getElementById('classwork-close');
const questionnaireTrigger = document.getElementById('questionnaire-open');
const questionnaireDialog = document.getElementById('questionnaire-sidebar');
const questionnaireCloseButton = document.getElementById('questionnaire-close');
const tabClassBadge = document.getElementById('tab-class-badge');
let classworkTabPending = 0;
let questionnaireTabPending = 0;

// 课堂 Tab 角标 = 待提交作业数 + 待填写问卷数（合并显示；由两侧 flush 回调共同重绘）。
function paintClassTabBadge() {
  if (!tabClassBadge) return;
  const classworkOn = !!classworkTrigger && !classworkTrigger.hidden;
  const questionnaireOn = !!questionnaireTrigger && !questionnaireTrigger.hidden;
  const total = (classworkOn ? classworkTabPending : 0) + (questionnaireOn ? questionnaireTabPending : 0);
  tabClassBadge.textContent = total ? String(total) : '';
  tabClassBadge.hidden = total === 0;
}

const classwork = setupClasswork({
  saved: saved.classwork, remember, request, messageId, closeEntry, onPaused: pauseObserved, refresh,
  openPanel: () => openClasswork(), RequestError, uuidPattern,
  onTabBadge: count => { classworkTabPending = count; paintClassTabBadge(); },
});

function openClasswork() {
  if (classworkTrigger.hidden || classworkDialog.open) return;
  classworkDialog.showModal();
  classworkCloseButton.focus({ preventScroll: true });
}

function closeClasswork() {
  if (!classworkDialog.open) return;
  closeFullPanel(classworkDialog, () => classworkTrigger.focus({ preventScroll: true }));
}

classworkTrigger.addEventListener('click', openClasswork);
classworkCloseButton.addEventListener('click', closeClasswork);
classworkDialog.addEventListener('cancel', event => { event.preventDefault(); closeClasswork(); });
classworkDialog.addEventListener('click', event => {
  if (event.target !== classworkDialog) return;
  const rect = classworkDialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeClasswork();
});

const questionnaire = setupQuestionnaire({
  request, closeEntry, refresh, RequestError, uuidPattern,
  onPending: count => { questionnaireTabPending = count; paintClassTabBadge(); },
  onOpen: () => openQuestionnaire(),
  onClose: () => closeQuestionnaire(),
});

function openQuestionnaire() {
  if (!questionnaireTrigger || questionnaireTrigger.hidden || questionnaireDialog.open) return;
  questionnaireDialog.showModal();
  questionnaireCloseButton.focus({ preventScroll: true });
  questionnaire.open();
}

function closeQuestionnaire() {
  if (!questionnaireDialog || !questionnaireDialog.open) return;
  closeFullPanel(questionnaireDialog, () => questionnaireTrigger.focus({ preventScroll: true }));
}

questionnaireTrigger.addEventListener('click', openQuestionnaire);
questionnaireCloseButton.addEventListener('click', closeQuestionnaire);
questionnaireDialog.addEventListener('cancel', event => { event.preventDefault(); closeQuestionnaire(); });
questionnaireDialog.addEventListener('click', event => {
  if (event.target !== questionnaireDialog) return;
  const rect = questionnaireDialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeQuestionnaire();
});

const admin = setupAdmin({ request, closeEntry, refresh, onPaused: pauseObserved, RequestError });
const adminTrigger = document.getElementById('admin-open');
const adminDialog = document.getElementById('admin-sidebar');
const adminCloseButton = document.getElementById('admin-close');

function openAdmin() {
  if (adminTrigger.hidden || adminDialog.open) return;
  adminDialog.showModal();
  adminCloseButton.focus({ preventScroll: true });
  admin.opened();
}

function closeAdmin() {
  if (!adminDialog.open) return;
  closeFullPanel(adminDialog, () => adminTrigger.focus({ preventScroll: true }));
}

adminTrigger.addEventListener('click', openAdmin);
adminCloseButton.addEventListener('click', closeAdmin);
adminDialog.addEventListener('cancel', event => { event.preventDefault(); closeAdmin(); });
adminDialog.addEventListener('click', event => {
  if (event.target !== adminDialog) return;
  const rect = adminDialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeAdmin();
});

const captions = setupCaptions({
  request, closeEntry, RequestError,
  canRead: () => connection === 'live' && token !== null && location.hash.slice(1) === invite,
});
const course = setupCourse({
  request, closeEntry, refresh, RequestError, uuidPattern, connectionStatus,
  canRead: () => pageActive && connection === 'live' && token !== null && location.hash.slice(1) === invite,
});
const studyCourse = setupStudyCourse({
  request, refresh, RequestError, uuidPattern, shareQuery: ticketQuery,
});
const learner = setupLearner({
  setupSidebar, request, messageId, closeEntry, refresh,
  onPaused: pauseObserved, RequestError,
});

const theme = matchMedia('(prefers-color-scheme: dark)');
function setTheme() {
  document.documentElement.dataset.theme = theme.matches ? 'dark' : 'light';
}
setTheme();
theme.addEventListener?.('change', setTheme);
window.addEventListener('pagehide', () => {
  pageActive = false;
  clearBackground();
  minutesDrawer.revoke(false);
  transcriptDrawer.revoke(false);
  frequentDrawer.revoke(false);
  studentProfileDrawer.revoke(false);
  classwork.revoke(false);
  questionnaire.revoke(false);
  captions.revoke();
  course.revoke(false);
  studyCourse.revoke();
  learner.suspend(false);
});
window.addEventListener('pageshow', event => {
  pageActive = true;
  if (event.persisted) void refresh();
});
window.addEventListener('hashchange', () => {
  connection = 'closed';
  applyAppearance();
  minutesDrawer.revoke(false);
  transcriptDrawer.revoke(false);
  frequentDrawer.revoke(false);
  studentProfileDrawer.revoke(false);
  classwork.revoke(false);
  questionnaire.revoke(false);
  captions.revoke();
  course.revoke(false);
  learner.revoke(false);
  location.reload();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    minutesDrawer.revoke(false);
    transcriptDrawer.revoke(false);
    captions.revoke();
    course.revoke(false);
    learner.suspend(false);
    } else void refresh();
});
window.addEventListener('offline', () => {
  minutesDrawer.revoke();
  transcriptDrawer.revoke();
  captions.revoke();
  course.revoke();
  learner.suspend();
});
window.addEventListener('online', () => void refresh());

// 锁定为单页、禁止双指捏合缩放：iOS Safari 10+ 忽略 viewport 的 user-scalable=no，
// 必须用 gesture* 事件兜底；touchmove 只拦多指，单指垂直滚动（纪要/全屏面板）保持可用。
(function lockViewportScale() {
  const cancel = (event) => event.preventDefault();
  ['gesturestart', 'gesturechange', 'gestureend'].forEach((type) => {
    document.addEventListener(type, cancel, { passive: false });
  });
  document.addEventListener('touchmove', (event) => {
    if (event.touches.length > 1) event.preventDefault();
  }, { passive: false });
})();


// ============================================================
// App 壳：顶部状态、4 Tab、现场实时流、欢迎卡、学伴回复
// ============================================================

function setTabHidden(name, hidden) {
  const button = tabButtons.find(btn => btn.dataset.tab === name);
  if (!button) return;
  button.hidden = hidden;
  const panel = tabPanels[name];
  if (panel && hidden) panel.hidden = true;
  if (hidden && activeTab === name) selectTab('live');
}

function selectTab(name, { focusPanel = false } = {}) {
  if (!tabs.includes(name)) return;
  const button = tabButtons.find(btn => btn.dataset.tab === name);
  if (!button || button.hidden) return;
  const visibleTabs = tabs.filter(tab => {
    const candidate = tabButtons.find(btn => btn.dataset.tab === tab);
    return candidate && !candidate.hidden;
  });
  const from = visibleTabs.indexOf(activeTab);
  const to = visibleTabs.indexOf(name);
  const direction = from >= 0 && to >= 0 && to < from ? 'back' : 'fwd';
  activeTab = name;
  document.body.dataset.tab = name;
  for (const tab of tabs) {
    const panel = tabPanels[tab];
    const tabButton = tabButtons.find(btn => btn.dataset.tab === tab);
    const selected = tab === name;
    if (panel) {
      panel.hidden = !selected;
      panel.classList.toggle('is-active', selected);
      if (selected) panel.dataset.dir = direction;
    }
    if (tabButton) {
      tabButton.setAttribute('aria-selected', String(selected));
      tabButton.tabIndex = selected ? 0 : -1;
    }
  }
  if (name === 'mine') studentProfileDrawer.setActive(true);
  if (name === 'minutes' && transcriptActive) void loadTranscriptPage(0);
  if (focusPanel) tabPanels[name]?.focus({ preventScroll: true });
  if (desktop) syncDesktopRoom(name);
  composers.forEach(updateComposer);
}

// 电脑布局下「现场」Tab 直接显示右栏现场房间：房间开合同步到当前 Tab，不写 history。
function syncDesktopRoom(name) {
  const next = name === 'live';
  if (roomOpen === next) return;
  roomOpen = next;
  homeUnread = 0;
  liveUnseenCount = 0;
  if (liveUnseenBtn) liveUnseenBtn.hidden = true;
  if (!next) {
    if (questionComposer.input && document.activeElement === questionComposer.input) questionComposer.input.blur();
  } else if (botState.enabled && botState.welcome && connection === 'live') {
    void request('welcome/ack', {}, { method: 'POST' }).catch(() => {});
  }
  syncRoom();
}

function syncShell() {
  updatePhaseChrome();
  syncTabs();
  renderMinutesMode();
  renderWelcome();
}

function updatePhaseChrome() {
  const phase = meeting?.phase || 'draft';
  document.body.dataset.phase = meeting ? phase : 'idle';
  document.body.dataset.connection = connection;
  if (gateLiveText) {
    gateLiveText.textContent = !meeting ? '等待上课'
      : phase === 'running' ? '直播中'
        : phase === 'paused' ? '课间休息'
          : phase === 'ended' ? '已结束' : '等待上课';
  }
  if (gateLive) gateLive.dataset.phase = meeting ? phase : 'draft';
  // 状态只在异常时以一条轻横幅出现：等待开始 / 课间 / 结束 / 断线重连。
  const message = bannerMessage();
  for (const banner of [homeBannerEl, liveBannerEl]) {
    if (!banner) continue;
    banner.textContent = message;
    banner.hidden = !message;
    banner.dataset.phase = meeting ? phase : 'idle';
    banner.dataset.connection = connection;
  }
}

function bannerMessage() {
  if (connection === 'closed') return closedMessage || '会议已结束或互动入口已关闭。';
  if (connection === 'offline' || connection === 'waiting' || connection === 'restricted' || connection === 'full') {
    return connectionMessages[connection] || '连接中断，正在重试。';
  }
  if (!meeting || connection !== 'live') return '';
  const phase = meeting.phase;
  if (phase === 'paused') return '课间休息中，可继续发送心得感悟；提问与点赞上课后恢复。';
  if (phase === 'ended') return '本场已结束，仍可查看纪要与总结。';
  if (phase === 'draft') return '等待主持人开始上课，可以先看看现场动态。';
  return '';
}

function syncTabs() {
  const classVisible = [classworkEntryEl, questionnaireEntryEl, learnerEntryEl, adminEntryEl].some(el => el && !el.hidden);
  const minutesVisible = minutesEnabled || transcriptEnabled;
  setTabHidden('minutes', !minutesVisible);
  setTabHidden('class', !classVisible);
  if (classEmptyEl) classEmptyEl.hidden = classVisible;
  if (activeTab === 'minutes' && !minutesVisible) selectTab('live');
  if (activeTab === 'class' && !classVisible) selectTab('live');
}

function renderMinutesMode() {
  if (!minutesTabsEl) return;
  minutesTabsEl.hidden = !transcriptEnabled;
  minutesTabsEl.dataset.style = transcriptStyle || 'cards';
  const showTranscript = transcriptEnabled && transcriptActive;
  if (minutesTabBtn) {
    minutesTabBtn.setAttribute('aria-selected', String(!showTranscript));
    minutesTabBtn.tabIndex = showTranscript ? -1 : 0;
  }
  if (transcriptTabBtn) {
    transcriptTabBtn.setAttribute('aria-selected', String(showTranscript));
    transcriptTabBtn.tabIndex = showTranscript ? 0 : -1;
  }
  if (minutesViewEl) minutesViewEl.hidden = showTranscript;
  if (transcriptViewEl) transcriptViewEl.hidden = !showTranscript;
}

function setMinutesMode(showTranscript) {
  if (showTranscript && !transcriptEnabled) return;
  if (transcriptActive === showTranscript) return;
  transcriptActive = showTranscript;
  renderMinutesMode();
  if (showTranscript) {
    transcriptPage = 0;
    void loadTranscriptPage(0);
  } else {
    transcriptRequest?.abort();
    transcriptRequest = null;
  }
}

// ---- 学伴欢迎卡 ----
function updateBot(next) {
  if (!next || typeof next !== 'object') return;
  const incoming = {
    enabled: next.enabled === true,
    name: typeof next.name === 'string' && next.name.trim() ? next.name.trim() : '鲁宝宝',
    replyEnabled: next.replyEnabled === true,
    welcome: next.welcome && typeof next.welcome.text === 'string' && next.welcome.text.trim()
      ? { authorName: typeof next.welcome.authorName === 'string' ? next.welcome.authorName : '', text: next.welcome.text }
      : null,
  };
  if (JSON.stringify(incoming) === JSON.stringify(botState)) return;
  botState = incoming;
  renderWelcome();
  // 首次拿到 bot 配置时 liveData 可能还没到：等 updateLive 到达后再渲染现场流，避免把初始条目误计为未读。
  if (liveData) renderLiveFeed();
  else renderHomeBotPreview();
}

function renderWelcome() {
  // 首页不再放弹层欢迎卡：鲁宝宝的最新动态以最多 3 行预览出现在「现场」Tab。
  renderHomeBotPreview();
}

function renderHomeBotPreview() {
  if (!homeBotPreview || !homeBotList) return;
  const rows = [];
  const botMessages = liveData && Array.isArray(liveData.botMessages) ? liveData.botMessages : [];
  for (const message of botMessages) {
    if (!message || typeof message.text !== 'string' || !message.text.trim()) continue;
    rows.push({
      id: message.id || '',
      tag: message.kind === 'summary' ? '小结' : message.kind === 'share' ? '观点'
        : message.kind === 'question' ? '提问' : '回应',
      text: message.text.trim(),
    });
  }
  if (!rows.length && botState.enabled && botState.welcome && botState.welcome.text.trim()) {
    rows.push({ id: 'welcome', tag: '欢迎', text: botState.welcome.text.trim() });
  }
  const recent = rows.slice(-3).reverse();
  homeBotPreview.hidden = recent.length === 0;
  const fragment = document.createDocumentFragment();
  for (const row of recent) {
    const li = document.createElement('li');
    li.className = 'home-bot-item';
    const tag = document.createElement('span');
    tag.className = 'home-bot-tag';
    tag.textContent = row.tag;
    const text = document.createElement('span');
    text.className = 'home-bot-text';
    text.textContent = row.text;
    li.append(tag, text);
    fragment.append(li);
  }
  homeBotList.replaceChildren(fragment);
}

function relativeTime(createdAt) {
  const stamp = Number(createdAt);
  if (!Number.isFinite(stamp) || stamp <= 0) return '';
  const age = Date.now() - stamp;
  if (age >= 0 && age < 60000) return '刚刚';
  if (age >= 0 && age < 3600000) return Math.floor(age / 60000) + ' 分钟前';
  return timeFormat.format(new Date(stamp));
}

/** 首页「现场」入口行：最新一条互动摘要 + 时间 + 未读数。 */
function renderHomeLiveEntry() {
  const items = liveCombinedItems();
  const last = items.length ? items[items.length - 1] : null;
  if (homeLiveSummary) {
    if (last) {
      const who = last.bot
        ? (last.authorName || botState.name || '鲁宝宝')
        : (last.authorName || (last.mine ? (profile?.name?.trim() || '我') : '同学'));
      const text = String(last.text || '').replace(/\s+/g, ' ').trim();
      homeLiveSummary.textContent = who + '：' + text;
    } else homeLiveSummary.textContent = '还没有互动，进来说第一句';
  }
  if (homeLiveTime) {
    if (last && Number.isFinite(last.createdAt)) {
      homeLiveTime.dateTime = new Date(last.createdAt).toISOString();
      homeLiveTime.textContent = relativeTime(last.createdAt);
    } else {
      homeLiveTime.removeAttribute('datetime');
      homeLiveTime.textContent = '';
    }
  }
  if (homeLiveUnread) {
    homeLiveUnread.hidden = homeUnread === 0;
    homeLiveUnread.textContent = homeUnread > 99 ? '99+' : String(homeUnread);
  }
  renderDeskChrome();
}

function dismissWelcome(ack) {
  clearTimeout(welcomeTimer);
  welcomeTimer = 0;
  const welcome = botState.enabled ? botState.welcome : null;
  if (ack && welcome && connection === 'live') {
    void request('welcome/ack', {}, { method: 'POST' }).catch(() => {});
  }
  if (welcomeCardEl) welcomeCardEl.hidden = true;
}

// ---- 现场实时流 ----
function heartIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M12 20s-7-4.35-7-10a4 4 0 0 1 7-2.65A4 4 0 0 1 19 10c0 5.65-7 10-7 10Z');
  svg.append(path);
  return svg;
}

/** 姓名小胶囊：与正文拉开层级（字号更小、带胶囊底）。 */
function namePill(text, extraClass) {
  const span = document.createElement('span');
  span.className = 'feed-name' + (extraClass ? ' ' + extraClass : '');
  span.textContent = text;
  return span;
}

function timeNode(createdAt) {
  const time = document.createElement('time');
  time.className = 'feed-time';
  time.dateTime = new Date(createdAt).toISOString();
  const age = Date.now() - createdAt;
  time.textContent = age >= 0 && age < 60000 ? '刚刚' : timeFormat.format(new Date(createdAt));
  return time;
}

/** 气泡正文：鲁宝宝回复开头的 @提问人 用蓝色提及片段，其余保持原文。 */
function feedTextElement(item) {
  const body = document.createElement('p');
  body.className = 'feed-text';
  if (item.kind === 'welcome') {
    const match = /^(欢迎)(@[^\s@]+?)(进入[\s\S]*)$/.exec(String(item.text || '').trim());
    if (match) {
      const mention = document.createElement('span');
      mention.className = 'feed-mention';
      mention.textContent = match[2];
      body.append(document.createTextNode(match[1]), mention, document.createTextNode(match[3]));
      return body;
    }
  }
  if (item.kind === 'reply') {
    const match = /^@([^\s@]+)\s+([\s\S]+)$/.exec(String(item.text || '').trim());
    if (match) {
      const mention = document.createElement('span');
      mention.className = 'feed-mention';
      mention.textContent = '@' + match[1];
      body.append(mention, document.createTextNode(' ' + match[2]));
      return body;
    }
  }
  body.textContent = item.text;
  return body;
}

function appendBotNote(parent, message) {
  const note = document.createElement('p');
  note.className = 'feed-bot-note';
  note.textContent = message;
  parent.append(note);
}

/** 鲁宝宝正在组织回复时的临时气泡（左侧，与鲁宝宝消息同款图标与胶囊）。 */
function botTypingCard() {
  const li = document.createElement('li');
  li.className = 'feed-item feed-item-bot feed-item-typing';
  const head = document.createElement('div');
  head.className = 'feed-meta';
  head.append(speakerAvatarElement('', { bot: true }), namePill(botState.name || '鲁宝宝', 'feed-name-bot'));
  const bubble = document.createElement('div');
  bubble.className = 'feed-bubble feed-bubble-typing';
  const dots = document.createElement('span');
  dots.className = 'feed-dots';
  dots.setAttribute('aria-hidden', 'true');
  dots.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
  const label = document.createElement('span');
  label.textContent = '正在想…';
  bubble.append(dots, label);
  li.append(head, bubble);
  return li;
}

/** 鲁宝宝的独立发言：左侧拟态图标 + 姓名胶囊（阶段小结加「小结」标记）+ 气泡。 */
function botCard(item, isNew) {
  const li = document.createElement('li');
  const isSummary = item.kind === 'summary';
  li.className = 'feed-item feed-item-bot' + (isSummary ? ' is-summary' : '') + (isNew ? ' is-new' : '');
  li.dataset.kind = item.kind;
  if (item.id) li.dataset.id = item.id;
  const head = document.createElement('div');
  head.className = 'feed-meta';
  head.append(speakerAvatarElement('', { bot: true }));
  head.append(namePill(String(item.authorName || '').trim() || '鲁宝宝', 'feed-name-bot'));
  const tagLabel = isSummary ? '小结'
    : item.kind === 'share' ? '观点'
      : item.kind === 'question' ? '提问'
        : item.kind === 'welcome' ? '欢迎' : '';
  if (tagLabel) {
    const tag = document.createElement('span');
    tag.className = 'feed-tag';
    tag.textContent = tagLabel;
    head.append(tag);
  }
  if ((item.kind === 'share' || item.kind === 'question') && Number.isFinite(item.atMs) && item.atMs >= 0) {
    const total = Math.max(0, Math.round(item.atMs / 1000));
    const at = document.createElement('span');
    at.className = 'feed-tag-time';
    at.textContent = String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
    head.append(at);
  }
  if (Number.isFinite(item.createdAt) && item.createdAt > 0) head.append(timeNode(item.createdAt));
  li.append(head);
  const bubble = document.createElement('div');
  bubble.className = 'feed-bubble' + (item.kind === 'summary' ? ' feed-bubble-summary' : '');
  bubble.append(feedTextElement(item));
  li.append(bubble);
  return li;
}

function liveCard(item, isNew, replied) {
  if (item.bot) return botCard(item, isNew);
  const li = document.createElement('li');
  li.className = 'feed-item' + (isNew ? ' is-new' : '') + (item.pending ? ' is-pending' : '');
  li.dataset.kind = item.kind;
  if (item.mine) li.dataset.mine = 'true';
  if (item.id && !item.pending) li.dataset.id = item.id;

  const displayName = (typeof item.authorName === 'string' && item.authorName.trim())
    || (item.mine ? (profile?.name?.trim() || '我') : '同学');
  const head = document.createElement('div');
  head.className = 'feed-meta';
  head.append(speakerAvatarElement(displayName, { asset: item.authorAvatar }), namePill(displayName + (item.mine ? '（我）' : '')));
  if (item.pending) {
    const sending = document.createElement('span');
    sending.className = 'feed-sending';
    const spinner = document.createElement('span');
    spinner.className = 'feed-spin';
    spinner.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'sr-only';
    label.textContent = '正在发送';
    sending.append(spinner, label);
    head.append(sending);
  } else if (Number.isFinite(item.createdAt)) {
    head.append(timeNode(item.createdAt));
  }
  li.append(head);

  const bubble = document.createElement('div');
  bubble.className = 'feed-bubble';
  const body = document.createElement('p');
  body.className = 'feed-text';
  body.textContent = item.text;
  bubble.append(body);
  if (Array.from(String(item.text || '')).length > 70) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'feed-more';
    more.dataset.more = '1';
    more.setAttribute('aria-expanded', 'false');
    more.textContent = '展开全文';
    bubble.append(more);
  }
  li.append(bubble);

  if ((item.kind === 'question' || item.kind === 'reflection') && !item.pending) {
    const foot = document.createElement('div');
    foot.className = 'feed-foot';
    const unit = item.kind === 'reflection' ? '点赞' : '关注';
    // 提问的支持人数按「提问者 ∪ 点赞者」去重（≥1）；心得按点赞人数计（0 起）。
    const count = item.kind === 'reflection'
      ? Math.max(0, Number.isFinite(item.participantCount) ? item.participantCount : 0)
      : Math.max(1, Number.isFinite(item.participantCount) ? item.participantCount : 1);
    // 自己的提问/心得同样可以点赞/取消点赞。
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'feed-like';
    button.dataset.id = item.id;
    button.dataset.text = item.text;
    button.dataset.unit = unit;
    button.setAttribute('aria-pressed', String(!!item.voted));
    button.setAttribute('aria-label', (item.voted ? '取消点赞：' : '点赞：') + item.text + '，当前 ' + count + ' 人' + unit);
    const num = document.createElement('span');
    num.className = 'feed-like-count';
    num.textContent = String(count);
    button.append(heartIcon(), num);
    foot.append(button);
    li.append(foot);
  }

  const wrap = document.createDocumentFragment();
  wrap.append(li);
  if (item.kind === 'question' && !item.pending) {
    const answered = replied.has(item.id);
    if (item.awaitingBot && !answered) {
      const age = Date.now() - (item.createdAt || 0);
      if (age < 10000) wrap.append(botTypingCard());
      else if (item.mine) appendBotNote(li, '鲁宝宝暂时没有答上来，可以先听听其他同学的想法。');
    } else if (item.botStatus === 'failed' && item.mine) {
      appendBotNote(li, '鲁宝宝暂时没有答上来，可以先听听其他同学的想法。');
    }
  }
  return wrap;
}

function liveCombinedItems() {
  const server = liveData && Array.isArray(liveData.items) ? liveData.items : [];
  const bots = liveData && Array.isArray(liveData.botMessages) ? liveData.botMessages : [];
  const merged = [];
  // 欢迎气泡作为流首（kind: welcome）：不再用弹层卡遮挡内容，进入房间后即 ack。
  if (botState.enabled && botState.welcome && botState.welcome.text.trim()) {
    merged.push({
      id: 'welcome', bot: true, kind: 'welcome',
      authorName: botState.name || '鲁宝宝', text: botState.welcome.text.trim(), createdAt: -1,
    });
  }
  for (const item of server) merged.push(item);
  // 鲁宝宝的回复 / 小结 / 主动观点与提问是独立发言：按 createdAt 与同学发言合并成一条时间流（旧 → 新）。
  for (const message of bots) {
    if (!message || typeof message.text !== 'string' || !message.text.trim()) continue;
    merged.push({
      id: message.id, bot: true,
      kind: ['summary', 'share', 'question'].includes(message.kind) ? message.kind : 'reply',
      authorName: message.authorName || botState.name || '鲁宝宝', text: message.text,
      createdAt: message.createdAt, questionId: message.questionId,
      ...(Number.isFinite(message.atMs) ? { atMs: message.atMs } : {}),
    });
  }
  merged.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  return pendingLive.length ? [...merged, ...pendingLive] : merged;
}

function scheduleBotPending(items) {
  clearTimeout(botPendingTimer);
  botPendingTimer = 0;
  const now = Date.now();
  let soonest = Infinity;
  for (const item of items) {
    if (!item || item.pending || !item.awaitingBot || item.botReply || item.botStatus) continue;
    const remain = (item.createdAt || 0) + 10000 - now;
    if (remain > 0) soonest = Math.min(soonest, remain);
  }
  if (soonest === Infinity) return;
  botPendingTimer = setTimeout(() => {
    botPendingTimer = 0;
    renderLiveFeed();
  }, soonest + 60);
}

function renderLiveFeed() {
  renderHomeBotPreview();
  updateRaiseUI();
  if (!liveFeedEl) return;
  const items = liveCombinedItems();
  const previous = new Set(liveIds);
  const added = new Set(items.filter(item => !previous.has(item.id)).map(item => item.id));
  const first = !liveRendered;
  const main = roomOpen ? roomMain : null;
  const near = first || !main || (main.scrollHeight - main.scrollTop - main.clientHeight <= 140);
  const fragment = document.createDocumentFragment();
  const replied = new Set();
  for (const item of items) {
    if (item.bot && item.kind === 'reply' && item.questionId) replied.add(item.questionId);
  }
  for (const item of items) fragment.append(liveCard(item, added.has(item.id), replied));
  liveFeedEl.replaceChildren(fragment);
  liveIds = items.map(item => item.id);
  if (liveEmptyEl) liveEmptyEl.hidden = items.length > 0;
  scheduleBotPending(items);
  if (first) {
    liveRendered = true;
    liveUnseenCount = 0;
    if (liveUnseenBtn) liveUnseenBtn.hidden = true;
    if (roomOpen && main) {
      requestAnimationFrame(() => { if (main && roomOpen) main.scrollTop = main.scrollHeight; });
    }
    renderHomeLiveEntry();
    return;
  }
  if (added.size && !roomOpen) {
    // 不在房间里：新互动累计到首页入口的未读数，不打扰其它 Tab。
    homeUnread += added.size;
  } else if (near) {
    if (liveUnseenCount || (liveUnseenBtn && !liveUnseenBtn.hidden)) {
      liveUnseenCount = 0;
      if (liveUnseenBtn) liveUnseenBtn.hidden = true;
    }
    if (added.size && roomOpen && main) {
      requestAnimationFrame(() => {
        if (main && roomOpen) main.scrollTo({ top: main.scrollHeight, behavior: reduceMotion() ? 'auto' : 'smooth' });
      });
    }
  } else if (added.size) {
    liveUnseenCount += added.size;
    if (liveUnseenBtn) {
      liveUnseenBtn.hidden = false;
      liveUnseenBtn.textContent = liveUnseenCount + ' 条新互动 ↓';
    }
  }
  renderHomeLiveEntry();
}

function updateLive(next) {
  if (!next || !Array.isArray(next.items)) return;
  if (pendingLive.length) {
    const settled = pendingLive
      .filter(pending => next.items.some(item => item && item.mine === true && item.text === pending.text))
      .map(pending => pending.id);
    if (settled.length) pendingLive = pendingLive.filter(item => !settled.includes(item.id));
  }
  liveData = {
    revision: next.revision,
    items: next.items,
    votedIds: Array.isArray(next.votedIds) ? next.votedIds : [],
    botMessages: Array.isArray(next.botMessages) ? next.botMessages : [],
    raises: Array.isArray(next.raises) ? next.raises : [],
    raiseEnabled: next.raiseEnabled === true,
  };
  const signature = JSON.stringify([
    next.items.map(item => [item.id, item.kind, item.text, item.authorName || '', item.authorAvatar || '', item.mine === true,
      item.participantCount ?? 0, item.voted === true, item.botReply?.authorName || '', item.botReply?.text || '',
      item.botStatus || '', item.awaitingBot === true]),
    (next.botMessages || []).map(message => [message.id, message.kind, message.authorName || '', message.text || '',
      message.createdAt || 0, message.questionId || '']),
    pendingLive.map(item => item.id),
    liveData.raises.map(item => [item.participantId, item.authorName || '', item.authorAvatar || '', item.raisedAt || 0, item.mine === true]),
    liveData.raiseEnabled,
  ]);
  if (signature === liveSignature) return;
  liveSignature = signature;
  renderLiveFeed();
}

/** 举手按钮与房间标题行「举手 N」胶囊：状态以服务端 live.raises / raiseEnabled 为准（内化为现场基础能力）。 */
function updateRaiseUI() {
  const enabled = connection === 'live' && !!meeting && liveData?.raiseEnabled === true;
  const raises = liveData && Array.isArray(liveData.raises) ? liveData.raises : [];
  const index = raises.findIndex(item => item && item.mine === true);
  const raised = index >= 0;
  if (raiseBar) {
    raiseBar.hidden = !enabled || raises.length === 0;
    raiseBar.textContent = enabled && raises.length
      ? '举手 ' + raises.length + (raised ? ' · 你第 ' + (index + 1) + ' 位' : '')
      : '';
  }
  if (!raiseButton) return;
  raiseButton.hidden = !enabled;
  if (!enabled) {
    raiseButton.disabled = true;
    return;
  }
  raiseButton.disabled = meeting?.phase !== 'running' || raisePending;
  raiseButton.dataset.raised = raised ? 'true' : 'false';
  raiseButton.setAttribute('aria-pressed', String(raised));
  raiseButton.setAttribute('aria-label', raised ? '放下举手，已举手第 ' + (index + 1) + ' 位' : '举手提问');
  if (raiseLabel) {
    raiseLabel.hidden = !raised;
    raiseLabel.textContent = raised ? '已举手 · 第 ' + (index + 1) + ' 位' : '';
  }
}

async function toggleRaise() {
  if (raisePending || connection !== 'live' || !meeting || meeting.phase !== 'running') return;
  if (liveData?.raiseEnabled !== true) return;
  if (!(profile?.name?.trim() || boundStudent)) {
    toast('请先选择身份');
    return;
  }
  const current = Array.isArray(liveData.raises) ? liveData.raises.find(item => item && item.mine === true) : null;
  raisePending = true;
  updateRaiseUI();
  try {
    const result = await request('raise', { raised: !current }, { method: 'PUT' });
    // 状态以服务端队列为准：本次响应即时回显，下一轮 state 轮询继续校准。
    if (liveData && result && Array.isArray(result.raises)) {
      liveData = { ...liveData, raises: result.raises };
    }
    toast(current ? '已放下举手' : (result?.position ? '已举手 · 第 ' + result.position + ' 位' : '已举手'));
  } catch (error) {
    if (ended(error)) {
      void recover();
    } else if (error instanceof RequestError && error.code === 'INTERACTION_PAUSED') {
      pauseObserved();
      toast('课间休息中，上课后可举手。');
    } else if (error instanceof RequestError && error.code === 'INTERACTION_RAISE_DISABLED') {
      toast('老师未开启举手提问。');
      void refresh();
    } else if (error instanceof RequestError && error.status === 403) {
      toast(error.message || '请先选择身份。');
    } else if (error instanceof RequestError && [400, 409, 410].includes(error.status)) {
      toast(error.message || '举手未成功，请重试。');
    } else {
      toast('举手未成功，请重试。');
    }
  } finally {
    raisePending = false;
    updateRaiseUI();
  }
}

function resetLiveAndBot() {
  myMessages = [];
  liveData = null;
  liveSignature = '';
  liveIds = [];
  liveUnseenCount = 0;
  liveRendered = false;
  pendingLive = [];
  botState = { enabled: false, name: '鲁宝宝', replyEnabled: false, welcome: null };
  clearTimeout(welcomeTimer);
  welcomeTimer = 0;
  clearTimeout(botPendingTimer);
  botPendingTimer = 0;
  if (welcomeCardEl) welcomeCardEl.hidden = true;
  if (liveFeedEl) liveFeedEl.replaceChildren();
  if (liveEmptyEl) liveEmptyEl.hidden = false;
  if (liveUnseenBtn) liveUnseenBtn.hidden = true;
  homeUnread = 0;
  renderHomeLiveEntry();
  renderHomeBotPreview();
  updateRaiseUI();
}

function paintLike(button, voted, count, unit = '关注') {
  button.setAttribute('aria-pressed', String(voted));
  button.setAttribute('aria-label', (voted ? '取消点赞：' : '点赞：') + (button.dataset.text || '')
    + '，当前 ' + count + ' 人' + unit);
  const num = button.querySelector('.feed-like-count');
  if (num) num.textContent = String(count);
  button.classList.remove('is-bump');
  void button.offsetWidth;
  if (voted) button.classList.add('is-bump');
}

async function voteLive(questionId, button) {
  const item = liveData?.items?.find(entry => entry.id === questionId);
  if (!item || button.disabled) return;
  if (connection !== 'live') { toast('连接中断，请稍后重试。'); return; }
  if (meeting?.phase !== 'running') {
    toast(meeting?.phase === 'paused' ? '课间休息中，上课后可点赞。' : '上课后才能点赞。');
    return;
  }
  const wasVoted = item.voted === true;
  const nextVoted = !wasVoted;
  const unit = item.kind === 'reflection' ? '点赞' : '关注';
  const isReflection = item.kind === 'reflection';
  const previousCount = isReflection
    ? Math.max(0, Number.isFinite(item.participantCount) ? item.participantCount : 0)
    : Math.max(1, Number.isFinite(item.participantCount) ? item.participantCount : 1);
  // 提问者本身已计入支持者：自己的提问点赞/取消只改心形态，不让人数重复加一；心得点赞按实际点赞人数增减。
  const nextCount = isReflection
    ? Math.max(0, previousCount + (nextVoted ? 1 : -1))
    : item.mine ? previousCount : Math.max(1, previousCount + (nextVoted ? 1 : -1));
  item.voted = nextVoted;
  item.participantCount = nextCount;
  paintLike(button, nextVoted, nextCount, unit);
  button.disabled = true;
  try {
    await request('questions/' + questionId + '/vote', { voted: nextVoted });
    if (liveData) {
      const ids = new Set(liveData.votedIds || []);
      if (nextVoted) ids.add(questionId); else ids.delete(questionId);
      liveData.votedIds = [...ids];
    }
    toast(nextVoted ? '已点赞 · 同步到大屏' : '已取消点赞');
  } catch (error) {
    item.voted = wasVoted;
    item.participantCount = previousCount;
    paintLike(button, wasVoted, previousCount, unit);
    if (liveData) {
      const ids = new Set(liveData.votedIds || []);
      if (wasVoted) ids.add(questionId); else ids.delete(questionId);
      liveData.votedIds = [...ids];
    }
    if (lostIdentity(error)) void recover();
    else if (error instanceof RequestError && error.code === 'INTERACTION_PAUSED') {
      pauseObserved();
      toast('课间休息中，上课后可点赞。');
    } else toast('点赞未成功，请重试');
  } finally {
    button.disabled = false;
  }
}

function setFeedFilter(filter) {
  if (filter !== 'latest' && filter !== 'hot') return;
  if (feedFilter === filter) return;
  feedFilter = filter;
  if (livePanel) livePanel.hidden = filter !== 'latest';
  if (hotPanel) hotPanel.hidden = filter !== 'hot';
  for (const [button, value] of [[feedLatestBtn, 'latest'], [feedHotBtn, 'hot']]) {
    if (!button) continue;
    const selected = value === filter;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
  if (filter === 'hot') {
    void loadFrequentMain(true);
    void loadHotReflections(true);
  } else if (roomOpen && roomMain) {
    requestAnimationFrame(() => { if (roomMain) roomMain.scrollTop = roomMain.scrollHeight; });
  }
}

// ---- 首页 / 现场房间路由与键盘适配 ----
// --app-height 由 visualViewport 驱动：软键盘弹出时房间壳与输入框一起收进可视区，
// 输入框始终贴在键盘上沿（超过宿主未实现 interactive-widget 的机型也能生效）。
function syncViewportHeight() {
  const viewport = window.visualViewport;
  const height = viewport ? viewport.height : window.innerHeight;
  if (Number.isFinite(height) && height > 0) {
    document.documentElement.style.setProperty('--app-height', Math.round(height) + 'px');
  }
  if (viewport) {
    document.documentElement.style.setProperty('--app-offset-top', Math.round(viewport.offsetTop || 0) + 'px');
  }
  // 键盘高度变化：原本贴着底部时保持贴底；iOS 页面被顶起时拉回壳顶对齐可视区。
  if (roomOpen && roomMain) {
    const near = roomMain.scrollHeight - roomMain.scrollTop - roomMain.clientHeight <= 140;
    if (near) requestAnimationFrame(() => { if (roomOpen && roomMain) roomMain.scrollTop = roomMain.scrollHeight; });
  }
  if (roomOpen && viewport && viewport.offsetTop > 0) window.scrollTo(0, 0);
}
function syncRoom() {
  document.body.dataset.view = roomOpen ? 'room' : 'home';
  if (homeShell) homeShell.hidden = roomOpen && !desktop;
  if (roomView) {
    roomView.hidden = !roomOpen;
    roomView.classList.toggle('is-open', roomOpen);
  }
  composers.forEach(updateComposer);
  if (roomOpen) {
    renderLiveFeed();
    requestAnimationFrame(() => {
      if (!roomOpen || !roomMain) return;
      roomMain.scrollTop = roomMain.scrollHeight;
    });
  }
}
function openRoom() {
  if (roomOpen || desktop) return;
  if (connection !== 'live' || !meeting) return;
  roomOpen = true;
  homeUnread = 0;
  liveUnseenCount = 0;
  if (liveUnseenBtn) liveUnseenBtn.hidden = true;
  // 欢迎气泡渲染即确认投递：下一轮 state 不再返回 welcome。
  if (botState.enabled && botState.welcome && connection === 'live') {
    void request('welcome/ack', {}, { method: 'POST' }).catch(() => {});
  }
  try {
    window.history.pushState({ ...(window.history.state || {}), room: true }, '', location.href);
  } catch { /* 内嵌浏览器可能拒绝 pushState：退化为内存内切换 */ }
  syncRoom();
  renderHomeLiveEntry();
  // 进入现场保持内容优先：焦点给房间标题（不弹软键盘），只有学生主动点输入框才拉起输入界面。
  if (questionComposer.input && document.activeElement === questionComposer.input) questionComposer.input.blur();
  if (roomTitle) roomTitle.focus({ preventScroll: true });
}
function closeRoom({ fromHistory = false } = {}) {
  if (!roomOpen || desktop) return;
  roomOpen = false;
  liveUnseenCount = 0;
  if (liveUnseenBtn) liveUnseenBtn.hidden = true;
  // 返回首页时收起键盘，避免输入法停留在已隐藏的房间页上。
  if (questionComposer.input && document.activeElement === questionComposer.input) questionComposer.input.blur();
  syncRoom();
  if (!fromHistory && window.history.state && window.history.state.room) {
    window.history.back();
  } else if (homeLiveEntry) {
    homeLiveEntry.focus({ preventScroll: true });
  }
}
window.addEventListener('popstate', () => {
  if (desktop || !roomOpen) return;
  closeRoom({ fromHistory: true });
});
window.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || desktop || !roomOpen) return;
  if (document.querySelector('dialog[open]')) return;
  event.preventDefault();
  closeRoom();
});

// 断点切换：电脑布局左栏显示课件、现场常驻「现场」Tab；回到手机布局回到首页壳。
function applyLayoutMode() {
  const next = desktopQuery.matches;
  if (next === desktop) return;
  desktop = next;
  document.body.dataset.layout = desktop ? 'desktop' : 'mobile';
  if (desktop) {
    const nextRoom = activeTab === 'live';
    if (roomOpen && !nextRoom && questionComposer.input && document.activeElement === questionComposer.input) {
      questionComposer.input.blur();
    }
    roomOpen = nextRoom;
  } else {
    roomOpen = false;
    liveUnseenCount = 0;
    if (liveUnseenBtn) liveUnseenBtn.hidden = true;
  }
  studyCourse.setDesktop(desktop);
  syncRoom();
  renderDeskChrome();
}
desktopQuery.addEventListener?.('change', applyLayoutMode);

// ---- App 壳事件绑定 ----
for (const button of tabButtons) {
  button.addEventListener('click', () => selectTab(button.dataset.tab));
  button.addEventListener('keydown', event => {
    const visible = tabButtons.filter(btn => !btn.hidden);
    const current = visible.indexOf(button);
    if (current < 0) return;
    let next = current;
    if (event.key === 'ArrowRight' || (desktop && event.key === 'ArrowDown')) next = (current + 1) % visible.length;
    else if (event.key === 'ArrowLeft' || (desktop && event.key === 'ArrowUp')) next = (current - 1 + visible.length) % visible.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = visible.length - 1;
    else return;
    event.preventDefault();
    visible[next].focus({ preventScroll: true });
    selectTab(visible[next].dataset.tab);
  });
}
if (studentProfileDrawer.trigger) {
  studentProfileDrawer.trigger.addEventListener('click', () => selectTab('mine'));
}
if (deskMe) deskMe.addEventListener('click', () => openIdentity(false));
if (deskOverview) {
  deskOverview.addEventListener('click', event => {
    const trigger = event.target instanceof Element ? event.target.closest('[data-desk-go]') : null;
    if (!trigger) return;
    const go = trigger.dataset.deskGo;
    if (go === 'classwork') {
      if (classworkTrigger && !classworkTrigger.hidden) classworkTrigger.click();
      else selectTab('class');
    } else if (go === 'questionnaire') {
      if (questionnaireTrigger && !questionnaireTrigger.hidden) questionnaireTrigger.click();
      else selectTab('class');
    } else if (go === 'live' || go === 'minutes' || go === 'mine') {
      selectTab(go);
    }
  });
}
if (homeLiveEntry) homeLiveEntry.addEventListener('click', openRoom);
if (roomBack) roomBack.addEventListener('click', () => closeRoom());
// 「我的」本场分组行：复用课堂 Tab 既有入口与抽屉，不重复实现。
if (mineClasswork) {
  mineClasswork.addEventListener('click', () => {
    if (classworkTrigger && !classworkTrigger.hidden) classworkTrigger.click();
  });
}
if (mineQuestionnaire) {
  mineQuestionnaire.addEventListener('click', () => {
    if (questionnaireTrigger && !questionnaireTrigger.hidden) questionnaireTrigger.click();
  });
}
if (mineLearner) {
  mineLearner.addEventListener('click', () => {
    if (learnerEntryEl && !learnerEntryEl.hidden) learnerEntryEl.click();
  });
}
if (mineMinutes) mineMinutes.addEventListener('click', () => selectTab('minutes'));
if (welcomeCloseBtn) welcomeCloseBtn.addEventListener('click', () => dismissWelcome(true));
if (raiseButton) raiseButton.addEventListener('click', () => void toggleRaise());
if (liveUnseenBtn) {
  liveUnseenBtn.addEventListener('click', () => {
    liveUnseenCount = 0;
    liveUnseenBtn.hidden = true;
    if (roomMain) roomMain.scrollTo({ top: roomMain.scrollHeight, behavior: reduceMotion() ? 'auto' : 'smooth' });
  });
}
if (liveFeedEl) {
  liveFeedEl.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const more = target.closest('.feed-more');
    if (more) {
      const item = more.closest('.feed-item');
      if (!item) return;
      const expanded = item.dataset.expanded === 'true';
      if (expanded) delete item.dataset.expanded; else item.dataset.expanded = 'true';
      more.setAttribute('aria-expanded', String(!expanded));
      more.textContent = expanded ? '展开全文' : '收起';
      return;
    }
    const like = target.closest('.feed-like[data-id]');
    if (like) void voteLive(like.dataset.id, like);
  });
}
if (roomMain) {
  roomMain.addEventListener('scroll', () => {
    if (!roomOpen || !liveUnseenCount) return;
    if (roomMain.scrollHeight - roomMain.scrollTop - roomMain.clientHeight <= 140) {
      liveUnseenCount = 0;
      if (liveUnseenBtn) liveUnseenBtn.hidden = true;
    }
  }, { passive: true });
}
for (const [button, value] of [[feedLatestBtn, 'latest'], [feedHotBtn, 'hot']]) {
  if (!button) continue;
  button.addEventListener('click', () => setFeedFilter(value));
  button.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const other = value === 'latest' ? feedHotBtn : feedLatestBtn;
    if (!other) return;
    other.focus({ preventScroll: true });
    setFeedFilter(value === 'latest' ? 'hot' : 'latest');
  });
}
for (const [button, show] of [[minutesTabBtn, false], [transcriptTabBtn, true]]) {
  if (!button) continue;
  button.addEventListener('click', () => setMinutesMode(show));
  button.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const other = show ? minutesTabBtn : transcriptTabBtn;
    if (!other || other.hidden) return;
    other.focus({ preventScroll: true });
    setMinutesMode(!show);
  });
}

renderDeskChrome();
selectTab(activeTab);
renderMinutesMode();
syncViewportHeight();
window.addEventListener('resize', syncViewportHeight);
window.addEventListener('orientationchange', syncViewportHeight);
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', syncViewportHeight);
  window.visualViewport.addEventListener('scroll', syncViewportHeight);
}
syncRoom();

if (validInvite) {
  // 扫码进来的第一屏必须是身份门（登录界面），互动壳在身份确认前锁住；
  // 等 join / state 返回后再按服务端身份决定停留选名或走门内「已确认身份」过渡。
  document.body.dataset.identityGate = 'required';
  openIdentity(true);
  void refresh();
} else closeEntry('缺少有效的互动码，请扫描主持人提供的二维码。');
