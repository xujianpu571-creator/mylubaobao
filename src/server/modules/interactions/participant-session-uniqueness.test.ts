import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import Fastify from 'fastify';
import { avatarForKey } from '../../../contracts/avatars.ts';
import { createMeetingStore } from '../meetings/meeting-service.ts';
import { createInteractionStore } from './interaction-store.ts';
import {
  createParticipantCore, createParticipantInvitation, participantError, storePersistence,
  type ParticipantInvitation,
} from './participant-core.ts';

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const clock = { now: 10_000 };
  const meetings = createMeetingStore(db, () => false, () => 1_000);
  const store = createInteractionStore(db, () => 2_000);
  const running = meetings.applyCommand(meetings.getCurrent().id, {
    action: 'start', expectedRevision: meetings.getCurrent().revision, requestId: randomUUID(),
  });
  const meetingId = running.id;
  const studentId = randomUUID();
  const adminId = randomUUID();
  const student = { id: studentId, name: '张三', className: '一班', avatar: avatarForKey(studentId) };
  const admin = { id: adminId, name: '管理员', className: '教师', admin: true, avatar: avatarForKey(adminId) };
  const bound = new Map<string, string>();
  const released: string[] = [];
  function appFor(invitation: ParticipantInvitation) {
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => participantError(error, reply));
    const core = createParticipantCore(store, () => invitation, () => clock.now, {
      roster: () => [student, admin],
      has: id => id === studentId || id === adminId,
      isAdmin: id => id === adminId,
      onBind: (participantId, sid) => { bound.set(participantId, sid); },
      release: (participantId, sid) => { released.push(participantId + ':' + sid); bound.delete(participantId); },
    }, storePersistence(store, 'lan', () => meetingId));
    core.register(app, { capacityMessage: '本场加入人数已满。' });
    return { app, core };
  }
  return { store, meetingId, studentId, adminId, clock, bound, released, appFor };
}

test('学生身份唯一且后登录生效：新设备选择同一档案直接顶掉旧设备，手动释放可用，管理员档案保持单端唯一', async t => {
  const { meetingId, studentId, adminId, clock, bound, released, appFor } = setup(t);
  const { invite, invitation } = createParticipantInvitation(meetingId);
  const { app, core } = appFor(invitation);
  t.after(() => app.close());

  const call = (method: 'GET' | 'POST' | 'PUT', url: string, token?: string, payload?: object) => app.inject({
    method, url,
    ...(payload !== undefined ? { payload } : {}),
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
  });
  const join = async () => {
    const response = await call('POST', '/api/participant/join', undefined, { invite });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().token as string;
  };
  const state = async (token: string) => (await call('GET', '/api/participant/state', token)).json();
  const bind = (token: string, id = studentId) => call('PUT', '/api/participant/student', token, { studentId: id });

  const phoneA = await join();
  assert.equal((await bind(phoneA)).statusCode, 200);
  assert.equal(bound.size, 1);

  // 第二台手机在旧设备活跃时选择同一普通学生：直接顶掉旧设备，不再提示联系老师或等待超时。
  clock.now += 60_000;
  const phoneB = await join();
  const taken = await bind(phoneB);
  assert.equal(taken.statusCode, 200, taken.body);
  assert.equal(taken.json().student.id, studentId);
  assert.equal((await state(phoneA)).student, null, '旧设备回到未选本人');
  assert.equal((await state(phoneA)).profile, null);
  assert.equal((await state(phoneB)).student?.id, studentId);
  assert.deepEqual([...bound.values()], [studentId], '同一档案只保留新设备的绑定');
  assert.equal(released.length, 1, '旧设备绑定触发一次释放');

  // 旧设备仍在线且持续活跃也不影响新设备的绑定。
  assert.equal((await state(phoneB)).student?.id, studentId);

  // 管理员档案（教师手机控台）不参与顶掉：第二台设备选择管理员档案仍被拒绝，原设备不受影响。
  const adminPhone = await join();
  assert.equal((await bind(adminPhone, adminId)).statusCode, 200);
  const intruder = await join();
  const denied = await bind(intruder, adminId);
  assert.equal(denied.statusCode, 409);
  assert.equal(denied.json().code, 'STUDENT_ALREADY_BOUND');
  assert.equal((await state(adminPhone)).student?.id, adminId);
  assert.equal((await state(intruder)).student, null);

  // 控台手动释放：当前绑定设备立即回到未选本人，之后其他设备可选同一学生。
  assert.equal(core.releaseStudent(studentId), 1);
  assert.equal((await state(phoneB)).student, null);
  assert.equal((await state(phoneB)).profile, null);
  assert.equal(released.length, 2);
  const phoneC = await join();
  assert.equal((await bind(phoneC)).statusCode, 200);
  assert.equal((await state(phoneC)).student?.id, studentId);
});
