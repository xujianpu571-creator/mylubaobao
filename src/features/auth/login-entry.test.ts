import { existsSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

const main = readFileSync(new URL('../../app/main.tsx', import.meta.url), 'utf8');
const identity = readFileSync(new URL('./identity-entry.tsx', import.meta.url), 'utf8');
const login = readFileSync(new URL('./admin-login.tsx', import.meta.url), 'utf8');
const pairing = readFileSync(new URL('./stage-pairing.tsx', import.meta.url), 'utf8');

test('身份首屏：入口壳共用鲁宝宝九层形象 + 项目自有头像胶囊，无自造宠物与点阵背景', () => {
  const shell = readFileSync(new URL('./entry-shell.tsx', import.meta.url), 'utf8');
  const mascot = readFileSync(new URL('../../components/brand/mascot.tsx', import.meta.url), 'utf8');
  const css = readFileSync(new URL('./entry-shell.css', import.meta.url), 'utf8');
  const mascotCss = readFileSync(new URL('../../components/brand/mascot.css', import.meta.url), 'utf8');
  assert.match(shell, /<Mascot \/>/, '入口壳左侧挂载同一只鲁宝宝');
  for (const layer of ['bot-base', 'bot-pupils', 'bot-lid', 'bot-brow-l', 'bot-brow-r', 'bot-mouth-smile', 'bot-mouth-grin', 'bot-mouth-o', 'bot-eyes-happy']) {
    assert.ok(mascot.includes(`'${layer}'`), `鲁宝宝九层素材 ${layer}`);
    assert.ok(existsSync(new URL(`../../../public/avatars/bot/${layer}.webp`, import.meta.url)), `图层文件 ${layer}.webp 已就位`);
  }
  assert.ok(mascot.includes('prefers-reduced-motion'), '鲁宝宝保留 reduced-motion 降级');
  assert.ok(mascotCss.includes('.mascot'), '鲁宝宝样式已就位');
  assert.ok(!identity.includes('LubaoPet') && !identity.includes('EntryBackdrop'), '不再使用自造 SVG 宠物与点阵背景');
  assert.ok(!identity.includes('entry-keys'), '底部不再有上下回车提示');
  assert.match(identity, /title: '管理人员'[\s\S]*?title: '主讲人'[\s\S]*?title: '学生'/);
  assert.ok(identity.includes('<SpeakerAvatar asset={option.avatar} />'), '胶囊头像复用项目自有 SpeakerAvatar');
  assert.match(identity, /avatar: 'student-5'[\s\S]*?avatar: 'student-7'[\s\S]*?avatar: 'student-3'/, '三枚胶囊按固定资源复用现有头像');
  assert.ok(!existsSync(new URL('./lubao-pet.tsx', import.meta.url)), '自造 SVG 宠物组件已删除');
  assert.ok(!existsSync(new URL('./entry-backdrop.tsx', import.meta.url)), '点阵背景组件已删除');
  assert.match(css, /\.entry-screen \{/, '入口壳全铺画布');
  assert.match(css, /\.pill \{/, '身份胶囊');
  assert.match(css, /\.pill:hover \{[\s\S]*?background: var\(--pill-tint\)/, '悬停整枚胶囊变色');
  assert.match(css, /\.pill-avatar \{[\s\S]*?background: var\(--blue-soft\)/, '头像圆底保持蓝底不变');
  assert.ok(!css.includes('--pet-'), '自造宠物色板已移除');
  assert.ok(!css.includes('entry-backdrop') && !css.includes('entry-guide'), '点阵背景与引导箭头样式已移除');
  const tokens = readFileSync(new URL('../../styles/tokens.css', import.meta.url), 'utf8');
  assert.equal((tokens.match(/--pill-tint:/g) ?? []).length, 2, '--pill-tint 亮 / 暗各一份');
});

test('入口家族与讲台等待共用 EntryShell，表单样式限定在入口面板作用域', () => {
  for (const file of ['identity-entry.tsx', 'admin-login.tsx', 'stage-pairing.tsx', 'student-entry.tsx']) {
    const src = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
    assert.ok(src.includes('<EntryShell'), `${file} 套入口壳`);
  }
  const shellCss = readFileSync(new URL('./entry-shell.css', import.meta.url), 'utf8');
  assert.ok(shellCss.includes('.entry-panel .field-input') && shellCss.includes('.entry-panel .stage-pair-box'),
    '表单与配对码样式限定在 .entry-panel 作用域内');
  const legacy = readFileSync(new URL('./admin-login.css', import.meta.url), 'utf8');
  assert.ok(!legacy.includes('.entry-card') && !legacy.includes('.admin-login-card'), '旧入口卡样式已清理');
  assert.ok(!legacy.includes('.entry-option') && !legacy.includes('entry-mascot-float'), '旧身份列表与自造形象动画已清理');
});

test('入口页 UX：表单不预禁用提交、错误与输入框关联、返回恢复焦点', () => {
  assert.ok(!pairing.includes('disabled={busy || code.length !== codeLength}'), '配对码页不在提交前预禁用按钮');
  assert.match(pairing, /aria-describedby=\{error \? 'stage-pair-error' : undefined\}/);
  assert.match(login, /aria-pressed=\{visible\}/);
  assert.match(login, /aria-describedby=\{error \? errorId : undefined\}/);
  assert.match(main, /const lastChoice = useRef<EntryIdentity \| null>\(null\)/);
  assert.match(main, /restoreFocus=\{lastChoice\.current\}/);
  assert.match(main, /if \(!session\) return <EntryLoading \/>/);
});

test('返回与切换身份：浏览器返回回身份选择，身份菜单与讲台等待页可切换身份', () => {
  assert.match(main, /replaceState\(\{ mylubaobaoEntry: 'choose' \}/, '进入前那条历史记录打 choose 标记');
  assert.match(main, /pushState\(\{ mylubaobaoEntry: 'app' \}/, '进入后压一条 app 记录');
  assert.match(main, /window\.history\.state\?\.mylubaobaoEntry !== 'choose'/, '返回落到 choose 标记才回身份选择');
  assert.match(main, /window\.addEventListener\('popstate', handlePop\)/, '监听浏览器返回');
  const app = readFileSync(new URL('../../app/app.tsx', import.meta.url), 'utf8');
  assert.match(app, /replaceState\(window\.history\.state, '', window\.location\.pathname \+ window\.location\.search \+ '#\/stage'\)/,
    '讲台改写 hash 保留历史 state 标记');
  assert.match(app, /replaceState\(window\.history\.state, '', window\.location\.pathname \+ window\.location\.search \+ '#\/archive'\)/,
    '教务改写 hash 保留历史 state 标记');
  assert.ok(!app.includes("+ '#/admin'"), '退出登录后不残留 #/admin');
  const menu = readFileSync(new URL('../../components/layout/identity-menu.tsx', import.meta.url), 'utf8');
  assert.match(menu, />切换身份<\/Button>/, '身份菜单提供切换身份');
  assert.match(menu, />退出登录<\/Button>/, '身份菜单保留退出登录');
});

test('切换身份回首页：高亮上次身份并展示退出提示，不改登录 / 退出流程', () => {
  const menu = readFileSync(new URL('../../components/layout/identity-menu.tsx', import.meta.url), 'utf8');
  assert.ok(menu.includes('rememberSwitch(identity, `已退出${roleLabel}身份，可选择其他身份登录。`)'), '切换身份先记录上次身份与提示');
  assert.match(menu, /<Button onClick=\{\(\) => \{ setOpen\(false\); switchIdentity\(\); \}\}>切换身份<\/Button>/);
  assert.match(menu, /<Button onClick=\{\(\) => \{ setOpen\(false\); onLogout\(\); \}\}>退出登录<\/Button>/, '退出登录不写提示');
  assert.ok(identity.includes('consumeSwitch()') && identity.includes('上次登录'), '回首页读取切换记录并显示上次登录小标');
  const helper = readFileSync(new URL('./switch-notice.ts', import.meta.url), 'utf8');
  assert.ok(helper.includes("'mylubaobao:switch-identity'") && helper.includes("'mylubaobao:switch-notice'"));
});

test('登录入口：未登录先选身份，会话有效刷新自动进入原身份，配对链接直达讲台', () => {
  assert.match(identity, /title: '管理人员'[\s\S]*?title: '主讲人'/);
  assert.match(identity, /title: '管理人员', sub: '管理员 · 教务人员'/, '管理人员卡片包含教务人员');
  assert.match(main, /useState<EntryMode>\(\(\) => \(\s*queryPairCode\(\)\.length === 6 \|\| window\.location\.hash === '#\/stage' \? 'stage' : 'choose'\s*\)\)/,
    '默认身份选择，带合法 pair 参数或 #/stage 时直达讲台入口');
  assert.match(main, /setEntry\(id === 'staff' \? 'admin' : 'stage'\)/, '管理人员进账号登录，主讲人进配对码页');
  assert.match(main, /if \(queryPairCode\(\)\.length === 6\) \{[\s\S]*?<StagePairing[\s\S]*?onBack=\{backToChoose\}/,
    '配对链接优先于已登录会话兑换讲台');
  assert.ok(!main.includes('onSwitchAccount') && !pairing.includes('onSwitchAccount'), '讲台入口只留配对码，不再提供主讲人账号登录');
  assert.match(main, /if \(data\.authenticated\) \{[\s\S]*?setEntered\(true\);[\s\S]*?setNotice\(''\)/,
    '会话有效（刷新 / 重开）直接恢复原身份进入应用，不再重复身份选择');
  assert.ok(!main.includes('即使浏览器保留有效登录 Cookie，也不自动跳过身份选择页'), '旧的强制身份选择说明已移除');
  assert.match(main, /if \(session\.authenticated && entered\) \{\s*return <App role=/,
    '服务端会话有效且已确定身份后进入应用');
  assert.match(main, /const chooseIdentity = \(id: 'staff' \| 'speaker' \| 'student'\) => \{[\s\S]*?role === 'admin' \|\| role === 'staff'[\s\S]*?role === 'stage'\) \{ setEntry\('choose'\)/,
    '未登录时身份匹配已有会话直接进入，不匹配则显示对应登录 / 配对码页');
  assert.match(main, /url\.searchParams\.delete\('pair'\)/, '离开配对码页时清掉地址里的配对码');
});

test('登录页与配对码页可返回身份选择，云端与本地统一为首次设密 + 身份选择', () => {
  assert.match(login, /onBack\?: \(\) => void; backLabel\?: string;/);
  assert.ok(!login.includes("variant === 'speaker'") && !login.includes('主讲人登录'), '登录页不再提供主讲人账号入口');
  assert.match(login, /admin-login-back[\s\S]*?\{backLabel\}/);
  assert.ok(!login.includes('onSwitchToCode'), '旧的登录页切换入口已由身份选择取代');
  assert.ok(!login.includes('匹配码'), '文案统一为配对码');
  assert.match(pairing, /export function queryPairCode/);
  assert.match(pairing, /onBack\?: \(\) => void; onEntered\?: \(\) => void \| Promise<void>/);
  assert.ok(!pairing.includes('使用主讲人账号登录'), '配对码页不再提供主讲人账号登录');
  assert.match(pairing, /onBack && <button[^>]*className="admin-login-back"[^>]*onClick=\{onBack\}>返回身份选择<\/button>/);
  assert.ok(!pairing.includes('匹配码') && !pairing.includes('匹配讲台'), '文案统一为配对码 / 配对讲台');
  assert.match(main, /if \(!session\.initialized\) return <AdminLogin session=\{session\} onSuccess=\{enterAfterLogin\} \/>;/,
    '首次设密不经过身份选择（本地与云端一致）');
  assert.ok(!main.includes('session.cloudMode)'), '云端未登录时不再强制落到口令页');
  assert.ok(!login.includes('访问口令') && !login.includes('访问验证'), '不再出现访问口令 / 访问验证文案');
  assert.match(login, /const setup = !session\.initialized;/, '首次设密判断与云端无关');
});

test('讲台配对：本机保存设备令牌，再次进入先自动续连，失效才回配对码表单', () => {
  assert.match(pairing, /const resumeKey = 'mylubaobao:stage-resume'/);
  assert.match(pairing, /if \(data\.token\) saveResume\(data\.token\)/, '配对成功保存设备令牌');
  assert.match(pairing, /fetch\('\/api\/stage\/resume'/, '进入配对码页先尝试续连');
  assert.match(pairing, /if \(response\.ok\) \{\s*saveStageTabToken\(token\);\s*await enterStage\(onEntered\)/, '续连成功写入标签页令牌并直接进讲台');
  assert.match(pairing, /clearResume\(\)/, '续连失败清除失效令牌');
  assert.match(pairing, /正在恢复讲台会话…/, '续连时提示恢复中而非显示配对码表单');
  assert.match(pairing, /本机配对一次后自动记住/, '配对码页说明跨场次自动记住');
  assert.match(pairing, /export function clearSavedStageToken\(\)/, '退出登录可清掉本机设备令牌');
  const app = readFileSync(new URL('../../app/app.tsx', import.meta.url), 'utf8');
  assert.match(app, /clearSavedStageToken\(\)/, '讲台退出登录清除本机记住的设备令牌');
  assert.match(app, /onLogout=\{stageOnly \? \(\) => void logout\(\) : undefined\}/, '配对讲台可退出讲台');
  assert.ok(!pairing.includes('匹配码') && !pairing.includes('匹配讲台'), '文案统一为配对码 / 配对讲台');
});
