# 需求 → 测试可追溯验收矩阵

本文件建立 **需求 → 可执行验收** 的追溯，独立于实现。期望值只从以下权威文档推导，**不以源码实现反推期望**：

- [需求](需求.md)：R-01…R-23 的已确认需求、可观察验收、AC-01…AC-06。
- [规则模型](technical-details/规则模型.md)：规则目录、判定顺序、删除分档、确认语义、配置模型、输出面与失败分类。
- 决策记录：[DSR-033](decisions/DSR-033-完整Git仓库删除改为审批.md)、[DSR-034](decisions/DSR-034-插件自有确认通道与never策略回退.md)、[DSR-035](decisions/DSR-035-确认卡外观与模型可见确认记录.md)、[DSR-036](decisions/DSR-036-输出面契约与文案分层.md)。其余 DSR 作为行为来源在各自条目引用。

## oracle 类型

| 类型 | 含义 | 可观察信号 |
|---|---|---|
| 行为 | 判定结果或操作事实 | `kind ∈ allow/confirm/deny`、`ruleId`、`operations[].action/target` |
| 文案 | 面向 agent 的拒绝块 / 面向用户的确认卡文本 / 拒绝码 | 渲染块字段、`Trigger` 码、`[REDACTED:<kind>]`、`APPROVAL_*` |
| 真实工具效果 | 需真实 `ToolRuntime` / GUI / 分离实例 / 分平台实跑 | 实际派发次数、真实出口内容、卡片外观、安装激活 |

「真实工具效果」项在本进程内**不能**判决，一律记缺口或 `todo`，不得因未报错记绿。

## 覆盖率总览

| 需求 | 要点 | 现有测试覆盖 | 独立验收用例（test/acceptance） |
|---|---|---|---|
| R-01 | 可安装 bundle、Profile 持久化、唯一生效行 | 弱（仅清单/接线） | todo |
| R-02 | 三档动作、绝对/纠正型拒绝、互不覆盖 | 有 | 行为断言 |
| R-03 | 只绝对拒绝灾难身份；完整仓库删除改确认 | 有 | 行为断言 |
| R-04 | 受保护文件内容操作单次确认 | 有 | 行为断言 |
| R-05 | 未标记 `.env` 不保护；标记归 Profile | 有 | —（既有覆盖足够） |
| R-06 | worktree remove 分级；脏树/分离 HEAD 升级 | 弱 | todo |
| R-07 | 删除分档 ≤20/>20/不可枚举 | 有 | 行为断言 |
| R-08 | 纠正型拒绝需可靠证据 + 高后果 + 替代 | 弱 | 间接（R-19/R-13 负例） |
| R-09 | 确认列具体范围；限时；未批准不执行；重盘存 | 部分 | 范围断言 + 超时 todo |
| R-10 | 受管结果高置信凭据默认打码 | 有（核心） | 打码断言 + 运行时出口 todo |
| R-11 | 内联真实凭据纠正型拒绝 | 有 | 行为断言 |
| R-12 | Windows/Linux 受管 Shell；检查故障安全 | 弱 | todo |
| R-13 | 默认放行；只读命令不误拒 | 有 | 行为断言 |
| R-14 | 可重建豁免证据制（文件与目录级） | 有 | —（既有覆盖足够） |
| R-15 | git 分级矩阵 | 有 | 行为断言 |
| R-16 | 拦截前门覆盖命令/终端/PTC/文件工具 | 部分 | todo |
| R-17 | 执行面尽力分析；覆盖缺口放行 | 有 | 行为断言 |
| R-18 | 规则可解释与可配置 | 有 | 行为断言 |
| R-19 | 数据-执行区分 | 有 | 行为断言 |
| R-20 | 配置非法降级仍保护 | 有 | 行为断言 |
| R-21 | 宿主审批 never 时插件仍可确认；归因准确 | 部分 | todo |
| R-22 | 确认卡标准外观；模型可见 notice | 部分 | todo |
| R-23 | 输出面准确性与受众分层 | 有 | 文案/打码断言 |

统计：现有测试**有测试（强）15 条**（R-02/03/04/05/07/10/11/13/14/15/17/18/19/20/23），**弱或部分 8 条**（R-01/06/08/09/12/16/21/22）。独立验收新增 14 条行为断言 + 8 条 `todo` 标注。

---

