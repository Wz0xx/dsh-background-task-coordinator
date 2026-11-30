// tests/bugfixes.mjs —— 针对审计发现的 16 项漏洞的回归测试。
import { mkCtx, notActive } from './mockctx.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = new URL('..', import.meta.url).href;
const P = [];
const ok = (n, c, d = '') => P.push(`${c ? '✅' : '❌'} ${n}${d ? `  (${d})` : ''}`);
const rm = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch {} };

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

// ---------------------------------------------------------------------------
// 1. 共享 subagent：多个任务绑定同一 nativeSessionId 时，
//    subagent/end、agent/disposed、earlyEnds 必须全部结算，不能只结算 1 条。
// ---------------------------------------------------------------------------
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-shared-'));
  process.env.USERPROFILE = home; process.env.HOME = home;
  delete process.env.DSH_PROFILE_DIR; delete process.env.DSH_PROFILE; delete process.env.DSH_COORD_LIMITS; delete process.env.DSH_HOME;

  const R = {}, handlers = {};
  const alive = new Set(['sess-SHARE-1', 'sess-SHARE-2']);
  const tree = {
    'owner-S': [
      { id: 'sess-SHARE-1', label: 'w1', createdAt: 1 },
      { id: 'sess-SHARE-2', label: 'w2', createdAt: 2 },
      { id: 'sess-EARLY', label: 'wE', createdAt: 3 },
    ],
  };
  const ctx = mkCtx({
    logger: { info: () => {} },
    jobs: { start() { return 'nj'; }, get() { return { status: 'running' }; }, readAt() { return { chunks: [] }; }, kill() {}, events: { subscribe() { return () => {}; } } },
    agents: { get(id) { return alive.has(id) ? { id, status: 'running', followup() {}, steer() {}, cancel() {} } : undefined; } },
    workingDirectory: { ensure: async () => process.cwd() },
    sandboxPolicy: { resolve: async () => ({ mode: 'danger-full-access' }) },
    sandbox: { confine: async (a) => ({ argv: a }) },
    subagents: { listChildren: async (p) => tree[p] ?? [], listDescendants: async (p) => tree[p] ?? [] },
    tools: { register(t) { R[t.name] = t; } },
    on(ev, fn) { handlers[ev] = fn; return () => {}; },
  });
  const mod = await import(`${ROOT}/index.js?bf=shared`);
  const dispose = mod.default.apply(ctx, { profile: 'bf-shared', global: 20, perOwner: 20, timeoutMinutes: 120, sweepSeconds: 600, retentionDays: 30, disposedGraceMs: 40 });
  const dbp = path.join(home, '.dsh', 'background-task-coordinator', 'bf-shared', 'tasks.db');
  const get1 = (sql, ...a) => { const ro = new DatabaseSync(dbp, { readOnly: true }); const v = ro.prepare(sql).get(...a); ro.close(); return v; };
  const ex = { agent: { id: 'owner-S', session: { id: 'owner-S' } } };
  const mkSub = async (title) => (await R.task_create.execute({ type: 'subagent', title, objective: 'x' }, ex)).text.match(/taskId=([\w-]+)/)?.[1];

  // 1a. subagent/end 结算两条共享任务
  const s1 = await mkSub('s1');
  const s2 = await mkSub('s2');
  await R.task_register_delegation.execute({ taskId: s1, agentId: 'w1', sessionId: 'sess-SHARE-1' }, ex);
  await R.task_register_delegation.execute({ taskId: s2, agentId: 'w1', sessionId: 'sess-SHARE-1' }, ex);
  handlers['subagent/end']({ id: 'sess-SHARE-1', stopReason: 'completed' });
  ok('1a 共享 subagent 收到 subagent/end 时两条任务都落 succeeded',
    get1('SELECT status FROM tasks WHERE id=?', s1)?.status === 'succeeded' &&
    get1('SELECT status FROM tasks WHERE id=?', s2)?.status === 'succeeded',
    `${get1('SELECT status FROM tasks WHERE id=?', s1)?.status} / ${get1('SELECT status FROM tasks WHERE id=?', s2)?.status}`);

  // 1b. agent/disposed 结算两条共享任务
  const d1 = await mkSub('d1');
  const d2 = await mkSub('d2');
  await R.task_register_delegation.execute({ taskId: d1, agentId: 'w2', sessionId: 'sess-SHARE-2' }, ex);
  await R.task_register_delegation.execute({ taskId: d2, agentId: 'w2', sessionId: 'sess-SHARE-2' }, ex);
  alive.delete('sess-SHARE-2');
  handlers['agent/disposed']({ agent: { id: 'sess-SHARE-2' } });
  await new Promise((r) => setTimeout(r, 80));
  ok('1b 共享 subagent 收到 agent/disposed 时两条任务都落 lost',
    get1('SELECT status FROM tasks WHERE id=?', d1)?.status === 'lost' &&
    get1('SELECT status FROM tasks WHERE id=?', d2)?.status === 'lost',
    `${get1('SELECT status FROM tasks WHERE id=?', d1)?.status} / ${get1('SELECT status FROM tasks WHERE id=?', d2)?.status}`);

  // 1c. earlyEnds 回放两条共享任务
  handlers['subagent/end']({ id: 'sess-EARLY', stopReason: 'completed' });
  const e1 = await mkSub('e1');
  const e2 = await mkSub('e2');
  await R.task_register_delegation.execute({ taskId: e1, agentId: 'wE', sessionId: 'sess-EARLY' }, ex);
  await R.task_register_delegation.execute({ taskId: e2, agentId: 'wE', sessionId: 'sess-EARLY' }, ex);
  ok('1c 共享 subagent 早到 subagent/end 回放两条任务都落 succeeded',
    get1('SELECT status FROM tasks WHERE id=?', e1)?.status === 'succeeded' &&
    get1('SELECT status FROM tasks WHERE id=?', e2)?.status === 'succeeded',
    `${get1('SELECT status FROM tasks WHERE id=?', e1)?.status} / ${get1('SELECT status FROM tasks WHERE id=?', e2)?.status}`);

  dispose?.();
  restoreEnv();
  rm(home);
}

