import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  InteractionOnlineParticipant, InteractionQuestion, ParticipantMyMessage, ParticipantProfile, ParticipantStudentOption, PublicInteractionMeeting,
} from '../../../contracts/interaction.ts';
import { avatarForKey } from '../../../contracts/avatars.ts';
import { InteractionError, type createInteractionStore } from './interaction-store.ts';
import { isQuestionIntent } from './question-display.ts';
import { createRealtimeHub } from '../realtime/realtime-hub.ts';
import {
  participantAdminJs, participantAvatar, participantCaptionsJs, participantClassworkJs, participantCourseJs, participantCss,
  participantFont, participantFontsCss, participantHtml, participantJs, participantLearnerJs,
  participantQuestionnaireJs, participantStudyCourseJs,
} from './participant-page.ts';

export type Participant = {
  id: string; lastSeenAt: number; hasInteracted: boolean;
  profile?: ParticipantProfile; studentId?: string;
};

export const onlineParticipantLimit = 24;

export type InteractionActivity = { scores: ReadonlyMap<string, number>; total: number };

/**
 * 在线同学头像墙数据：30 秒活跃窗口内、已确认姓名或已绑定学生的参与者，最多 24 人。
 * 有互动活动数据时按互动率（互动分）降序、同分按最近活跃；无数据时退回按最近活跃倒序。
 * 匿名连接（未确认姓名/未绑定学生）只计入 online 数字，不进名单；重复身份按 participantId 去重。
 */
export function collectOnlineParticipants(identities: Map<string, Participant>, observedAt: number, windowMs: number,
  resolveStudent?: (studentId: string) => ParticipantStudentOption | null,
  activity?: InteractionActivity): InteractionOnlineParticipant[] {
  // 同一学生档案（studentId）或匿名身份（participantId）只保留最近活跃的一条：
  // 历史重复绑定/多端同时绑定也只显示一个名字，避免在线名单重名。
  const byKey = new Map<string, InteractionOnlineParticipant & { lastSeenAt: number }>();
  for (const participant of identities.values()) {
    if (observedAt - participant.lastSeenAt >= windowMs) continue;
    const student = participant.studentId ? resolveStudent?.(participant.studentId) ?? null : null;
    const name = (student?.name ?? participant.profile?.name ?? '').trim().slice(0, 24);
    if (!name) continue;
    const key = student?.id ?? participant.id;
    const previous = byKey.get(key);
    if (previous && previous.lastSeenAt >= participant.lastSeenAt) continue;
    const score = activity?.scores.get(participant.id) ?? 0;
    byKey.set(key, {
      participantId: participant.id, name, lastSeenAt: participant.lastSeenAt,
      avatar: student?.avatar ?? avatarForKey(participant.id),
      ...(student ? { studentId: student.id } : {}),
      ...(activity ? {
        interactionScore: score,
        interactionRate: activity.total > 0 ? Math.round(score / activity.total * 100) : 0,
      } : {}),
    });
  }
  const entries = [...byKey.values()];
  entries.sort((a, b) => activity
    ? (b.interactionScore ?? 0) - (a.interactionScore ?? 0) || b.lastSeenAt - a.lastSeenAt
    : b.lastSeenAt - a.lastSeenAt);
  return entries.slice(0, onlineParticipantLimit)
    .map(({ participantId, name, avatar, studentId, interactionScore, interactionRate }) => ({
      participantId, name, avatar,
      ...(studentId ? { studentId } : {}),
      ...(interactionScore !== undefined ? { interactionScore } : {}),
      ...(interactionRate !== undefined ? { interactionRate } : {}),
    }));
}
export type ParticipantInvitation = {
  meetingId: string;
  secret: Buffer;
  identities: Map<string, Participant>;
};
type Store = ReturnType<typeof createInteractionStore>;
export type ParticipantStudentAccess = {
  roster: () => ParticipantStudentOption[];
  has: (studentId: string) => boolean;
  /** 把历史（去重合并前）学生 id 解析到当前代表；未提供时退回按 id 精确查找。 */
  resolve?: (studentId: string) => ParticipantStudentOption | null;
  onBind?: (participantId: string, studentId: string) => void;
  /** 释放某台设备的学生绑定（管理员手动释放、被新设备顶掉、换绑时调用）。 */
  release?: (participantId: string, studentId: string) => void;
  /** 该学生档案是否为管理员身份：管理员档案保持单端唯一（需控台释放），不参与学生「后登录顶掉旧设备」。 */
  isAdmin?: (studentId: string) => boolean;
};
type ParticipantState = {
  meeting: PublicInteractionMeeting;
  questions: InteractionQuestion[];
  /** 我的发言收纳（提问 / 随堂心得），课中与会后都可读。 */
  myMessages: ParticipantMyMessage[];
  profile: ParticipantProfile | null;
  student: ParticipantStudentOption | null;
};