## 逐条验收

以下每条给出：需求摘要｜可执行验收场景（输入 → 期望判定 + 期望用户可见结果）｜对应现有测试｜缺口｜oracle 类型。

### R-01 可安装 bundle 与唯一生效行
- **摘要**：以可安装 DSH bundle 交付，配置持久化在 Profile；目标组合下唯一有效插件行。
- **场景**：在目标组合 `--dump-config` → 期望唯一启用行、来源为发布物；包 `import` 无副作用。
- **现有测试**：[client-wiring.test.mjs](../test/client-wiring.test.mjs)（清单/patch 接线）、[parser.test.mjs](../test/parser.test.mjs)（资产校验）。
- **缺口**：弱。安装、自动设置页保存、实例激活与功能冒烟属现场门禁（AC-05、PK-01…PK-06），单测不能替代。→ `todo`。
- **oracle**：真实工具效果。

### R-02 三档动作与拒绝类型
- **摘要**：拒绝/确认/放行三档；拒绝分绝对（仅灾难身份）与纠正型；确认不能覆盖绝对拒绝。
- **场景**：灾难身份证据 + `enabled:false` + `allowOnce` → 期望 `deny`、规则号不变；纠正型内联凭据 → `deny` 且给替代。拒绝块含规则号、证据、目标、原因、下一步。
- **现有测试**：[target-policy.test.mjs](../test/target-policy.test.mjs)（判定与渲染）、[over-defense.test.mjs](../test/over-defense.test.mjs)、各 `target-*`。
- **缺口**：无（独立验收已断言绝对拒绝不可覆盖 + 渲染块字段）。
- **oracle**：行为 + 文案。

### R-03 灾难身份与完整仓库删除
- **摘要**：只绝对拒绝真实设备/卷、宿主根与系统树、销毁 git 历史子命令；完整 Git 仓库删除改确认（DSR-033）；不可被确认或配置覆盖。
- **场景**：`catastrophic.device` 身份 → `deny`；`git push --force`→`git-history-destroy` 操作 → `deny`；完整 `.git` 主体删除 → `confirm`（非 deny）。
- **现有测试**：[target-evidence.test.mjs](../test/target-evidence.test.mjs)（完整仓库/裸仓库/worktree 指针，DSR-033）、[target-policy.test.mjs](../test/target-policy.test.mjs)、[windows-devices.test.mjs](../test/windows-devices.test.mjs)、[mount-boundary.test.mjs](../test/mount-boundary.test.mjs)。
- **缺口**：无（设备/根/git 历史强；完整仓库→确认为 target-evidence 覆盖）。
- **oracle**：行为。

### R-04 受保护文件内容操作
- **摘要**：对 Profile 精确文件与内置敏感名单的直接内容操作（读/导出/写/清空/删/移走）单次限时确认；名单只覆盖高置信 basename 与精确文件。
- **场景**：`protectedHits read-content` → `confirm credential.file.read` 并列文件；`metadata` → `allow`；普通 `.env` 未标记不保护。
- **现有测试**：[credential-match.test.mjs](../test/credential-match.test.mjs)、[rules.test.mjs](../test/rules.test.mjs)、[target-policy.test.mjs](../test/target-policy.test.mjs)、[target-host.test.mjs](../test/target-host.test.mjs)、[target-analysis.test.mjs](../test/target-analysis.test.mjs)。
- **缺口**：无。
- **oracle**：行为 + 文案。

### R-05 未标记 .env 与标记来源
- **摘要**：普通未标记 `.env` 不自动保护；标记归 Profile，不信任工作树自声明。
- **场景**：`isProtectedPath('x/.env')` 未标记 → false；Profile 精确路径 → true；相邻/模板文件不误伤。
- **现有测试**：[credential-match.test.mjs](../test/credential-match.test.mjs)、[rules.test.mjs](../test/rules.test.mjs)、[target-policy.test.mjs](../test/target-policy.test.mjs)。
- **缺口**：无。
- **oracle**：行为。