// ---------------------------------------------------------------------------
// 2. 取消路径：同步触发结束事件不被覆写回 cancel_requested；
//    async interruptByParent 期间结算不被覆写；job 同步 failed 折算 cancelled 且 detail 脱敏。
// ---------------------------------------------------------------------------
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-cancel-'));
  process.env.USERPROFILE = home; process.env.HOME = home;
  delete process.env.DSH_PROFILE_DIR; delete process.env.DSH_PROFILE; delete process.env.DSH_COORD_LIMITS; delete process.env.DSH_HOME;

  const R = {}, handlers = {};
  let jobSub = null;
  let jobSeq = 0;
  const alive = new Set(['sess-SYNC-END', 'sess-SYNC-DISP', 'sess-ASYNC-IBP']);
  const tree = {
    'owner-C': [
      { id: 'sess-SYNC-END', label: 'c1', createdAt: 1 },
      { id: 'sess-SYNC-DISP', label: 'c2', createdAt: 2 },
      { id: 'sess-ASYNC-IBP', label: 'c3', createdAt: 3 },
    ],
  };
  const jobStatusMap = new Map();
  const ctx = mkCtx({
    logger: { info: () => {} },
    jobs: {
      start() { jobSeq += 1; const id = `job-c-${jobSeq}`; jobStatusMap.set(id, { status: 'running' }); return id; },
      get(id) { return jobStatusMap.get(id); },
      readAt() { return { chunks: [] }; },
      kill(id) {
        if (id === 'job-c-1') {
          jobSub?.({ type: 'settled', job: { id, status: 'failed', detail: 'exit 1 TOKEN=rawsecret999' } });
          return 'requested';
        }
        if (id === 'job-c-2') {
          jobStatusMap.set(id, { status: 'failed', detail: 'exit 1 PASSWORD=jobpass' });
          return 'already-finished';
        }
        return 'requested';
      },
      events: { subscribe(_f, fn) { jobSub = fn; return () => {}; } },
    },
    agents: {
      get(id) {
        if (!alive.has(id)) return undefined;
        if (id === 'sess-SYNC-END') {
          return {
            id, status: 'running', followup() {}, steer() {},
            cancel() { handlers['subagent/end']({ id, stopReason: 'aborted' }); },
          };
        }
        if (id === 'sess-SYNC-DISP') {
          return {
            id, status: 'running', followup() {}, steer() {},
            cancel() { alive.delete(id); handlers['agent/disposed']({ agent: { id } }); },
          };
        }
        // sess-ASYNC-IBP：无 cancel 方法，走 await subagents.interruptByParent
        return { id, status: 'running', followup() {}, steer() {} };
      },
    },
    workingDirectory: { ensure: async () => process.cwd() },
    sandboxPolicy: { resolve: async () => ({ mode: 'danger-full-access' }) },
    sandbox: { confine: async (a) => ({ argv: a }) },
    subagents: {
      listChildren: async (p) => tree[p] ?? [],
      listDescendants: async (p) => tree[p] ?? [],
      async interruptByParent(childSid) {
        await new Promise((r) => setTimeout(r, 20));
        handlers['subagent/end']({ id: childSid, stopReason: 'aborted' });
        return 'ok';
      },
    },
    tools: { register(t) { R[t.name] = t; } },
    on(ev, fn) { handlers[ev] = fn; return () => {}; },
  });
  const mod = await import(`${ROOT}/index.js?bf=cancel`);
  const dispose = mod.default.apply(ctx, { profile: 'bf-cancel', global: 20, perOwner: 20, timeoutMinutes: 120, sweepSeconds: 600, retentionDays: 30 });
  const dbp = path.join(home, '.dsh', 'background-task-coordinator', 'bf-cancel', 'tasks.db');
  const get1 = (sql, ...a) => { const ro = new DatabaseSync(dbp, { readOnly: true }); const v = ro.prepare(sql).get(...a); ro.close(); return v; };
  const ex = { agent: { id: 'owner-C', session: { id: 'owner-C' } } };

  // 2a. ag.cancel 同步触发 subagent/end
  const tEnd = (await R.task_create.execute({ type: 'subagent', title: 'se', objective: 'x' }, ex)).text.match(/taskId=([\w-]+)/)?.[1];
  await R.task_register_delegation.execute({ taskId: tEnd, agentId: 'c1', sessionId: 'sess-SYNC-END' }, ex);
  await R.task_append_message.execute({ taskId: tEnd, content: 'SECRET=msgsecret' }, ex);
  const rEnd = await R.task_cancel.execute({ taskId: tEnd, reason: 'stop' }, ex);
  ok('2a ag.cancel 同步触发 subagent/end 不被覆写回 cancel_requested',
    rEnd.ok && get1('SELECT status FROM tasks WHERE id=?', tEnd)?.status === 'cancelled',
    `${get1('SELECT status FROM tasks WHERE id=?', tEnd)?.status} | ${rEnd.text}`);

  // 2b. ag.cancel 同步触发 agent/disposed → 应为 cancelled 而非 lost
  const tDisp = (await R.task_create.execute({ type: 'subagent', title: 'sd', objective: 'x' }, ex)).text.match(/taskId=([\w-]+)/)?.[1];
  await R.task_register_delegation.execute({ taskId: tDisp, agentId: 'c2', sessionId: 'sess-SYNC-DISP' }, ex);
  await R.task_cancel.execute({ taskId: tDisp, reason: 'stop' }, ex);
  ok('2b ag.cancel 同步触发 agent/disposed 落 cancelled 而非 lost',
    get1('SELECT status FROM tasks WHERE id=?', tDisp)?.status === 'cancelled',
    get1('SELECT status FROM tasks WHERE id=?', tDisp)?.status);

  // 2c. await interruptByParent 期间结算不被覆写
  const tIbp = (await R.task_create.execute({ type: 'subagent', title: 'ibp', objective: 'x' }, ex)).text.match(/taskId=([\w-]+)/)?.[1];
  await R.task_register_delegation.execute({ taskId: tIbp, agentId: 'c3', sessionId: 'sess-ASYNC-IBP' }, ex);
  const rIbp = await R.task_cancel.execute({ taskId: tIbp, reason: 'stop' }, ex);
  ok('2c interruptByParent 异步期间结算不被覆写回 cancel_requested',
    rIbp.ok && get1('SELECT status FROM tasks WHERE id=?', tIbp)?.status === 'cancelled',
    `${get1('SELECT status FROM tasks WHERE id=?', tIbp)?.status} | ${rIbp.text}`);

  // 2d. jobs.kill 同步触发 failed settled → 折成 cancelled 且 detail 脱敏
  const j1 = (await R.task_create.execute({ type: 'job', title: 'j1', objective: 'echo 1' }, ex)).text.match(/taskId=([\w-]+)/)?.[1];
  await R.task_cancel.execute({ taskId: j1, reason: 'stop' }, ex);
  const j1Row = get1('SELECT status, error_summary FROM tasks WHERE id=?', j1);
  ok('2d jobs.kill 同步 failed 折算 cancelled 且脱敏',
    j1Row?.status === 'cancelled' && !String(j1Row?.error_summary ?? '').includes('rawsecret999'),
    JSON.stringify(j1Row));

  // 2e. jobs.kill already-finished 且 view.status=failed → 折成 cancelled 且 detail 脱敏
  const j2 = (await R.task_create.execute({ type: 'job', title: 'j2', objective: 'echo 2' }, ex)).text.match(/taskId=([\w-]+)/)?.[1];
  await R.task_cancel.execute({ taskId: j2, reason: 'stop' }, ex);
  const j2Row = get1('SELECT status, error_summary FROM tasks WHERE id=?', j2);
  ok('2e jobs.kill already-finished(failed) 折算 cancelled 且脱敏',
    j2Row?.status === 'cancelled' && !String(j2Row?.error_summary ?? '').includes('jobpass'),
    JSON.stringify(j2Row));

  // 2f. sweepJobsOnce 对 cancel_requested + 原生 failed 折算 cancelled
  const j3 = (await R.task_create.execute({ type: 'job', title: 'j3', objective: 'echo 3' }, ex)).text.match(/taskId=([\w-]+)/)?.[1];
  const nid3 = get1('SELECT native_id FROM tasks WHERE id=?', j3)?.native_id;
  await R.task_cancel.execute({ taskId: j3, reason: 'stop' }, ex);
  jobStatusMap.set(nid3, { status: 'failed', detail: 'exit 1' });
  await R.task_list.execute({}, ex);
  ok('2f sweepJobsOnce 对 cancel_requested + 原生 failed 折算 cancelled',
    get1('SELECT status FROM tasks WHERE id=?', j3)?.status === 'cancelled',
    get1('SELECT status FROM tasks WHERE id=?', j3)?.status);

  dispose?.();
  restoreEnv();
  rm(home);
}

