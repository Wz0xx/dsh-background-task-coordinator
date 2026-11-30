## 0.2.13

本版本合入了社区贡献的《任务系统攻略》（PR #3），并顺着攻略第 342 行的线索修复了 `agent/disposed` 与 `subagent/end` 的结算抢跑 Bug。

### 核心修复：`agent/disposed` 1500ms 延迟复核（防止结算抢跑误标 `lost`）

- **问题**：DSH 宿主在 `finishDisposal` 中会先触发 `agent/disposed`，再触发 `subagent/end`。此前 `0.2.11` / `0.2.12` 收到 `agent/disposed` 时立即将 `running` 任务标为不可逆终态 `lost`，导致紧随其后的 `subagent/end (completed)` 查不到活动任务而被丢弃，正常结束的子代理被误标成 `lost`。
- **修复**：
  - `LIMITS_READ()` 新增可配置项 `disposedGraceMs`（默认 `1500` ms，设 `0` 可关闭延迟）。
  - 收到 `agent/disposed` 时：
    - `cancel_requested` 状态的任务仍**立即**落 `cancelled`（销毁即确认）。
    - 其余活动任务先等待 `disposedGraceMs`（`1500ms`）再复核台账；期间若 `subagent/end` 到达，立即取消对应定时器并按真实 `stopReason` 正常结算（`succeeded` / `failed` / `cancelled`）。
    - 超过窗口仍未收到 `subagent/end` 且任务仍在活动态，才落 `lost`，`errorSummary` 明确记录 `agent/disposed：原生已销毁，等了 1500ms 复核仍未收到 subagent/end`。
  - `dispose()` 卸载时立即清理所有未到期的复核定时器，防止插件重载或关库后误写。

### 文档与社区贡献

- 合并 PR #3（感谢 `@myh157862`）：新增 [docs/task-system-guide-zh-20261130.md](task-system-guide-zh-20261130.md)，并在 [README.md](../README.md) 添加入口链接与默认参数备注。

### 测试验证

- 更新 `tests/v020.mjs` 第 34 节与 `tests/bugfixes.mjs`（新增第 5 节 `5a`–`5d`，覆盖抢跑正常落 `succeeded`、超时落 `lost`、`cancel_requested` 立即落 `cancelled`、以及 `dispose()` 清理定时器）。
- 全量 5 个测试套件（`regression.mjs` `16/16`、`downstream-patches.mjs` `9/9`、`v020.mjs` `183/183`、`bugfixes.mjs` `25/25`、`fakebackend` `29/29`，合计 **262 项**）全部通过。
