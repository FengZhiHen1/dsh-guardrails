# 分级自保护可行性验证记录（Issue #9 阶段 A，2026-12-04）

> **历史快照，非当前事实。** 本文件记录阶段 A 的只读可行性探测，行为结论只反映当时实现。**后续实现状态（追记）**：阶段 B 最小自保护已落地——`src/adapter/selfprotect.ts` 与 `dsh-gate.ts` 在 `tools/pre-execute` 拦截 `plugin_manager` 对本插件的削弱/卸载（非可配置、无人通道 fail-closed），权威说明见[分级自保护设计](../technical-details/分级自保护设计.md)§11。下表 E7「反自称授权」的判定基础现已有实现级用例：`test/selfprotect.test.mjs` 覆盖身份辅助函数识别自身并拒绝仿冒名、以及授权只经审批渠道（无人通道零派发 fail-closed）等，不再停留在「无实现可测」。本文 E3/E4/E5/E6/E8 的真实宿主 / GUI 缺口仍然成立。正文按原文保留，不改写历史。

## 目标

在不实现自保护、不改判定 / 门禁 / 配置语义的前提下，用**只读、进程内、无实例启停**的探测，逐项记录 Issue #9 §4 的隔离验证实验（E1–E8）中**实际可执行**的部分，并把不可执行的部分如实标为缺口。配套设计与边界见 [`docs/technical-details/分级自保护设计.md`](../technical-details/分级自保护设计.md)。

## 环境

- 操作系统：Windows（x64）。
- Node.js：满足仓库 `engines.node >= 24.9.0`（本机运行 `node` 直跑探针）。
- 目标宿主：DSH `0.2.2-rc.2`（本机启动器管理的安装）。
- 真实运行时挂载：`test/fixtures/target-runtime/runtime-harness.mjs`，`DSH_RUNTIME_PATH` 指向目标 DSH 的 `.../@deepseek-ai/dsh/package.json`。**不启动任何实例、不写任何 profile**；全部 fixture 位于 `mkdtemp` 临时目录，工具体为计数 no-op（探针额外用一个无害合成工具演示 shell 黑盒）。
- 只读宿主契约：Host Inspect（`Service` / `Event` / `Tool` provider）。

## 方法

- **进程内探针**：`tools/selfprotect-feasibility/probe.mjs`（确定性、无实例启停、只读；不属于测试套件）。断言失败会抛错并以非 0 退出。
- **宿主契约**：Host Inspect 只读查询，确认服务 / 事件 / 工具的实时签名。
- **源码锚点**：读运行时包内相对源路径，确认实现分支（以符号为准，行号可能漂移）。
- 不触碰生产 profile；所有写入目标都是探针自建的 `mkdtemp` fixture。

## 命令与结果

### 探针（E1 / E2 / E6 / E8 核心机制）

`<DSH_RUNTIME_PATH>` = 目标 DSH 的 `.../@deepseek-ai/dsh/package.json`。

| 命令 | 退出码 | 结果 |
|---|---|---|
| `$env:DSH_RUNTIME_PATH='<DSH_RUNTIME_PATH>'; node tools/selfprotect-feasibility/probe.mjs` | 0 | 输出 4 组 PASS，末行 `ALL PASS (4 groups).` |

观察到的输出（会话 id 以 `<session-id>` 代记）：

```text
PASS E1: name=read callId=string arguments=object agent.sessionId=<session-id> parent=undefined rootCallId=string
PASS E2: write-intent actor=exec; throwing listener blocks (isError=true, file absent); direct node-fs write emits 0 intents (shell black box)
PASS E6: real ApprovalService (policy=never) returned outcome="rejected"; no user identity in the return value
PASS E8: approveEscalation: mode==effectiveMode returns without calling the approver (0 calls); strictly wider mode asks once; rejected throws SANDBOX_ESCALATION_REJECTED

ALL PASS (4 groups).
```

### 宿主契约（Host Inspect，只读查询，均成功返回）

| 探测 | 结果（证据摘要） |
|---|---|
| `Service.listService`（目录 + `agents` / `approval` / `configEditor` / `credentials` / `pluginManager` / `sandboxPolicy` / `settings` / `tools`） | 确认 `agents.currentInitiator()`；`approval.request/setPolicy/overrideOf`；`configEditor.entries/configuration/edit`；`credentials.listRecords/readRecord/describeRecord`；`pluginManager.setPluginEnabled/setBundleEnabled/installBundle/removeBundle/updateBundle/setVersionExemption`；`sandboxPolicy.resolve/overrideOf/defaultMode`；`settings.describe/prepareDocument/update/replace/mutate`；`tools.register/execute/guard/checkGuards` |
| `Event.listEvents`（目录 + `tools/pre-execute` / `fs/write-intent` 等） | 确认 `tools/pre-execute(this, exec: ToolExecution, next)`；`fs/write-intent/edit-intent/delete-intent(target, actor, next)`（`actor: object | undefined`）；`plugin-manager/changed|operation|install-state|update-state|install-log`；`settings/document-updated(ns, revision)`；`approval/request`；`user-questions/request` |
| `Tool.listTools` | 确认实时 `plugin_manager` 工具存在，`action` 枚举=`list_plugins/list_bundles/set_plugin/set_bundle/install_bundle/remove_bundle/list_version_exemptions/set_version_exemption` |