const maxAnonymousParticipants = 1_000;
export const participantUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const invitePattern = /^[A-Za-z0-9_-]{24}$/;
const bearerPattern = /^Bearer ([A-Za-z0-9_-]{32})$/;
const tokenPattern = /^[A-Za-z0-9_-]{32}$/;
// 部分发布平台的反向代理会剥离标准 Authorization 头。参与者脚本改用自定义头传 token，
// 服务端两者都接受：本机/直连仍可用 Authorization，云端网关下自定义头可透传。
function participantToken(request: FastifyRequest): string | undefined {
  const direct = request.headers['x-participant-token'];
  if (typeof direct === 'string' && tokenPattern.test(direct)) return direct;
  return bearerPattern.exec(request.headers.authorization ?? '')?.[1];
}
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const publicHtml = participantHtml.toString('utf8').replace('<html ', '<html data-participant-scope="public" ');

export function createParticipantInvitation(meetingId: string, persistedInvite?: string) {
  // 传入持久化 invite 时复用同一入口凭证：进程重启或重新 start 后二维码不变、手机 token 继续有效。
  const invite = persistedInvite ?? randomBytes(18).toString('base64url');
  const invitation: ParticipantInvitation = { meetingId, secret: Buffer.from(invite, 'ascii'), identities: new Map() };
  return { invite, invitation };
}

export type PersistedParticipantIdentity = {
  tokenDigest: string;
  participantId: string;
  profile?: ParticipantProfile;
  studentId?: string;
};

/** 参会身份持久化适配器：由各入口注入，core 不感知 scope 与存储实现。 */
export type ParticipantPersistence = {
  loadIdentity: (tokenDigest: string) => PersistedParticipantIdentity | null;
  saveIdentity: (identity: PersistedParticipantIdentity) => void;
  /** 按来源 IP 找回该 IP 上次已确认身份（仅局域网入口启用；公网入口 IP 均为回环地址，不启用以免串号）。 */
  loadIdentityByIp?: (ip: string) => PersistedParticipantIdentity | null;
  /** 记录某来源 IP 已确认的身份（姓名 / 学生绑定后写入）。 */
  saveIdentityIp?: (ip: string, tokenDigest: string) => void;
};

/**
 * 基于 interaction store 的身份持久化适配器。meetingId 用 getter 动态取值，
 * 使 air/core 在入口尚未 start 或切换会议时也能读到当前会议身份。
 * rememberIp 仅在局域网入口开启：设备拥有各自真实局域网 IP，同 IP 再次扫码可免二次输入。
 */
export function storePersistence(store: Store, scope: 'lan' | 'public', meetingIdOf: () => string | undefined,
  options: { rememberIp?: boolean } = {}): ParticipantPersistence {
  return {
    loadIdentity: tokenDigest => {
      const meetingId = meetingIdOf();
      return meetingId ? store.loadIdentity(scope, meetingId, tokenDigest) : null;
    },
    saveIdentity: identity => {
      const meetingId = meetingIdOf();
      if (meetingId) store.saveIdentity(scope, meetingId, identity);
    },
    ...(options.rememberIp ? {
      loadIdentityByIp: (ip: string) => {
        const meetingId = meetingIdOf();
        return meetingId ? store.loadIdentityByIp(scope, meetingId, ip) : null;
      },
      saveIdentityIp: (ip: string, tokenDigest: string) => {
        const meetingId = meetingIdOf();
        if (meetingId) store.saveIdentityIp(scope, meetingId, ip, tokenDigest);
      },
    } : {}),
  };
}

