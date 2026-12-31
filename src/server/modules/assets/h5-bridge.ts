/**
 * H5 课件桥接脚本：注入到 `?h5bridge=1` 下发的单文件 HTML 内（沙箱不透明源、CSP 不变）。
 * 职责：把讲台的翻页键盘 / 四向滑动 / 点击分区转为 H5 内可识别的翻页动作，
 * 并在 H5 主动定义 `window.mylubaobaoCourse = { next, prev, page, count, goToPage }` 时回传页码。
 * 设计说明见 docs/plans/2026-12-29-h5-courseware-paging.md。
 */
export const h5BridgeMarker = 'data-mylubaobao-h5-bridge';

const bridgeSource = `(function () {
  'use strict';
  var HOST = 'mylubaobao-h5-host';
  var CHILD = 'mylubaobao-h5';
  var active = false;
  var synthetic = typeof WeakSet === 'function' ? new WeakSet() : null;
  var pointerStart = null;
  var suppressClickUntil = 0;
  var pageKeys = { ArrowLeft: 'previous', ArrowUp: 'previous', PageUp: 'previous', ArrowRight: 'next', ArrowDown: 'next', PageDown: 'next' };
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
  function report() {
    var course = api();
    if (!course) return;
    var page = Number(course.page);
    if (!isFinite(page) || Math.floor(page) !== page || page < 1) return;
    var message = { source: CHILD, type: 'page', page: page, canSeek: typeof course.goToPage === 'function' };
    var count = Number(course.count);
    if (isFinite(count) && Math.floor(count) === count && count >= page) message.count = count;
    post(message);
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
    try {
      if (!callApi(api(), direction)) dispatchSynthetic(direction);
    } catch (error) {}
    setTimeout(report, 0);
  }
  function goPage(page) {
    if (!isFinite(page) || Math.floor(page) !== page || page < 1) return;
    var course = api();
    if (!course) return;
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
  // 协议型 H5（定义了 mylubaobaoCourse）在 iframe 聚焦时也统一走桥接，避免原生键盘与协议双触发；
  // 普通 H5 不拦截物理按键，保留它自己的键盘翻页。
  window.addEventListener('keydown', function (event) {
    if (!active || !api() || (synthetic && synthetic.has(event))) return;
    var direction = pageKeys[event.key];
    if (!direction) return;
    if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (isTyping(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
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
