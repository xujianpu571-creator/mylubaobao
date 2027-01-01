import { StudentEntry } from '../features/auth/student-entry.tsx';
import { StrictMode, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app.tsx';
import { AdminLogin, type AdminSession } from '../features/auth/admin-login.tsx';
import { EntryLoading, IdentityEntry, type EntryIdentity } from '../features/auth/identity-entry.tsx';
import { StagePairing, queryPairCode } from '../features/auth/stage-pairing.tsx';
import { clearStageTabToken, readStageTabToken } from '../features/auth/stage-session-token.ts';
import '../styles/tokens.css';
import '../styles/app.css';

// 管理接口返回 401 时通知登录闸门重新读取会话；本机与云端共用同一份登录界面。
// 讲台标签页会把标签页级令牌放进 X-Stage-Token 头，服务端据此只按讲台会话放行；
// 控台标签页不带该头，仍按管理员 Cookie 鉴权，同浏览器两个标签页互不影响。
const nativeFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  let target: RequestInfo | URL = input;
  let options = init;
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const stageToken = readStageTabToken();
  if (stageToken && url.startsWith('/api/')) {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has('X-Stage-Token')) headers.set('X-Stage-Token', stageToken);
    if (input instanceof Request) target = new Request(input, { headers });
    else options = { ...init, headers };
  }
  const response = await nativeFetch(target, options);
  if (response.status === 401 && url.startsWith('/api/') && !url.startsWith('/api/auth/')) {
    window.dispatchEvent(new Event('admin:unauthorized'));
  } else if (response.status === 403 && url.startsWith('/api/') && !url.startsWith('/api/auth/')) {
    // clone 后读取错误码，不消耗调用方自己的响应体。
    void response.clone().json().then((body: { code?: unknown } | null) => {
      if (body?.code === 'STAGE_SESSION_ONLY') window.dispatchEvent(new Event('admin:session-replaced'));
    }).catch(() => undefined);
  }
  return response;
};

type EntryMode = 'choose' | 'admin' | 'stage' | 'student';

function roleOf(data: AdminSession) {
  if (!data.authenticated) return null;
  // 常驻人员账号只返回教务组（staff）；讲台仅配对码进入（stageOnly）；其余按管理员处理。
  if (data.role === 'staff') return 'staff';
  return data.stageOnly === true ? 'stage' : 'admin';
}

