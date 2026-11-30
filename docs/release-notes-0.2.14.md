## 0.2.14

本版本修复了 Issue #4（新版宿主 `subagents.interrupt` 适配）和 Issue #5（`tests/bugfixes.mjs` 测试环境隔离）。

### 修复内容

1. **适配新版宿主 `subagents.interrupt`（Issue #4）**：
   - `task_cancel` 在 agent 句柄无 `cancel` 方法时的兜底路径，优先调用新版 `dsh-subagent` 的 `subSvc.interrupt(t.nativeSessionId, { kind: 'user', parentSessionId })`（已在 DSH 宿主 `dsh-subagent` 源码核实签名与 `authority.parentSessionId` 校验）。
   - 同时保留 `subSvc.interruptByParent` 作为 0.2.1 旧版宿主的降级分支，并完整保留 `scrubPendingOnCancel()` 与 `preMarkCancelRequested()` 防状态回滚逻辑。
2. **修复 `tests/bugfixes.mjs` 漏清 `DSH_HOME`（Issue #5）**：
   - `savedEnv` / `restoreEnv()` 与全部测试段落均补充保存、清理与还原 `DSH_HOME`，避免在 DSH 注入 `DSH_HOME` 的环境中走防碰撞指纹分支导致 `unable to open database file`。
   - 在 `README.md` 测试说明中补充提示：`tests/regression.mjs` 与 `tests/bugfixes.mjs`（第 3a 节）建议在 DSH 沙箱外的普通终端中运行。

### 测试验证

- 全部 5 个测试套件（`regression.mjs` `16/16`、`downstream-patches.mjs` `9/9`、`v020.mjs` `183/183`、`bugfixes.mjs` `26/26`、`fakebackend` `29/29`，合计 **263 项**）全部通过，并在显式注入 `DSH_HOME=D:\.dsh` 下复测 `tests/bugfixes.mjs` `26/26` 通过。
