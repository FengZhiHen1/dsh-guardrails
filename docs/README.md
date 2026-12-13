# dsh-guardrails 文档入口

## 设计依据与阅读顺序

插件覆盖数据破坏、凭据与敏感信息、不可控执行三方面。产品行为以目标需求及有效决策为准。DSH 工具与接入机制以目标宿主的官方契约为准。语言分析按相应解析器、运行器及 API 的公开语义设计。[需求](需求.md) · [DSR-025](decisions/DSR-025-定位重定位与判定模型重构.md) · [DSR-027](decisions/DSR-027-统一执行分析契约.md)

本文档体系用于指导目标设计和验收。历史验证记录按对应版本和时间归档；验收结论须由目标组合的新验证证据支撑。[测试体系](technical-details/工程结构与测试体系.md) · [统一执行分析验证](verification/2026-11-18-unified-guardrails.md) · [0.3.1 发布候选验证](verification/2026-12-13-v0.3.1-release.md) · [归档验证记录](verification/)

1. [需求](需求.md)定义产品范围、用户可见行为及验收。
2. [技术栈设计](技术栈设计.md)与[项目结构设计](项目结构设计.md)定义项目级技术和结构约束。
3. [技术细节入口](technical-details/README.md)组织机制、安装与验证文档。

## 文档地图

| 文档 | 权威范围 |
|---|---|
| [需求](需求.md) | 产品定位、防护范围、可观察行为与验收标准 |
| [技术栈设计](技术栈设计.md) | 技术选型、目标宿主锚点、兼容范围与交付约束 |
| [项目结构设计](项目结构设计.md) | 目录、模块职责、依赖方向与实施顺序 |
| [技术细节入口](technical-details/README.md) | 机制、安装与验证契约的文档地图 |
| [规则覆盖基线](technical-details/规则覆盖基线.md) | 按领域的既有覆盖、参考新增候选与迁移优先级（表驱动语料入口） |
| [决策记录](decisions/) | 决策原文与理由，取代关系见本页指针 |
| [验证记录](verification/) | 按时间归档的证据 |

> 未完成事项与验收跟踪以 **GitHub Issues** 为唯一权威（<https://github.com/FengZhiHen1/dsh-guardrails/issues>），本仓库不维护第二套任务清单。

## 历史产物保留依据与依赖

| 目录 / 文件 | 保留依据 | 依赖（改动前先查） |
|---|---|---|
| `decisions/`（DSR 原文） | 记录决策理由、安全边界与取舍；历史原文不改，现行约束以技术细节与需求为准 | 各 DSR 的「前向指针」在本页表格；被技术细节引用时以符号为准，不复制结论 |
| `verification/`（按时间归档） | 保留可复现证据与真实运行观察；**非当前验收证据**，当前验收以 `pnpm verify` / `pnpm test` 与最新记录为准 | `tools/selfprotect-feasibility/probe.mjs`、`test/fixtures/target-runtime/`、`spike/*` 的复现入口仍在仓库 |
| `verification/oracle-report.md`、`test-quality-report.md` | 历史快照（文首已标注）：特定提交上的强度/差分结论，保留作方法学与残余缺口证据 | 结论只对当时基线成立，不冒充当前验收；追加新审计须另附基线提交 |
| `spike/`（`delivery-smoke`、`ts-esm-sample`） | 构建/交付流程的可复现样例；不进入 `package.json` `files`，`pnpm pack` 不含 | 被 [2026-12-03 交付验证](verification/2026-12-03-ts-bundle-delivery.md) 引用；删除前先核对该记录的可复现性 |
| `reports/*.json`（质量/解析器基线） | 历史机器可读基线快照，被 [2026-10-17 重构验证](verification/2026-10-17-v2-refactor.md) 引用 | 非当前门禁输入；其生成器（`quality_floor.py`）已不在本仓库，保留作历史证据，勿据其推断当前质量 |

## 历史章节索引

| 历史主题 | 现行设计位置 |
|---|---|
| 模块职责与分层 | [项目结构设计](项目结构设计.md)「目录与职责」「依赖方向」 |
| 架构重构设计「类型化命令 IR 契约」「删除 sink 识别」 | [执行分析](technical-details/执行分析.md)「语法角色与操作识别」「操作事实与分析结果」，Shell 局部语法角色仍归命令文本分析 |
| 架构重构设计「统一失败语义」及各语言失败表 | [规则模型](technical-details/规则模型.md)「失败分类与提示格式」 |
| 命令文本分析「官方 AST 接入」、跨语言删除分析「依赖选型」及部署「平台与运行时要求」 | [技术栈设计](技术栈设计.md) |
| 命令文本分析「执行身份与最终门禁」 | [架构重构设计](technical-details/架构重构设计.md)「并发与生命周期」 |
| 命令文本分析「有界事实提取」及跨语言删除分析「有界目标求值」 | [执行分析](technical-details/执行分析.md)「语法角色与操作识别」；各语言语法映射保留原文件路径 |