// ---------------------------------------------------------------------------
// 2g. Issue #4：新宿主无 interruptByParent 时优先调 subagents.interrupt(sid, { kind:'user', parentSessionId })
// ---------------------------------------------------------------------------
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-int-'));
  process.env.USERPROFILE = home; process.env.HOME = home;
  delete process.env.DSH_PROFILE_DIR; delete process.env.DSH_PROFILE; delete process.env.DSH_COORD_LIMITS; delete process.env.DSH_HOME;

  const R = {}, handlers = {}, intCalls = [];
  const ctx = mkCtx({
    logger: { info: () => {} },
    jobs: { start() { return 'nj'; }, get() { return { status: 'running' }; }, readAt() { return { chunks: [] }; }, kill() {}, events: { subscribe() { return () => {}; } } },
    agents: { get(id) { return id === 'sess-INT' ? { id, status: 'running', followup() {}, steer() {} } : undefined; } },
    workingDirectory: { ensure: async () => process.cwd() },
    sandboxPolicy: { resolve: async () => ({ mode: 'danger-full-access' }) },
    sandbox: { confine: async (a) => ({ argv: a }) },
    subagents: {
      listChildren: async () => [{ id: 'sess-INT', label: 'w', createdAt: 1 }],
      listDescendants: async () => [{ id: 'sess-INT', label: 'w', createdAt: 1 }],
      async interrupt(targetSessionId, authority) {
        intCalls.push({ targetSessionId, authority });
        handlers['subagent/end']({ id: targetSessionId, stopReason: 'aborted' });
      },
    },
    tools: { register(t) { R[t.name] = t; } },
    on(ev, fn) { handlers[ev] = fn; return () => {}; },
  });
  const mod = await import(`${ROOT}/index.js?bf=int`);
  const dispose = mod.default.apply(ctx, { profile: 'bf-int', global: 20, perOwner: 20, timeoutMinutes: 120, sweepSeconds: 600, retentionDays: 30 });
  const dbp = path.join(home, '.dsh', 'background-task-coordinator', 'bf-int', 'tasks.db');
  const get1 = (sql, ...a) => { const ro = new DatabaseSync(dbp, { readOnly: true }); const v = ro.prepare(sql).get(...a); ro.close(); return v; };
  const ex = { agent: { id: 'owner-I', session: { id: 'owner-I' } } };

  const tid = (await R.task_create.execute({ type: 'subagent', title: 'int', objective: 'x' }, ex)).text.match(/taskId=([\w-]+)/)?.[1];
  await R.task_register_delegation.execute({ taskId: tid, agentId: 'w', sessionId: 'sess-INT' }, ex);
  const res = await R.task_cancel.execute({ taskId: tid, reason: 'stop' }, ex);
  ok('2g task_cancel 无 ag.cancel 时优先调用 subagents.interrupt(sid, {kind, parentSessionId})',
    res.ok &&
    intCalls.length === 1 &&
    intCalls[0].targetSessionId === 'sess-INT' &&
    intCalls[0].authority?.kind === 'user' &&
    intCalls[0].authority?.parentSessionId === 'owner-I' &&
    get1('SELECT status FROM tasks WHERE id=?', tid)?.status === 'cancelled',
    JSON.stringify({ intCalls, status: get1('SELECT status FROM tasks WHERE id=?', tid)?.status }));

  dispose?.();
  restoreEnv();
  rm(home);
}

