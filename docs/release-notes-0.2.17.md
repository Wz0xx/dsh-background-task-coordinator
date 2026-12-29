# 0.2.17 · 多版本 DSH 兼容

| 来源 | 实测版本 |
| --- | --- |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/releases) | `0.2.3-alpha.4`；`0.3.0-alpha.1`、`0.3.0-rc.1` 至 `rc.5`；`0.4.0-alpha.1` 至 `alpha.3`、`0.4.0-rc.1`、`0.4.0-rc.2` |
| [DSH Desktop](https://github.com/anywhere-labs/dsh-desktop/releases) Windows x64 | `2.0.28-next`（内置 `0.3.0-rc.2`）、`2.0.29-next`（`0.3.0-rc.3`）、`2.0.30-beta.1`（`0.4.0-alpha.1`） |

在 Node.js 24.22.3 上，使用官方 npm 运行时组件和三个桌面包内的实际模块，分别验证 JSONL、SQLite 两种存储以及原生工具和 `run_code` 两个入口。以上 12 个官方版本另分别启动完整 Web 宿主，检查组合加载、认证、插件路由和 CLI。在 `0.3.0-rc.5`、`0.4.0-rc.1` 及 `0.4.0-rc.2` 上，还通过独立 Chrome 配置打开清理插件设置页，切换列表、回收站与提醒，验证刷新响应。使用隔离 profile、测试数据和模拟执行端，不涉及真实模型账号或 Electron 窗口操作。版本范围声明不代表其他未发布版本已验证。

## 行为变化

- 以原生 `subagent/start`、`subagent/end` 事件和运行编号区分本地与外部子代理。没有本地 agent 并不代表外部执行已丢失。重复查询不会提前结算；过期结束事件不得覆盖新一轮执行。
- 绑定时核验父会话和直接下属，忽略诊断行。通过原生祖先身份请求中断，区分取消请求与执行端回执。外部执行端不支持的追加指令会明确报出未投递。
- 后台作业传递归属、描述、工具调用信息及退出码。优先走宿主管理的子进程和进程树终止接口；旧宿主保留本地路径。远程执行上下文、工作目录或沙箱准备失败时不转为本地执行。
- 默认补丁改用 `fallbackProfile: desktop`。显式 `config.profile` 仍优先；跨 profile 共用配置时不要硬编码 `desktop`。升级不自动迁移或合并历史任务库。

## 回归检查

```sh
node tests/dsh-030-compat.mjs
node tests/dsh-040-compat.mjs
npm test
```

在有桌面安装包的机器上，可通过 `DSH_ASAR` 指定 `resources/app.asar` 的绝对路径，再运行 `node tests/fakebackend/run-all.mjs`，检查模拟后端协议、协调器流程及桌面适配器字段。该测试不是正式模型调用。

跨版本联调用例覆盖作业成功、非零退出和取消；外部子代理运行时连续查询、取消回执；两种工具入口的注册与调用。完整 Web 宿主另核对 `web` 与 `desktop` 的台账目录。以上是隔离环境的验证结果，不要求升级客户端或修改已有会话。
