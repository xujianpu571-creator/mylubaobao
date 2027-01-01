import { useEffect, useRef, useState, type RefObject } from 'react';

export type CourseTurn = 'previous' | 'next';

export type CourseKeySample = {
  key: string;
  code: string;
  keyCode: number;
  turn: CourseTurn;
  at: number;
};

/** 翻页笔/键盘映射：翻页键、方向键、部分笔的浏览器媒体键；key 不在表里时用 keyCode 兜底。 */
const keyTurns: Record<string, CourseTurn> = {
  PageUp: 'previous', ArrowLeft: 'previous', ArrowUp: 'previous',
  BrowserBack: 'previous', MediaTrackPrevious: 'previous',
  PageDown: 'next', ArrowRight: 'next', ArrowDown: 'next',
  BrowserForward: 'next', MediaTrackNext: 'next',
};
const codeTurns: Record<number, CourseTurn> = {
  33: 'previous', 37: 'previous', 38: 'previous',
  34: 'next', 39: 'next', 40: 'next',
};

export function resolveCourseTurn(key: string | undefined, keyCode: number | undefined): CourseTurn | null {
  if (key && keyTurns[key]) return keyTurns[key];
  // 部分翻页笔/浏览器只给 keyCode（key 为 Unidentified 或空串），按标准键码兜底。
  if ((!key || key === 'Unidentified') && typeof keyCode === 'number') return codeTurns[keyCode] ?? null;
  return null;
}

/** 输入框、文本域、可编辑区、媒体控件里的按键不抢：用户正在输入或操作控件。 */
const typingSelector = 'input, textarea, select, [contenteditable], [role="textbox"], audio, video';

export function isCourseKeyBlocked(target: EventTarget | null, scope?: Element | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(typingSelector)) return true;
  // 独立模态弹窗打开时不抢方向键；弹窗本身在课件宿主内（兼容旧宿主）则放行。
  const dialog = target.closest('dialog[open]');
  if (dialog && !(scope && dialog.contains(scope))) return true;
  return false;
}

/**
 * 讲台统一翻页输入层：单一捕获阶段 window 监听，四类课件共用同一映射与排除规则。
 * 监听放在捕获阶段，先于课件内部控件，避免各渲染器各挂一份规则不一致。
 * H5 焦点在 iframe 内时父页面收不到键，由注入的桥接脚本在 iframe 内转成 turn。
 */
export function useCourseKeys({ enabled, onTurn, scope }: {
  enabled: boolean;
  onTurn: (turn: CourseTurn) => void;
  /** 课件宿主元素：用于判断打开的 dialog 是否属于课件自身（旧路径）。 */
  scope?: RefObject<HTMLElement | null>;
}) {
  const turnRef = useRef(onTurn);
  turnRef.current = onTurn;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  useEffect(() => {
    if (!enabled) return;
    function handleKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const turn = resolveCourseTurn(event.key, event.keyCode);
      if (!turn) return;
      if (isCourseKeyBlocked(event.target, scopeRef.current?.current ?? null)) return;
      // 按住不放或笔连发：吞掉默认滚动但不连续翻页，一次按键只走一步。
      if (event.repeat) { event.preventDefault(); return; }
      event.preventDefault();
      noteCourseKey({ key: event.key, code: event.code, keyCode: event.keyCode, turn, at: Date.now() });
      turnRef.current(turn);
    }
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [enabled]);
}

// —— 讲台设置面板的翻页笔自检：最近一次被识别的翻页按键（只做现场确认型号/键值用） ——
let lastSample: CourseKeySample | null = null;
const sampleListeners = new Set<(sample: CourseKeySample | null) => void>();

export function noteCourseKey(sample: CourseKeySample) {
  lastSample = sample;
  for (const listener of sampleListeners) listener(sample);
}

export function clearCourseKeySample() {
  if (!lastSample) return;
  lastSample = null;
  for (const listener of sampleListeners) listener(null);
}

export function useLastCourseKey(): CourseKeySample | null {
  const [sample, setSample] = useState<CourseKeySample | null>(lastSample);
  useEffect(() => {
    sampleListeners.add(setSample);
    setSample(lastSample);
    return () => { sampleListeners.delete(setSample); };
  }, []);
  return sample;
}
