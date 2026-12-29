import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { apply } from '../index.js';
import { resolveSubagentBinding } from '../compat/subagents-adapter.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'btc-dsh040-'));
const original = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME };
const home = path.join(tmp, 'home');
fs.mkdirSync(home);
Object.assign(process.env, { USERPROFILE: home, HOME: home, DSH_HOME: path.join(home, '.dsh') });
assert.equal(os.homedir(), home);
const events = new EventEmitter();
const tools = new Map();
const parent = { id: 'parent', session: { id: 'parent' } };
const exec = { agent: parent, signal: new AbortController().signal, callId: 'nested', rootCallId: 'root' };
const run = { id: 'outside', local: false, parentSessionId: parent.id, runId: 'run2', provider: 'fixture' };
const active = run;
let interrupts = 0;
let jobSpec;
let jobHandle;
let spawnSpec;
let pending;
let terminated = 0;
const sessions = new Map();
const agents = new Map([[parent.id, parent]]);
const rows = [
  { id: run.id, parentId: parent.id, kind: 'child', mode: 'external', name: 'work' },
  { id: 'corrupt', parentId: parent.id, kind: 'diagnostic', reason: 'corrupt' },
  { id: 'nested', parentId: 'other', kind: 'child', name: 'nested' },
];
const subagents = {
  rootOf: () => parent,
  listDescendants: async () => rows,
  resolveName: async (_, name) => name === 'lead' ? parent.id : name === 'work' ? run.id : 'sibling',
  interrupt(sid, authority) {
    assert.equal(sid, active.id);
    assert.equal(authority.kind, 'ancestor');
    assert.equal(authority.agent, parent);
    interrupts++;
  },
};
const services = {
  sessions, agents, subagents,
  workingDirectory: { ensure: async (_, signal) => { assert.equal(signal, exec.signal); return tmp; } },
  sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
  sandbox: { confine: async (argv, policy, signal) => {
    assert.equal(policy.mode, 'workspace-write');
    assert.equal(signal, exec.signal);
    return { argv: ['wrapped', ...argv], env: { TEST_SANDBOX: 'yes' } };
  } },
  subprocess: { spawn(spec) {
    spawnSpec = spec;
    pending = Promise.withResolvers();
    return {
      stdout: new PassThrough(), stderr: new PassThrough(), done: pending.promise,
      terminate() { terminated++; pending.resolve({ exitCode: 1, signal: null }); },
    };
  } },
};
const ctx = {
  logger: { info() {}, warn() {} },
  jobs: {
    start(spec) {
      jobSpec = spec;
      jobHandle = spec.run({ append() {}, updateProgress() {} });
      return 'bash-native';
    },
    get() { return { status: 'running' }; }, readAt() { return { chunks: [] }; },
    kill() { jobHandle.cancel(); return 'requested'; },
    events: { subscribe() { return () => {}; } },
  },
  agents, tools: { setRoot() {}, register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
  systemPrompt: { section() { return () => {}; } },
  get(key) { return services[key]; },
  on(name, fn) { events.on(name, fn); return () => events.off(name, fn); },
  effect(fn) { return fn(); },
};
const invoke = (name, args = {}, input = exec) => tools.get(name).execute(args, input);
const idOf = result => {
  assert.equal(result.ok, true, result.text);
  return result.text.match(/taskId=([\w-]+)/)[1];
};
const create = (type, title, execution) => invoke('task_create', { type, title, objective: 'echo test' }, execution);
const dispose = apply(ctx, { profile: 'isolated', retentionDays: 0 });
try {
  // A name can resolve to a sibling or a diagnostic. Neither is an owned child.
  for (const id of ['corrupt', 'nested', 'sibling']) {
    const result = await resolveSubagentBinding(ctx, 'alias-' + id, parent, id);
    assert.equal(result.rejected, true, id);
  }
  assert.equal((await resolveSubagentBinding(ctx, 'alias', parent)).rejected, true);
  sessions.set(run.id, { header: { parentSession: 'someone-else' } });
  assert.equal((await resolveSubagentBinding(ctx, 'work', parent, run.id)).rejected, true);
  sessions.clear();
  agents.set(run.id, { session: { header: { parentSession: 'someone-else' } } });
  assert.equal((await resolveSubagentBinding(ctx, 'work', parent, run.id)).rejected, true);
  agents.delete(run.id);

  // Old early-end replay and late end from the previous run must both lose
  // to the new start, even though none of these runs has a local Agent.
  const old = { ...run, runId: 'run1', stopReason: 'completed' };
  events.emit('subagent/end', old);
  events.emit('subagent/start', run);
  const taskId = idOf(await create('subagent', 'outside'));
  const bound = await invoke('task_register_delegation', { taskId, agentId: 'work', sessionId: run.id });
  assert.equal(bound.ok, true, bound.text);
  events.emit('subagent/end', old);
  events.emit('subagent/end', { ...run, parentSessionId: 'not-parent', stopReason: 'error' });
  for (let i = 0; i < 3; i++) assert.match((await invoke('task_list')).text, /\[running\].*outside/);
  assert.match((await invoke('task_describe', { taskId })).text, /外部提供方/);
  assert.equal((await invoke('task_append_message', { taskId, content: 'no inbox' })).ok, false);
  assert.match((await invoke('task_cancel', { taskId })).text, /cancel_requested/);
  await invoke('task_cancel', { taskId });
  assert.equal(interrupts, 1);
  events.emit('subagent/end', { ...active, stopReason: 'aborted' });
  assert.match((await invoke('task_describe', { taskId })).text, /\[cancelled\]/);

  // Remote targets, failed cwd resolution, and cancellation before handoff
  // must never fall through to a local spawn.
  assert.equal((await create('job', 'remote', { ...exec, host: { id: 'remote' } })).ok, false);
  assert.equal((await create('job', 'nested remote', { ...exec, parent: { host: { id: 'remote' } } })).ok, false);
  services.workingDirectory.host = () => ({ id: 'remote', cwd: '/remote' });
  assert.equal((await create('job', 'session remote')).ok, false);
  delete services.workingDirectory.host;
  const ensure = services.workingDirectory.ensure;
  services.workingDirectory.ensure = async () => { throw new Error('unavailable'); };
  assert.equal((await create('job', 'cwd error')).ok, false);
  const controller = new AbortController();
  services.workingDirectory.ensure = async (_, signal) => {
    assert.equal(signal, controller.signal); controller.abort(); return tmp;
  };
  const stopped = await create('job', 'aborted', { ...exec, signal: controller.signal });
  assert.equal(stopped.ok, false);
  assert.match(stopped.text, /cancelled/);
  assert.equal(jobSpec, undefined);
  services.workingDirectory.ensure = ensure;

  // A native runner receives only the confined argv, with the scrubbed
  // environment, and a detached job carries the originating tool-call IDs.
  process.env.TEST_FIXTURE_CREDENTIAL = 'synthetic';
  const jobId = idOf(await create('job', 'managed'));
  delete process.env.TEST_FIXTURE_CREDENTIAL;
  assert.equal(jobSpec.description, 'managed');
  assert.equal(jobSpec.attached, false);
  assert.deepEqual(jobSpec.toolCall, { callId: 'nested', rootCallId: 'root' });
  assert.equal(spawnSpec.argv[0], 'wrapped');
  assert.equal(spawnSpec.cwd, tmp);
  assert.equal(spawnSpec.env.TEST_SANDBOX, 'yes');
  assert(Object.hasOwn(spawnSpec.env, 'TEST_FIXTURE_CREDENTIAL'));
  assert.equal(spawnSpec.env.TEST_FIXTURE_CREDENTIAL, undefined);
  assert.equal(spawnSpec.signal, undefined, 'a background job outlives tool dispatch');
  await invoke('task_cancel', { taskId: jobId });
  assert.equal(terminated, 1);
  assert.equal((await jobHandle.done).status, 'killed');
  const other = jobSpec.run({ append() {}, updateProgress() {} });
  pending.resolve({ exitCode: 7, signal: null });
  assert.deepEqual(await other.done, { status: 'failed', detail: 'exit 7', exitCode: 7 });
  console.log('dsh-040-compat: external lifecycle, ownership, remote/cwd/abort guards, managed jobs: ok');
} finally {
  dispose();
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
}