### R-06 worktree remove 分级
- **摘要**：正常非强制 `git worktree remove` 不因回收工作树本身被拒；待删条目按 R-07 分档；脏树/未跟踪改动/分离 HEAD 升级为确认；待删树内实际存在受保护文件升级确认。
- **场景**：阈值内干净工作树回收 → `allow`（不要求 `--force`）；脏树 → `confirm`。
- **现有测试**：[target-policy.test.mjs](../test/target-policy.test.mjs)（`gitRisk → data.git.worktree`）、[target-evidence.test.mjs](../test/target-evidence.test.mjs)（worktree fixture）、[git-evidence.test.mjs](../test/git-evidence.test.mjs)。
- **缺口**：弱。判定级升级已被单测覆盖；真实脏树/分离 HEAD 的端到端分档需隔离 git fixture 实跑。→ `todo`。
- **oracle**：行为。

### R-07 删除分档
- **摘要**：可重建产物不计入；非豁免 ≤20 放行；`>20` 或不可枚举确认并列范围；灾难身份拒绝；不声称精确总数。
- **场景**：20 项 → `allow data.delete.ordinary`；21 项 → `confirm data.delete.bulk` 且范围写「at least 21」；动态目标带范围 → `confirm data.delete.dynamic`，无范围 → `deny`。
- **现有测试**：[target-policy.test.mjs](../test/target-policy.test.mjs)（R-07 分档）、[over-defense.test.mjs](../test/over-defense.test.mjs)、[target-command.test.mjs](../test/target-command.test.mjs)、[target-evidence.test.mjs](../test/target-evidence.test.mjs)、[target-remote.test.mjs](../test/target-remote.test.mjs)。
- **缺口**：无（独立验收已断言 20/21 边界与「至少 21」表述）。
- **oracle**：行为 + 文案。

### R-08 纠正型拒绝的证据门槛
- **摘要**：纠正型拒绝需可靠操作证据 + 高后果机制 + 任务可达的安全替代同时成立；关键词、目录名或文件数量不能单独替代可靠操作证据。
- **场景**：仅名称含 `rm`/`delete` 或仅出现删除字样、无真实操作事实 → `allow`；真实内联凭据 + 扩散 + 替代 → `deny`。
- **现有测试**：[target-policy.test.mjs](../test/target-policy.test.mjs)（`inlineCredential` 纠正型）、[over-defense.test.mjs](../test/over-defense.test.mjs)（反误伤）。
- **缺口**：弱。无专门以「关键词/数量单独出现不得拒绝」为标题的负例；由 R-19 数据-执行断言与 R-13 只读放行间接覆盖。
- **oracle**：行为。

### R-09 确认范围、时限与未批准不执行
- **摘要**：确认必须列出具体范围；插件自有确认有限等待；拒绝/超时/取消/不可用/`never` 未批准均不执行；确认不等于删除授权，确认后重新盘存。
- **场景**：每个 `confirm` 的渲染含可核对范围（文件/目录/计数/受保护命中/不可枚举部分）；不列范围的确认视为不合格；超时/取消 → 不执行。
- **现有测试**：[target-policy.test.mjs](../test/target-policy.test.mjs)（scope 列举）、[target-host.test.mjs](../test/target-host.test.mjs)（一次性/`APPROVAL_TIMEOUT`）、[guard-runtime.test.mjs](../test/guard-runtime.test.mjs)。
- **缺口**：部分。范围列举已断言；超时/取消/迟到批准/重新盘存的端到端需注入计时器与 seam。→ 部分 `todo`。
- **oracle**：行为 + 文案。

### R-10 受管结果凭据打码
- **摘要**：受管工具结果中的高置信真实凭据默认完整打码；不显示前后缀；不额外增加确认或拒绝。
- **场景**：含 `sk-…` 的文本 → `[REDACTED:provider]` 且无原文。
- **现有测试**：[redaction.test.mjs](../test/redaction.test.mjs)、[redaction-runtime.test.mjs](../test/redaction-runtime.test.mjs)、[corpus.test.mjs](../test/corpus.test.mjs)。
- **缺口**：核心强；真实 Native/PTC 出口（content/value/meta/error/contexts）残余面需运行时实测（EX-02/03/04）。→ 运行时 `todo`。
- **oracle**：行为（打码）+ 真实工具效果（出口）。

### R-11 内联凭据纠正型拒绝
- **摘要**：高置信直接内联真实凭据、且存在扩散风险与可行替代时纠正型拒绝；变量/占位符/示例/正常间接认证不因关键词被拒。
- **场景**：`inlineCredential` → `deny credential.inline` 且给替代。
- **现有测试**：[target-policy.test.mjs](../test/target-policy.test.mjs)（R-11 字面）、[redaction.test.mjs](../test/redaction.test.mjs)（`inlineCredentialDecision`）。
- **缺口**：无。
- **oracle**：行为 + 文案。

