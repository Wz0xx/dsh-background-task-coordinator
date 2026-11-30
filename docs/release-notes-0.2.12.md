## 0.2.12

本版本对协调器全量代码与存储层做了系统性审计，修复了 16 项真实漏洞与工程隐患，并新增 21 项专项回归测试。

### 高危修复

1. **同会话多任务共享 Subagent 全量结算**：`findAllActiveByNative` 去掉 `LIMIT 1` 限制，使 `subagent/end` 与 `agent/disposed` 能结算绑定到同一 `nativeSessionId` 的全部活动任务；`earlyEnds` 保留 10 分钟 TTL 且不再在首次回放后即删，支持同会话共享任务都命中回放。
2. **取消路径状态机防回滚**：`task_cancel`（job/subagent）与 `sweepTimer` 均先清理 `pending` 并落 `cancel_requested`，再调用原生取消；调用返回后重读台账校验终态，避免同步/异步结束事件被覆写回 `cancel_requested` 或误判状态；`task_cancel` 的 `view.status === 'failed'` 分支补齐 A07 折算与脱敏。
3. **Windows 沙箱分支 `%VAR%` 展开与完整路径兼容**：`cmd.exe` 判定改为 `path.win32.basename(exe)`（兼容绝对路径）；新增 `mergeChildEnv` 按大小写不敏感覆盖环境变量；新增 `expandCmdEnvOnce` 对命令内 `%VAR%` 做一轮展开后再写入 `COORD_JOB_CMD`。
4. **`exec.agent` 间歇为空不再落 `ownerSessionId='current'`**：`task_create` 在 `callerSessionId(exec)` 为空时留空（`''`），并在 `ownedBy` / `task_list` 中过滤占位词，避免创建者随后被鉴权拦截。
5. **`task_register_delegation` 竞态与越权顺序修复**：`ownedBy` 提前至类型/终态校验之前（防止探测他人任务信息）；`await resolveSubagentBinding` 后重读台账校验终态与 `cancel_requested`，不再复活终态或抹掉取消请求。

### 中危修复

- **`sweepJobsOnce` 补齐 A07 取消折算**：`cancel_requested` + 原生 `failed` 折算为 `cancelled`。
- **脱敏与 `pending` 清理补全**：`redactSecrets` 正则兼容无前缀键名（`TOKEN=`/`API_KEY=`/`PASSWORD=`/`SECRET=`/`CREDENTIAL=`）；`task_cancel` 的 `settledDetail` 与所有终态收敛路径统一脱敏与清理 `pending` 明文。
- **`task_append_message` 状态拦截与降级回执**：拒绝向 `cancel_requested` 任务追加指令；`next-step` 无 `steer` 降级走 `followup` 时如实记录并返回 `next-turn`。
- **`settleNotification` `strict=false`**：改用 `ACTIVE_CTX.get('agents', false)`，避免启动对账阶段因 `agents` fiber 未 ACTIVE 而丢通知。
- **`task_create` 校验与同步 `settled` 重放**：必填 `['type', 'objective']` 并校验 `type` 枚举值；校验 `jobId` 非空；沙箱失败路径补发 `task.failed`；新增 `earlyJobEnds` 重放 `registry.start` 内同步触发的 `settled` 事件。
- **Windows 环境变量大小写去重**：`mergeChildEnv` 确保沙箱 `env` 在键名大小写不同时仍能覆盖宿主变量。

### 低危与工程修复

- `task_describe` 改用 `listRecentEvents(tid, 5)`，超过 200 条事件后仍展示最新 5 条。
- `resolveDataDir` 拦截 `.` / `..` 路径穿越。
- `dispose()` 增加实例归属守卫，避免热重载或多实例切换时旧实例误关新实例的 SQLite 连接，并补齐 `_pluginCfgRef` 与 `earlyJobEnds` 清理。
- `lib/storage/database.js` 与 `src/storage/database.ts` 同步对齐，且 `insertMessage`/`claimIdempotency`/`updateContextOptimistic` 改用 `INSERT OR IGNORE` + `changes === 1`，不再吞掉 `SQLITE_BUSY` 等真实错误。

### 测试验证

```text
主回归            16/16
下游补丁           9/9
0.2.0 专项       183/183
漏洞修复专项      21/21  (新增 tests/bugfixes.mjs)
假 OpenAI 后端    29/29
                 ──────
合计             258 项全部通过
```

### 说明

本机未安装 `git` CLI，本次通过 `gh api` Git Data API（blob → tree → commit）直接提交至 `master`，未改写历史。
