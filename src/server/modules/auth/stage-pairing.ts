import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

// 去掉 0/O/1/I/L 等易混字符，投影上口头报码也不容易输错。
const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const stageCodeLength = 6;
export const stageCookieName = 'mylubaobao_stage';
export const stageMaxAgeSeconds = 12 * 60 * 60;
export const stagePairPath = '/api/stage/pair';
export const stageResumePath = '/api/stage/resume';

export type StagePairingStatus = { active: boolean; code: string | null; createdAt: number | null };

function hashCode(code: string) {
  return createHash('sha256').update('stage-code:' + code).digest('hex');
}

function hashToken(token: string) {
  return createHash('sha256').update('stage-token:' + token).digest('hex');
}

function generateCode(previous?: string): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    let code = '';
    for (let index = 0; index < stageCodeLength; index += 1) code += alphabet[randomInt(alphabet.length)];
    if (code !== previous) return code;
  }
  return previous === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA';
}

/** 去掉空格与连字符并转大写；不是 6 位有效字符时返回 null。 */
export function normalizeStageCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.toUpperCase().replace(/[\s-]/g, '');
  if (code.length !== stageCodeLength) return null;
  for (const character of code) if (!alphabet.includes(character)) return null;
  return code;
}

/** 讲台会话允许访问的接口白名单：只够完成放映、本机采音与字幕上传，不能改会议状态与任何设置。 */
export function stageAllowedRoute(method: string, pathname: string): boolean {
  if (method === 'GET') {
    return pathname === '/api/settings/preferences'
      || pathname === '/api/meetings/current'
      || pathname === '/api/meetings/previous'
      || pathname === '/api/assets'
      || pathname === '/api/interaction/interfaces'
      || /^\/api\/assets\/[^/]+\/(?:content|pdf-preview|word-preview)$/.test(pathname)
      || /^\/api\/assignment-stream\/[^/]+$/.test(pathname)
      || /^\/api\/meetings\/[^/]+\/recording$/.test(pathname)
      || /^\/api\/meetings\/[^/]+\/captions$/.test(pathname)
      || /^\/api\/meetings\/[^/]+\/realtime$/.test(pathname)
      || /^\/api\/meetings\/[^/]+\/interaction\/(?:entry|public-entry|questions|display|reflections|danmaku|frequent|frequent\/\d+\/sources|qr|public-qr)$/.test(pathname);
  }
  if (method === 'PATCH') {
    return /^\/api\/meetings\/[^/]+\/interaction\/video-playback$/.test(pathname)
      || /^\/api\/meetings\/[^/]+\/course-page$/.test(pathname)
      || /^\/api\/meetings\/[^/]+\/course-playback$/.test(pathname);
  }
  if (method === 'POST') {
    // 讲台单窗口租约：打开讲台页时认领、心跳续约、关闭释放（同一时间只允许一个讲台窗口/设备）。
    if (pathname === '/api/stage/claim' || pathname === '/api/stage/heartbeat' || pathname === '/api/stage/release' ||
        pathname === '/api/stage/capture-token') return true;
    return /^\/api\/meetings\/[^/]+\/recording\/(?:start|takeover|heartbeat|stop)$/.test(pathname)
      || /^\/api\/meetings\/[^/]+\/captions\/(?:start|takeover|stop)$/.test(pathname);
  }
  if (method === 'PUT') {
    return /^\/api\/meetings\/[^/]+\/recording\/chunks\/\d+$/.test(pathname)
      || /^\/api\/meetings\/[^/]+\/captions\/frames\/\d+$/.test(pathname);
  }
  return false;
}

/**
 * 采音写接口：麦克风与收音只属于讲台端（讲台配对会话 / 主讲人账号 / 管理员在讲台页领取的采音令牌）。
 * 管理员会话在控台直接启停、收回或上传录音字幕一律拒绝，读状态接口不在此列。
 */
export function stageCaptureRoute(method: string, pathname: string): boolean {
  if (method === 'POST') {
    return /^\/api\/meetings\/[^/]+\/(?:recording\/(?:start|heartbeat|takeover|stop)|captions\/(?:start|stop|takeover))$/.test(pathname);
  }
  if (method === 'PUT') {
    return /^\/api\/meetings\/[^/]+\/(?:recording\/chunks\/\d+|captions\/frames\/\d+)$/.test(pathname);
  }
  return false;
}

