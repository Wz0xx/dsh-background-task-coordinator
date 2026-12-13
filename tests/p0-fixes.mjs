import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { apply } from '../index.js';
import { mkCtx } from './mockctx.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'btc-fixes-'));
process.env.USERPROFILE = process.env.HOME = home;
delete process.env.DSH_HOME;
delete process.env.DSH_COORD_LIMITS;
after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));

const owner = { agent: { id: 'owner', session: { id: 'owner' }, followup() {} } };
const job = { type: 'job', title: 'job', objective: 'echo hi' };

function boot(t, profile, services = {}, config = {}) {
  const tools = {}, handlers = {}, kills = [];
  let seq = 0;
  const ctx = mkCtx({
    agents: { get() {} },
    workingDirectory: { ensure: async () => home },
    sandboxPolicy: { resolve: async () => ({ mode: 'workspace-write' }) },
    sandbox: { confine: async argv => ({ argv }) },
    ...services,
    jobs: {
      start: () => 'job-' + ++seq,
      get: () => ({ status: 'running' }),
      kill(id, caller) { kills.push([id, caller]); return 'requested'; },
      events: { subscribe(_, cb) { handlers.job = cb; return () => {}; } },
      ...services.jobs,
    },
    tools: { register(tool) { tools[tool.name] = tool; } },
    on(name, fn) { handlers[name] = fn; return () => {}; },
  });
  const dispose = apply(ctx, { profile, global: 20, perOwner: 20, sweepSeconds: 600, ...config });
  const db = new DatabaseSync(path.join(home, '.dsh', 'background-task-coordinator', profile, 'tasks.db'));
  t.after(() => { db.close(); dispose(); });
  const call = (name, args, exec = owner) => tools['task_' + name].execute(args, exec);
  const create = async (type = 'subagent') => {
    const result = await call('create', { ...job, type });
    assert.ok(result.ok, result.text);
    return result.text.match(/taskId=([\w-]+)/)[1];
  };
  const bind = (taskId, agentId = 'worker', sessionId = 'child') =>
    call('register_delegation', { taskId, agentId, sessionId });
  const row = id => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  return { db, row, call, create, bind, dispose, handlers, kills };
}

for (const phase of ['ensure', 'resolve', 'confine', 'start']) {
  test('BTC-01 取消发生在 ' + phase, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let starts = 0;
    const pause = async (step, value) => {
      if (phase === step) {
        entered.resolve();
        await release.promise;
      }
      return value;
    };
    const b = boot(t, phase, {
      workingDirectory: { ensure: () => pause('ensure', home) },
      sandboxPolicy: { resolve: () => pause('resolve', { mode: 'workspace-write' }) },
      sandbox: { confine: argv => pause('confine', { argv }) },
      jobs: { start() { starts++; return pause('start', 'late'); } },
    });
    const creating = b.call('create', job);
    await entered.promise;
    const { id } = b.db.prepare("SELECT id FROM tasks WHERE status='starting'").get();
    assert.ok((await b.call('cancel', { taskId: id })).ok);
    assert.equal(b.row(id).status, 'cancelled');
    assert.deepEqual(b.kills, []);
    release.resolve();
    assert.equal((await creating).ok, false);
    assert.equal(starts, phase === 'start' ? 1 : 0);
    assert.deepEqual(b.kills, phase === 'start' ? [['late', 'owner']] : []);
    assert.equal(b.row(id).status, 'cancelled');
  });
}

test('BTC-01 同步 start 期间收到 cancel_requested，立即中断新作业', async t => {
  const b = boot(t, 'starting-request', { jobs: { start() {
    b.db.exec("UPDATE tasks SET status='cancel_requested' WHERE status='starting'");
    return 'late';
  } } });
  assert.equal((await b.call('create', job)).ok, false);
  assert.deepEqual(b.kills, [['late', 'owner']]);
  assert.equal(b.db.prepare('SELECT status FROM tasks').get().status, 'cancel_requested');
});

test('BTC-02 同模块双实例隔离数据库、原生事件、取消和卸载', async t => {
  const a = boot(t, 'profile-a');
  const idA = await a.create('job');
  process.env.DSH_COORD_LIMITS = JSON.stringify({ perOwner: 1 });
  t.after(() => { delete process.env.DSH_COORD_LIMITS; });
  const b = boot(t, 'profile-b');
  const idB = await b.create('job');
  assert.equal(a.row(idB), undefined);
  assert.equal(b.row(idA), undefined);
  assert.equal((await a.call('cancel', { taskId: idB })).ok, false);
  const another = await a.create();
  delete process.env.DSH_COORD_LIMITS;
  assert.equal((await b.call('create', job)).ok, false);
  assert.ok(a.row(another));
  assert.equal(b.row(another), undefined);
  a.handlers.job({ type: 'settled', job: { id: 'job-1', status: 'completed' } });
  assert.equal(a.row(idA).status, 'succeeded');
  assert.equal(b.row(idB).status, 'running');
  a.dispose();
  a.handlers.job({ type: 'settled', job: { id: 'job-1', status: 'failed' } });
  assert.ok((await b.call('cancel', { taskId: idB })).ok);
  assert.deepEqual(a.kills, []);
  assert.deepEqual(b.kills, [['job-1', 'owner']]);
});