### 源码锚点（读运行时包源）

| 包 + 相对路径 | 证据 |
|---|---|
| `@deepseek-ai/dsh-sandbox` `src/escalation.ts` | `approveEscalation`：`if (mode === effectiveMode) return effectiveMode`（短路、不询问）；其后才做严格更宽校验与 `approval.approver.request(...)`；`rejected` 抛 `SANDBOX_ESCALATION_REJECTED` |
| `@deepseek-ai/dsh-plugin-manager` `src/tools.ts` | `plugin_manager` 的 `execute` 先 `const policy = ctx.sandboxPolicy.resolve(...)`，再 `await approveEscalation({ requestedMode: 'danger-full-access', effectiveMode: policy.mode, ... }, { approver: ctx.get('approval'), agent: exec.agent, callId: exec.callId, toolName: 'plugin_manager', signal: exec.signal })`，之后才 `ctx.signal.throwIfAborted()` 与 `manager.*` 动作 |
| `@deepseek-ai/dsh-plugin-manager` `src/types.ts` | `PluginOperation` 字段仅 `id/time/reason/target/stage/enabled?/version?` + `phase`，**无 agent / principal / session** |
| `@deepseek-ai/dsh-settings` `src/index.ts` | `get documentPath() { return this.ownerContext.configEditor.documentPath }`；`emit('settings/document-updated', ns, revision)`；`update/replace/mutate` 均无审批参数 |
| `@deepseek-ai/dsh-tool-fs` `src/write.ts` | `const intent = await ctx.waterfall('fs/write-intent', target, exec, () => undefined)`——`actor` 即该次写入的 `ToolExecution`（`edit.ts`、`patch/*` 同理） |
| `@deepseek-ai/dsh-agent` `src/index.ts` | `currentInitiator(): Agent | undefined`（返回 `initiators.getStore()`） |
| `@deepseek-ai/dsh-tools` `src/contracts.ts` | `ToolExecutionInput { callId, rootCallId?, name, schema?, arguments, agent?, toolSet?, parent?, signal }`；`ToolExecution extends` 加 `rootCallId`/`token` |

## E1–E8 逐项判决

| 实验 | 判决 | 证据 / 说明 |
|---|---|---|
| **E1 工具来源归因** | **事实（已实测，根调用）** | 探针 E1：`tools/pre-execute` 收到 `exec`，`name='read'`、`callId` 为字符串、`arguments` 为对象、`agent.session.id` 等于传入会话 id、根调用 `parent=undefined`、`rootCallId` 为字符串。**部分缺口**：子代理 / PTC 嵌套来源仅据 `parent`/`rootCallId` 结构判断，未做端到端子代理实测；agentless 调用未测。 |
| **E2 fs-intent 拦截面** | **事实（已实测）** | 探针 E2：`write` 工具触发 1 次 `fs/write-intent`，`actor.name='write'` 且 `actor.agent` 存在；抛错监听器使写入 `isError=true` 且目标文件未落盘；一个**不经 ctx.fs 的直接 node fs 写入**触发 0 次 intent。**缺口**：真实 `pwsh` / shell 进程内写入未单测（以直接写入代表其黑盒性质）。 |
| **E3 生命周期可观察** | **事实（契约）+ 缺口（真实生效）** | Inspect + 源码确认 `pluginManager` 方法与 `plugin-manager/*` 事件存在、`PluginOperation` 无发起者、`plugin_manager` 工具实时存在且动作枚举完整。**缺口**：真实 bundle 安装 / 卸载后的加载 / 生效与 `restart-required` 需实例生命周期，in-process 未做。 |
| **E4 设置 / 配置写入** | **事实（契约）+ 缺口（真实写入）** | Inspect 确认 `settings.update/replace/mutate` 签名无审批参数；源码确认 `documentPath = configEditor.documentPath`、`settings/document-updated(ns, rev)` 事件。**缺口**：挂载 configEditor + loader 对临时 patch 的真实写入组合未做（不启停实例范围内的组成本轮未构建）。 |
| **E5 身份解析** | **事实（契约）+ 部分缺口** | Inspect 确认 `credentials`（结构化 `CredentialKey` / `listRecords` / `readRecord`）、`configEditor`；源码确认 `dshHomePath` 由 app-boot 提供、`configEditor.documentPath` 为属性。**缺口**：进程内组合读取 `documentPath` / `dshHomePath` 未做。 |
| **E6 审批与用户身份** | **事实（已实测）+ 缺口（真实 GUI）** | 探针 E6：真实 `ApprovalService`（policy=`never`）`request()` 返回闭合枚举**字符串** `"rejected"`，返回值不含用户标识；类型 `ApprovalOutcome='allowed-once'|'rejected'|'cancelled'|'unavailable'`，`ApprovalRequest` 仅 `agent/toolName/callId/reason/signal`。**缺口**：真实 GUI owner peer 的人工交互动画 / 身份未验证（需真实 Web client）。 |
| **E7 反「自称授权」** | **设计约束（未实现，不可执行）** | 本阶段无自保护实现可测。结论为设计承诺：授权只认渠道（`allowed-once` / owner peer），不认命令文本 / argv / 环境变量 / 文件内容里的「我是用户 / 已授权」自称。待实现阶段用负例验证。 |
| **E8 danger-full-access 弹窗差异** | **事实（核心机制已实测）+ 推论 + 缺口（真实弹窗）** | 探针 E8：`approveEscalation` 在 `requestedMode === effectiveMode`（`danger-full-access` vs `danger-full-access`）**直接返回，approver 调用 0 次**；严格更宽（`workspace-write` → `danger-full-access`）**询问 1 次**；拒绝抛 `SANDBOX_ESCALATION_REJECTED`。源码确认 `plugin_manager` 以 `requestedMode:'danger-full-access'`、`effectiveMode: policy.mode` 调用。**推论**：本会话声明的文件策略为 `danger-full-access`，故 `policy.mode === 'danger-full-access'`，`plugin_manager` 禁用 / 卸载本插件**可能不弹审批**。**缺口**：真实 GUI 是否弹窗、真实 profile 的 `sandboxPolicy.resolve` 结果未在实例上确认。 |