/** 讲台页采音令牌（管理员同机打开讲台时使用）：随机串只存内存，过期即失效，最多同时 64 个。 */
export function createStageCaptureTokens({ ttlMs = 12 * 60 * 60 * 1000, now = Date.now } = {}) {
  const tokens = new Map<string, number>();
  function prune(time: number) {
    for (const [token, expiresAt] of tokens) if (expiresAt <= time) tokens.delete(token);
  }
  return {
    issue(): string {
      const time = now();
      prune(time);
      if (tokens.size >= 64) tokens.delete(tokens.keys().next().value as string);
      const token = randomBytes(24).toString('hex');
      tokens.set(token, time + ttlMs);
      return token;
    },
    verify(value: unknown): boolean {
      if (typeof value !== 'string' || !value) return false;
      const expiresAt = tokens.get(value);
      if (expiresAt === undefined) return false;
      if (expiresAt <= now()) {
        tokens.delete(value);
        return false;
      }
      return true;
    },
  };
}

/** 配对码尝试限流：按来源地址计数，窗口内失败过多就暂时拒绝，避免 6 位码被穷举。 */
export function createStagePairLimiter({ maxAttempts = 10, windowMs = 60_000, now = Date.now } = {}) {
  const attempts = new Map<string, { count: number; resetAt: number }>();

  function prune(time: number) {
    for (const [key, entry] of attempts) if (entry.resetAt <= time) attempts.delete(key);
  }

  return {
    check(source: string): boolean {
      const time = now();
      if (attempts.size > 256) prune(time);
      const entry = attempts.get(source);
      if (!entry || entry.resetAt <= time) return true;
      return entry.count < maxAttempts;
    },
    fail(source: string) {
      const time = now();
      const entry = attempts.get(source);
      if (!entry || entry.resetAt <= time) attempts.set(source, { count: 1, resetAt: time + windowMs });
      else entry.count += 1;
    },
    clear(source: string) {
      attempts.delete(source);
    },
  };
}

/**
 * 讲台配对码存储：每场会议至多一个配对码，重新生成或撤销即让已配对的讲台失效；
 * 配对成功同时登记长期设备授权（`stage_devices`），跨场次自动续用，换码/撤销/退出讲台即失效。
 * 配对状态查询始终关联当前会议且要求未结束。
 */
