import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Icon } from '../../components/ui/icon.tsx';
import { EntryShell } from './entry-shell.tsx';
import { clearStageTabToken, readStageTabToken, saveStageTabToken } from './stage-session-token.ts';
import './admin-login.css';

const codeLength = 6;
// 讲台本机续连令牌：只在配对/续连成功时写入，用于 Cookie 闪退丢失后免配对码恢复本场讲台。
const resumeKey = 'mylubaobao:stage-resume';

function cleanCode(value: string) {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, codeLength);
}

function readResume() {
  try { return window.localStorage.getItem(resumeKey) ?? ''; } catch { return ''; }
}
function saveResume(token: string) {
  try { window.localStorage.setItem(resumeKey, token); } catch { /* 存储不可用时退化为 Cookie 会话 */ }
  saveStageTabToken(token);
}
function clearResume() {
  try { window.localStorage.removeItem(resumeKey); } catch { /* 忽略 */ }
}

/** 退出登录时清掉本机保存的讲台设备令牌，下次进入需重新配对。只由讲台标签页清理，避免控台退出时误清讲台续连。 */
export function clearSavedStageToken() {
  if (!readStageTabToken()) return;
  clearResume();
  clearStageTabToken();
}

function enterStage(onEntered?: () => void | Promise<void>) {
  const url = new URL(window.location.href);
  url.searchParams.delete('pair');
  url.hash = '#/stage';
  window.history.replaceState(null, '', url.toString());
  // 父级提供回调时直接刷新会话并进入讲台；否则整页刷新读取新会话。
  if (onEntered) void onEntered();
  else window.location.reload();
}

export function queryPairCode() {
  const raw = new URLSearchParams(window.location.search).get('pair') ?? '';
  return cleanCode(raw);
}

/**
 * 讲台入口（唯一方式：配对码）：输入控台「配对讲台」生成的 6 位配对码进入讲台。
 * 用配对链接打开（/?pair=XXXXXX#/stage）会直接兑换；本机已保存讲台设备令牌时先自动续连，
 * 跨场次也无需再次输入配对码；换码、撤销或退出讲台后令牌失效，才显示配对码表单。
 */
export function StagePairing({ notice = '', onBack, onEntered }: {
  notice?: string; onBack?: () => void; onEntered?: () => void | Promise<void>;
}) {
  const initial = queryPairCode();
  const [code, setCode] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [resuming, setResuming] = useState(() => initial.length !== codeLength && readResume() !== '');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const autoTried = useRef(false);
  const codeRef = useRef<HTMLInputElement | null>(null);

  async function resume(token: string) {
    try {
      const response = await fetch('/api/stage/resume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      if (response.ok) {
        saveStageTabToken(token);
        await enterStage(onEntered);
        return;
      }
      clearResume();
      clearStageTabToken();
    } catch { /* 网络异常保留令牌，下次重试 */ }
    setResuming(false);
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (busy) return;
    if (code.length !== codeLength) {
      setError('请输入 6 位配对码。');
      codeRef.current?.focus();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/stage/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { message?: string };
        setError(data.message || '配对码不正确或已失效。');
        codeRef.current?.focus();
        codeRef.current?.select();
        return;
      }
      const data = await response.json().catch(() => ({})) as { token?: string };
      if (data.token) saveResume(data.token);
      // 成功后按钮先短暂显示「已进入」再切页，避免瞬间闪跳。
      setDone(true);
      await new Promise(resolve => window.setTimeout(resolve, 160));
      await enterStage(onEntered);
    } catch {
      setError('网络异常，请重试。');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (autoTried.current) return;
    autoTried.current = true;
    if (initial.length === codeLength) {
      void submit();
      return;
    }
    const token = readResume();
    if (token) void resume(token);
    // 只在首次进入时尝试一次链接配对码或本机续连令牌。
  }, []);

  if (resuming) {
    return (
      <EntryShell label="登录讲台">
        <div className="entry-view panel-form" role="status">
          {onBack && <button type="button" className="admin-login-back" onClick={onBack}>返回身份选择</button>}
          <h1>主讲人 · 进入讲台</h1>
          <p className="entry-sub">正在恢复讲台会话…</p>
          <div className="standby-state"><i aria-hidden="true" /><span>正在连接</span></div>
        </div>
      </EntryShell>
    );
  }

  return (
    <EntryShell label="登录讲台">
      <form className="entry-view panel-form" noValidate onSubmit={event => void submit(event)}>
        {onBack && <button type="button" className="admin-login-back" onClick={onBack}>返回身份选择</button>}
        <h1>主讲人 · 进入讲台</h1>
        <p className="entry-sub">输入控台「配对讲台」里的 6 位配对码。</p>
        {notice && (
          <p className="entry-notice" role="status"><Icon name="info" /><span>{notice}</span></p>
        )}
        <div className="auth-body">
          <div className="field-wrap">
            <label className="field-label" htmlFor="stage-pair-code">配对码</label>
            <div className="stage-pair-box">
              <span className="stage-pair-cells" aria-hidden="true">
                {Array.from({ length: codeLength }, (_, index) => (
                  <span
                    key={index}
                    className={`stage-pair-cell${index < code.length ? ' is-filled' : ''}${index === Math.min(code.length, codeLength - 1) ? ' is-focus' : ''}`}
                  >{code[index] ?? ''}</span>
                ))}
              </span>
              <input ref={codeRef} id="stage-pair-code" className="field-input stage-pair-input" type="text" value={code}
                onChange={event => setCode(cleanCode(event.target.value))}
                onClick={event => { const input = event.currentTarget; input.setSelectionRange(input.value.length, input.value.length); }}
                onFocus={event => { const input = event.currentTarget; input.setSelectionRange(input.value.length, input.value.length); }}
                inputMode="text" autoComplete="off" autoCapitalize="characters" spellCheck={false}
                maxLength={codeLength} placeholder="6 位配对码" aria-invalid={error ? true : undefined}
                aria-describedby={error ? 'stage-pair-error' : undefined} required autoFocus />
            </div>
          </div>
          {error && <p className="admin-login-error" id="stage-pair-error" role="alert"><Icon name="alert" /><span>{error}</span></p>}
        </div>
        <div className="auth-actions">
          <button className={`btn primary admin-login-submit${done ? ' is-done' : ''}`} type="submit" disabled={busy} aria-busy={busy}>
            {busy && !done && <span className="admin-login-spinner" aria-hidden="true" />}
            {done ? '已进入' : busy ? '正在验证…' : '进入讲台'}
          </button>
        </div>
        <p className="auth-foot">讲台仅限配对码进入，配对码只开放讲台放映，不能进入控台、档案库与设置。本机配对一次后自动记住，换场或重开直接进入；换码、撤销配对或退出登录后失效。</p>
      </form>
    </EntryShell>
  );
}
