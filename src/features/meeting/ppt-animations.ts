import type { AnimStep } from '@web-ppt/core';

/**
 * 一批动画（一次点击触发的一组步骤）从开始到全部结束的时长。
 * 时序口径与 `@web-ppt/viewer-core` 的播放层一致：withPrev 与上一步同时起跑，
 * afterPrev 接在上一步结束后延迟起跑，其余按自身延迟起跑。
 */
export function animationGroupDuration(group: readonly AnimStep[]): number {
  let previousStart = 0;
  let previousEnd = 0;
  let longest = 0;
  for (const step of group) {
    const start = step.trigger === 'afterPrev' ? previousEnd + step.delayMs
      : step.trigger === 'withPrev' ? previousStart + step.delayMs : step.delayMs;
    previousStart = start;
    previousEnd = start + step.durationMs;
    // 同批步骤可能并行，批次时长取最晚结束的一步，避免自动播放时下一批提前压到还在播的动画上。
    if (previousEnd > longest) longest = previousEnd;
  }
  return longest;
}