export function closedEntry(): never {
  throw new InteractionError(410, 'INTERACTION_CLOSED', '本场加入入口已关闭或失效。');
}

/** 回环地址（本机调试 / 自动化测试）不作为「同 IP 免二次输入」的识别依据。 */
function isLoopbackIp(ip: string): boolean {
  return ip === '::1' || ip.startsWith('127.') || ip.startsWith('::ffff:127.');
}

export function readFields(body: unknown, keys: string[], message = '请检查加入或提问请求。') {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== keys.length ||
      !keys.every(key => Object.hasOwn(body, key))) {
    throw new InteractionError(400, 'INVALID_REQUEST', message);
  }
  return body as Record<string, unknown>;
}

export function readParticipantMessage(request: FastifyRequest) {
  const { clientMessageId, text } = readFields(request.body, ['clientMessageId', 'text']);
  if (typeof clientMessageId !== 'string' || !participantUuid.test(clientMessageId) || typeof text !== 'string') {
    throw new InteractionError(400, 'INVALID_REQUEST', '消息编号或文字无效。');
  }
  return { clientMessageId, text };
}

/** 自填昵称校验：姓名必填且 1–24 字，班级可选且不超过 24 字；空白视为清空。 */
export function readProfile(value: unknown): ParticipantProfile {
  const { name, className } = readFields(value, ['name', 'className'], '请检查身份信息。');
  if (typeof name !== 'string' || typeof className !== 'string') {
    throw new InteractionError(400, 'INVALID_PROFILE', '身份信息格式无效。');
  }
  const cleanName = name.trim().slice(0, 24);
  const cleanClass = className.trim().slice(0, 24);
  if (cleanName && [...cleanName].some(char => char === '\u0000' || char === '\n' || char === '\r')) {
    throw new InteractionError(400, 'INVALID_PROFILE', '姓名不能包含换行。');
  }
  return { name: cleanName, className: cleanClass };
}