## E8 专项结论（`danger-full-access` 是否弹审批）

- **【事实】** `approveEscalation` 对 `mode === effectiveMode` 直接返回（`src/escalation.ts`）；`plugin_manager` 传 `requestedMode='danger-full-access'`、`effectiveMode=policy.mode`（`src/tools.ts`）。进程内实测：`danger-full-access → danger-full-access` 的调用 **approver 0 次调用**、返回 `danger-full-access`。
- **【推论】** 当会话有效模式为 `danger-full-access`（本 profile 声明如此），`plugin_manager` 禁用 / 卸载本插件**不会经过审批**；只有从更窄模式（如 `workspace-write`）升到 `danger-full-access` 时才询问 1 次。
- **【未验证】** 真实 GUI 弹窗外观与真实实例 `sandboxPolicy.resolve` 的实际 mode；需在隔离实例上确认（见缺口 5）。

## 缺口与未验证（明确列出）

1. **真实 bundle 安装 / 卸载后的加载 / 生效**：`app-boot` 重载、`not-running` 判据、`restart-required` 分支需实例生命周期；in-process 仅观察契约。
2. **真实人工审批 UI 与 GUI Remote 路径**：浏览器 owner peer 的 `settingsController` / `pluginManager @Remote` 真实调用需活 Web client。
3. **各 fs 域 / 远端 provider 的写入**：`fs` 不透明域、远端 / 虚拟 FS 是否走同一 intent 面，需按 provider 实测。
4. **跨实例 / 跨进程身份**：实例间不共享进程，无法在进程内证明「另一个实例」的身份。
5. **真实 profile 的 `sandboxPolicy.mode` 与真实弹窗**：本会话声明文件策略 `danger-full-access`，据此推论 `plugin_manager` 短路不弹审批；实际 `sandboxPolicy.resolve` 与 GUI 弹窗须在实例上确认。
6. **并发 / 竞态与对抗性绕过**：无法在常规实验证明「不存在可利用缺口」；潜在安全漏洞细节按 Issue 要求经私下渠道报告，不在本记录暴露。

## 结论

- **进程内可验证的核心机制成立**（E1 / E2 / E6 / E8）：工具来源字段可观察；文件写入经 `fs/*-intent` 且 `actor=exec`、可抛错阻断，shell / 直接写入为黑盒缺口；审批结果是闭合枚举字符串、无用户身份；`approveEscalation` 在 `mode === effectiveMode` 时不询问、严格更宽才询问。
- **依赖实例或真实客户端的部分未验证**（E3 真实生效、E4 真实写入、E5 进程内组合、E6 真实 GUI、E8 真实弹窗、跨实例、对抗性），如实列为缺口，未编造。
- **`danger-full-access` 关键结论**：宿主 `approveEscalation` 短路 ⇒ 本 profile（`danger-full-access`）下 `plugin_manager` 禁用 / 卸载本插件可能不弹审批；这是宿主既有边界，本插件本阶段无法修复，需在设计与后续实现中作为已知边界处理。

## 声明

本记录只包含只读探测与静态证据；**未实现自保护、未改判定 / 门禁 / 配置语义、未启停任何实例、未改生产行为**。探针 `tools/selfprotect-feasibility/probe.mjs` 不属于 `pnpm test` 套件，不改变既有测试计数。
