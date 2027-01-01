/**
 * H5 课件桥接脚本：注入到 `?h5bridge=1` 下发的单文件 HTML 内（沙箱不透明源、CSP 不变）。
 * 职责：把讲台的翻页键盘 / 四向滑动 / 点击分区转为 H5 内可识别的翻页动作，
 * 并在 H5 主动定义 `window.mylubaobaoCourse = { next, prev, page, count, goToPage }` 时回传页码。
 * 没有协议的普通长页 H5 按「一屏一页」滚动分屏翻页，并回传当前屏与总屏数（供讲台/控台页码同步）。
 * 设计说明见 docs/plans/2026-12-29-h5-courseware-paging.md。
 */
export const h5BridgeMarker = 'data-mylubaobao-h5-bridge';

// H5 课件是用户上传的页面，靠 sandbox 把它压进不透明源：
// 即使有人在地址栏直接打开，脚本也拿不到本站 cookie / localStorage，也调不到本站接口。
// 只放开内联脚本样式与 data/blob 资源，不放开任何网络请求（单文件 H5 不需要）。
export const htmlCoursePolicy = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: blob:; " +
  "style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data: blob:";

const bridgeSource = `(function () {
  'use strict';
  var HOST = 'mylubaobao-h5-host';
  var CHILD = 'mylubaobao-h5';
  var active = false;
  var synthetic = typeof WeakSet === 'function' ? new WeakSet() : null;
  var pointerStart = null;
  var suppressClickUntil = 0;
  // 无协议且不足一屏的固定分页 H5：桥接自己派发方向键翻页，用它记住逻辑页，
  // 让控台/讲台的 go-page 能按差值补齐方向键次数（不上报假页码）。
  var logicalPage = 1;
  var pageKeys = { ArrowLeft: 'previous', ArrowUp: 'previous', PageUp: 'previous', ArrowRight: 'next', ArrowDown: 'next', PageDown: 'next' };
  var codeKeys = { 33: 'previous', 37: 'previous', 38: 'previous', 34: 'next', 39: 'next', 40: 'next' };
  var blockers = 'a,button,input,textarea,select,label,summary,details,audio,video,[contenteditable],[role="button"],[role="link"],[role="textbox"],[onclick],[data-h5-turn="off"]';
  function api() {
    var value = window.mylubaobaoCourse;
    return value && typeof value === 'object' ? value : null;
  }
  function isBlocked(target) {
    if (!(target instanceof Element)) return false;
    if (target.isContentEditable) return true;
    return !!target.closest(blockers);
  }
  function isTyping(target) {
    if (!(target instanceof Element)) return false;
    return !!(target.isContentEditable || target.closest('input,textarea,select,[contenteditable],[role="textbox"]'));
  }
  function post(message) {
    try { window.parent.postMessage(message, '*'); } catch (error) {}
  }
  // —— 无协议的可滚动长页 H5：按「一屏 = 一页」分页，讲台/控台翻页即滚到对应屏 ——
  function maxScroll() {
    var doc = document.documentElement;
    var body = document.body;
    var height = Math.max(doc ? doc.scrollHeight : 0, body ? body.scrollHeight : 0);
    return Math.max(0, height - (window.innerHeight || 0));
  }
  function pageStep() { return Math.max(1, window.innerHeight || 1); }
  function pageCount() { return Math.max(1, Math.ceil(maxScroll() / pageStep()) + 1); }
  function scrollTop() {
    return window.pageYOffset || (document.documentElement ? document.documentElement.scrollTop : 0) ||
      (document.body ? document.body.scrollTop : 0) || 0;
  }
  function currentPage() {
    var total = pageCount();
    if (total <= 1) return 1;
    var top = scrollTop();
    if (top >= maxScroll() - 2) return total;
    return Math.min(total, Math.max(1, Math.round(top / pageStep()) + 1));
  }
  // 协议型 H5 仍走 mylubaobaoCourse；没有协议但内容超过一屏的普通网页按滚动分屏翻页。
  function scrollPaged() {
    if (api()) return false;
    return maxScroll() > 16;
  }
  // 翻页跳屏必须瞬移：页面 CSS 常设 scroll-behavior: smooth，会拦截 auto 滚动导致页码漂移。
  function jumpTo(top) {
    var root = document.documentElement;
    var previous = root ? root.style.scrollBehavior : '';
    if (root) root.style.scrollBehavior = 'auto';
    try { window.scrollTo({ top: top, left: 0, behavior: 'instant' }); }
    catch (error) { try { window.scrollTo(0, top); } catch (error2) {} }
    if (root) root.style.scrollBehavior = previous;
  }
  function scrollToPage(page) {
    var total = pageCount();
    var target = Math.min(Math.max(1, Number(page) || 1), total);
    jumpTo(Math.min((target - 1) * pageStep(), maxScroll()));
    report();
  }
  function report() {
    var course = api();
    if (course) {
      var page = Number(course.page);
      if (!isFinite(page) || Math.floor(page) !== page || page < 1) return;
      var message = { source: CHILD, type: 'page', page: page, canSeek: typeof course.goToPage === 'function' };
      var count = Number(course.count);
      if (isFinite(count) && Math.floor(count) === count && count >= page) message.count = count;
      post(message);
      return;
    }
    if (!scrollPaged()) return;
    // 滚动分屏由桥接自身定位到任意屏，可安全提供控台跳页与总屏数。
    post({ source: CHILD, type: 'page', page: currentPage(), count: pageCount(), canSeek: true });
  }
  function dispatchSynthetic(direction) {
    var key = direction === 'previous' ? 'ArrowLeft' : 'ArrowRight';
    var code = direction === 'previous' ? 37 : 39;
    var target = document.activeElement;
    if (!target || target === document.body) target = document.body || document.documentElement;
    if (!target) return;
    ['keydown', 'keyup'].forEach(function (type) {
      var event;
      try {
        event = new KeyboardEvent(type, { key: key, code: key, keyCode: code, which: code, bubbles: true, cancelable: true, view: window });
      } catch (error) { return; }
      if (synthetic) synthetic.add(event);
      try { target.dispatchEvent(event); } catch (error) {}
    });
  }
  function callApi(course, direction) {
    if (!course) return false;
    if (direction === 'next' && typeof course.next === 'function') { course.next(); return true; }
    if (direction === 'previous' && typeof course.prev === 'function') { course.prev(); return true; }
    return false;
  }
  function turn(direction) {
    if (direction !== 'previous' && direction !== 'next') return;
    if (scrollPaged()) {
      scrollToPage(currentPage() + (direction === 'next' ? 1 : -1));
      return;
    }
    try {
      if (!callApi(api(), direction)) dispatchSynthetic(direction);
    } catch (error) {}
    if (!api()) logicalPage = Math.max(1, logicalPage + (direction === 'next' ? 1 : -1));
    setTimeout(report, 0);
  }
  function goPage(page) {
    if (!isFinite(page) || Math.floor(page) !== page || page < 1) return;
    var course = api();
    if (!course) {
      if (scrollPaged()) { scrollToPage(page); return; }
      var blindDelta = page - logicalPage;
      if (!blindDelta) return;
      var blindSteps = Math.min(Math.abs(blindDelta), 20);
      var blindDirection = blindDelta > 0 ? 'next' : 'previous';
      for (var blindIndex = 0; blindIndex < blindSteps; blindIndex += 1) dispatchSynthetic(blindDirection);
      logicalPage = Math.max(1, logicalPage + (blindDelta > 0 ? blindSteps : -blindSteps));
      return;
    }
    if (typeof course.goToPage === 'function') {
      try { course.goToPage(page); } catch (error) {}
      setTimeout(report, 0);
      return;
    }
    var current = Number(course.page);
    if (!isFinite(current) || Math.floor(current) !== current) return;
    var delta = page - current;
    if (!delta) return;
    var steps = Math.min(Math.abs(delta), 20);
    var direction = delta > 0 ? 'next' : 'previous';
    for (var index = 0; index < steps; index += 1) {
      if (!callApi(course, direction)) dispatchSynthetic(direction);
    }
    setTimeout(report, 0);
  }
  // 讲台可见（active）时所有 H5 一律由桥接接管翻页键：协议型调 next/prev，滚动分页滚一屏，
  // 其余派发方向键给页面自身；焦点在 iframe 内也能翻页，且物理键与页面键盘监听不双触发。
  window.addEventListener('keydown', function (event) {
    if (!active || (synthetic && synthetic.has(event))) return;
    var direction = pageKeys[event.key] || codeKeys[event.keyCode];
    if (!direction) return;
    if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (isTyping(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    post({ source: CHILD, type: 'key', key: event.key, keyCode: event.keyCode || 0, turn: direction });
    turn(direction);
  }, true);
  window.addEventListener('pointerdown', function (event) {
    if (!active) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (isBlocked(event.target)) { pointerStart = null; return; }
    pointerStart = { x: event.clientX, y: event.clientY, id: event.pointerId };
  }, true);
  window.addEventListener('pointerup', function (event) {
    if (!active || !pointerStart || pointerStart.id !== event.pointerId) { pointerStart = null; return; }
    var start = pointerStart;
    pointerStart = null;
    var dx = event.clientX - start.x;
    var dy = event.clientY - start.y;
    var horizontal = Math.abs(dx) >= Math.abs(dy);
    var distance = horizontal ? Math.abs(dx) : Math.abs(dy);
    if (distance < 40) return;
    suppressClickUntil = Date.now() + 350;
    // 滚动分屏页的滑动交给原生滚动，不再额外翻页，避免一次手势跳两屏。
    if (scrollPaged()) return;
    turn(horizontal ? (dx < 0 ? 'next' : 'previous') : (dy < 0 ? 'next' : 'previous'));
  }, true);
  window.addEventListener('pointercancel', function () { pointerStart = null; }, true);
  window.addEventListener('click', function (event) {
    if (!active || event.defaultPrevented) return;
    if (Date.now() < suppressClickUntil) { suppressClickUntil = 0; return; }
    if (isBlocked(event.target)) return;
    try {
      if (event.target instanceof Element && window.getComputedStyle(event.target).cursor === 'pointer') return;
    } catch (error) {}
    try { if (String(window.getSelection ? window.getSelection() : '')) return; } catch (error) {}
    var width = window.innerWidth || document.documentElement.clientWidth || 0;
    if (!width) return;
    turn(event.clientX < width * 0.3 ? 'previous' : 'next');
  }, false);
  window.addEventListener('message', function (event) {
    if (!event || event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== 'object' || data.source !== HOST) return;
    if (data.type === 'mode') { active = data.interactive === true; report(); return; }
    if (data.type === 'turn') { if (active) turn(data.turn); return; }
    if (data.type === 'go-page') { goPage(Number(data.page)); return; }
  });
  // 滚动分屏页：手滚/触屏滚动、窗口尺寸变化后同步当前屏与总屏数（节流上报）。
  var scrollReportTimer = 0;
  function scheduleScrollReport() {
    if (scrollReportTimer) return;
    scrollReportTimer = setTimeout(function () {
      scrollReportTimer = 0;
      if (scrollPaged()) report();
    }, 120);
  }
  window.addEventListener('scroll', scheduleScrollReport, { passive: true });
  window.addEventListener('resize', scheduleScrollReport);
  window.addEventListener('load', report);
})();`;

export const h5BridgeScript = `<script ${h5BridgeMarker}>${bridgeSource}</script>`;

/** 把桥接脚本插到最后一个 </body> 之前；没有 </body> 时追加到末尾。 */
export function injectH5Bridge(html: string): string {
  const pattern = /<\/body\s*>/gi;
  let lastIndex = -1;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) lastIndex = match.index;
  if (lastIndex < 0) return html + h5BridgeScript;
  return html.slice(0, lastIndex) + h5BridgeScript + html.slice(lastIndex);
}