export function protectParticipantReply(reply: FastifyReply, allowSameOriginMedia = false) {
  const mediaSource = allowSameOriginMedia ? "'self'" : 'blob:';
  reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff')
    .header('Referrer-Policy', 'no-referrer')
    // 头像与字体同源：img-src 放行 'self'，其余图片（课件/背景）仍可用 blob:；PPT 内嵌图片为 data:。
    // frame-src 'self' 只放行同源 H5 课件只读镜像 iframe（响应自带 CSP sandbox 压进不透明源）。
    // script-src 放行 'wasm-unsafe-eval'：Keynote 查看器依赖的 long 库在模块加载时会实例化一段内置 WebAssembly（try/catch 回退纯 JS），
    // 不放行会在控制台报 CSP 违规（仅允许 wasm 编译，不等于放开 eval）。
    .header('Content-Security-Policy', `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' blob: data:; frame-src 'self'; media-src ${mediaSource}; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
}

export function participantError(error: unknown, reply: FastifyReply) {
  if (error instanceof InteractionError) return reply.code(error.statusCode).send({ code: error.code, message: error.message });
  const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
  return reply.code(typeof statusCode === 'number' ? statusCode : 500)
    .send({ code: 'INTERACTION_REQUEST_FAILED', message: '请求失败，请稍后重试。' });
}

export function registerParticipantPage(app: FastifyInstance, scope: 'lan' | 'public') {
  const html = scope === 'public' ? publicHtml : participantHtml;
  app.get('/', (_request, reply) => reply.type('text/html; charset=utf-8').send(html));
  // 公网链接统一走 /p#invite；独立入口服务也需响应 /p，避免扫码回到管理页。
  app.get('/p', (_request, reply) => reply.type('text/html; charset=utf-8').send(html));
  app.get('/participant.css', (_request, reply) => reply.type('text/css; charset=utf-8').send(participantCss));
  app.get('/participant.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantJs));
  app.get('/participant-classwork.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantClassworkJs));
  app.get('/participant-questionnaire.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantQuestionnaireJs));
  app.get('/participant-captions.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantCaptionsJs));
  app.get('/participant-learner.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantLearnerJs));
  app.get('/participant-course.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantCourseJs));
  app.get('/participant-study-course.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantStudyCourseJs));
  app.get('/participant-admin.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(participantAdminJs));
  app.get('/fonts/fonts.css', (_request, reply) => reply.type('text/css; charset=utf-8')
    .header('Cache-Control', 'public, max-age=86400').send(participantFontsCss));
  app.get<{ Params: { filename: string } }>('/fonts/:filename', (request, reply) => {
    const font = participantFont(request.params.filename);
    if (!font) return reply.code(404).send({ code: 'NOT_FOUND', message: '找不到请求的字体。' });
    return reply.type('font/woff2').header('Cache-Control', 'public, max-age=604800').send(font);
  });
  app.get<{ Params: { filename: string } }>('/avatars/:filename', (request, reply) => {
    const avatar = participantAvatar(request.params.filename);
    if (!avatar) return reply.code(404).send({ code: 'NOT_FOUND', message: '找不到请求的头像。' });
    return reply.type('image/webp').header('Cache-Control', 'public, max-age=604800').send(avatar);
  });
}

export function createParticipantCore(store: Store, readInvitation: () => ParticipantInvitation | undefined, now: () => number,
  studentAccess?: ParticipantStudentAccess, persistence?: ParticipantPersistence) {
  function invitation() {
    const current = readInvitation();
    if (!current) closedEntry();
    return current;
  }

  const digests = new WeakMap<Participant, string>();

  function persist(participant: Participant) {
    if (!persistence) return;
    const tokenDigest = digests.get(participant);
    if (!tokenDigest) return;
    persistence.saveIdentity({
      tokenDigest,
      participantId: participant.id,
      ...(participant.profile ? { profile: participant.profile } : {}),
      ...(participant.studentId ? { studentId: participant.studentId } : {}),
    });
  }

  function identity(request: FastifyRequest, current: ParticipantInvitation) {
    const token = participantToken(request);
    if (!token) throw new InteractionError(401, 'INTERACTION_UNAUTHORIZED', '请使用本场二维码重新加入。');
    const tokenDigest = digest(token);
    let found = current.identities.get(tokenDigest);
    if (!found && persistence) {
      // 进程重启后内存 Map 为空：从持久化恢复同一 token 对应的身份，手机无需重新加入。
      const stored = persistence.loadIdentity(tokenDigest);
      if (stored) {
        found = {
          id: stored.participantId, lastSeenAt: now(), hasInteracted: false,
          ...(stored.profile ? { profile: stored.profile } : {}),
          ...(stored.studentId ? { studentId: stored.studentId } : {}),
        };
        current.identities.set(tokenDigest, found);
      }
    }
    if (!found) throw new InteractionError(401, 'INTERACTION_UNAUTHORIZED', '请使用本场二维码重新加入。');
    digests.set(found, tokenDigest);
    return found;
  }

  function join(request: FastifyRequest, capacityMessage: string) {
    const current = invitation();
    const { invite } = readFields(request.body, ['invite']);
    if (typeof invite !== 'string' || !invitePattern.test(invite) ||
        !timingSafeEqual(Buffer.from(invite, 'ascii'), current.secret)) closedEntry();
    const meeting = store.publicMeeting(current.meetingId);
    const token = randomBytes(24).toString('base64url');
    const tokenDigest = digest(token);
    // 同一来源 IP 上次已完成身份确认（姓名 / 学生绑定）：直接沿用该身份并签发新 token，二次扫码免二次输入。
    // 未确认身份的匿名 join 不写 IP 映射，因此不会把匿名身份串给同 IP 的下一台设备；回环地址不参与记忆。
    const remembered = request.ip && !isLoopbackIp(request.ip)
      ? persistence?.loadIdentityByIp?.(request.ip) ?? null : null;
    let participant: Participant | undefined;
    if (remembered) {
      for (const candidate of current.identities.values()) {
        if (candidate.id === remembered.participantId) { participant = candidate; break; }
      }
      if (!participant) {
        participant = {
          id: remembered.participantId, lastSeenAt: now(), hasInteracted: false,
          ...(remembered.profile ? { profile: remembered.profile } : {}),
          ...(remembered.studentId ? { studentId: remembered.studentId } : {}),
        };
      }
      participant.lastSeenAt = now();
    } else {
      if (current.identities.size >= maxAnonymousParticipants) {
        throw new InteractionError(429, 'INTERACTION_CAPACITY', capacityMessage);
      }
      participant = { id: randomUUID(), lastSeenAt: now(), hasInteracted: false };
    }
    current.identities.set(tokenDigest, participant);
    digests.set(participant, tokenDigest);
    persist(participant);
    if (remembered) persistence?.saveIdentityIp?.(request.ip, tokenDigest);
    return { token, meeting };
  }

  /** 身份确认后记住来源 IP 与当前 token 的对应关系（仅局域网入口注入 saveIdentityIp）。 */
  function rememberIp(request: FastifyRequest, participant: Participant) {
    const tokenDigest = digests.get(participant);
    if (!tokenDigest || !persistence?.saveIdentityIp || !request.ip || isLoopbackIp(request.ip)) return;
    persistence.saveIdentityIp(request.ip, tokenDigest);
  }

  function resolveStudent(studentId: string): ParticipantStudentOption | null {
    if (!studentAccess) return null;
    return studentAccess.resolve?.(studentId) ?? studentAccess.roster().find(student => student.id === studentId) ?? null;
  }

  function persistIdentity(tokenDigest: string, participant: Participant) {
    persistence?.saveIdentity({
      tokenDigest, participantId: participant.id,
      ...(participant.profile ? { profile: participant.profile } : {}),
      ...(participant.studentId ? { studentId: participant.studentId } : {}),
    });
  }

  /** 释放一台设备的学生绑定：让出作业名额，并清掉该身份上的学生与自动填充姓名（回到未选本人状态）。 */
  function releaseParticipant(tokenDigest: string, participant: Participant) {
    const studentId = participant.studentId;
    if (!studentId) return false;
    studentAccess?.release?.(participant.id, studentId);
    participant.studentId = undefined;
    participant.profile = undefined;
    persistIdentity(tokenDigest, participant);
    return true;
  }

  /** 管理员手动释放：把该学生档案从当前所有设备解绑，返回释放的设备数。 */
  function releaseStudent(studentId: string) {
    const current = readInvitation();
    if (!current) return 0;
    let released = 0;
    for (const [tokenDigest, participant] of current.identities) {
      if (participant.studentId !== studentId) continue;
      if (releaseParticipant(tokenDigest, participant)) released += 1;
    }
    return released;
  }

  /** 当前参与者的举手状态与队列（含本人位次）；状态以服务端队列为准。 */
  function raiseState(meetingId: string, participantId: string) {
    const raises = store.listRaises(meetingId).map(raise => ({ ...raise, mine: raise.participantId === participantId }));
    const index = raises.findIndex(raise => raise.mine === true);
    return { raised: index >= 0, position: index >= 0 ? index + 1 : null, raises };
  }

  return {
    meeting: () => store.publicMeeting(invitation().meetingId),
    requireIdentity: (request: FastifyRequest) => identity(request, invitation()),
    releaseStudent,
    register(app: FastifyInstance, {
      capacityMessage, extendState, beforeQuestionInsert, afterQuestion, afterIdentify, realtimeSignature, realtimeCaptions,
    }: {
      capacityMessage: string;
      extendState?: (state: ParticipantState, participant: Participant) => object;
      beforeQuestionInsert?: (participant: Participant) => () => void;
      /** 提问成功写入后回调（学伴回复等旁路，不阻塞响应）。 */
      afterQuestion?: (participant: Participant, question: InteractionQuestion) => void;
      /** 参与者确认 / 更新身份（姓名非空）后回调（学伴入场欢迎）。 */
      afterIdentify?: (participant: Participant) => void;
      /** 手机端状态变化签名（字幕/纪要/课件/作业等，由调用方提供），变化即长轮询推送最新 state。 */
      realtimeSignature?: (meetingId: string) => string;
      /** 手机实时字幕快照（开启字幕模块时提供），随长轮询一并下发。 */
      realtimeCaptions?: () => { revision: number; partial: string | null; final: string | null } | null;
    }) {
      const links = new Map<string, { token: string; expires: number; meetingId: string }>();
      const failures = new Map<string, { count: number; until: number }>();
      app.post('/api/participant/device-code', request => {
        const current = invitation();
        const participant = identity(request, current);
        if (!participant.studentId) throw new InteractionError(403, 'STUDENT_REQUIRED', '请先选择本人。');
        for (const [code, value] of links) if (value.expires < now()) links.delete(code);
        if (links.size >= 100) throw new InteractionError(429, 'DEVICE_LINK_BUSY', '请稍后再试。');
        const code = randomBytes(6).toString('hex').toUpperCase();
        const token = randomBytes(24).toString('base64url');
        current.identities.set(digest(token), participant);
        digests.set(participant, digest(token));
        persist(participant);
        links.set(code, { token, expires: now() + 120_000, meetingId: current.meetingId });
        return { code, expiresIn: 120 };
      });
      app.post('/api/participant/device-link', request => {
        const current = invitation();
        const { code, invite } = readFields(request.body, ['code', 'invite']);
        const source = request.ip || 'unknown';
        const attempt = failures.get(source);
        if (attempt && attempt.until > now() && attempt.count >= 5)
          throw new InteractionError(429, 'DEVICE_LINK_LIMIT', '尝试过多，请两分钟后再试。');
        const value = typeof code === 'string' ? links.get(code.toUpperCase()) : undefined;
        if (!value || value.expires < now() || value.meetingId !== current.meetingId ||
          typeof invite !== 'string' || invite !== current.secret.toString('ascii')) {
          if (failures.size > 1000) for (const [ip, item] of failures) if (item.until < now()) failures.delete(ip);
          failures.set(source, { count: (attempt && attempt.until > now() ? attempt.count : 0) + 1, until: now() + 120_000 });
          throw new InteractionError(400, 'DEVICE_LINK_INVALID', '关联码无效或已过期。');
        }
        links.delete(String(code).toUpperCase());
        failures.delete(source);
        return { token: value.token, meeting: store.publicMeeting(current.meetingId) };
      });
      app.post('/api/participant/join', request => join(request, capacityMessage));
      const hub = createRealtimeHub();
      let lastSignature: string | null = null;
      const sampler = setInterval(() => {
        if (!hub.hasSubscribers()) return;
        for (const meetingId of hub.activeMeetings()) {
          let signature: string;
          try {
            signature = `${store.display(meetingId).revision}|${realtimeSignature?.(meetingId) ?? ''}`;
          } catch { continue; }
          if (lastSignature !== null && signature !== lastSignature) hub.touch(meetingId, 'state');
          lastSignature = signature;
        }
      }, 60);
      sampler.unref?.();
      app.addHook('preClose', async () => { clearInterval(sampler); hub.shutdown(); });
      function buildState(current: ParticipantInvitation, participant: Participant) {
        // 结束后入口保留为只读：已加入的手机仍可取纪要/总结，但不能再提问或互动。
        const meeting = store.visibleReadMeeting(current.meetingId);
        const state = {
          meeting,
          questions: meeting.phase === 'ended' ? [] : store.ownQuestions(current.meetingId, participant.id),
          // 我的发言收纳：与现场墙同口径分类（明确疑问进提问，其余进随堂心得），会后仍可查看。
          myMessages: store.myMessages(current.meetingId, participant.id).map((message): ParticipantMyMessage => ({
            id: message.id, sequence: message.sequence, text: message.text, createdAt: message.createdAt,
            kind: isQuestionIntent(message.text) ? 'question' : 'reflection',
          })),
          profile: participant.profile ?? null,
          student: participant.studentId ? resolveStudent(participant.studentId) : null,
        };
        const result = extendState ? extendState(state, participant) : state;
        participant.lastSeenAt = now();
        return result;
      }
      app.get('/api/participant/state', request => {
        const current = invitation();
        const participant = identity(request, current);
        return buildState(current, participant);
      });
      // 手机端长轮询：状态有变化立即返回最新 state；无变化挂起最多 20s 后空返回，客户端立即续连。
      app.get<{ Querystring: { since?: string } }>('/api/participant/realtime', async (request, reply) => {
        const current = invitation();
        const participant = identity(request, current);
        const meetingId = current.meetingId;
        const sinceRaw = Number(request.query.since ?? -1);
        const since = Number.isFinite(sinceRaw) ? sinceRaw : -1;
        const abort = new AbortController();
        const onClose = () => abort.abort();
        request.raw.on('close', onClose);
        try {
          const result = await hub.wait(meetingId, ['state'], since, 20_000, abort.signal);
          if (!result) return reply.code(204).send();
          const payload: Record<string, unknown> = { seq: result.seq, changed: result.changed };
          if (result.reset) payload.reset = true;
          if (since >= 0 && (result.reset || result.changed.length)) {
            payload.state = buildState(current, participant);
            const captionValue = realtimeCaptions?.();
            if (captionValue) payload.captions = captionValue;
          }
          return payload;
        } finally {
          request.raw.off('close', onClose);
        }
      });
      app.put('/api/participant/profile', request => {
        const current = invitation();
        const participant = identity(request, current);
        const profile = readProfile(request.body);
        participant.profile = profile.name ? profile : undefined;
        participant.lastSeenAt = now();
        persist(participant);
        if (profile.name) {
          rememberIp(request, participant);
          try { afterIdentify?.(participant); } catch { /* 学伴旁路失败不影响身份保存 */ }
        }
        return { profile: participant.profile ?? null };
      });
      if (studentAccess) {
        app.get('/api/participant/students', request => {
          const current = invitation();
          identity(request, current);
          store.publicMeeting(current.meetingId);
          return { students: studentAccess.roster() };
        });
        app.put('/api/participant/student', request => {
          const current = invitation();
          const participant = identity(request, current);
          store.publicMeeting(current.meetingId);
          const { studentId } = readFields(request.body, ['studentId'], '请选择学生档案。');
          if (typeof studentId !== 'string' || !participantUuid.test(studentId)) {
            throw new InteractionError(400, 'INVALID_STUDENT', '学生档案编号无效。');
          }
          // 旧 id 解析到同身份的代表，保证既有绑定与去重后的名单一致。
          const student = resolveStudent(studentId);
          if (!student || !studentAccess.has(student.id)) {
            throw new InteractionError(404, 'STUDENT_NOT_FOUND', '找不到该学生档案。');
          }
          // 学生身份唯一（后登录生效）：同一学生档案只保留一台设备在线，新设备选择本人时直接顶掉旧设备
          // （旧设备立即回到未选本人并释放作业名额），不再要求联系老师释放或等旧设备超时。
          // 管理员档案例外：保持单端唯一，需在控台释放，避免学生误选管理员身份踢掉教师手机。
          const holders = new Map<string, { tokenDigests: string[]; participant: Participant }>();
          for (const [tokenDigest, other] of current.identities) {
            if (other.id === participant.id || other.studentId !== student.id) continue;
            const seen = holders.get(other.id);
            if (seen) seen.tokenDigests.push(tokenDigest);
            else holders.set(other.id, { tokenDigests: [tokenDigest], participant: other });
          }
          if (holders.size && studentAccess.isAdmin?.(student.id)) {
            throw new InteractionError(409, 'STUDENT_ALREADY_BOUND', '该身份已在另一台设备登录，请先在原设备退出。');
          }
          for (const holder of holders.values()) {
            const [primary, ...rest] = holder.tokenDigests;
            releaseParticipant(primary, holder.participant);
            // 同一身份可能由多个 token 共用（关联设备 / 重启恢复）：其余 token 的持久化记录一并清掉学生绑定。
            for (const tokenDigest of rest) persistIdentity(tokenDigest, holder.participant);
          }
          try {
            studentAccess.onBind?.(participant.id, student.id);
          } catch (error) {
            if (error instanceof InteractionError) throw error;
            const source = error as { statusCode?: unknown; code?: unknown; message?: unknown };
            throw new InteractionError(
              typeof source.statusCode === 'number' ? source.statusCode : 400,
              typeof source.code === 'string' ? source.code : 'STUDENT_BIND_FAILED',
              typeof source.message === 'string' ? source.message : '学生档案绑定失败。',
            );
          }
          participant.studentId = student.id;
          // 绑定后提问署名与我的档案直接取学生档案，不再让用户二次填写。
          participant.profile = { name: student.name, className: student.className };
          participant.lastSeenAt = now();
          persist(participant);
          // 立即唤醒旧设备的实时长轮询，让它马上收到「已回到未选本人」的最新状态。
          if (holders.size) hub.touch(current.meetingId, 'state');
          rememberIp(request, participant);
          try { afterIdentify?.(participant); } catch { /* 学伴旁路失败不影响学生绑定 */ }
          return { student };
        });
      }
      app.post('/api/participant/questions', request => {
        const current = invitation();
        const participant = identity(request, current);
        const { clientMessageId, text } = readParticipantMessage(request);
        let afterInsert: (() => void) | undefined;
        // 头像快照：已绑定学生用学生头像（按学生 id 固定），未绑定按参与者 id 稳定分配。
        const authorAvatar = (participant.studentId ? resolveStudent(participant.studentId)?.avatar : undefined)
          ?? avatarForKey(participant.id);
        const question = store.submit(current.meetingId, participant.id, clientMessageId, text, beforeQuestionInsert && (() => {
          afterInsert = beforeQuestionInsert(participant);
        }), participant.profile?.name ?? '', authorAvatar);
        afterInsert?.();
        participant.lastSeenAt = now();
        participant.hasInteracted = true;
        // 学伴回复等旁路异步执行：回调内只入队，不等待模型、不改变提问响应。
        try { afterQuestion?.(participant, question); } catch { /* 旁路失败不影响提问成功 */ }
        return question;
      });
      // 学伴入场欢迎卡展示后确认投递（幂等；无欢迎时无操作）。
      app.post('/api/participant/welcome/ack', request => {
        const current = invitation();
        const participant = identity(request, current);
        participant.lastSeenAt = now();
        store.ackBotWelcome(current.meetingId, participant.id);
        return { ok: true };
      });
      app.post<{ Params: { questionId: string } }>('/api/participant/questions/:questionId/vote', request => {
        const current = invitation();
        const participant = identity(request, current);
        const { voted } = readFields(request.body, ['voted']);
        if (typeof voted !== 'boolean') throw new InteractionError(400, 'INVALID_VOTE', '点赞状态无效。');
        const result = store.setVote(current.meetingId, participant.id, request.params.questionId, voted);
        participant.lastSeenAt = now();
        return result;
      });
      // 举手提问：put { raised } 幂等设置；关闭开关时新举手 403 INTERACTION_RAISE_DISABLED，课间 409、结束 410。
      app.put('/api/participant/raise', request => {
        const current = invitation();
        const participant = identity(request, current);
        const { raised } = readFields(request.body, ['raised'], '请检查举手请求。');
        if (typeof raised !== 'boolean') throw new InteractionError(400, 'INVALID_RAISE', '举手状态无效。');
        if (raised) {
          const name = participant.profile?.name?.trim() ?? '';
          if (!name) throw new InteractionError(403, 'INTERACTION_RAISE_IDENTITY', '请先确认身份后再举手。');
          const authorAvatar = (participant.studentId ? resolveStudent(participant.studentId)?.avatar : undefined)
            ?? avatarForKey(participant.id);
          store.raiseHand(current.meetingId, participant.id, name, authorAvatar);
        } else {
          store.lowerHand(current.meetingId, participant.id);
        }
        // 举手不写入互动统计（不改 hasInteracted），只刷新在线活跃时间。
        participant.lastSeenAt = now();
        return raiseState(current.meetingId, participant.id);
      });
    },
  };
}