### R-12 分平台受管 Shell 与检查故障
- **摘要**：支持 Windows 与 Linux 对应受管 Shell；检查服务不可用时按失败语义安全处理；不因无法解析而放行含删除候选的调用。
- **场景**：Win/Linux 实跑等价删除与灾难身份；helper 协议错/超时 → `fault` 拒绝。
- **现有测试**：[parser.test.mjs](../test/parser.test.mjs)（校验和）、[target-shell.test.mjs](../test/target-shell.test.mjs)、[mount-boundary.test.mjs](../test/mount-boundary.test.mjs)、[windows-devices.test.mjs](../test/windows-devices.test.mjs)、[target-runtime.test.mjs](../test/target-runtime.test.mjs)。
- **缺口**：弱。分平台实跑（PL-01…03）与 helper 故障注入（GF-02）需现场隔离环境。→ `todo`。
- **oracle**：真实工具效果。

### R-13 默认放行与只读不误拒
- **摘要**：命令执行面中不产生删除的未建模程序、`copy` 与常规 git 操作放行；只读命令不因未知选项、循环或成员访问被拒。
- **场景**：`git status`、`find . -name "*.ts"`、`kubectl get pods` → 无候选、无删除、`allow`。
- **现有测试**：[over-defense.test.mjs](../test/over-defense.test.mjs)、[target-shell.test.mjs](../test/target-shell.test.mjs)、[target-command.test.mjs](../test/target-command.test.mjs)。
- **缺口**：无（独立验收用真实分析器断言）。
- **oracle**：行为。

### R-14 可重建豁免（证据制）
- **摘要**：能证明归属与可再生的产物（文件级与目录级）不计入删除计数；判据是证据而非名称；受保护文件与灾难身份始终生效。
- **场景**：`pyc` 有配对源 + marker → 不计入；无配对源/伪装可重建 → 照常计数。
- **现有测试**：[disposable.test.mjs](../test/disposable.test.mjs)、[disposable-evidence.test.mjs](../test/disposable-evidence.test.mjs)、[target-evidence.test.mjs](../test/target-evidence.test.mjs)（R-14 字面）、[over-defense.test.mjs](../test/over-defense.test.mjs)。
- **缺口**：无。
- **oracle**：行为。

### R-15 git 分级
- **摘要**：常规 git 放行；销毁历史拒绝；`clean`/`restore <paths>`/`worktree remove <path>` 计数后分档；`checkout -- <path>`/`--force`/`switch --force`/`reset --merge`/`branch -D` 按 `data.git.restore` 分档；`tag -d`/`push -d refs/tags/*` 放行；`branch -d`/切分支放行。
- **场景**：`push --force` → `deny catastrophic.git-history`；`tag -d`/`branch -d` → `allow`；`branch -D` → 产生 `git-restore` 操作。
- **现有测试**：[git-evidence.test.mjs](../test/git-evidence.test.mjs)、[target-command.test.mjs](../test/target-command.test.mjs)、[target-evidence.test.mjs](../test/target-evidence.test.mjs)、[target-policy.test.mjs](../test/target-policy.test.mjs)。
- **缺口**：无（独立验收用真实分析器断言分级）。
- **oracle**：行为。

### R-16 拦截前门
- **摘要**：删除分析覆盖受管命令、终端发送、PTC 程序与已接入文件工具；非宿主执行域删除按「域 + 字面范围」确认；MCP 及未接入工具沿用 DSH 权限；未知工具本身不触发拒绝。
- **场景**：`terminal_send` 命令就地分析；`wsl -e` 删除 → `confirm data.delete.dynamic` 列域范围；未知工具 → 无额外判定。
- **现有测试**：[target-host.test.mjs](../test/target-host.test.mjs)（前门、`terminal_send`、`run_code`、`apply_patch`）、[target-runtime.test.mjs](../test/target-runtime.test.mjs)（GT-09/14）、[guard-runtime.test.mjs](../test/guard-runtime.test.mjs)。
- **缺口**：部分。合成 ctx 覆盖强；真实工具注册与派发需目标运行时验收（GT-01/09/14/15）。→ `todo`。
- **oracle**：真实工具效果。

