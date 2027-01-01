import type { CoursePageChange, CoursePageState } from './meeting.ts';

export type CourseCursor = { page: number; step?: number; steps?: number };

/** 把游标字段读成可比较的统一形式：缺省 step 视为 0，缺省 steps 视为 0。 */
export function cursorShape(value: { page?: number; step?: number; steps?: number } | null | undefined) {
  return { page: value?.page ?? 0, step: value?.step ?? 0, steps: value?.steps ?? 0 };
}

/** 两个游标是否指向同一页的同一步（不比较 revision / landing / count）。 */
export function sameCursor(
  a: { page?: number; step?: number; steps?: number } | null | undefined,
  b: { page?: number; step?: number; steps?: number } | null | undefined,
) {
  const left = cursorShape(a);
  const right = cursorShape(b);
  return left.page === right.page && left.step === right.step && left.steps === right.steps;
}

/**
 * 共享游标合并：服务端命令、控台乐观更新与测试共用同一规则。
 * - 换页时未给 step/steps 视为新页从头开始（清空上页步数信息）；给了 landing 落点指令则保留到讲台回报。
 * - 同页只推进 step/steps 时保留未给出的字段；landing 只在显式给出或仍同页沿用。
 * - page/step/steps/landing/count 任一变化才递增 revision。
 */
export function mergeCoursePage(state: CoursePageState, change: CoursePageChange): CoursePageState {
  const pageChanged = state.page !== change.page;
  const count = change.count === undefined ? state.count : change.count;
  const step = change.step !== undefined ? change.step : pageChanged ? undefined : state.step;
  const steps = change.steps !== undefined ? change.steps : pageChanged ? undefined : state.steps;
  const landing = change.landing !== undefined ? change.landing
    : change.step !== undefined || pageChanged ? undefined : state.landing;
  const next: CoursePageState = { page: change.page, revision: state.revision };
  if (step !== undefined) next.step = step;
  if (steps !== undefined) next.steps = steps;
  if (landing !== undefined) next.landing = landing;
  if (count !== undefined) next.count = count;
  const changed = state.page !== next.page || state.step !== next.step || state.steps !== next.steps ||
    state.landing !== next.landing || state.count !== next.count;
  return changed ? { ...next, revision: state.revision + (changed ? 1 : 0) } : state;
}

/**
 * 控台「下一步」：本页还有动画批就先推进一批；否则翻到下一页第 0 步。
 * 返回 null 表示已到末尾。
 */
export function advanceCursor(cursor: { page: number; step?: number; steps?: number }, nextPage?: number): CoursePageChange | null {
  const step = cursor.step ?? 0;
  const steps = cursor.steps ?? 0;
  if (step < steps) return { page: cursor.page, step: step + 1, steps };
  return nextPage === undefined ? null : { page: nextPage };
}

/**
 * 控台「上一步」：本页步数大于 0 先退回一批；否则回到上一页并落终态（讲台回报具体步数）。
 * 返回 null 表示已到开头。
 */
export function retreatCursor(cursor: { page: number; step?: number; steps?: number }, previousPage?: number): CoursePageChange | null {
  const step = cursor.step ?? 0;
  const steps = cursor.steps ?? 0;
  if (step > 0) return { page: cursor.page, step: step - 1, steps };
  return previousPage === undefined ? null : { page: previousPage, landing: 'terminal' };
}