test('BTC-03 匿名调用不能读写、探活或取消有归属的任务', async t => {
  let probes = 0;
  const b = boot(t, 'owner', { jobs: { get() { probes++; } } });
  const taskId = await b.create();
  const jobId = await b.create('job');
  for (const [name, args] of [
    ['describe', { taskId: jobId }], ['context', { taskId }], ['context', { taskId, stage: 'x' }],
    ['append_message', { taskId, content: 'x' }], ['register_delegation', { taskId, agentId: 'attacker' }],
    ['cancel', { taskId: jobId }], ['cancel', { taskId }],
  ]) {
    const result = await b.call(name, args, {});
    assert.equal(result.ok, false, name);
    assert.match(result.text, /任务不存在/);
  }
  for (const exec of [{}, { agent: { id: 'current' } }]) {
    const list = await b.call('list', { all: true }, exec);
    assert.ok(!list.text.includes(taskId) && !list.text.includes(jobId));
  }
  assert.equal(probes, 0);
  assert.deepEqual(b.kills, []);
  assert.equal(b.row(jobId).status, 'running');
});

test('BTC-04 并发登记只有第一次写入成功，同名补全也不能覆盖', async t => {
  const b = boot(t, 'bind');
  for (const backfill of [false, true]) {
    const id = await b.create();
    if (backfill) assert.ok((await b.bind(id, 'worker', '')).ok);
    const [first, other] = await Promise.all([
      b.bind(id), b.bind(id, backfill ? 'worker' : 'other', 'other-child'),
    ]);
    assert.ok(first.ok, first.text);
    assert.equal(other.ok, false);
    assert.equal(b.row(id).native_id, 'worker');
    assert.equal(b.row(id).native_session_id, 'child');
  }
});

test('BTC-05 启动对账识别成功并清理新旧终态消息', async t => {
  const a = boot(t, 'restart');
  const jobs = [await a.create('job'), await a.create('job')];
  const unbound = await a.create(), old = await a.create();
  for (const taskId of [unbound, old]) {
    await a.call('append_message', { taskId, content: 'private text' });
  }
  assert.equal(a.db.prepare("SELECT count(*) n FROM task_messages WHERE status='pending'").get().n, 2);
  a.db.prepare("UPDATE tasks SET status='failed' WHERE id=?").run(old);
  a.dispose();
  const b = boot(t, 'restart', { jobs: { get: id => ({
    status: id === 'job-1' ? 'completed' : 'succeeded', detail: 'TOKEN=secretvalue123456',
  }) } });
  for (const id of jobs) {
    assert.equal(b.row(id).status, 'succeeded');
    assert.doesNotMatch(b.row(id).result_summary, /secretvalue/);
  }
  assert.equal(b.row(unbound).status, 'lost');
  assert.equal(b.row(old).status, 'failed');
  for (const id of [unbound, old]) {
    const msg = b.db.prepare('SELECT * FROM task_messages WHERE task_id=?').get(id);
    assert.equal(msg.status, 'cancelled');
    assert.equal(msg.content, '');
  }
});

test('BTC-07 冷恢复期间不累计 miss，宽限期后重新连续两次才落 lost', async t => {
  const sent = Promise.withResolvers(), resume = Promise.withResolvers();
  const b = boot(t, 'reopen', {
    subagents: { sendMessage() { sent.resolve(); return resume.promise; } },
  });
  const taskId = await b.create();
  assert.ok((await b.bind(taskId)).ok);
  b.handlers['subagent/end']({ id: 'child', stopReason: 'completed' });
  const reopening = b.call('append_message', { taskId, content: 'continue', reopen: true });
  await sent.promise;
  const list = () => b.call('list', {});
  await list();
  await list();
  assert.equal(b.row(taskId).status, 'running');
  resume.resolve();
  assert.ok((await reopening).ok);
  await list();
  await list();
  assert.equal(b.row(taskId).status, 'running');
  const labels = JSON.parse(b.row(taskId).labels);
  labels.reopenedAt = String(Date.now() - 60_000);
  b.db.prepare('UPDATE tasks SET labels=? WHERE id=?').run(JSON.stringify(labels), taskId);
  await list();
  assert.equal(b.row(taskId).status, 'running');
  await list();
  assert.equal(b.row(taskId).status, 'lost');
});

test('BTC-09 取消失败能重试，异步拒绝与同步抛错均不覆盖终态', async t => {
  let attempts = 0;
  const agent = { cancel() {
    attempts++;
    if (attempts === 1) throw new Error('TOKEN=secretvalue123456');
    if (attempts === 2) return Promise.reject(new Error('offline'));
    b.handlers['subagent/end']({ id: 'child', stopReason: 'aborted' });
    throw new Error('already ended');
  } };
  const b = boot(t, 'retry', { agents: { get: () => agent } });
  const taskId = await b.create();
  assert.ok((await b.bind(taskId)).ok);
  for (let i = 0; i < 2; i++) {
    const result = await b.call('cancel', { taskId });
    assert.equal(result.ok, false);
    assert.match(result.text, /重试/);
    assert.doesNotMatch(b.row(taskId).error_summary, /secretvalue/);
  }
  assert.ok((await b.call('cancel', { taskId })).ok);
  assert.equal(attempts, 3);
  assert.equal(b.row(taskId).status, 'cancelled');
});

test('BTC-09 超时取消失败，下一轮维护重试', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let attempts = 0;
  const agent = { cancel() {
    if (++attempts === 1) throw new Error('offline');
    b.handlers['subagent/end']({ id: 'child', stopReason: 'aborted' });
  } };
  const b = boot(t, 'timeout', { agents: { get: () => agent } }, { sweepSeconds: 1 });
  const id = await b.create();
  assert.ok((await b.bind(id)).ok);
  b.db.prepare('UPDATE tasks SET labels=? WHERE id=?').run('{"deadlineAt":"1"}', id);
  t.mock.timers.tick(1000);
  assert.equal(b.row(id).current_stage, 'cancel-failed');
  t.mock.timers.tick(1000);
  assert.equal(attempts, 2);
  assert.equal(b.row(id).status, 'cancelled');
});