// ---------------------------------------------------------------------------
// 3. Windows 沙箱分支：%VAR% 展开 + 完整路径 cmd.exe + 大小写不敏感 env 覆盖
// ---------------------------------------------------------------------------
if (process.platform === 'win32') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-win-'));
  process.env.USERPROFILE = home; process.env.HOME = home;
  delete process.env.DSH_PROFILE_DIR; delete process.env.DSH_PROFILE; delete process.env.DSH_COORD_LIMITS; delete process.env.DSH_HOME;

  const R = {}, outs = [];
  const ctx = mkCtx({
    logger: { info: () => {} },
    jobs: {
      start(spec) {
        spec.run({ append(s) { outs.push(s); }, updateProgress() {} });
        return `win-${outs.length}`;
      },
      get() { return { status: 'running' }; }, readAt() { return { chunks: [] }; },
      kill() {}, events: { subscribe() { return () => {}; } },
    },
    agents: { get() { return undefined; } },
    workingDirectory: { ensure: async () => process.cwd() },
    sandboxPolicy: { resolve: async () => ({ mode: 'workspace-write' }) },
    sandbox: {
      confine: async (argv) => ({
        // 用完整路径 C:\Windows\System32\cmd.exe + 大小写不同的 Temp 覆盖宿主 TEMP
        argv: ['C:\\Windows\\System32\\cmd.exe', '/d', '/s', '/c', String(argv[argv.length - 1])],
        env: { Temp: 'C:\\SANDBOX_TEMP_OVERRIDE', COORD_TEST_V: 'hello-env' },
      }),
    },
    tools: { register(t) { R[t.name] = t; } }, on() { return () => {}; },
  });
  const mod = await import(`${ROOT}/index.js?bf=win`);
  const dispose = mod.default.apply(ctx, { profile: 'bf-win', global: 20, perOwner: 20, timeoutMinutes: 120, sweepSeconds: 600, retentionDays: 30 });
  const ex = { agent: { id: 'owner-W', session: { id: 'owner-W' } } };

  await R.task_create.execute({ type: 'job', title: 'w1', objective: 'echo "q ok" %TEMP% %COORD_TEST_V%' }, ex);
  await new Promise((r) => setTimeout(r, 1200));
  const combined = outs.join('');
  ok('3a Windows 沙箱完整路径 cmd.exe 识别 + 引号完好 + %VAR% 展开 + 大小写 env 覆盖',
    combined.includes('"q ok"') && combined.includes('C:\\SANDBOX_TEMP_OVERRIDE') && combined.includes('hello-env'),
    JSON.stringify(combined.trim()));

  dispose?.();
  restoreEnv();
  rm(home);
} else {
  ok('3a Windows 沙箱 env 测试（非 Windows 跳过）', true);
}