function Root() {
  const [session, setSession] = useState<AdminSession | null>(null);
  const [failed, setFailed] = useState(false);
  // 配对链接 /?pair=XXXXXX 或 #/stage 直接进讲台入口（已保存续连令牌时自动续连）。
  const [entry, setEntry] = useState<EntryMode>(() => (
    queryPairCode().length === 6 || window.location.hash === '#/stage' ? 'stage' : 'choose'
  ));
  // 本次进入是否已选定身份：服务端会话有效时（刷新 / 重开）由 load 自动置为 true，
  // 按服务端返回角色直接进入对应界面，不再重复经过身份选择；未登录 / 会话失效 / 主动切换身份才停在身份选择页。
  const [entered, setEntered] = useState(false);
  const [notice, setNotice] = useState('');
  const hadSession = useRef(false);
  const lastRole = useRef<ReturnType<typeof roleOf>>(null);
  // 控台写请求收到 403 STAGE_SESSION_ONLY：会话已被同浏览器另一标签页的讲台配对替换。
  const sessionReplaced = useRef(false);
  // 上次选择的身份：从登录 / 配对 / 学生页返回身份首屏时用于恢复焦点。
  const lastChoice = useRef<EntryIdentity | null>(null);
  const inApp = session?.authenticated === true && entered;

  // 进入应用时给「进入前那条历史记录」打上 choose 标记，再压一条 app 记录：
  // 浏览器「返回」落到 choose 标记即回身份选择页（可直接换身份），不会离开站点。
  // 用历史 state 标记而不是比对 URL：应用内切页会改 hash，且讲台/教务会强制改写地址。
  useEffect(() => {
    if (!inApp) return;
    if (window.history.state?.mylubaobaoEntry === 'app') return;
    const href = window.location.href;
    window.history.replaceState({ mylubaobaoEntry: 'choose' }, '', href);
    window.history.pushState({ mylubaobaoEntry: 'app' }, '', href);
  }, [inApp]);

  useEffect(() => {
    if (!entered) return;
    function handlePop() {
      if (window.history.state?.mylubaobaoEntry !== 'choose') return;
      // 退到进入应用前的那条记录：回到身份选择页，保留登录态以便直接换其他身份；清掉路由 hash 避免下一身份落错页。
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      setEntered(false);
      setEntry('choose');
      setNotice('');
    }
    window.addEventListener('popstate', handlePop);
    return () => window.removeEventListener('popstate', handlePop);
  }, [entered]);

  useEffect(() => {
    let alive = true;
    async function load() {
      try {
        const response = await fetch('/api/auth/session', { cache: 'no-store' });
        if (!response.ok) throw new Error('session unavailable');
        const data = await response.json() as AdminSession;
        if (!alive) return;
        if (data.authenticated) {
          const role = roleOf(data);
          if (sessionReplaced.current && lastRole.current && lastRole.current !== role) {
            // 同浏览器另一标签页配对讲台：管理员/教务会话被换成讲台会话，回到身份选择并说明原因，
            // 让用户重新登录管理员，而不是把后续操作都显示成普通失败。
            sessionReplaced.current = false;
            hadSession.current = true;
            lastRole.current = role;
            setEntered(false);
            setEntry('choose');
            setNotice('本浏览器已切换为讲台会话，控台的管理员登录已失效。请重新登录管理员账号，或用另一台设备 / 无痕窗口打开讲台。');
          } else {
            sessionReplaced.current = false;
            hadSession.current = true;
            lastRole.current = role;
            setEntered(true);
            setNotice('');
          }
        } else if (hadSession.current) {
          setEntered(false);
          // 会话被撤销、换码、会议结束或登录失效：回到对应的入口并说明原因。
          const previous = lastRole.current;
          hadSession.current = false;
          lastRole.current = null;
          // 同身份在另一端登录会把本机挤下线：优先给出明确提示，其余情况沿用原有「会话失效」文案。
          const superseded = data.superseded === true;
          if (previous === 'stage') {
            setEntry('stage');
            setNotice(superseded ? '讲台已在另一台设备打开，本机已下线；请重新输入配对码。' : '讲台会话已失效，请重新输入配对码。');
          } else if (previous) {
            setEntry('admin');
            setNotice(superseded ? (previous === 'admin' ? '管理员已在其他设备登录，本机已下线，请重新登录。' : '该账号已在其他设备登录，本机已下线，请重新登录。') : '登录状态已失效，请重新登录。');
          }
        }
        setSession(data);
        setFailed(false);
      } catch {
        if (alive) setFailed(true);
      }
    }
    void load();
    const onUnauthorized = () => { void load(); };
    const onReplaced = () => { sessionReplaced.current = true; void load(); };
    window.addEventListener('admin:unauthorized', onUnauthorized);
    window.addEventListener('admin:session-replaced', onReplaced);
    return () => {
      alive = false;
      window.removeEventListener('admin:unauthorized', onUnauthorized);
      window.removeEventListener('admin:session-replaced', onReplaced);
    };
  }, []);

  if (failed) return (
    <main className="app-loading" role="alert">
      <p className="muted">无法连接服务。</p>
      <button className="btn" type="button" onClick={() => { setFailed(false); window.location.reload(); }}>重试</button>
    </main>
  );
  if (!session) return <EntryLoading />;

  const clearPairParam = () => {
    const url = new URL(window.location.href);
    if (url.searchParams.has('pair')) {
      url.searchParams.delete('pair');
      window.history.replaceState(null, '', url.toString());
    }
  };
  const backToChoose = () => { clearPairParam(); setEntry('choose'); setNotice(''); };

  async function refreshSession(): Promise<AdminSession | null> {
    try {
      const response = await fetch('/api/auth/session', { cache: 'no-store' });
      if (!response.ok) return null;
      const data = await response.json() as AdminSession;
      setSession(data);
      setFailed(false);
      return data;
    } catch { return null; }
  }
  // 登录 / 首次设密 / 配对成功后进入对应界面；不整页刷新，避免刷新后又回到身份选择。
  // 管理员登录成功要清掉本标签页可能残留的讲台令牌，否则会话探测会继续按讲台会话返回。
  const enterAfterLogin = async () => {
    clearStageTabToken();
    const data = await refreshSession();
    if (data?.authenticated) { setEntry('choose'); setNotice(''); setEntered(true); }
    else window.location.reload();
  };
  const enterStage = async () => {
    const data = await refreshSession();
    if (data?.authenticated) { setEntry('choose'); setNotice(''); setEntered(true); }
    else window.location.reload();
  };
  // 选择身份：已有该身份的会话直接进入；否则显示对应登录 / 配对码页。
  const chooseIdentity = (id: 'staff' | 'speaker' | 'student') => {
    lastChoice.current = id;
    setNotice('');
    if (id === 'student') { clearStageTabToken(); setEntry('student'); return; }
    const role = session.authenticated ? roleOf(session) : null;
    if (id === 'staff' && readStageTabToken()) {
      // 这个标签页曾配对过讲台：先清本标签页讲台令牌，再按浏览器里的管理员/人员 Cookie 重新判定身份。
      clearStageTabToken();
      void refreshSession().then(data => {
        const nextRole = data?.authenticated ? roleOf(data) : null;
        if (nextRole === 'admin' || nextRole === 'staff') { setEntry('choose'); setEntered(true); }
        else setEntry('admin');
      });
      return;
    }
    if (id === 'staff' && (role === 'admin' || role === 'staff')) { setEntry('choose'); setEntered(true); return; }
    if (id === 'speaker' && role === 'stage') { setEntry('choose'); setEntered(true); return; }
    setEntry(id === 'staff' ? 'admin' : 'stage');
  };

  // 配对链接（/?pair=XXXXXX）优先兑换讲台会话：即使当前浏览器已登录管理员/教务账号，
  // 也先退出账号会话再进入讲台；失效码在配对码页提示。
  if (queryPairCode().length === 6) {
    return <StagePairing notice={notice} onBack={backToChoose} onEntered={enterStage} />;
  }
  // 首次部署（本地与云端一致）必须先设置管理员密码，不经过身份选择。
  if (!session.initialized) return <AdminLogin session={session} onSuccess={enterAfterLogin} />;
  // 本次已选定身份且会话有效：按角色进入对应界面；否则一律先显示身份选择页。
  if (session.authenticated && entered) {
    return <App role={roleOf(session) ?? 'admin'} name={session.name} />;
  }

  if (entry === 'student') return <StudentEntry onBack={backToChoose} />;
  if (entry === 'admin') return <AdminLogin session={session} onBack={backToChoose} onSuccess={enterAfterLogin} />;
  if (entry === 'stage') {
    return <StagePairing notice={notice} onBack={backToChoose} onEntered={enterStage} />;
  }
  return <IdentityEntry notice={notice} restoreFocus={lastChoice.current} onSelect={chooseIdentity} />;
}

const root = document.getElementById('root');
if (!root) throw new Error('应用入口不存在');
createRoot(root).render(<StrictMode><Root /></StrictMode>);