历史引用中的「Shell 解析与包装解包」指现行 [Shell 语法接入](technical-details/命令文本分析.md)。「跨语言删除分析」现在指 [Python 与 JavaScript/TypeScript 语法接入](technical-details/跨语言删除分析.md)。「批量删除白名单」的现行标题为「可重建豁免」。旧标题「删除分析管线重构设计」沿用相同路径。

## 需求 ID 含义变更说明

- 现行需求 ID 是 `R-01…R-23`，含义以[需求](需求.md)「功能需求」节为准。
- 历史 DSR 中的同名 ID 是**当时旧义**：DSR-006 与 DSR-009 的 `R-03` 指配置 schema、`R-07` 指破坏性子族；DSR-012 的 `R-15` 指命令文本分析的词法语义。
- 现行同名 ID 的含义不同：`R-03` 是灾难身份，`R-07` 是删除分档，`R-15` 是 git 分级。
- 读历史决策时按上下文理解旧义，不得据旧引用推断现行需求；冲突时以需求、规则模型与「历史决策前向指针」节为准。历史 DSR 原文不改。

## 历史决策前向指针

| DSR | 主题 | 前向指针 |
|---|---|---|
| [DSR-003](decisions/DSR-003-混合目录文件级规则.md) | 混合目录按文件级规则 | `sessions` 类别已整体移除，现行设计不再含该类别 |
| [DSR-006](decisions/DSR-006-防御层全量配置化.md) | 防御层全量配置化 | 旧配置键由 DSR-015 §决定 6 退役；目标为 DSR-025 与规则模型「配置模型」节的配置 A |
| [DSR-013](decisions/DSR-013-ssh-config安全例外与别名引导.md) | `.ssh/config` 安全例外 | 目录段例外被 DSR-015 §决定 3 的收窄名单取代，例外机制退役 |
| [DSR-014](decisions/DSR-014-私钥后缀进入文本通道.md) | 私钥后缀进入文本通道 | 文本后缀策略被 DSR-015 §决定 3 退役 |
| [DSR-016](decisions/DSR-016-插件自有审批超时.md) | 插件自有确认超时 | `askTimeoutMs` 默认值被 DSR-017 §决定 5 取代（`0` 映射为 `120000`） |
| [DSR-019](decisions/DSR-019-删除计数与不确定执行拒绝.md) | 删除计数与不确定执行拒绝 | `>20` 硬拒被 DSR-025 改为确认；`run_code` 条款被 DSR-026 取代 |
| [DSR-020](decisions/DSR-020-灾难性删除标准.md) | 灾难性删除标准 | 定位与 `>20` 硬拒被 DSR-025 取代、`run_code` 被 DSR-026 取代；`.git` worktree 指针按 R-03 收窄，不列入灾难身份；§3 的脏树与分离 HEAD 零容忍改为确认、worktree 可重建改为证据制；灾难 git 子命令清单以规则模型「规则目录」为准 |
| [DSR-021](decisions/DSR-021-非删除unknown放行.md) | 非删除 unknown 放行 | 方向被 DSR-025 升级为删除相关性门控 |
| [DSR-022](decisions/DSR-022-拦截前门与未知工具放行.md) | 拦截前门与未知工具放行 | 并入 DSR-025 的三档模型；前门结构以架构重构设计为准 |
| [DSR-023](decisions/DSR-023-语言层动态删除目标限时审批.md) | 语言层动态目标限时确认 | 动态目标转确认已推广到所有层（DSR-025） |
| [DSR-024](decisions/DSR-024-删除分析管线重构.md) | 删除分析管线重构 | 保留语法角色和单一决策点。共用分析接口以 DSR-027 为准 |
| [DSR-025](decisions/DSR-025-定位重定位与判定模型重构.md) | 定位重定位与判定模型重构 | 现行目标模型来源。执行面由 DSR-026 与 DSR-027 补充 |
| [DSR-026](decisions/DSR-026-执行面尽力分析.md) | 执行面尽力分析 | 保留尽力分析。决定 4 的无分析器确认分支由 DSR-027 取代 |
| [DSR-027](decisions/DSR-027-统一执行分析契约.md) | 统一执行分析契约 | 各语言共用分析契约、DSH 工具接入和覆盖缺口的现行决策 |
| [DSR-028](decisions/DSR-028-解释器脚本文件正文不读取.md) | 解释器脚本文件正文不读取 | 解释器脚本正文的覆盖边界与 RR-5 残余风险；Shell 脚本正文仍分析 |
| [DSR-029](decisions/DSR-029-参考覆盖面补齐与反过度防御边界.md) | 参考覆盖面补齐与反过度防御边界 | 删除族、包装器、`cmd.exe`、git 子命令、远端薄层的覆盖补齐；缺口不升级为拒绝 |
| [DSR-030](decisions/DSR-030-远程载荷与设备擦除的工具面补齐.md) | 远程载荷与设备擦除的工具面补齐 | heredoc 正文、`ssh` 远程命令、`tar --remove-files`、设备擦除工具与 `awk system` 的判定 |
| [DSR-031](decisions/DSR-031-剩余未做项补齐与外传管道边界.md) | 剩余未做项补齐与外传、管道边界 | `ssh`/`wsl` heredoc 传递、`ssh` PowerShell/cmd 通道、`sgdisk`/`parted` 写子命令、`tar -C`、云/DB/K8s 与备份密钥矩阵、元数据端点与传输读事实、`unshare`、`git --abort` 状态探测、PowerShell 管道删除、`docker run|exec` 载荷 |
| [DSR-032](decisions/DSR-032-过度防御修正与隧道控制流长尾的灾难防御.md) | 过度防御修正与隧道、控制流、云长尾的灾难防御 | `git restore --staged` 与含 `.git` 目录删除的误伤修正、`nc`/`socat`/`ssh -R`/`sftp -b`、`parted` 交互、`zip -d`/`tar --delete`/`7z d`、`cmd for/if/%VAR%`、云与数据仓库长尾 |
| [DSR-033](decisions/DSR-033-完整Git仓库删除改为审批.md) | 完整 Git 仓库删除改为审批（ask） | `.git` 主体、bare 仓库、含 `.git` 的树改为确认；worktree（`.git` 文件指针）不触发；`catastrophic.git-metadata` 保留但不再产生 |
| [DSR-034](decisions/DSR-034-插件自有确认通道与never策略回退.md) | 插件自有确认通道与 `never` 策略回退 | 新增 `alwaysAsk`；`never`/缺审批 seam 时经问答 seam 弹问答卡；新增 `APPROVAL_POLICY_NEVER`、`APPROVAL_DELEGATED`，`APPROVAL_REJECTED` 仅表示真实拒绝 |
| [DSR-035](decisions/DSR-035-确认卡外观与模型可见确认记录.md) | 确认卡外观与模型可见确认记录 | 客户端半区复用 `conversation.approval.card` 渲染标准审批卡；`intent.display` 中英；`additionalContexts` 注入一次性确认记录（字段见 DSR-036） |
| [DSR-036](decisions/DSR-036-输出面契约与文案分层.md) | 输出面契约与文案分层 | 拒绝块/通知/拒绝码与用户文案按受众分层；真实 stage 码与 `STAGE_META`、`[REDACTED:<kind>]` 与 `value` 原位替换/withhold、`configIssues` 日志；确认卡 worktree/move 句式与 notes 渲染 |
| [DSR-037](decisions/DSR-037-分级自保护设计边界与默认取值.md) | 分级自保护设计边界与默认取值 | Issue #9 阶段 A 设计基线：无人通道 fail-closed、human-by-channel、保护随插件存废（建议后续宿主强制面）、非 OS 沙箱 / 非抗同身份；宿主 `approveEscalation` 短路为已知边界。**当前实现状态**：阶段 B 最小自保护（`tools/pre-execute` 拦截 `plugin_manager` 对本插件的削弱/卸载，非可配置、无人通道 fail-closed）已落地，权威说明见 [分级自保护设计 §11](technical-details/分级自保护设计.md) 与 `src/adapter/selfprotect.ts`；真实 GUI 弹窗与 profile `sandboxPolicy` 现场验证仍为缺口 |

其余历史 DSR 按当时语境阅读。DSR-010 与 DSR-012 引用的历史 Shell 章节可通过本页「历史章节索引」定位现行语法角色与数据位置。