// ---------------------------------------------------------------------------
// 4. exec.agent 间歇为空、task_register_delegation 竞态与越权探测、
//    task_append_message 状态拦截与降级回执、task_create 校验与同步 settled、
//    task_describe >200 事件、notActive settleNotification、dispose 守卫、.. 目录防护
// ---------------------------------------------------------------------------
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-misc-'));
  process.env.USERPROFILE = home; process.env.HOME = home;
  delete process.env.DSH_PROFILE_DIR; delete process.env.DSH_PROFILE; delete process.env.DSH_COORD_LIMITS; delete process.env.DSH_HOME;

  const R = {}, handlers = {}, followupGot = [], logs = [];
  let jobSub = null;
  let resolveGate = null;
  const ctx = mkCtx({
    logger: { info: (m) => logs.push(m) },
    jobs: {
      start() {
        // 同步触发 settled（早于 task_create 写回 nativeId）
        jobSub?.({ type: 'settled', job: { id: 'sync-job-1', status: 'completed', detail: 'TOKEN=syncsecret' } });
        return 'sync-job-1';
      },
      get() { return { status: 'running' }; }, readAt() { return { chunks: [] }; },
      kill() {}, events: { subscribe(_f, fn) { jobSub = fn; return () => {}; } },
    },
    agents: notActive({
      get(id) {
        if (id === 'owner-M') return { id, status: 'idle', followup(m) { followupGot.push(m.content?.[0]?.text); } };
        if (id === 'sess-NO-STEER') return { id, status: 'running', followup() {}, cancel() {} };
        return undefined;
      },
    }),
    workingDirectory: { ensure: async () => process.cwd() },
    sandboxPolicy: { resolve: async () => ({ mode: 'danger-full-access' }) },
    sandbox: { confine: async (a) => ({ argv: a }) },
    subagents: {
      async listDescendants() {
        await new Promise((r) => { resolveGate = r; });
        return [{ id: 'sess-NO-STEER', label: 'w', createdAt: 1 }];
      },
    },
    tools: { register(t) { R[t.name] = t; } },
    on(ev, fn) { handlers[ev] = fn; return () => {}; },
  });
  const mod = await import(`${ROOT}/index.js?bf=misc`);
  const dispose1 = mod.default.apply(ctx, { profile: '..', global: 20, perOwner: 20, timeoutMinutes: 120, sweepSeconds: 600, retentionDays: 30, disposedGraceMs: 40 });
  const dirLog = logs.find((l) => l.includes('台账目录：')) ?? '';
  const dirMatch = dirLog.match(/台账目录：(.+?)（来源/);
  const resolvedDir = dirMatch ? dirMatch[1] : '';
  const baseRoot = path.join(home, '.dsh', 'background-task-coordinator');
  const dbp = path.join(resolvedDir, 'tasks.db');
  ok('4a profile=".." 不会路径穿越出 background-task-coordinator',
    path.dirname(resolvedDir) === baseRoot && path.basename(resolvedDir).startsWith('default-') && fs.existsSync(dbp),
    resolvedDir);
  const get1 = (sql, ...a) => { const ro = new DatabaseSync(dbp, { readOnly: true }); const v = ro.prepare(sql).get(...a); ro.close(); return v; };

  const exM = { agent: { id: 'owner-M', session: { id: 'owner-M' } } };
  const exOther = { agent: { id: 'owner-OTHER', session: { id: 'owner-OTHER' } } };

  // 4b. task_create 拒绝非法 type
  const badType = await R.task_create.execute({ type: 'agent', title: 'bad', objective: 'echo NO_RUN' }, exM);
  ok('4b task_create 拒绝非法 type（不按 job 执行）', !badType.ok && badType.text.includes('type'), badType.text);

  // 4c. task_create 时 exec.agent 为空，不写入 'current'，恢复后本人可查可取消
  const rNoAg = await R.task_create.execute({ type: 'subagent', title: 'noag', objective: 'x', conversationId: 'current' }, {});
  const tNoAg = rNoAg.text.match(/taskId=([\w-]+)/)?.[1];
  const rDescNoAg = await R.task_describe.execute({ taskId: tNoAg }, exM);
  ok('4c exec.agent 为空建任务不落 current，本人恢复后可 describe',
    get1('SELECT owner_session_id FROM tasks WHERE id=?', tNoAg)?.owner_session_id === '' && rDescNoAg.ok,
    get1('SELECT owner_session_id FROM tasks WHERE id=?', tNoAg)?.owner_session_id);

  // 4d. job 同步 settled 回放（不卡死在 running）且脱敏
  const rSyncJ = await R.task_create.execute({ type: 'job', title: 'sj', objective: 'echo hi' }, exM);
  const tSyncJ = rSyncJ.text.match(/taskId=([\w-]+)/)?.[1];
  const syncRow = get1('SELECT status, result_summary FROM tasks WHERE id=?', tSyncJ);
  ok('4d registry.start 同步 settled 不丢失且脱敏',
    syncRow?.status === 'succeeded' && !String(syncRow?.result_summary ?? '').includes('syncsecret'),
    JSON.stringify(syncRow));

  // 4e. task_register_delegation 越权调用 job 类型任务应报「任务不存在」（不泄露类型）
  const rLeak = await R.task_register_delegation.execute({ taskId: tSyncJ, agentId: 'x' }, exOther);
  ok('4e task_register_delegation 越权先于类型/终态校验', !rLeak.ok && rLeak.text.includes('任务不存在'), rLeak.text);

  // 4f. task_register_delegation await 期间被取消，不能复活回 running
  const tRace = (await R.task_create.execute({ type: 'subagent', title: 'race', objective: 'x' }, exM)).text.match(/taskId=([\w-]+)/)?.[1];
  const pReg = R.task_register_delegation.execute({ taskId: tRace, agentId: 'w', sessionId: 'sess-NO-STEER' }, exM);
  await new Promise((r) => setTimeout(r, 15));
  await R.task_cancel.execute({ taskId: tRace, reason: 'cancel-during-bind' }, exM);
  resolveGate?.();
  const rRace = await pReg;
  ok('4f task_register_delegation await 期间取消，不复活为 running',
    !rRace.ok && get1('SELECT status FROM tasks WHERE id=?', tRace)?.status === 'cancelled',
    `${get1('SELECT status FROM tasks WHERE id=?', tRace)?.status} | ${rRace.text}`);

  // 4g. task_append_message：next-step 无 steer 降级汇报 next-turn；cancel_requested 拒绝投递
  const tMsg = (await R.task_create.execute({ type: 'subagent', title: 'msg', objective: 'x' }, exM)).text.match(/taskId=([\w-]+)/)?.[1];
  const pBind = R.task_register_delegation.execute({ taskId: tMsg, agentId: 'w', sessionId: 'sess-NO-STEER' }, exM);
  await new Promise((r) => setTimeout(r, 10));
  resolveGate?.();
  await pBind;
  const rStep = await R.task_append_message.execute({ taskId: tMsg, content: 'hi', mode: 'next-step' }, exM);
  ok('4g task_append_message 无 steer 降级时如实回报 next-turn',
    rStep.ok && rStep.text.includes('mode=next-turn'), rStep.text.slice(0, 80));

  await R.task_cancel.execute({ taskId: tMsg, reason: 'wait-end' }, exM);
  const rBlocked = await R.task_append_message.execute({ taskId: tMsg, content: 'late' }, exM);
  ok('4h task_append_message 拒绝向 cancel_requested 任务投递', !rBlocked.ok && rBlocked.text.includes('cancel_requested'), rBlocked.text);

  // 4i. task_describe 超过 200 条事件仍显示最新 5 条
  const wDb = new DatabaseSync(dbp);
  for (let i = 1; i <= 205; i += 1) {
    wDb.prepare('INSERT INTO task_events (event_id,task_id,event_type,payload,created_at) VALUES (?,?,?,?,?)')
      .run(`ev-many-${i}`, tMsg, 'task.progress', JSON.stringify({ note: `note-${i}` }), 1000 + i);
  }
  wDb.close();
  const rDescMany = await R.task_describe.execute({ taskId: tMsg }, exM);
  ok('4i task_describe 超过 200 条事件仍显示最新 5 条',
    rDescMany.text.includes('note-205') && !rDescMany.text.includes('note-200'),
    rDescMany.text.slice(rDescMany.text.indexOf('最近事件')));

  // 4j. settleNotification 在 agents 未 ACTIVE 时（strict=false）仍能投递
  const tLost = (await R.task_create.execute({ type: 'subagent', title: 'lost-notify', objective: 'x' }, exM)).text.match(/taskId=([\w-]+)/)?.[1];
  const pBind2 = R.task_register_delegation.execute({ taskId: tLost, agentId: 'w', sessionId: 'sess-NO-STEER' }, exM);
  await new Promise((r) => setTimeout(r, 10));
  resolveGate?.();
  await pBind2;
  handlers['agent/disposed']({ agent: { id: 'sess-NO-STEER' } });
  await new Promise((r) => setTimeout(r, 80));
  ok('4j settleNotification 在 agents 未 ACTIVE 时仍能投递',
    followupGot.some((x) => x.includes(tLost)), JSON.stringify(followupGot));

  // 4k. dispose() 实例守卫：新实例 apply 后旧实例 dispose 不关新实例数据库
  const R2 = {};
  const ctx2 = mkCtx({
    logger: { info: () => {} },
    jobs: { start() { return 'j2'; }, get() { return { status: 'running' }; }, readAt() { return { chunks: [] }; }, kill() {}, events: { subscribe() { return () => {}; } } },
    agents: { get() { return undefined; } },
    workingDirectory: { ensure: async () => process.cwd() },
    sandboxPolicy: { resolve: async () => ({ mode: 'danger-full-access' }) },
    sandbox: { confine: async (a) => ({ argv: a }) },
    tools: { register(t) { R2[t.name] = t; } }, on() { return () => {}; },
  });
  const dispose2 = mod.default.apply(ctx2, { profile: 'default', global: 20, perOwner: 20, timeoutMinutes: 120, sweepSeconds: 600, retentionDays: 30 });
  dispose1?.();
  const rAfterOldDispose = await R2.task_list.execute({}, exM);
  ok('4k 旧实例 dispose 不关闭新实例的 SQLite 连接', rAfterOldDispose.ok, rAfterOldDispose.text);

  dispose2?.();
  restoreEnv();
  rm(home);
}