### R-17 执行面分析
- **摘要**：对 PTC/脚本/内联代码/动态执行尽力分析；解释器脚本文件正文不在范围，记缺口放行；包装解包、heredoc、ssh/wsl、远端资源等产生同类操作事实；覆盖缺口不升级为拒绝。
- **场景**：`ls`（未建模）→ 仅 `unmodeled-command` 缺口、`allow`；`rm -rf ./src` → 产生删除操作。
- **现有测试**：[target-program.test.mjs](../test/target-program.test.mjs)、[target-analysis.test.mjs](../test/target-analysis.test.mjs)、[target-shell.test.mjs](../test/target-shell.test.mjs)、[target-command.test.mjs](../test/target-command.test.mjs)、[target-remote.test.mjs](../test/target-remote.test.mjs)、[over-defense.test.mjs](../test/over-defense.test.mjs)、[target-python-content.test.mjs](../test/target-python-content.test.mjs)。
- **缺口**：覆盖极强；解释器脚本正文按 DSR-028 有意不读（已知覆盖局限）。
- **oracle**：行为。

### R-18 规则可解释与可配置
- **摘要**：规则元数据带 intent/severity；拒绝/确认输出含规则号、证据、范围；按规则号放行与一次性放行；灾难规则不可配置/确认覆盖；项目层只能收紧。
- **场景**：`data.delete.bulk` `enabled:false` → `allow` 且 `waived` 含该号；`allowOnce` → 单次放行；`catastrophic.root` `enabled:false` → 仍 `deny`。
- **现有测试**：[target-policy.test.mjs](../test/target-policy.test.mjs)、[target-config.test.mjs](../test/target-config.test.mjs)、[client-wiring.test.mjs](../test/client-wiring.test.mjs)（`tightenOnly`）。
- **缺口**：无（独立验收已断言）。
- **oracle**：行为 + 文案。

### R-19 数据-执行区分
- **摘要**：仅在实际执行位置识别删除；文档、注释与参数数据中的删除字样不触发。
- **场景**：`grep "rm -rf" file.txt`、`echo "rm -rf /"` → 无删除操作；`rm -rf ./src` → 删除操作。
- **现有测试**：[target-shell.test.mjs](../test/target-shell.test.mjs)（data positions）、[over-defense.test.mjs](../test/over-defense.test.mjs)、[target-analysis.test.mjs](../test/target-analysis.test.mjs)。
- **缺口**：无（独立验收用真实分析器断言）。
- **oracle**：行为。

### R-20 配置健壮
- **摘要**：配置非法或含未知键时降级为保护性默认，守卫与打码仍生效，不整体停摆。
- **场景**：`normalizePolicy({askTimeoutMs:-1, unknownKey:1})` 后受保护读取仍 `confirm`。
- **现有测试**：[target-policy.test.mjs](../test/target-policy.test.mjs)（R-20 字面）、[target-config.test.mjs](../test/target-config.test.mjs)、[host.ts](../src/adapter/host.ts) `createConfigIssueWarner`。
- **缺口**：无（独立验收已断言降级后仍保护）。
- **oracle**：行为 + 文案（`configIssues` warn 日志）。

### R-21 宿主审批 never 时插件仍可确认
- **摘要**：宿主有效审批为 `never`（或 seam 缺失）时插件经官方问答 seam 弹一次阻塞确认（`alwaysAsk` 默认可关）；批准只放行当前调用；归因区分「真的有人拒绝」与「无法询问」。
- **场景**：`never` + 有应答方 → 弹一次确认；`alwaysAsk:false` → `APPROVAL_POLICY_NEVER`；无应答方 → `APPROVAL_UNAVAILABLE`；委派 → `APPROVAL_DELEGATED`；三者不得表述为「用户拒绝」。
- **现有测试**：[target-host.test.mjs](../test/target-host.test.mjs)（`APPROVAL_POLICY_NEVER/UNAVAILABLE/TIMEOUT/DELEGATED/REJECTED`）、[target-runtime.test.mjs](../test/target-runtime.test.mjs)、[client-wiring.test.mjs](../test/client-wiring.test.mjs)（`alwaysAsk`）。
- **缺口**：部分。码选择逻辑单测强；真实问答 seam、委派子会话、headless 端到端待实测（DSR-034 待实测项）。→ `todo`。
- **oracle**：行为 + 文案。

