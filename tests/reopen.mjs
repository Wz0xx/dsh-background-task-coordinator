// tests/reopen.mjs —— 终态续跑（task_append_message { reopen: true }）回归。
//
// 覆盖任务书 a–f 六个用例；每个用例都做成「能反驳自己」的断言：
// 不是「代码里有这个字段」，而是真跑一遍看库里/原生通道里变了什么。
//
// 两条续跑通道都测到：
//   · live handle：跑完但 agent 还驻留 → followup / steer（与活动态 append 同一条）
//   · cold resume：agent 已销毁但会话可续 → ctx.subagents.sendMessage(sender, childId, …)
// 续不上（不可续 / 无会话 id / 投递报错）一律要求「状态保持原终态、不留半截」。
import { mkCtx } from './mockctx.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = new URL('..', import.meta.url).href.slice(0, -1);
const P = [];
const ok = (n, c, d = '') => P.push(`${c ? '✅' : '❌'} ${n}${d ? `  (${d})` : ''}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rm = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* 留给人手清 */ } };

const savedEnv = {
  U: process.env.USERPROFILE,
  H: process.env.HOME,
  D: process.env.DSH_PROFILE_DIR,
  P: process.env.DSH_PROFILE,
  L: process.env.DSH_COORD_LIMITS,
  Hm: process.env.DSH_HOME,
};
const restoreEnv = () => {
  if (savedEnv.U !== undefined) process.env.USERPROFILE = savedEnv.U; else delete process.env.USERPROFILE;
  if (savedEnv.H !== undefined) process.env.HOME = savedEnv.H; else delete process.env.HOME;
  if (savedEnv.D !== undefined) process.env.DSH_PROFILE_DIR = savedEnv.D; else delete process.env.DSH_PROFILE_DIR;
  if (savedEnv.P !== undefined) process.env.DSH_PROFILE = savedEnv.P; else delete process.env.DSH_PROFILE;
  if (savedEnv.L !== undefined) process.env.DSH_COORD_LIMITS = savedEnv.L; else delete process.env.DSH_COORD_LIMITS;
  if (savedEnv.Hm !== undefined) process.env.DSH_HOME = savedEnv.Hm; else delete process.env.DSH_HOME;
};

/**
 * 起一个独立场景：独立 HOME / profile / 模块实例，避免用例之间串库。
 * over.alive: 活着的子代理会话 id；over.subagents: 注入的 subagents 服务；
 * over.ownerId: 发起会话 id（默认 owner-R）。
 */
async function boot(tag, over = {}, cfg = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `reopen-${tag}-`));
  process.env.USERPROFILE = home; process.env.HOME = home;
  delete process.env.DSH_PROFILE_DIR; delete process.env.DSH_PROFILE;
  delete process.env.DSH_COORD_LIMITS; delete process.env.DSH_HOME;

  const R = {};
  const handlers = {};
  const hooks = { onSend: null };
  const calls = { followup: [], steer: [], send: [], jobSettled: null };
  const alive = new Set(over.alive ?? []);
  const ownerId = over.ownerId ?? 'owner-R';
  const childHandle = (id) => ({
    id,
    status: 'idle',
    followup(m) { calls.followup.push({ id, m }); },
    steer(m) { calls.steer.push({ id, m }); },
    cancel() {},
  });
  const ownerAgent = {
    id: ownerId,
    session: { id: ownerId },
    followup(m) { calls.followup.push({ id: ownerId, m }); },
    steer(m) { calls.steer.push({ id: ownerId, m }); },
  };
  const agents = {
    get(id) {
      if (String(id) === ownerId) return ownerAgent;
      return alive.has(String(id)) ? childHandle(String(id)) : undefined;
    },
  };
  const baseSubagents = {
    async sendMessage(sender, targetId, content, options) {
      // 测试钩子：模拟「翻成 running 之后、投递失败之前」台账被并发改写。
      if (hooks.onSend) await hooks.onSend({ sender, targetId, content, options });
      calls.send.push({ sender, targetId, content, options });
      return `inbox-${calls.send.length}`;
    },
  };
  const subagents = over.subagents === undefined ? baseSubagents : over.subagents;

  const ctx = mkCtx({
    logger: { info: () => {} },
    jobs: {
      start() { return 'nj'; },
      get() { return { status: 'running' }; },
      readAt() { return { chunks: [] }; },
      kill() {},
      events: { subscribe(_opts, cb) { calls.jobSettled = (ev) => cb(ev); return () => {}; } },
    },
    agents,
    subagents,
    workingDirectory: { ensure: async () => process.cwd() },
    sandboxPolicy: { resolve: async () => ({ mode: 'danger-full-access' }) },
    sandbox: { confine: async (a) => ({ argv: a }) },
    tools: { register(t) { R[t.name] = t; } },
    on(ev, fn) { handlers[ev] = fn; return () => {}; },
  });
  const profile = `reopen-${tag}`;
  const mod = await import(`${ROOT}/index.js?reopen=${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const dispose = mod.default.apply(ctx, {
    profile,
    global: 8,
    perOwner: 8,
    timeoutMinutes: 120,
    sweepSeconds: 600,
    retentionDays: 30,
    disposedGraceMs: 40,
    ...cfg,
  });
  const dbp = path.join(home, '.dsh', 'background-task-coordinator', profile, 'tasks.db');
  const get1 = (sql, ...a) => { const ro = new DatabaseSync(dbp, { readOnly: true }); const v = ro.prepare(sql).get(...a); ro.close(); return v; };
  const all = (sql, ...a) => { const ro = new DatabaseSync(dbp, { readOnly: true }); const v = ro.prepare(sql).all(...a); ro.close(); return v; };
  // 可写句柄：测试里模拟「并发 task_cancel / 极快结算」与预置升级前的幂等账。
  const run = (sql, ...a) => { const w = new DatabaseSync(dbp); w.exec('PRAGMA busy_timeout=5000'); const v = w.prepare(sql).run(...a); w.close(); return v; };
  const ex = { agent: { id: ownerId, session: { id: ownerId } } };
  const mkSub = async (title) => (await R.task_create.execute({ type: 'subagent', title, objective: 'x' }, ex)).text.match(/taskId=([\w-]+)/)?.[1];
  const reg = async (tid, agentId, sessionId) => R.task_register_delegation.execute({ taskId: tid, agentId, sessionId }, ex);
  const events = (tid) => all('SELECT event_type, payload FROM task_events WHERE task_id=? ORDER BY created_at ASC, rowid ASC', tid).map((r) => r.event_type);
  const msgs = (tid) => all('SELECT status, channel, content, idempotency_key FROM task_messages WHERE task_id=? ORDER BY created_at ASC, rowid ASC', tid);
  return { home, R, handlers, hooks, calls, alive, ctx, ex, dbp, get1, all, run, mkSub, reg, events, msgs, dispose };
}

// ---------------------------------------------------------------------------
// a. succeeded + reopen → running；content 真投到原生；事件顺序对
// ---------------------------------------------------------------------------
{
  const B = await boot('a', { alive: ['sess-A'] });
  const tid = await B.mkSub('a 续跑');
  await B.reg(tid, 'w1', 'sess-A');
  B.handlers['subagent/end']({ id: 'sess-A', stopReason: 'completed' });
  const pre = B.get1('SELECT status, completed_at FROM tasks WHERE id=?', tid);
  ok('a0 前置：subagent/end 后落 succeeded 且写了 completedAt', pre.status === 'succeeded' && pre.completed_at !== null, `${pre.status}, completedAt=${pre.completed_at}`);

  const r = await B.R.task_append_message.execute({ taskId: tid, content: '继续做第二步', reopen: true }, B.ex);
  const row = B.get1('SELECT status, completed_at, current_stage, labels FROM tasks WHERE id=?', tid);
  const labels = JSON.parse(row.labels || '{}');
  ok('a1 succeeded + reopen:true → 状态回 running', r.ok === true && row.status === 'running', `ok=${r.ok}, status=${row.status}`);
  ok('a2 completedAt 已清空', row.completed_at === null, `completedAt=${row.completed_at}`);
  ok('a3 deadline 按 timeoutMinutes 重置（不是沿用旧值）',
    Number(labels.deadlineAt) > Date.now() + 100 * 60_000 && labels.reopenCount === '1' && row.current_stage === 'reopened',
    `deadlineAt=${labels.deadlineAt}, reopenCount=${labels.reopenCount}, stage=${row.current_stage}`);
  ok('a4 content 真投到原生 followup（走 live handle）',
    B.calls.followup.some((c) => c.id === 'sess-A' && c.m?.content?.[0]?.text === '继续做第二步'),
    `followup=${B.calls.followup.map((c) => c.id).join(',') || '无'}`);
  const evs = B.events(tid);
  const iReopen = evs.indexOf('task.reopened');
  const iAppend = evs.lastIndexOf('task.message_appended');
  ok('a5 事件顺序：task.reopened 在 message_appended 之前', iReopen >= 0 && iAppend > iReopen, evs.join(' → '));
  const m = B.msgs(tid).at(-1);
  ok('a6 消息记录为 delivered，通道是子代理收件箱',
    m?.status === 'delivered' && /agent-inbox/.test(String(m?.channel)), `${m?.status}/${m?.channel}`);
  const again = await B.R.task_append_message.execute({ taskId: tid, content: '继续做第二步', reopen: true }, B.ex);
  ok('a7 同内容重复调 reopen 幂等命中，不重复投递',
    again.ok === true && /幂等命中/.test(again.text) && B.calls.followup.filter((c) => c.m?.content?.[0]?.text === '继续做第二步').length === 1,
    again.text.slice(0, 60));
  B.dispose?.();
  restoreEnv();
  rm(B.home);
}

// ---------------------------------------------------------------------------
// a2. succeeded + reopen，但 agent 已销毁 → cold resume（ctx.subagents.sendMessage）
// ---------------------------------------------------------------------------
{
  const B = await boot('a2', { alive: ['sess-A2'] });
  const tid = await B.mkSub('a2 冷恢复');
  await B.reg(tid, 'w2', 'sess-A2');
  B.handlers['subagent/end']({ id: 'sess-A2', stopReason: 'completed' });
  // 原生结算后销毁：agent 句柄查不到；会话仍可续（宿主 sendMessage 负责冷恢复）
  B.alive.delete('sess-A2');
  const r = await B.R.task_append_message.execute({ taskId: tid, content: '冷恢复继续', reopen: true }, B.ex);
  const row = B.get1('SELECT status, current_stage FROM tasks WHERE id=?', tid);
  const call = B.calls.send[0];
  ok('a2.1 无 live handle 时走 subagents.sendMessage 冷恢复，状态回 running',
    r.ok === true && row.status === 'running' && B.calls.send.length === 1, `ok=${r.ok}, status=${row.status}, send=${B.calls.send.length}`);
  ok('a2.2 冷恢复投递目标/发送方/正文都对',
    call?.targetId === 'sess-A2' && call?.sender?.id === 'owner-R' && call?.content?.[0]?.text === '冷恢复继续',
    `sender=${call?.sender?.id}, target=${call?.targetId}, text=${call?.content?.[0]?.text}`);
  const m = B.msgs(tid).at(-1);
  ok('a2.3 冷恢复通道也记 delivered（channel=subagent-sendMessage-resume）',
    m?.status === 'delivered' && m?.channel === 'subagent-sendMessage-resume', `${m?.status}/${m?.channel}`);
  B.dispose?.();
  restoreEnv();
  rm(B.home);
}

// ---------------------------------------------------------------------------
// a3. 跨 epoch 同内容：running 期间投过同一句话，结算后再 reopen 不能被幂等吞掉
//     （评审阻断项：旧 delivered 行不能挡住新一跑的续跑）
// ---------------------------------------------------------------------------
{
  const B = await boot('a3', { alive: ['sess-A3'] });
  const tid = await B.mkSub('a3 跨 epoch 同内容');
  await B.reg(tid, 'w23', 'sess-A3');
  const first = await B.R.task_append_message.execute({ taskId: tid, content: '同一句话' }, B.ex);
  B.handlers['subagent/end']({ id: 'sess-A3', stopReason: 'completed' });
  const r = await B.R.task_append_message.execute({ taskId: tid, content: '同一句话', reopen: true }, B.ex);
  const row = B.get1('SELECT status FROM tasks WHERE id=?', tid);
  const delivered = B.msgs(tid).filter((m) => m.status === 'delivered');
  ok('a3.1 同一句话在上一轮投过，reopen 仍然真续跑（不被幂等吞）',
    first.ok === true && r.ok === true && row.status === 'running'
      && B.calls.followup.filter((c) => c.m?.content?.[0]?.text === '同一句话').length === 2,
    `ok=${r.ok}, status=${row.status}, followup=${B.calls.followup.length}`);
  ok('a3.2 两轮各有一条 delivered 记录（幂等键带 epoch，不撞联合唯一）',
    delivered.length === 2 && new Set(delivered.map((m) => m.idempotency_key)).size === 2,
    delivered.map((m) => m.idempotency_key).join(' | '));
  B.dispose?.();
  restoreEnv();
  rm(B.home);
}

// ---------------------------------------------------------------------------
// b. cancelled + reopen → running
// ---------------------------------------------------------------------------
{
  const B = await boot('b', { alive: ['sess-B'] });
  const tid = await B.mkSub('b 取消后续跑');
  await B.reg(tid, 'w3', 'sess-B');
  B.handlers['subagent/end']({ id: 'sess-B', stopReason: 'cancelled' });
  ok('b0 前置：落 cancelled', B.get1('SELECT status FROM tasks WHERE id=?', tid)?.status === 'cancelled');
  const r = await B.R.task_append_message.execute({ taskId: tid, content: '接着干', reopen: true, mode: 'next-step' }, B.ex);
  const row = B.get1('SELECT status, completed_at FROM tasks WHERE id=?', tid);
  ok('b1 cancelled + reopen → running，completedAt 清空',
    r.ok === true && row.status === 'running' && row.completed_at === null, `status=${row.status}`);
  ok('b2 next-step 走 steer，内容到原生',
    B.calls.steer.some((c) => c.id === 'sess-B' && c.m?.content?.[0]?.text === '接着干'));
  B.dispose?.();
  restoreEnv();
  rm(B.home);
}

// ---------------------------------------------------------------------------
// c. lost 且原生已无（不可续）→ 拒，状态不变
// ---------------------------------------------------------------------------
{
  const B = await boot('c', {
    alive: ['sess-C'],
    subagents: {
      async sendMessage() {
        throw new Error('subagent "sess-C" has no supported continuation state and cannot be resumed');
      },
    },
  });
  const tid = await B.mkSub('c 已销毁不可续');
  await B.reg(tid, 'w4', 'sess-C');
  B.alive.delete('sess-C');
  B.handlers['agent/disposed']({ agent: { id: 'sess-C' } });
  await sleep(120);
  const lost = B.get1('SELECT status, completed_at FROM tasks WHERE id=?', tid);
  ok('c0 前置：agent/disposed 复核后落 lost', lost.status === 'lost', lost.status);
  const r = await B.R.task_append_message.execute({ taskId: tid, content: '还想续', reopen: true }, B.ex);
  const after = B.get1('SELECT status, completed_at FROM tasks WHERE id=?', tid);
  ok('c1 原生不可续时 reopen 被拒，状态仍 lost、completedAt 不变',
    r.ok === false && after.status === 'lost' && after.completed_at === lost.completed_at,
    `ok=${r.ok}, status=${after.status}`);
  ok('c2 拒绝文案说清失败原因（不低于「续跑失败」）', /续跑失败/.test(r.text) && /不可续|续不上|no supported continuation/.test(r.text), r.text.slice(0, 90));
  const evsC = B.events(tid);
  ok('c3 没留半截：无 task.reopened 事件、无 delivered 消息（只留 attempt + failed 审计痕）',
    !evsC.includes('task.reopened') && evsC.includes('task.reopen_attempt') && evsC.includes('task.reopen_failed')
      && !B.msgs(tid).some((m) => m.status === 'delivered'),
    evsC.join(' → '));
  B.dispose?.();
  restoreEnv();
  rm(B.home);
}

// ---------------------------------------------------------------------------
// d. 终态不传 reopen → 原错误路径，提示已是可执行那句
// ---------------------------------------------------------------------------
{
  const B = await boot('d', { alive: ['sess-D'] });
  const tid = await B.mkSub('d 不传 reopen');
  await B.reg(tid, 'w5', 'sess-D');
  B.handlers['subagent/end']({ id: 'sess-D', stopReason: 'completed' });
  const r = await B.R.task_append_message.execute({ taskId: tid, content: '追加一条' }, B.ex);
  const after = B.get1('SELECT status FROM tasks WHERE id=?', tid);
  ok('d1 终态不传 reopen 仍拒，状态不变且没投递',
    r.ok === false && after.status === 'succeeded' && B.calls.followup.length === 0 && B.calls.send.length === 0,
    `ok=${r.ok}, status=${after.status}`);
  ok('d2 提示可执行「要续跑请传 reopen: true」',
    /reopen: true/.test(r.text), r.text.slice(0, 90));
  B.dispose?.();
  restoreEnv();
  rm(B.home);
}

// ---------------------------------------------------------------------------
// d2. failed + reopen → running；job / 无会话 id 恒拒
// ---------------------------------------------------------------------------
{
  const B = await boot('d2', { alive: ['sess-D2'] });
  const tid = await B.mkSub('d2 失败续跑');
  await B.reg(tid, 'w52', 'sess-D2');
  B.handlers['subagent/end']({ id: 'sess-D2', stopReason: 'error' });
  ok('d2.0 前置：落 failed 且写 errorSummary', B.get1('SELECT status, error_summary FROM tasks WHERE id=?', tid)?.status === 'failed');
  const r = await B.R.task_append_message.execute({ taskId: tid, content: '失败了再试一次', reopen: true }, B.ex);
  const row = B.get1('SELECT status, error_summary, result_summary FROM tasks WHERE id=?', tid);
  ok('d2.1 failed + reopen → running，上一轮 errorSummary 被清掉（投影不矛盾）',
    r.ok === true && row.status === 'running' && row.error_summary === null,
    `status=${row.status}, error=${row.error_summary}`);
  // job：原生无 stdin，恒拒
  const jid = (await B.R.task_create.execute({ type: 'job', title: 'd2 job', objective: 'node -e "0"' }, B.ex)).text.match(/taskId=([\w-]+)/)?.[1];
  B.calls.jobSettled?.({ type: 'settled', job: { id: 'nj', status: 'completed', detail: 'ok' } });
  const jr = await B.R.task_append_message.execute({ taskId: jid, content: 'job 也想续', reopen: true }, B.ex);
  ok('d2.2 job 终态 reopen 被拒，文案说明无 stdin',
    jr.ok === false && /job 没有可续的原生会话/.test(jr.text), jr.text.slice(0, 70));
  // 无 nativeSessionId：未绑定的 subagent 取消后 reopen 必须拒
  const unbound = await B.mkSub('d2 未绑定');
  await B.R.task_cancel.execute({ taskId: unbound, reason: '收尾' }, B.ex);
  const ur = await B.R.task_append_message.execute({ taskId: unbound, content: '没会话也想续', reopen: true }, B.ex);
  ok('d2.3 无 nativeSessionId 的终态任务 reopen 被拒，状态不变',
    ur.ok === false && /原生会话 id/.test(ur.text) && B.get1('SELECT status FROM tasks WHERE id=?', unbound)?.status === 'cancelled',
    ur.text.slice(0, 70));
  B.dispose?.();
  restoreEnv();
  rm(B.home);
}

// ---------------------------------------------------------------------------
// h. perOwner 单独占满时 reopen → 拒（global 未满）
// ---------------------------------------------------------------------------
{
  const B = await boot('h', { alive: ['sess-H'] }, { global: 8, perOwner: 1 });
  const term = await B.mkSub('h 先占一个终态');
  await B.reg(term, 'w8', 'sess-H');
  B.handlers['subagent/end']({ id: 'sess-H', stopReason: 'completed' });
  const active = await B.mkSub('h 只有一个活动额度');
  ok('h0 前置：global 未满、perOwner 已满', !!active && B.get1("SELECT COUNT(*) c FROM tasks WHERE status='queued'")?.c === 1);
  const r = await B.R.task_append_message.execute({ taskId: term, content: 'perOwner 满了', reopen: true }, B.ex);
  ok('h1 perOwner 满时 reopen 被拒，状态仍 succeeded',
    r.ok === false && /本会话活动任务已达上限/.test(r.text) && B.get1('SELECT status FROM tasks WHERE id=?', term)?.status === 'succeeded',
    r.text.slice(0, 80));
  B.dispose?.();
  restoreEnv();
  rm(B.home);
}

// ---------------------------------------------------------------------------
// e. 限额占满时 reopen → 拒；腾出额度后可续
// ---------------------------------------------------------------------------
{
  const B = await boot('e', { alive: ['sess-E'] }, { global: 2, perOwner: 2 });
  const term = await B.mkSub('e 先占一个终态');
  await B.reg(term, 'w6', 'sess-E');
  B.handlers['subagent/end']({ id: 'sess-E', stopReason: 'completed' });
  const t1 = await B.mkSub('e 活动 1');
  const t2 = await B.mkSub('e 活动 2');
  ok('e0 前置：两个活动任务占满 global=2', !!t1 && !!t2 && B.get1("SELECT COUNT(*) c FROM tasks WHERE status IN ('queued','starting','running','waiting_input','cancel_requested')")?.c === 2);
  const full = await B.R.task_append_message.execute({ taskId: term, content: '额度满了还想续', reopen: true }, B.ex);
  ok('e1 限额占满时 reopen 被拒，且状态仍 succeeded',
    full.ok === false && /上限/.test(full.text) && B.get1('SELECT status FROM tasks WHERE id=?', term)?.status === 'succeeded',
    full.text.slice(0, 90));
  // 腾出一个额度：t1 从未绑定 → task_cancel 直接收尾
  await B.R.task_cancel.execute({ taskId: t1, reason: '腾额度' }, B.ex);
  const again = await B.R.task_append_message.execute({ taskId: term, content: '额度腾出来续', reopen: true }, B.ex);
  ok('e2 腾出额度后 reopen 成功 → running',
    again.ok === true && B.get1('SELECT status FROM tasks WHERE id=?', term)?.status === 'running',
    again.text.slice(0, 60));
  B.dispose?.();
  restoreEnv();
  rm(B.home);
}

// ---------------------------------------------------------------------------
// f. reopen 之后再正常结束 → 只落一次终态，不重复 lost
//    含「旧 agent/disposed 复核定时器不许结算新一跑」：先让 sid 上挂着待复核定时器，
//    reopen 时它必须被撤掉，等过窗口也不能把续跑中的任务打成 lost。
// ---------------------------------------------------------------------------
{
  const B = await boot('f', { alive: ['sess-F', 'sess-F2'] }, { disposedGraceMs: 120 });
  const term = await B.mkSub('f 先跑完');
  await B.reg(term, 'w7', 'sess-F');
  B.handlers['subagent/end']({ id: 'sess-F', stopReason: 'completed' });
  // 同 sid 上再挂一个活动任务：disposed 会为这个 sid 起一个待复核定时器
  const other = await B.mkSub('f 同 sid 活动任务');
  await B.reg(other, 'w7', 'sess-F');
  B.handlers['agent/disposed']({ agent: { id: 'sess-F' } });
  const reopened = await B.R.task_append_message.execute({ taskId: term, content: '续跑一轮', reopen: true }, B.ex);
  ok('f0 reopen 成功回 running', reopened.ok === true && B.get1('SELECT status FROM tasks WHERE id=?', term)?.status === 'running');
  await sleep(260); // 超过 disposedGraceMs
  ok('f1 旧的 agent/disposed 定时器被撤掉：过窗口仍是 running，没有被重复判 lost',
    B.get1('SELECT status FROM tasks WHERE id=?', term)?.status === 'running' && !B.events(term).includes('task.lost'),
    `status=${B.get1('SELECT status FROM tasks WHERE id=?', term)?.status}, events=${B.events(term).join(' → ')}`);
  const beforeEnd = B.events(term).length;
  B.handlers['subagent/end']({ id: 'sess-F', stopReason: 'completed' });
  const evsAfter = B.events(term).slice(beforeEnd);
  const termEvents = evsAfter.filter((e) => /^task\.(succeeded|failed|cancelled|lost)$/.test(e));
  ok('f2 续跑后正常结束只落一次终态（succeeded），没有 task.lost',
    B.get1('SELECT status FROM tasks WHERE id=?', term)?.status === 'succeeded'
      && termEvents.length === 1 && termEvents[0] === 'task.succeeded',
    termEvents.join(',') || '无终态事件');
  // 再补送一条陈旧 end 也不能重复结算
  B.handlers['subagent/end']({ id: 'sess-F', stopReason: 'completed' });
  ok('f3 陈旧 subagent/end 不重复结算（终态事件仍只有上面那一条）',
    B.events(term).filter((e) => /^task\.(succeeded|failed|cancelled|lost)$/.test(e)).length === 2,
    B.events(term).join(' → '));
  B.dispose?.();
  restoreEnv();
  rm(B.home);
}

// ---------------------------------------------------------------------------
// i. 投递窗口内台账被并发改写 → 回滚要 CAS 守卫，不许覆盖更新的状态
//    （review #6 第 1 条：sendMessage 最长 30s，窗口里可能被 task_cancel / 极快结算）
// ---------------------------------------------------------------------------
{
  const B = await boot('i', { alive: ['sess-I'] });
  const tid = await B.mkSub('i 投递窗口内被取消');
  await B.reg(tid, 'w9', 'sess-I');
  B.handlers['subagent/end']({ id: 'sess-I', stopReason: 'completed' });
  B.alive.delete('sess-I'); // 逼走冷恢复通道
  const before = B.get1('SELECT completed_at FROM tasks WHERE id=?', tid);
  B.hooks.onSend = async () => {
    // 模拟：翻成 running 之后，窗口里另一条路径把台账改成了 cancelled
    B.run("UPDATE tasks SET status='cancelled', current_stage='cancelled', completed_at=?, updated_at=? WHERE id=?", Date.now(), Date.now(), tid);
    const e = new Error('sendMessage timed out');
    e.code = 'TIMEOUT';
    throw e;
  };
  const r = await B.R.task_append_message.execute({ taskId: tid, content: '续跑会失败', reopen: true }, B.ex);
  const after = B.get1('SELECT status, completed_at, labels FROM tasks WHERE id=?', tid);
  ok('i1 窗口内被取消后，回滚不覆盖：状态仍是 cancelled（没被改回 succeeded）',
    r.ok === false && after.status === 'cancelled',
    `ok=${r.ok}, status=${after.status}`);
  ok('i2 文案如实说明「已被并发改写、未回滚覆盖」',
    /已被并发改写/.test(r.text) && /未回滚覆盖/.test(r.text), r.text.slice(0, 100));
  ok('i3 保留新状态的 completedAt（不被旧终态的值覆盖）',
    after.completed_at !== before.completed_at && after.completed_at !== null,
    `before=${before.completed_at}, after=${after.completed_at}`);
  ok('i4 审计仍留 reopen_failed，且标明未回滚',
    B.events(tid).includes('task.reopen_failed')
      && /未回滚覆盖/.test(String(B.get1("SELECT payload FROM task_events WHERE task_id=? AND event_type='task.reopen_failed' ORDER BY rowid DESC", tid)?.payload ?? '')),
    B.events(tid).join(' → '));
  B.dispose?.();
  restoreEnv();
  rm(B.home);
}

// ---------------------------------------------------------------------------
// j. 通知去重键：epoch 0 与旧版逐字相同，epoch>0 才带后缀；升级前已入账的不重复发
//    （review #6 第 2 条）
// ---------------------------------------------------------------------------
{
  const B = await boot('j', { alive: ['sess-J'] });
  const tid = await B.mkSub('j 通知键');
  await B.reg(tid, 'w10', 'sess-J');
  const oldKey = `notice:${tid}:succeeded`;
  // 预置「升级前已入账」的首轮通知键
  B.run("INSERT INTO idempotency (scope, key, created_at) VALUES ('notice', ?, ?)", oldKey, Date.now());
  B.handlers['subagent/end']({ id: 'sess-J', stopReason: 'completed' });
  const notes0 = B.all("SELECT key FROM idempotency WHERE scope='notice' AND key LIKE ? ORDER BY key", `notice:${tid}:%`);
  ok('j1 首轮通知键与旧版逐字相同（notice:<id>:<status>，无 :e0）',
    notes0.length === 1 && notes0[0].key === oldKey, notes0.map((r) => r.key).join(','));
  ok('j2 升级前已入账的首轮通知不会被重复发（task.notified 事件 0 条）',
    B.events(tid).filter((e) => e === 'task.notified').length === 0,
    B.events(tid).join(' → '));
  // 续跑第二轮再落同一个终态 → 键才带 :e1
  await B.R.task_append_message.execute({ taskId: tid, content: '再来一轮', reopen: true }, B.ex);
  B.handlers['subagent/end']({ id: 'sess-J', stopReason: 'completed' });
  const notes1 = B.all("SELECT key FROM idempotency WHERE scope='notice' AND key LIKE ? ORDER BY key", `notice:${tid}:%`);
  ok('j3 第二轮（epoch 1）通知键才带 :e1，且两轮各一条',
    notes1.length === 2
      && notes1.some((r) => r.key === oldKey)
      && notes1.some((r) => r.key === `${oldKey}:e1`),
    notes1.map((r) => r.key).join(' | '));
  // 陈旧 end 再补一次也不重复结算/通知
  B.handlers['subagent/end']({ id: 'sess-J', stopReason: 'completed' });
  const notes2 = B.all("SELECT key FROM idempotency WHERE scope='notice' AND key LIKE ?", `notice:${tid}:%`);
  ok('j4 陈旧 subagent/end 不重复发通知（键仍只有两条）', notes2.length === 2, `${notes2.length} 条`);
  B.dispose?.();
  restoreEnv();
  rm(B.home);
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
console.log(P.join('\n'));
const bad = P.filter((l) => l.startsWith('❌')).length;
console.log(`\n通过 ${P.length - bad}/${P.length}`);
if (bad) {
  console.log(`❌ ${bad} 项失败`);
  process.exit(1);
}