// ---------------------------------------------------------------------------
// 5. agent/disposed vs subagent/end 结算抢跑（1500ms 延迟复核）
// ---------------------------------------------------------------------------
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-race-'));
  process.env.USERPROFILE = home; process.env.HOME = home;
  delete process.env.DSH_PROFILE_DIR; delete process.env.DSH_PROFILE; delete process.env.DSH_COORD_LIMITS; delete process.env.DSH_HOME;

  const R = {}, handlers = {};
  const alive = new Set(['sess-R1', 'sess-R2', 'sess-R3', 'sess-R4']);
  const tree = {
    'owner-R': [
      { id: 'sess-R1', label: 'r1', createdAt: 1 },
      { id: 'sess-R2', label: 'r2', createdAt: 2 },
      { id: 'sess-R3', label: 'r3', createdAt: 3 },
      { id: 'sess-R4', label: 'r4', createdAt: 4 },
    ],
  };
  const ctx = mkCtx({
    logger: { info: () => {} },
    jobs: { start() { return 'nj'; }, get() { return { status: 'running' }; }, readAt() { return { chunks: [] }; }, kill() {}, events: { subscribe() { return () => {}; } } },
    agents: { get(id) { return alive.has(id) ? { id, status: 'running', followup() {}, steer() {}, cancel() {} } : undefined; } },
    workingDirectory: { ensure: async () => process.cwd() },
    sandboxPolicy: { resolve: async () => ({ mode: 'danger-full-access' }) },
    sandbox: { confine: async (a) => ({ argv: a }) },
    subagents: { listChildren: async (p) => tree[p] ?? [], listDescendants: async (p) => tree[p] ?? [] },
    tools: { register(t) { R[t.name] = t; } },
    on(ev, fn) { handlers[ev] = fn; return () => {}; },
  });
  const mod = await import(`${ROOT}/index.js?bf=race`);
  const dispose = mod.default.apply(ctx, { profile: 'bf-race', global: 20, perOwner: 20, timeoutMinutes: 120, sweepSeconds: 600, retentionDays: 30, disposedGraceMs: 120 });
  const dbp = path.join(home, '.dsh', 'background-task-coordinator', 'bf-race', 'tasks.db');
  const get1 = (sql, ...a) => { const ro = new DatabaseSync(dbp, { readOnly: true }); const v = ro.prepare(sql).get(...a); ro.close(); return v; };
  const ex = { agent: { id: 'owner-R', session: { id: 'owner-R' } } };
  const mkAndBind = async (title, label, sid) => {
    const tid = (await R.task_create.execute({ type: 'subagent', title, objective: 'x' }, ex)).text.match(/taskId=([\w-]+)/)?.[1];
    await R.task_register_delegation.execute({ taskId: tid, agentId: label, sessionId: sid }, ex);
    return tid;
  };

  // 5a: agent/disposed 先到，30ms 后 subagent/end(completed) 到达 → 必须落 succeeded，且 180ms 后不被覆盖成 lost
  const t1 = await mkAndBind('race-ok', 'r1', 'sess-R1');
  alive.delete('sess-R1');
  handlers['agent/disposed']({ agent: { id: 'sess-R1' } });
  await new Promise((r) => setTimeout(r, 30));
  handlers['subagent/end']({ id: 'sess-R1', stopReason: 'completed' });
  await new Promise((r) => setTimeout(r, 160));
  ok('5a agent/disposed 抢跑后窗口内收到 subagent/end → 正常落 succeeded 不被误标 lost',
    get1('SELECT status FROM tasks WHERE id=?', t1)?.status === 'succeeded',
    get1('SELECT status FROM tasks WHERE id=?', t1)?.status);

  // 5b: agent/disposed 后一直没有 subagent/end → 窗口内仍 running，窗口后落 lost 并带复核耗时
  const t2 = await mkAndBind('race-lost', 'r2', 'sess-R2');
  alive.delete('sess-R2');
  handlers['agent/disposed']({ agent: { id: 'sess-R2' } });
  await new Promise((r) => setTimeout(r, 30));
  const mid2 = get1('SELECT status FROM tasks WHERE id=?', t2)?.status;
  await new Promise((r) => setTimeout(r, 150));
  const after2 = get1('SELECT status, error_summary FROM tasks WHERE id=?', t2);
  ok('5b agent/disposed 超过复核窗口仍无 subagent/end → 落 lost 且记录复核耗时',
    mid2 === 'running' && after2?.status === 'lost' && String(after2?.error_summary ?? '').includes('等了 120ms 复核'),
    `mid=${mid2} after=${after2?.status} err=${after2?.error_summary}`);

  // 5c: cancel_requested + agent/disposed → 立即落 cancelled（不等窗口）
  const t3 = await mkAndBind('race-cancel', 'r3', 'sess-R3');
  await R.task_cancel.execute({ taskId: t3, reason: 'stop' }, ex);
  alive.delete('sess-R3');
  handlers['agent/disposed']({ agent: { id: 'sess-R3' } });
  ok('5c cancel_requested 收到 agent/disposed 立即落 cancelled 不等窗口',
    get1('SELECT status FROM tasks WHERE id=?', t3)?.status === 'cancelled',
    get1('SELECT status FROM tasks WHERE id=?', t3)?.status);

  // 5d: 复核窗口内调用 dispose() 不会在关库后写库抛错
  const t4 = await mkAndBind('race-dispose', 'r4', 'sess-R4');
  alive.delete('sess-R4');
  handlers['agent/disposed']({ agent: { id: 'sess-R4' } });
  dispose?.();
  await new Promise((r) => setTimeout(r, 160));
  const ro4 = new DatabaseSync(dbp, { readOnly: true });
  const st4 = ro4.prepare('SELECT status FROM tasks WHERE id=?').get(t4)?.status;
  ro4.close();
  ok('5d dispose() 会清理未到期的复核定时器，关库后不再误写', st4 === 'running', st4);

  restoreEnv();
  rm(home);
}

console.log('=== 漏洞修复专项回归 ===');
console.log(P.join('\n'));
console.log(`\n通过 ${P.filter((x) => x.startsWith('✅')).length}/${P.length}`);
process.exit(P.some((x) => x.startsWith('❌')) ? 1 : 0);
