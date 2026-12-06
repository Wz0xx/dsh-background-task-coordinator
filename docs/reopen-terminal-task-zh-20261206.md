# 终态续跑（`task_append_message { reopen: true }`）

> 分支：`feat/reopen-terminal-task`（基线 `b08a040` / v0.2.14）。新功能拟提 PR，本文是语义、限额、失败面与测试回执的定稿说明。
>
> 上游从 0.1.8 / 0.2.0 起刻意堵死「终态复活」（`task_register_delegation`、`task_append_message` 都直接拒绝并建议新建任务），所以这里做成**显式开关**：不传 `reopen` 时状态机行为与 0.2.14 一致，唯一差异是终态拒绝文案改成可执行的「要续跑请传 reopen: true」（任务书要求）。

## 一、为什么要它

原生 subagent 结算后，DSH 的会话仍可能可以继续：要么 agent 还驻留内存（`followup` / `steer` 能唤醒），要么会话可冷恢复（`ctx.subagents.sendMessage` 会按持久化状态把目标恢复起来）。0.2.14 的台账却把这种能力堵在门外——`succeeded` 之后想补一句「把刚才那份结果再展开讲讲」，只能新建任务，原生会话与上下文全丢。

`reopen` 把「原生还能续」这件事显式化：先验证能续，再打回 `running`，然后把这条指令投过去；续不上就保持原终态，不假装。

## 二、语义表

### 2.1 哪些状态能续

| 台账状态 | 能不能 reopen | 判据 |
|---|---|---|
| `queued` / `starting` / `running` / `waiting_input` | 不需要（活动态追加路径不变） | — |
| `cancel_requested` | 否 | 正在取消，仍走原拒绝路径 |
| `succeeded` | 可以试 | 原生会话 id 在 + 原生可续（活句柄或冷恢复成功） |
| `failed` | 可以试 | 同上 |
| `cancelled` | 可以试 | 同上（取消只停当前执行，不销毁可续会话） |
| `lost` | 可以试，**但前提是原生还活着/可冷恢复** | 原生会话查不到、描述符不可续（`NOT_RESUMABLE`）→ 拒 |
| `job` 的任意终态 | 否 | 原生无 stdin，没有可续的执行单元 |

### 2.2 续跑成功时做什么

1. 校验归属（与工具其它路径同一套 `ownedBy`）。
2. 校验 `type==='subagent'` 且有 `nativeSessionId`。
3. 并发额度预检：`listActive(ACTIVE)` 与 `LIMITS.global` / `LIMITS.perOwner` 比较——reopen 等于重新占一个名额。
4. 选通道：
   - **live handle**：`getAgentHandle(ctx,t)` 返回带 `followup`/`steer` 的活 agent；
   - **cold resume**：否则 `ctx.subagents.sendMessage(发起会话的活 agent, childId, content, {signal})`（DSH 0.2.2+；不支持的宿主没有这个方法，直接判「续不上」）。
5. 重读一次台账（CAS），防并发 reopen / 结算。
6. 写库：`status='running'`、`currentStage='reopened'`、`completedAt=null`、`resultSummary=null`、`errorSummary=null`、`labels.deadlineAt = now + timeoutMinutes*60000`、`labels.reopenedAt`、`labels.reopenCount+1`。清掉上一轮摘要，避免 `task_describe` 出现「running 却带着 lost 原因」的自相矛盾；回滚时会原样恢复。
7. 防重复结算：`cancelPendingDisposal(sid)` 撤掉旧的 `agent/disposed` 复核定时器；`earlyEnds.delete(sid)` 清掉早到 `subagent/end` 缓存。
8. 投递；成功才记 `task.reopened` 与 `task.message_appended`（`channel = agent-inbox-next-turn | agent-inbox-next-step | subagent-sendMessage-resume`）。

幂等键带 epoch（`…:user:<hash>#e<n>`）：上一轮 running 期间投过的同一句话不会把这次续跑吞掉；epoch 0 的键与原版逐字相同，没续跑过的任务零变化。终态通知的去重键同样**首轮保持旧版原样**（`notice:<id>:<status>`，升级前已入账的键继续命中，不会重复发），epoch>0 才带 `:e<n>`，续跑后再落同一终态仍会通知一次。