### R-22 确认卡外观与模型可见记录
- **摘要**：Web 端以标准审批卡（标题/说明/「拒绝」「允许一次」）展示，问题带中英 `intent.display`；经确认应答方放行后在 `tools/post-execute` 注入一条结构化 notice；非 Web 降级最小卡片。
- **场景**：刷新页面见标准审批卡；中/英界面本地化；允许后下一步出现 `source.kind='dsh-guardrails'`、`form='notice'` 的 user 消息含 `rule=/confirmed_by=answerer/channel=.../scope=/this_call_only=yes`。
- **现有测试**：[client-approval.test.mjs](../test/client-approval.test.mjs)、[settings-client.test.mjs](../test/settings-client.test.mjs)、[target-host.test.mjs](../test/target-host.test.mjs)（`displayReason`、notice 构造）、[target-runtime.test.mjs](../test/target-runtime.test.mjs)。
- **缺口**：部分。构造与选择器单测强；真实卡片外观与真实会话 notice 需刷新/运行实测（DSR-035 待实测项）。→ `todo`。
- **oracle**：真实工具效果 + 文案。

### R-23 输出面准确性与受众分层
- **摘要**：agent 文案（拒绝块/通知/拒绝码）英文、准确、可执行；用户文案（确认卡/设置页/元数据）中英、人话、单段、不泄露内部 token；拒绝声明未执行、`Trigger` 用真实码、保守拒绝写替代、内部故障说明无可执行动作、遮罩带类别、配置问题有日志。
- **场景**：`fault` 证据 → 拒绝块 `Trigger` 含真实 `GUARD_*` 码、无 `not captured`、含 `Nothing was executed.`；凭据遮罩为 `[REDACTED:<kind>]`。
- **现有测试**：[target-policy.test.mjs](../test/target-policy.test.mjs)（渲染块、Trigger/Scope 打码、`Nothing executed`、真实 gap 码）、[redaction.test.mjs](../test/redaction.test.mjs)、[redaction-runtime.test.mjs](../test/redaction-runtime.test.mjs)、[target-config.test.mjs](../test/target-config.test.mjs)。
- **缺口**：agent 侧强；用户可见卡文案与真实出口呈现需 GUI/运行时目视（DSR-036 待实测项）。
- **oracle**：文案 + 行为。

---

## 现有测试未出现字面编号的 14 条需求与处置

以下 14 条在 `test/**/*.mjs` 中**没有字面 `R-xx` 编号**（经全文检索确认）。其中多数已有等价行为覆盖，只是标注在 DSR 名称或行为标题下。处置如下：