export function openStagePairing(db: DatabaseSync) {
  // app 启动时会议表的迁移尚未执行，这里延迟到首次使用再建表并准备语句。
  let statements: {
    getForMeeting: StatementSync; rotate: StatementSync; remove: StatementSync; current: StatementSync; setToken: StatementSync;
    insertDevice: StatementSync; hasDevice: StatementSync; deleteDevice: StatementSync; deleteAllDevices: StatementSync; clearPairingToken: StatementSync;
    clearAllPairingTokens: StatementSync;
  } | null = null;

  function prepared() {
    if (statements) return statements;
    db.exec(readFileSync(new URL('../../db/migrations/031-stage-pairing.sql', import.meta.url), 'utf8'));
    db.exec(readFileSync(new URL('../../db/migrations/048-stage-devices.sql', import.meta.url), 'utf8'));
    statements = {
      getForMeeting: db.prepare('SELECT code, created_at AS createdAt FROM stage_pairings WHERE meeting_id = ?'),
      rotate: db.prepare(`
        INSERT INTO stage_pairings (meeting_id, code, token_hash, created_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (meeting_id) DO UPDATE SET code = excluded.code, token_hash = excluded.token_hash, created_at = excluded.created_at
      `),
      remove: db.prepare('DELETE FROM stage_pairings WHERE meeting_id = ?'),
      current: db.prepare(`
        SELECT p.meeting_id AS meetingId, p.code AS code, p.token_hash AS tokenHash, p.created_at AS createdAt,
          json_extract(m.state, '$.phase') AS phase
        FROM stage_pairings p JOIN meetings m ON m.id = p.meeting_id
        WHERE m.is_current = 1
      `),
      setToken: db.prepare('UPDATE stage_pairings SET token_hash = ? WHERE meeting_id = ?'),
      insertDevice: db.prepare('INSERT OR REPLACE INTO stage_devices (token_hash, created_at) VALUES (?, ?)'),
      hasDevice: db.prepare('SELECT 1 AS ok FROM stage_devices WHERE token_hash = ?'),
      deleteDevice: db.prepare('DELETE FROM stage_devices WHERE token_hash = ?'),
      deleteAllDevices: db.prepare('DELETE FROM stage_devices'),
      clearPairingToken: db.prepare('UPDATE stage_pairings SET token_hash = ? WHERE token_hash = ?'),
      // 空串不是合法令牌哈希：让配对表里登记的讲台令牌也一并失效（authenticate 按长度不匹配拒绝）。
      clearAllPairingTokens: db.prepare("UPDATE stage_pairings SET token_hash = ''"),
    };
    return statements;
  }

  function currentPairing() {
    return prepared().current.get() as { meetingId: string; code: string; tokenHash: string; createdAt: number; phase: string } | undefined;
  }

  function activeCurrent() {
    const row = currentPairing();
    return row && row.phase !== 'ended' ? row : undefined;
  }

  return {
    status(meetingId: string, phase: string): StagePairingStatus {
      if (phase === 'ended') return { active: false, code: null, createdAt: null };
      const row = prepared().getForMeeting.get(meetingId) as { code: string; createdAt: number } | undefined;
      return row ? { active: true, code: row.code, createdAt: row.createdAt } : { active: false, code: null, createdAt: null };
    },
    create(meetingId: string, at: number): { code: string; createdAt: number } {
      const store = prepared();
      const previous = store.getForMeeting.get(meetingId) as { code: string } | undefined;
      const code = generateCode(previous?.code);
      // 换码即让已配对的设备全部失效；设备持久授权只认最近一次配对。
      store.deleteAllDevices.run();
      store.rotate.run(meetingId, code, hashToken(randomBytes(24).toString('base64url')), at);
      return { code, createdAt: at };
    },
    revoke(meetingId: string) {
      const store = prepared();
      store.deleteAllDevices.run();
      store.remove.run(meetingId);
    },
    /**
     * 用配对码换取讲台授权令牌：令牌同时登记为长期设备授权（跨场次有效，直到换码/撤销/退出讲台）。
     * 讲台同一时刻只允许一台设备：新配对立即作废此前全部讲台设备授权。
     */
    exchange(code: unknown): string | null {
      const normalized = normalizeStageCode(code);
      if (!normalized) return null;
      const row = activeCurrent();
      if (!row) return null;
      const candidate = Buffer.from(hashCode(normalized), 'hex');
      const expected = Buffer.from(hashCode(row.code), 'hex');
      if (!timingSafeEqual(candidate, expected)) return null;
      const token = randomBytes(24).toString('base64url');
      const store = prepared();
      const hash = hashToken(token);
      store.deleteAllDevices.run();
      store.setToken.run(hash, row.meetingId);
      store.insertDevice.run(hash, Date.now());
      return token;
    },
    /** 让所有已配对讲台设备立即失效（配对被新入口顶替、或主讲人/管理员进入讲台时调用）。 */
    revokeAllDevices() {
      const store = prepared();
      store.deleteAllDevices.run();
      store.clearAllPairingTokens.run();
    },
    /**
     * 校验讲台授权令牌：本场配对令牌或长期设备令牌均有效。
     * 设备授权跨场次、结束态仍保留，换码、控台撤销或讲台退出登录即失效。
     */
    authenticate(token: string | undefined): string | null {
      if (!token || !/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
      const store = prepared();
      const hash = hashToken(token);
      const row = currentPairing();
      if (row) {
        const candidate = Buffer.from(hash, 'hex');
        const expected = Buffer.from(row.tokenHash, 'hex');
        if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) return row.meetingId;
      }
      return store.hasDevice.get(hash) ? 'device' : null;
    },
    /** 讲台退出登录：只撤销这台设备的授权（其他设备与会场配对码不受影响）。 */
    revokeDevice(token: string | undefined): boolean {
      if (!token || !/^[A-Za-z0-9_-]{20,64}$/.test(token)) return false;
      const store = prepared();
      const hash = hashToken(token);
      store.deleteDevice.run(hash);
      // 同一令牌若也是本场配对令牌，一并作废，避免旧 Cookie 被重放。
      store.clearPairingToken.run(hashToken(randomBytes(24).toString('base64url')), hash);
      return true;
    },
  };
}