回滚带 CAS 守卫：翻成 `running` 到投递返回之间最长有 30s 窗口，期间任务可能被取消或已落新终态；回滚前重读，只有「仍是本次 reopen 的 `running`（`labels.reopenCount` 相同）」才写回，否则保留较新的状态并如实说明。

deadline 清扫不用单独挂定时器：维护循环（`sweepSeconds`）读的是 `labels.deadlineAt`，第 6 步一写就生效。

### 2.3 续不上怎么拒

| 失败面 | 返回 | 台账 |
|---|---|---|
| 任务不是 subagent | `续跑失败：job 没有可续的原生会话…` | 不动 |
| `nativeSessionId` 为空 | `续跑失败：任务没有原生会话 id…` | 不动 |
| 本轮（同一 epoch）已有 `delivered`/`cancelled` 的同 key 消息 | 幂等命中，不重复续跑 | 不动 |
| 上一轮投过同一句话 | **不拦**（键带 epoch），正常续跑 | 回 running |
| 全局 / 本会话额度满 | `续跑失败：…上限…；reopen 会重新占一个并发额度` | 不动 |
| 没有活句柄且宿主无 `sendMessage` | `续跑失败：原生 agent 已不可达，且宿主 subagents 服务没有 sendMessage 续跑通道…` | 不动 |
| 冷恢复缺发送方根（发起会话没活 agent） | `续跑失败：发起会话当前没有活的 agent…` | 不动 |
| 翻状态前状态又变了 | `任务状态刚变过（…），本次续跑取消` | 不动 |
| 投递抛错（`NOT_RESUMABLE` / `ACTIVATION_CLOSING` / `delivery-unavailable` / 超时） | `续跑失败：原生续跑通道投递报错（…）。已回滚到 <原状态>，未留半截`；错误码随正文带上，便于区分「不可续」与「瞬时关闭可重试」 | **整条回滚**到原状态 / stage / `completedAt` / 摘要 / `labels`；回滚写库也失败时如实报「需人工核对」 |
| 投递窗口内台账被并发改写（`task_cancel` / 极快结算） | `…台账在这段窗口里已被并发改写（当前 <状态>），保留较新的状态、未回滚覆盖` | **不回滚**（CAS 守卫：只有仍是本次 reopen 的 `running` 且 `labels.reopenCount` 一致才写回） |

回滚路径会留两条审计事件：`task.reopen_attempt`（尝试时）、`task.reopen_failed`（失败时）；不写 `task.reopened`，也不写 `delivered` 消息。

### 2.4 防重复结算

续起来的任务还是同一个 `nativeSessionId`，所以要防「旧 epoch 的记录结算新一跑」：

- 续跑时撤掉该 sid 的 `pendingDisposals` 定时器（否则到点复核会把刚续起来的 running 任务打成 `lost`）；
- 清掉 `earlyEnds` 缓存；
- 之后的 `subagent/end` 走正常活动态结算，第二次结束只落一次终态；
- `lost` 的 reopen 额外要求原生仍可续——不可续就拒，不会把「查无此人」点活。

### 2.5 已知边界

- **撤定时器是按 sid**：同一 `nativeSessionId` 上若还挂着别的活动任务，它们的 disposed 复核会一起被撤（同一个原生子代理被续起来后，那次 disposal 对整条 sid 都不再成立）。刻意如此，代价是那些任务要等自己的 deadline。
- **CAS 是单进程内的**：翻状态前重读 + 写回，中间没有 await，单实例安全；两个插件实例共用同一个 profile 库时理论上仍可能双投，本版本不做跨进程锁。
- **同 tick 并发两次 reopen**：第一次翻到 running 后第二次会走活动态追加路径，可能多投一条。活动态 append 本来就有同样的窗口，本 PR 不改。
- 续跑依赖宿主提供可续子代理（DSH 0.2.2+ 的 `ctx.subagents.sendMessage`）；更老的宿主只有「活句柄」一条通道，销毁后一律拒。

