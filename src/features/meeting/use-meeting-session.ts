import { useCallback, useEffect, useRef, useState } from 'react';
import { isMeetingLifecycleAction } from '../../contracts/actions.ts';
import { mergeCoursePage } from '../../contracts/course-page.ts';
import { dynamicTextIds } from '../../contracts/layout.ts';
import type { MeetingAction, MeetingCommand, MeetingSnapshot } from '../../contracts/meeting.ts';
import { meetingApi, meetingErrorText, MeetingRequestError } from './meeting-api.ts';
import { adaptiveDelay } from './adaptive-poll.ts';
import { isRealtimeConnected, subscribeRealtime } from './realtime-client.ts';
import { selectCourse } from './course-queue.ts';

type QueuedAction = {
  meetingId: string;
  expectedRevision?: number;
  targetCourseId?: string | null;
  requestId: string;
  action: MeetingAction;
  command?: MeetingCommand;
  retried?: boolean;
  onCommitted?: (result: MeetingSnapshot) => void;
  finish: (result: MeetingSnapshot | null) => void;
  reject: (error: MeetingRequestError) => void;
};
type Failure = { text: string; retryable: boolean };

function minutesViewSignature(value: MeetingSnapshot['dynamicContent']['minutes']): string | undefined {
  const view = value?.minutesView;
  if (!view) return undefined;
  // 纪要视图可能包含大量要点/阶段；只比较会独立变化的标量状态，避免每次快照全量 JSON.stringify。
  return [
    view.source ?? '', view.pending ? 1 : 0, view.liveText ?? '',
    view.liveStatus?.state ?? '', view.liveStatus?.lastError ?? '', view.liveStatus?.retryAt ?? '',
    view.liveStatus?.silentSeconds ?? 0, view.liveStatus?.captionChars ?? 0, view.liveStatus?.openChars ?? 0,
    view.draft?.updatedAt ?? 0, view.draft?.title ?? '', view.draft?.conclusion ?? '', view.draft?.points?.length ?? 0,
    view.stream?.draft?.updatedAt ?? 0, view.stream?.head?.updatedAt ?? 0,
    view.phases?.length ?? 0, view.points?.length ?? 0, view.highlights?.length ?? 0,
    view.narrative?.title ?? '', view.narrative?.generatedAt ?? 0,
    view.narrative?.sections?.length ?? 0, view.narrative?.topics?.length ?? 0,
  ].join('|');
}

function showEdit(snapshot: MeetingSnapshot, item: QueuedAction, serverNow: number): MeetingSnapshot {
  if (snapshot.id !== item.meetingId) return snapshot;
  const action = item.action;
  if (action.action === 'replace-layout') {
    const courseChanged = action.surface === 'display' &&
      snapshot.layouts.display.activeCourseId !== action.layout.activeCourseId;
    return {
      ...snapshot,
      layouts: { ...snapshot.layouts, [action.surface]: action.layout },
      // 切课件与传入新课件：乐观状态同步把共享播放归零到新课件，与服务端一致，避免旧播放态闪到新课件上。
      ...(courseChanged ? {
        coursePage: { page: 1, revision: snapshot.coursePage.revision + 1 },
        coursePlayback: {
          assetId: action.layout.activeCourseId, playing: false, positionMs: 0,
          updatedAt: serverNow, resumeOnContinue: false, revision: snapshot.coursePlayback.revision + 1,
        },
      } : {}),
    };
  }
  if (action.action === 'select-course') {
    const layout = selectCourse(snapshot.layouts.display, action.assetId);
    const courseChanged = snapshot.layouts.display.activeCourseId !== action.assetId;
    return {
      ...snapshot,
      layouts: { ...snapshot.layouts, display: layout },
      ...(courseChanged ? {
        coursePage: { page: 1, revision: snapshot.coursePage.revision + 1 },
        coursePlayback: {
          assetId: action.assetId, playing: false, positionMs: 0,
          updatedAt: serverNow, resumeOnContinue: false, revision: snapshot.coursePlayback.revision + 1,
        },
      } : {}),
    };
  }
  if (action.action === 'set-display-override') {
    const overrides = { ...snapshot.displayOverrides[action.surface] };
    if (action.text === null) delete overrides[action.module];
    else overrides[action.module] = { text: action.text, sourceVersion: snapshot.dynamicContent[action.module]?.revision ?? null };
    return { ...snapshot, displayOverrides: { ...snapshot.displayOverrides, [action.surface]: overrides } };
  }
  if (action.action === 'set-stage-scene') return { ...snapshot, stageScene: action.scene };
  if (action.action === 'course-page' && item.targetCourseId === snapshot.layouts.display.activeCourseId) {
    // 控台翻页按共享游标规则乐观合并（步进/换页/落点与 revision 同一套算法），总屏数等未给字段保持原值。
    const merged = mergeCoursePage(snapshot.coursePage, {
      page: action.page,
      ...(action.step === undefined ? {} : { step: action.step }),
      ...(action.steps === undefined ? {} : { steps: action.steps }),
      ...(action.landing === undefined ? {} : { landing: action.landing }),
      ...(action.count === undefined ? {} : { count: action.count }),
    });
    return merged === snapshot.coursePage ? snapshot : { ...snapshot, coursePage: merged };
  }
  if (action.action === 'course-playback') {
    // 必须用当前服务端时间：快照里的 serverTime 是上一次状态变化的时间，空闲越久越陈旧，
    // 用它当 updatedAt 会把播放位置按「空闲时长」往前推算，点播放就跳位甚至直接跳到结尾（看起来像按钮没反应）。
    return {
      ...snapshot,
      coursePlayback: {
        assetId: action.assetId, playing: action.playing, positionMs: action.positionMs,
        updatedAt: serverNow, resumeOnContinue: false, revision: snapshot.coursePlayback.revision + 1,
      },
    };
  }
  if (action.action === 'update-metadata') return { ...snapshot, topic: action.topic, speaker: action.speaker };
  return snapshot;
}

function preventUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

export function useMeetingSession(enabled: boolean) {
  const saved = useRef<MeetingSnapshot | null>(null);
  const queue = useRef<QueuedAction[]>([]);
  const reading = useRef(false);
  const sending = useRef(false);
  const failed = useRef<Failure | null>(null);
  const [snapshot, setSnapshot] = useState<MeetingSnapshot | null>(null);
  const [loadError, setLoadError] = useState('');
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const [commandPending, setCommandPending] = useState(false);
  const [clockOffset, setClockOffset] = useState(0);
  // 服务端时钟差的最新值（不随 250ms 抖动阈值节流），供乐观更新写「当前服务端时间」。
  const clockOffsetRef = useRef(0);
  // 现场投屏会切走网络，界面必须自己说出来，而不是让按钮看似失效。
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  const retryRef = useRef<() => void>(() => {});

  const applySnapshot = useCallback((value: MeetingSnapshot, force = false) => {
    const before = saved.current;
    // 乱序返回的旧快照（如讲台 PATCH 与轮询并发）绝不能把已确认的新状态回退，否则播放/暂停会来回闪。
    if (before && value.id === before.id) {
      if (value.revision < before.revision) return;
      // 翻页与播控不推进会议主 revision，同版本快照里它们仍可能乱序到达：按各自 revision 保留较新的一份。
      if (value.revision === before.revision) {
        if (value.coursePage.revision < before.coursePage.revision) value = { ...value, coursePage: before.coursePage };
        if (value.coursePlayback.revision < before.coursePlayback.revision) {
          value = { ...value, coursePlayback: before.coursePlayback };
        }
      }
    }
    const previousMinutesSig = minutesViewSignature(before?.dynamicContent.minutes);
    if (force || value.id !== before?.id || value.revision !== before.revision ||
        value.coursePage.page !== before?.coursePage.page || value.coursePage.revision !== before?.coursePage.revision ||
        value.coursePage.step !== before?.coursePage.step || value.coursePage.steps !== before?.coursePage.steps ||
        value.coursePage.landing !== before?.coursePage.landing ||
        value.coursePage.count !== before?.coursePage.count ||
        value.coursePlayback.revision !== before?.coursePlayback.revision ||
        value.coursePlayback.playing !== before?.coursePlayback.playing ||
        value.coursePlayback.positionMs !== before?.coursePlayback.positionMs ||
        value.coursePlayback.assetId !== before?.coursePlayback.assetId ||
        dynamicTextIds.some(id => {
          const next = value.dynamicContent[id];
          const previous = before?.dynamicContent[id];
          // 实时纪要兜底文本 revision 恒为 0，只比 revision 会把逐字稿更新全部吞掉。
          if (next?.revision !== previous?.revision || next?.text !== previous?.text) return true;
          // 课堂纪要的阶段/草稿/失败状态可能在没有新字幕时单独变化（如整理失败、自动重试、
          // 草稿原地刷新），用轻量标量签名替代整份 minutesView 的 JSON.stringify。
          return id === 'minutes' && minutesViewSignature(next) !== previousMinutesSig;
        })) {
      saved.current = value;
      setSnapshot(value);
      // 网络往返会让 serverTime 差值抖动十几毫秒；它只用于把倒计时对齐到服务端时钟，
      // 小幅抖动不值得触发重渲染，真正漂移超过 250ms 才更新。
      const offset = value.serverTime - Date.now();
      clockOffsetRef.current = offset;
      setClockOffset(previous => Math.abs(previous - offset) > 250 ? offset : previous);
    }
  }, []);

  const refresh = useCallback(async () => {
    if (reading.current || queue.current.length) return;
    reading.current = true;
    const before = saved.current;
    try {
      const value = await meetingApi.current();
      if (queue.current.length || saved.current !== before) return;
      applySnapshot(value);
      setLoadError('');
    } catch (error) {
      if (!saved.current) setLoadError(meetingErrorText(error, '无法读取当前会议，请重试。'));
    } finally {
      reading.current = false;
    }
  }, [applySnapshot]);

  // 进行中/暂停时逐字稿在持续增长，需要毫秒级跟上；
  // 成文总结是逐行落库的，pending 期间按 50ms 拉，做到模型吐一行屏幕上就多一行。
  // 课中 pending 表示「有未覆盖定稿在等下一次检查」，只有结束态的 pending 才是收口逐行落库，需要毫秒级轮询。
  const summaryPending = snapshot?.phase === 'ended' && snapshot?.dynamicContent?.minutes?.minutesView?.pending === true;
  const livePhase = snapshot?.phase === 'running' || snapshot?.phase === 'paused' || summaryPending;
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let timer = 0;
    let rtt = 0;
    const base = isRealtimeConnected(saved.current?.id) ? 5_000 : summaryPending ? 50 : livePhase ? 200 : 1_000;
    // 串行轮询：上一次完成后才计时下一次，间隔随实测 RTT 自适应（本机毫秒级时与基准一致）。
    const loop = async () => {
      if (!alive) return;
      if (document.visibilityState === 'visible') {
        const started = performance.now();
        await refresh();
        rtt = performance.now() - started;
      }
      if (alive) timer = window.setTimeout(loop, adaptiveDelay(base, rtt));
    };
    void loop();
    const check = () => { if (document.visibilityState === 'visible') void refresh(); };
    window.addEventListener('focus', check);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      window.removeEventListener('focus', check);
    };
  }, [enabled, refresh, livePhase, summaryPending]);

  // 实时推送：会议快照变化立即下发（不再靠 200ms 轮询），未连通时轮询兜底。
  const realtimeMeetingId = snapshot?.id ?? null;
  useEffect(() => {
    if (!enabled || !realtimeMeetingId) return;
    return subscribeRealtime(realtimeMeetingId, 'session', message => {
      if (message.snapshot) {
        if (!queue.current.length && !sending.current) applySnapshot(message.snapshot);
      } else {
        void refresh();
      }
    });
  }, [enabled, realtimeMeetingId, applySnapshot, refresh]);

  useEffect(() => {
    if (!busy && !failure) return;
    window.addEventListener('beforeunload', preventUnload);
    return () => window.removeEventListener('beforeunload', preventUnload);
  }, [busy, failure]);

  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, []);

  // 网络或服务端 5xx 导致的失败不会丢弃命令：它仍排在队列首位，等网络回来补发。
  // 恢复时立刻补发，其余时间按 6 秒重试一次，现场不需要去找「重试」。
  useEffect(() => {
    if (!failure?.retryable) return;
    const timer = window.setInterval(() => {
      if (navigator.onLine !== false) retryRef.current();
    }, 6_000);
    const resume = () => { if (navigator.onLine !== false) retryRef.current(); };
    window.addEventListener('online', resume);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', resume);
    };
  }, [failure?.retryable]);

  function publish() {
    const serverNow = Date.now() + clockOffsetRef.current;
    setSnapshot(saved.current && queue.current.reduce((state, item) => showEdit(state, item, serverNow), saved.current));
    // 只有生命周期切换需要冻结编辑；翻页、切档、排版等高频动作乐观更新且排队串行提交，无需锁住界面。
    setCommandPending(queue.current.some(({ action }) => isMeetingLifecycleAction(action.action)));
  }

  async function flush() {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      while (queue.current.length && saved.current) {
        const entry = queue.current[0];
        const current = saved.current;
        let result: MeetingSnapshot;
        try {
          if (entry.meetingId !== current.id || (!entry.command && entry.expectedRevision !== undefined && entry.expectedRevision !== current.revision)) {
            throw new MeetingRequestError('当前会议已更新，请读取最新会议。', 409, 'REVISION_CONFLICT');
          }
          if (entry.action.action === 'course-page' && entry.targetCourseId !== current.layouts.display.activeCourseId) {
            throw new MeetingRequestError('课件已切换，请重新翻页。', 409, 'COURSE_CHANGED');
          }
          entry.command ??= { ...entry.action, requestId: entry.requestId, expectedRevision: current.revision };
          try {
            result = await meetingApi.command(entry.meetingId, entry.command);
          } catch (error) {
            // 讲台翻页抢先到达时，仅重试一次切课件。布局或阶段也变了就保留原冲突。
            const action = entry.action;
            if (!(error instanceof MeetingRequestError) || error.code !== 'REVISION_CONFLICT' ||
                entry.expectedRevision !== undefined || action.action !== 'replace-layout' || action.surface !== 'display' ||
                action.layout.activeCourseId === current.layouts.display.activeCourseId) throw error;
            const fresh = await meetingApi.current();
            if (fresh.id !== current.id || fresh.phase !== current.phase || fresh.revision <= current.revision ||
                fresh.revision - current.revision !== fresh.coursePage.revision - current.coursePage.revision ||
                JSON.stringify(fresh.layouts.display) !== JSON.stringify(current.layouts.display)) throw error;
            entry.command = { ...entry.command, expectedRevision: fresh.revision };
            result = await meetingApi.command(entry.meetingId, entry.command);
          }
        } catch (error) {
          // 版本冲突且尚未重试过：先读最新快照再按新版本重发一次，避免讲台翻页/其他端操作导致现场点一下只弹「请刷新重试」。
          // replace-layout 上面已做「仅课件页码变化」的定向重试；其余布局/阶段变化不盲目覆盖。
          if (!entry.retried && entry.action.action !== 'replace-layout' &&
              error instanceof MeetingRequestError && error.status === 409 &&
              error.code === 'REVISION_CONFLICT') {
            try {
              const latest = await meetingApi.current();
              if (latest.id === entry.meetingId) {
                entry.retried = true;
                entry.expectedRevision = undefined;
                entry.command = undefined;
                saved.current = latest;
                const offset = latest.serverTime - Date.now();
                clockOffsetRef.current = offset;
                setClockOffset(offset);
                publish();
                continue;
              }
            } catch { /* 读取最新快照失败时按普通业务拒绝处理 */ }
          }
          const business = error instanceof MeetingRequestError && error.status >= 400 && error.status < 500;
          if (business) {
            // 业务拒绝（字段非法、会议已被更新）：这条命令再试也不会成功，出队并如实报错。
            // 关键是不要把整个页面锁死——现场改完条件还要能继续操作，不必先去找「重试」。
            queue.current.shift();
            publish();
            entry.finish(null);
            failed.current = { text: meetingErrorText(error, '操作未生效，请重试。'), retryable: false };
            setFailure(failed.current);
            continue;
          }
          // 剩下只有网络错误与 5xx：命令留在队首等网络回来补发，不丢弃。
          failed.current = { text: meetingErrorText(error, '网络已断开，恢复后会自动补发这次操作。'), retryable: true };
          setFailure(failed.current);
          entry.finish(null);
          return;
        }
        saved.current = result;
        const offset = result.serverTime - Date.now();
        clockOffsetRef.current = offset;
        setClockOffset(offset);
        queue.current.shift();
        entry.finish(result);
        publish();
        entry.onCommitted?.(result);
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  function dispatch(action: MeetingAction, expectedMeetingId?: string, expectedRevision?: number,
    onCommitted?: QueuedAction['onCommitted']) {
    const current = saved.current;
    // 上一次失败不再拦住新操作：失败的条目仍在队首，flush 会先补发它再执行新命令，
    // 顺序与用户点击顺序一致。这样断网期间的点击不会变成「点了没反应」。
    if (!current || (expectedMeetingId !== undefined && current.id !== expectedMeetingId) ||
        (expectedRevision !== undefined && current.revision !== expectedRevision)) {
      return Promise.resolve(null);
    }
    return new Promise<MeetingSnapshot | null>((finish, reject) => {
      const targetCourseId = action.action === 'course-page' ? snapshot?.layouts.display.activeCourseId : undefined;
      queue.current.push({ action, meetingId: current.id, expectedRevision, targetCourseId, onCommitted,
        requestId: crypto.randomUUID(), finish, reject });
      publish();
      void flush();
    });
  }

  function retry() {
    // 业务拒绝的失败没有待补发的命令，这里只是让提示可关闭；网络失败则真正补发队列。
    if (!failed.current) return;
    failed.current = null;
    setFailure(null);
    void flush();
  }
  retryRef.current = retry;

  async function reload() {
    if (sending.current || reading.current) return;
    reading.current = true;
    try {
      const result = await meetingApi.current();
      for (const entry of queue.current.splice(0)) entry.finish(null);
      saved.current = result;
      failed.current = null;
      setFailure(null);
      setLoadError('');
      const offset = result.serverTime - Date.now();
      clockOffsetRef.current = offset;
      setClockOffset(offset);
      publish();
    } catch (error) {
      const text = meetingErrorText(error, '无法读取当前会议，请重试。');
      if (failed.current) {
        failed.current = { ...failed.current, text };
        setFailure(failed.current);
      } else setLoadError(text);
    } finally {
      reading.current = false;
    }
  }

  return { snapshot, clockOffset, busy, commandPending, failure, loadError, online, dispatch, retry, reload, readCurrent: () => saved.current };
}

export type MeetingSession = ReturnType<typeof useMeetingSession>;
