import { useEffect, useState } from 'react';
import { Button } from '../../components/ui/controls.tsx';
import { Dialog } from '../../components/ui/dialog.tsx';
import type { StagePairingStatus } from '../../contracts/meeting.ts';
import { meetingErrorText, stagePairingApi } from '../meeting/meeting-api.ts';

/**
 * 控台「配对讲台」：生成 6 位配对码与讲台链接，给另一台设备只开放讲台会话。
 * 重新生成即轮换（旧设备立即退出），撤销后恢复为未配对；会议结束由服务端自动失效。
 */
export function StagePairingDialog({ open, onClose, onActiveChange }: {
  open: boolean;
  onClose: () => void;
  onActiveChange?: (active: boolean) => void;
}) {
  const [status, setStatus] = useState<StagePairingStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');

  useEffect(() => {
    if (!open) { setCopied(''); setError(''); return; }
    let alive = true;
    setLoading(true);
    setError('');
    setCopied('');
    stagePairingApi.status().then((next) => {
      if (!alive) return;
      setStatus(next);
      onActiveChange?.(next.active);
    }).catch((cause: unknown) => {
      if (!alive) return;
      setStatus(null);
      onActiveChange?.(false);
      setError(meetingErrorText(cause, '无法读取配对码。'));
    }).finally(() => {
      if (alive) setLoading(false);
    });
    return () => { alive = false; };
  }, [open, onActiveChange]);

  async function generate() {
    if (busy) return;
    setBusy(true);
    setError('');
    setCopied('');
    try {
      const created = await stagePairingApi.create();
      setStatus({ active: true, code: created.code, createdAt: created.createdAt });
      onActiveChange?.(true);
    } catch (cause) {
      setError(meetingErrorText(cause, '无法生成配对码。'));
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (busy) return;
    setBusy(true);
    setError('');
    setCopied('');
    try {
      await stagePairingApi.revoke();
      setStatus({ active: false, code: null, createdAt: null });
      onActiveChange?.(false);
    } catch (cause) {
      setError(meetingErrorText(cause, '无法撤销配对。'));
    } finally {
      setBusy(false);
    }
  }

  let link = '';
  if (status?.active && status.code) {
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('pair', status.code);
      url.hash = '#/stage';
      link = url.toString();
    } catch { link = ''; }
  }

  async function copyLink() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied('已复制讲台链接。');
    } catch {
      setCopied('复制失败，可手动选中上方链接复制。');
    }
  }

  return (
    <Dialog label="配对讲台" open={open} onDismiss={onClose} busy={busy}>
      {loading && <p className="small muted" role="status">正在读取配对码…</p>}
      {error && <p className="console-inline-error" role="alert"><span>{error}</span></p>}
      {!loading && status?.active && status.code && (
        <div className="stage-pair">
          <div className="stage-pair-code-row">
            <span className="small muted">配对码</span>
            <p className="stage-pair-code" aria-label={`配对码 ${status.code.split('').join(' ')}`}>{status.code}</p>
          </div>
          <p className="small muted">在讲台设备输入上面的 6 位配对码，或直接打开下方链接自动进入：</p>
          <p className="stage-pair-link"><code>{link}</code></p>
          <p className="small muted">讲台链接请用另一台设备或无痕窗口打开：同一浏览器打开讲台会切换为讲台会话，本标签页的控台登录随之失效，需要重新登录管理员。</p>
          <div className="meeting-dialog-actions stage-pair-actions">
            <Button onClick={() => void copyLink()}>复制讲台链接</Button>
            <Button disabled={busy} onClick={() => void generate()}>换一个码</Button>
            <Button disabled={busy} onClick={() => void revoke()}>撤销配对</Button>
            <Button variant="primary" onClick={onClose}>完成</Button>
          </div>
          {copied && <p className="small muted" role="status">{copied}</p>}
          <p className="small muted">配对的讲台只能放映画面并在该设备采集录音、字幕，不能进入控台、档案库与设置。换码、撤销或会议结束后立即失效。</p>
        </div>
      )}
      {!loading && status && !status.active && (
        <div className="stage-pair">
          <p>还没有配对讲台。生成后本场会议内有效，给另一台设备只开放讲台放映。</p>
          <div className="meeting-dialog-actions stage-pair-actions">
            <Button variant="primary" disabled={busy} onClick={() => void generate()}>生成配对码</Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