## 三、限额与数据库

- **并发**：`reopen` 与 `task_create` 共用 `LIMITS.global` / `LIMITS.perOwner`；满额拒绝，先取消/收尾一个再续。
- **数据库零迁移**：只新增事件类型（`task.reopened` / `task.reopen_attempt` / `task.reopen_failed`，`task_events.event_type` 是自由文本）；`deadlineAt` / `reopenedAt` / `reopenCount` 继续放 `labels` JSON 列；`completedAt` 是既有列，清空即可。不需要 `ALTER TABLE`，回滚只需回退代码（旧版本读新库不受影响：事件类型不被识别时只是多几行流水）。

## 四、测试回执（真跑）

跑法（干净环境变量，仓库根目录）：

```bash
env -u DSH_HOME -u DSH_PROFILE_DIR -u DSH_PROFILE -u DSH_PROFILE_NAME -u DSH_COORD_LIMITS \
  node tests/reopen.mjs
```

`tests/reopen.mjs` 覆盖任务书 a–f 六组 + 两轮评审补的边界（共 43 条断言）：

| 组 | 断言 |
|---|---|
| a | `succeeded` + reopen → `running`、`completedAt` 清空、deadline 重置、content 真投到 `followup`、`task.reopened` 在 `message_appended` 之前、消息 `delivered`、同内容幂等 |
| a2 | agent 已销毁 → 走 `subagents.sendMessage` 冷恢复，sender/target/正文正确，`channel=subagent-sendMessage-resume` |
| a3 | **跨 epoch 同内容**：running 期间投过同一句话，结算后 reopen 仍真续跑（幂等键带 epoch，两条 delivered 不撞联合唯一） |
| b | `cancelled` + reopen → `running`，`next-step` 走 `steer` |
| c | `lost` 且原生不可续 → 拒，状态/completedAt 不变，只有 attempt/failed 事件，无 delivered 消息 |
| d / d2 | 终态不传 reopen → 原拒绝路径；`failed` + reopen → running 且清 errorSummary；`job` / 无 `nativeSessionId` 恒拒 |
| e / h | global 占满与 perOwner 单独占满都拒；腾出额度后 → 成功 |
| f | reopen 后旧的 `agent/disposed` 定时器被撤、过窗口不落 lost；再正常结束只落一次终态；陈旧 `subagent/end` 不重复结算 |
| i | 投递窗口内台账被并发改写（模拟翻 running 后改 `cancelled` 再抛错）：回滚 CAS 守卫不覆盖新状态，文案与审计如实说明 |
| j | 通知去重键：epoch 0 与旧版逐字相同、预置的旧键不重复发；epoch 1 才带 `:e1`；陈旧 end 不重复发 |

结果：`通过 43/43`、`exit 0`。

全量回归（干净副本 `git worktree` 指向本分支提交，`fakebackend/compat-check.mjs` 的 asar 路径只在副本里换成本机字面量，仓库内测试不改；跑前 `unset DSH_HOME DSH_PROFILE_DIR DSH_PROFILE DSH_PROFILE_NAME DSH_COORD_LIMITS`）：

| 套件 | 结果 | exit |
|---|---|---|
| `tests/regression.mjs` | 通过 16/16 | 0 |
| `tests/downstream-patches.mjs` | 通过 9/9 | 0 |
| `tests/v020.mjs` | 通过 183/183 | 0 |
| `tests/bugfixes.mjs` | 通过 26/26 | 0 |
| `tests/reopen.mjs`（新增） | 通过 43/43 | 0 |
| `tests/fakebackend/run-all.mjs` | 9/9 + 14/14 + 6/6 = 29/29，`✅ 全部通过` | 0 |
| 合计 | **306/306** | 0 |

`G3` 只在本机副本里把 `compat-check.mjs` 的 asar 字面量换成本机路径后绿（上游写死 `C:/Program Files/DSH NEXT/…`），仓库测试未改，与 0.2.14 准备报告口径一致。