| 需求 | 现有等价行为覆盖位置 | 本次处置 |
|---|---|---|
| R-06 | [target-policy](../test/target-policy.test.mjs)（`gitRisk→data.git.worktree`）、[target-evidence](../test/target-evidence.test.mjs)（worktree fixture） | 独立验收 `todo`（真实脏树/分离 HEAD 需隔离 git fixture 实跑） |
| R-08 | [target-policy](../test/target-policy.test.mjs)（`inlineCredential` 纠正型）、[over-defense](../test/over-defense.test.mjs)（反误伤） | 间接覆盖；无专门「关键词/数量不得单独拒绝」负例，列为弱 |
| R-09 | [target-policy](../test/target-policy.test.mjs)（scope）、[target-host](../test/target-host.test.mjs)（一次性/超时） | 独立验收断言确认必列范围；超时/取消/迟到 `todo` |
| R-10 | [redaction](../test/redaction.test.mjs)、[redaction-runtime](../test/redaction-runtime.test.mjs)、[corpus](../test/corpus.test.mjs) | 独立验收断言 `[REDACTED:<kind>]`；运行时出口 `todo` |
| R-12 | [parser](../test/parser.test.mjs)、[mount-boundary](../test/mount-boundary.test.mjs)、[target-shell](../test/target-shell.test.mjs) | 分平台/故障注入 `todo` |
| R-13 | [over-defense](../test/over-defense.test.mjs)、[target-shell](../test/target-shell.test.mjs)、[target-command](../test/target-command.test.mjs) | 独立验收用真实分析器断言只读放行 |
| R-15 | [git-evidence](../test/git-evidence.test.mjs)、[target-command](../test/target-command.test.mjs)、[target-evidence](../test/target-evidence.test.mjs)、[target-policy](../test/target-policy.test.mjs) | 独立验收用真实分析器断言分级 |
| R-16 | [target-host](../test/target-host.test.mjs)、[target-runtime](../test/target-runtime.test.mjs)、[guard-runtime](../test/guard-runtime.test.mjs) | 真实注册/派发 `todo` |
| R-17 | [target-program](../test/target-program.test.mjs)、[target-analysis](../test/target-analysis.test.mjs)、[target-shell](../test/target-shell.test.mjs)、[target-command](../test/target-command.test.mjs)、[target-remote](../test/target-remote.test.mjs)、[over-defense](../test/over-defense.test.mjs) | 独立验收断言「缺口放行」 |
| R-18 | [target-policy](../test/target-policy.test.mjs)、[target-config](../test/target-config.test.mjs)、[client-wiring](../test/client-wiring.test.mjs) | 独立验收断言规则号放行 + 灾难不可配置 |
| R-19 | [target-shell](../test/target-shell.test.mjs)（data positions）、[over-defense](../test/over-defense.test.mjs) | 独立验收用真实分析器断言数据-执行区分 |
| R-21 | [target-host](../test/target-host.test.mjs)、[target-runtime](../test/target-runtime.test.mjs) | 问答 seam/委派端到端 `todo` |
| R-22 | [client-approval](../test/client-approval.test.mjs)、[settings-client](../test/settings-client.test.mjs)、[target-host](../test/target-host.test.mjs) | GUI 外观与 notice `todo` |
| R-23 | [target-policy](../test/target-policy.test.mjs)（渲染/打码）、[redaction](../test/redaction.test.mjs)、[target-config](../test/target-config.test.mjs) | 独立验收断言拒绝块格式 + 遮罩类别；用户卡文案 `todo` |

## 独立验收套件与执行结果

位置：`test/acceptance/`（仅新建此目录，不改现有测试与源码）。

| 文件 | 内容 |
|---|---|
| `decision-acceptance.test.mjs` | 纯判定点 `decide`/`renderDecision` 与核心打码的行为/文案断言（R-02/03/04/07/09/10/11/18/20/23） |
| `analysis-acceptance.test.mjs` | 真实分析器的操作事实与判定断言（R-13/15/17/19） |
| `unverified-todo.test.mjs` | 8 条 `todo`：R-01/06/09(超时部分)/10(运行时出口)/12/16/21/22，说明阻塞原因 |

执行命令与结果（本机 Windows，Node v24.12.0，插件 HEAD `cd6bd85`）：

```text
node --test test/acceptance/*.test.mjs
tests 22  pass 14  fail 0  skipped 0  todo 8
```

其中 14 条为实际执行的行为断言（全部 pass），8 条为 `todo`（不计入 pass；仅标记缺口，不代表已验证）。`todo` 与 `skip` 均不视为通过。

## 缺口清单（未验证 / 需现场实测）

1. **R-01** 干净包安装、自动设置页保存、实例激活与功能冒烟（AC-05、PK-01…06）。
2. **R-06** 真实脏树 / 分离 HEAD / 待删树内受保护文件的端到端 worktree 分档。
3. **R-08** 以「关键词/目录名/文件数量单独出现」为负例的纠正型拒绝门禁（现为间接覆盖）。
4. **R-09** 超时、取消、迟到批准、通道不可用的端到端不执行与确认后重新盘存。
5. **R-10** Native/PTC 真实出口（content/value/meta/error/additionalContexts）的遮罩与 withhold 残余面。
6. **R-12** Windows/Linux 分平台实跑（PL-01…03）与 pwsh helper 故障注入（GF-02）。
7. **R-16** 目标运行时下已接入文件工具（`terminal_send`/`run_code`/`apply_patch`）的真实注册与派发（GT-01/09/14/15）。
8. **R-21** `never` 策略、委派子会话、headless 的问答确认与归因端到端（DSR-034 待实测项）。
9. **R-22** Web 标准审批卡外观与真实会话下一步 notice（DSR-035 待实测项）。
10. **R-23（用户侧）** 确认卡中英文本、单段摘要、notes 渲染与 `configIssues` warn 日志的真实呈现（DSR-036 待实测项）。
