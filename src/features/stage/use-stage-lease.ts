import { useCallback, useEffect, useRef, useState } from 'react';

export type StageLeaseState = 'pending' | 'active' | 'occupied';

const heartbeatMs = 4_000;

async function postLease(path: string, clientId: string, keepalive = false) {
  const response = await fetch('/api/stage/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId }), cache: 'no-store', keepalive,
  });
  if (!response.ok) {
    const error = new Error('stage lease ' + response.status) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  return response.json() as Promise<{ active?: boolean }>;
}

/**
 * 讲台单窗口租约：同一时间只允许一个讲台页处于激活状态（同浏览器多标签或不同设备后开者生效）。
 * 打开时认领、每 4 秒心跳续约、关闭或离开页面时释放；心跳显示已被别的窗口顶替即让出并提示。
 */
export function useStageLease() {
  const clientId = useRef<string>(
    typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36),
  );
  const [state, setState] = useState<StageLeaseState>('pending');

  const takeOver = useCallback(async () => {
    try {
      await postLease('claim', clientId.current);
      setState('active');
    } catch { /* 认领失败保持当前状态，由心跳继续对齐服务端租约 */ }
  }, []);

  useEffect(() => {
    let alive = true;
    let timer = 0;
    const release = () => {
      // 释放失败（含讲台授权已被新配对作废的 401）不应变成未处理的 Promise 拒绝。
      void postLease('release', clientId.current, true).catch(() => { /* 忽略释放失败 */ });
    };
    async function beat() {
      try {
        const result = await postLease('heartbeat', clientId.current);
        if (!alive) return;
        if (result.active === true) setState('active');
        else if (result.active === false) setState('occupied');
      } catch (error) {
        // 授权已被别的讲台入口作废（配对设备被管理员/主讲人进入讲台撤销）：让出讲台并提示。
        if (alive && (error as { status?: number }).status === 401) setState('occupied');
      }
      if (alive) timer = window.setTimeout(() => { void beat(); }, heartbeatMs);
    }
    void takeOver().then(() => { if (alive) timer = window.setTimeout(() => { void beat(); }, heartbeatMs); });
    window.addEventListener('pagehide', release);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      window.removeEventListener('pagehide', release);
      release();
    };
  }, [takeOver]);

  return { state, takeOver };
}
