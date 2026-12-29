import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { apply } from '../index.js';
import { resolveSubagentBinding, probeSubagentCapabilities } from '../compat/subagents-adapter.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'btc-dsh030-'));
const profileName = `test-dsh030-${process.pid}`;
const dataDir = path.join(os.homedir(), '.dsh', 'background-task-coordinator', profileName);

try {
  // 1. resolveSubagentBinding: passes AbortSignal as 3rd arg to resolveName, and falls back to listDescendants
  {
    let receivedSignal = null;
    const caller = { id: 'session-parent-1', session: { id: 'session-parent-1' } };
    const ctx1 = {
      get(k, strict = true) {
        if (strict) return undefined;
        if (k === 'subagents') {
          return {
            async resolveName(c, n, signal) {
              assert.equal(c, caller);
              receivedSignal = signal;
              if (n === 'reviewer') return 'child-uuid-1';
              return n;
            },
            async listDescendants(rootId, signal) {
              assert.equal(rootId, 'session-parent-1');
              assert.ok(signal instanceof AbortSignal, 'listDescendants must receive AbortSignal');
              return [
                { kind: 'diagnostic', id: 'diag-skip', parentId: rootId, depth: 1, reason: 'unavailable' },
                { kind: 'child', id: 'child-uuid-desc', parentId: rootId, depth: 1, name: 'worker', path: 'worker', label: 'Worker Label' },
              ];
            },
          };
        }
        if (k === 'agents') return { get: () => undefined };
        if (k === 'sessions') return { get: () => undefined };
        return undefined;
      },
    };

    const r1 = await resolveSubagentBinding(ctx1, 'reviewer', caller, '');
    assert.equal(r1.sid, 'child-uuid-1');
    assert.equal(r1.verified, true);
    assert.ok(receivedSignal instanceof AbortSignal, 'resolveName must receive AbortSignal as 3rd arg');

    // Now test listDescendants fallback when resolveName misses (e.g. by label or path)
    const r2 = await resolveSubagentBinding(ctx1, 'Worker Label', caller, '');
    assert.equal(r2.sid, 'child-uuid-desc');
    assert.equal(r2.verified, true);

    const caps = probeSubagentCapabilities(ctx1);
    assert.equal(caps.resolveName, 'supported');
    assert.equal(caps.listChildren, 'unsupported');
    assert.equal(caps.listDescendants, 'supported');
  }

  // 2. Full DSH 0.3.0 apply(): ToolDefinition.guidance, compat with listDescendants only, late-bound subagents, subagent/end summary
  {
    const emitter = new EventEmitter();
    const logs = [];
    const registeredTools = new Map();
    let manualPromptCalls = 0;
    let subagentsReady = false;
    let injectCb = null;

    const subSvc = {
      async resolveName() { return 'child-abc'; },
      async listDescendants() { return [{ kind: 'child', id: 'child-abc', depth: 1, name: 'alpha' }]; },
    };

    const effectDisposers = [];
    const ctx = {
      logger: { info: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)) },
      jobs: {
        start() { return 'job-1'; },
        get() { return null; },
        readAt() { return { chunks: [], next: 0, lossy: false }; },
        kill() { return 'requested'; },
        events: { subscribe() { return () => {}; } },
      },
      agents: { get() { return undefined; } },
      tools: {
        setRoot() { return () => {}; },
        register(def) { registeredTools.set(def.name, def); return () => {}; },
      },
      systemPrompt: {
        section() { manualPromptCalls += 1; return () => {}; },
        getSectionOrder() { return 1600; },
      },
      get(k, strict = true) {
        if (strict) return undefined;
        if (k === 'subagents') return subagentsReady ? subSvc : undefined;
        if (k === 'workingDirectory') return { ensure: async () => tmpDir };
        if (k === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: tmpDir }) };
        if (k === 'sandbox') return { confine: async (a) => ({ argv: a }) };
        return undefined;
      },
      inject(deps, cb) {
        if (Array.isArray(deps) && deps.includes('subagents')) injectCb = cb;
        return () => {};
      },
      effect(fn) {
        effectDisposers.push(fn);
        return () => {};
      },
      on(ev, fn) {
        emitter.on(ev, fn);
        if (ev === 'dispose') effectDisposers.push(fn);
        return () => emitter.off(ev, fn);
      },
    };

    const dispose = apply(ctx, { profile: profileName });

    // ToolDefinition.guidance check
    assert.equal(manualPromptCalls, 0, 'DSH 0.3.0 must use ToolDefinition.guidance instead of manual systemPrompt.section');
    for (const tName of ['task_create', 'task_list', 'task_describe', 'task_append_message', 'task_cancel', 'task_context', 'task_register_delegation']) {
      const def = registeredTools.get(tName);
      assert.ok(def?.guidance, `${tName} must have guidance`);
      assert.equal(def.guidance.section, 'tool-jobs-background-tasks');
      assert.equal(def.guidance.order, 'TOOL_JOBS');
    }
    assert.equal(registeredTools.get('task_probe')?.guidance, undefined, 'task_probe should not carry TOOL_JOBS guidance');

    // Initially subagents wasn't ready -> degraded, then late inject fires -> compatible
    const initCompatLine = logs.find((l) => l.includes('compat: {'));
    assert.ok(initCompatLine, 'startup compat log must exist');
    assert.equal(typeof injectCb, 'function', 'late subagents observer must be registered when initially degraded');

    subagentsReady = true;
    injectCb();
    const refreshedLine = logs.find((l) => l.includes('subagents 服务已就绪，刷新 compat:'));
    assert.ok(refreshedLine, 'late subagents activation must log refreshed compat');
    const refreshed = JSON.parse(refreshedLine.slice(refreshedLine.indexOf('{')));
    assert.equal(refreshed.overallStatus, 'compatible');
    assert.equal(refreshed.caps['subagent.list_descendants'], 'supported');

    const probeRes = await registeredTools.get('task_probe').execute({});
    assert.ok(probeRes.text.includes('compat 实时：'), 'task_probe must include live compat report');

    // subagent/end with lastAssistantMessage must not leak assistant text into logs
    emitter.emit('subagent/end', {
      runId: 'run-1',
      provider: 'spawn',
      id: 'child-secret-test',
      local: true,
      stopReason: 'aborted',
      lastAssistantMessage: [{ type: 'text', text: 'SUPER_SECRET_ASSISTANT_PAYLOAD_DO_NOT_LOG' }],
    });
    assert.ok(!logs.some((l) => l.includes('SUPER_SECRET_ASSISTANT_PAYLOAD_DO_NOT_LOG')), 'subagent/end log must not dump lastAssistantMessage');

    dispose();
    for (const d of effectDisposers) {
      try { const res = typeof d === 'function' ? d() : null; if (typeof res === 'function') res(); } catch { /* ignore */ }
    }
  }

  // 3. Legacy DSH 0.2.x fallback (no ctx.tools.setRoot): still uses ctx.systemPrompt.section
  {
    let manualCalls = 0;
    const legacyDisposers = [];
    const legacyCtx = {
      logger: { info() {}, warn() {} },
      jobs: { start() {}, get() {}, readAt() {}, kill() {} },
      agents: { get() {} },
      tools: { register() { return () => {}; } },
      systemPrompt: { section() { manualCalls += 1; return () => {}; }, getSectionOrder() { return 1600; } },
      get() { return undefined; },
      effect(fn) { legacyDisposers.push(fn); return () => {}; },
      on(ev, fn) { if (ev === 'dispose') legacyDisposers.push(fn); return () => {}; },
    };
    const dispose = apply(legacyCtx, { profile: profileName });
    assert.equal(manualCalls, 1, 'legacy host without tools.setRoot must still call systemPrompt.section');
    dispose();
    for (const d of legacyDisposers) {
      try { const res = typeof d === 'function' ? d() : null; if (typeof res === 'function') res(); } catch { /* ignore */ }
    }
  }

  console.log('tests/dsh-030-compat.mjs: ok');
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
}
