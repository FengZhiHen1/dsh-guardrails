# Changelog

本文件记录 dsh-guardrails 面向用户的可见变更，结构遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。只记录影响用户的行为、兼容性、配置迁移与重要安全变更；内部实现、测试与验证过程不在此列，机制细节见[部署](https://github.com/FengZhiHen1/dsh-guardrails/blob/main/docs/technical-details/部署.md)与[规则模型](https://github.com/FengZhiHen1/dsh-guardrails/blob/main/docs/technical-details/规则模型.md)。

版本事实以 Git 标签（`vX.Y.Z`）与 `package.json` 的 `version` 为准，标签与版本号逐一对应（`v0.1.0`…`v0.3.0`），日期取自对应标签的提交时间。发布渠道现状：本仓库尚未创建 GitHub Release，npm 上的 `dsh-guardrails` 只有 2026-10-07 的旧占位版本 `0.0.1`，与当前 0.x 版本线无关。因此下面各版本是**打了 git 标签的版本**，不等于已发布到 npm 或已建 GitHub Release；是否正式对外发布由维护者决定，本文件不推定。

历史上的内部版本线（1.x / 2.x / 3.x）从未发布，不在此列出，仅保留于 Git 历史；对外版本序列为 0.1.0 起的 0.x 版本。

## [Unreleased]

> 本节区分「**已生效**（源码路径已接线并有可观察证据）」与「**仅保存配置**（可解析、可保存，但尚未改变实际判定）」两类状态。**真实宿主安装激活、设置页视觉走查与跨平台实跑仍是现场项**，本文件不把这些描述为已验收（见 `docs/technical-details/规则包配置设计.md` 与 `docs/test-matrix.md`）。

### 新增

- **防护预设**（已生效）：提供 Minimal / Standard / Extended 三种防护预设（加法分层，只组合启用规则，不新增独立判定引擎）；设置页可保存预设。预设的可配置规则开关经 `normalizePolicy` 产出的策略被门禁读取，Standard 与既有出厂默认等价，升级不降级；强制安全底线（灾难性拒绝、必检故障、受保护凭据）在任何预设或覆盖下都不可削弱。详见[规则包配置设计](https://github.com/FengZhiHen1/dsh-guardrails/blob/main/docs/technical-details/规则包配置设计.md)。
- **领域识别包（Terraform / Pulumi）**：作为原生规则包前门运行，命中回放为结构化操作事实（不用于决策）（已生效）。设置页可按包启停并保存该配置；但**「按包启停」开关目前只保存配置、尚不改变实际分析或判定**——领域包的启用/停用尚未接入判定链路（当前前门对 `terraform`/`pulumi` 始终运行）。旧版扁平配置到新结构的迁移目前只是经测试的纯函数，宿主运行路径尚未调用它，因此**不构成本版本对用户的自动迁移行为**。
- **插件自有确认通道**（已生效）：会话审批策略为 `never` 或审批 seam 缺失时，`alwaysAsk` 开启且问答服务可用则改经官方问答通道弹一次确认。新增归因码 `APPROVAL_POLICY_NEVER`（策略/开关禁止）与 `APPROVAL_DELEGATED`（委派子会话），`APPROVAL_REJECTED` 仅表示真实拒绝。新增配置项 `alwaysAsk`（默认 `true`，可热改）。
- **确认卡**（已生效）：Web 端复用平台共享审批卡（标题、说明、「拒绝」「允许一次」），按中英界面本地化，说明为单段人话摘要、长列表按数量截断；非 Web 客户端回退最小卡片。经应答方放行后，向模型下一步注入一条一次性确认记录。
- **完整 Git 仓库删除改为确认**（已生效）：删除 `.git` 元数据主体、其子目录、bare 仓库或包含 `.git` 的目录树时产出确认（范围注明会销毁 `.git` 元数据），不再一律拒绝；销毁 Git 历史的子命令仍为拒绝。
- **凭据遮罩**（已生效）：可识别凭据按类别标记 `[REDACTED:<类别>]`（`pem`/`bearer`/`jwt`/`provider`）；输出 schema 受约束或无法安全原位替换时整体 withhold，安全优先。
- **覆盖扩展**（已生效）：隧道与传输执行通道（`nc`/`socat -e`/`ssh -R`/`-D`/`ProxyCommand`/`sftp -b`）、归档内删除（`zip -d`/`tar --delete`/`7z d`）、分区工具（`sgdisk`/`parted`）、`cmd.exe` 控制流删除族、`unshare` 透明解包、云 / 数据库 / IaC 删除子命令、WSL 与 heredoc 远端脚本分析，分别按确认或拒绝分档。
- **最小自保护**（已生效）：拦截通过 `plugin_manager` 削弱或卸载本插件的操作。设计边界（非 OS 沙箱、非抗同身份、「无人通道即拒绝」）见[分级自保护设计](https://github.com/FengZhiHen1/dsh-guardrails/blob/main/docs/technical-details/分级自保护设计.md)；真实 GUI 弹窗与 profile `sandboxPolicy` 现场验证仍为缺口。

### 变更

- **过度防御修正**：`git restore --staged <paths>` 仅还原索引时放行；删除含 `.git` 的目录从拒绝改为确认；`scp`/`sftp -i` 身份文件不再触发凭据读取确认（正常认证用途）。
- **远端删除范围**：`rsync --delete` 的远端目的地（`host:path`）按「远端范围」确认，不再当作本地删除子树。
- **Git 引用删除边界**：`git tag -d` 与仅针对 `refs/tags/*` 的 `git push --delete` 放行；裸名与 `refs/heads/*` 仍按灾难或确认处理，`--mirror` 仍为灾难。
- **文案分层**：agent 侧英文技术文案、用户侧中英单段人话；拒绝块统一 `Why`/`Trigger`/`Effect`/`Scope`/`Next` 五字段，空字段省略；所有拒绝统一声明「未执行任何操作」（`Nothing was executed.`）。
- **故障归因**：所有检查故障统一报告 `execution.check-failed`，不外泄内部编号；配置问题去重后写日志告警，消除静默降级。

### 修复

- 修复 `rsync --delete` 远端目的地被误判为本地删除子树并产出删除计数的问题。
- 修复拒绝/故障文案中的空 `Trigger` 输出 `not captured` 空行，改用真实 stage / gap 码。
- 为保守拒绝补齐替代路径（例如 `catastrophic.git-history` 指向 `git tag -d`/`refs/tags/*`；审批超时改用户粘贴脱敏片段或凭据注入）。
- 错误结果 value 增加防御性 withhold（纵深防御），避免运行时替换失败时回显原文。

### 安全

- **遮罩与 withhold 全面化**：错误结果、拒绝块、决策内容、一次性确认记录与补充上下文等各出口，以及非文本字段（如思考文本、工具调用参数）与未知块类型，均按「干净 / 命中 / 无法判定」三态处理；命中或无法判定即整体 withhold，宁可不显示也不回显原文。具体字段与出口契约见[规则模型](https://github.com/FengZhiHen1/dsh-guardrails/blob/main/docs/technical-details/规则模型.md)「输出面与文案分层」。
- **超限与特殊对象**：超过深度 / 键数 / 字符串大小上限，或含 `Map`/`Set`/`Buffer`/`Date`/类实例等非纯值对象时，按「无法判定」不安全处理。
- **PTC durable log**：对每条记录的 JSON 字符串值整体遮罩，不依赖字段白名单；未知块类型、非 JSON、循环或超上限时整块占位。

## [0.3.0] - 2026-11-19

- **判定模型重构为三档**：动作收敛为拒绝 / 确认 / 放行，默认放行，只兜「不可逆且高后果」。规则号成为契约（`catastrophic.*`、`data.*`、`credential.*`、`execution.*`），支持按规则号放行、一次性放行与项目层 `tightenOnly` 收紧；灾难身份不可确认、不可配置覆盖。取代 0.2.x 的 L1/L2/L3 口径。
- **统一执行分析契约**：Bash、PowerShell、Python、JavaScript/TypeScript 共用同一入口与结果形状 `{status, operations, candidates, gaps}`，目标按 `exact|pattern|subtree|unknown` 表达，覆盖缺口与检查故障分离。
- **解释器脚本文件正文不读取**：`python`/`node`/`tsx`/`deno`/`bun` 后接脚本文件只保留外层命令事实并记覆盖缺口后放行；Shell 脚本文件仍按内容分析。
- **覆盖补齐（默认放行不变）**：`find -delete`/`-exec rm`、`xargs`/`parallel` 加字面删除参数、`shred`、`rsync --delete`、透明包装器（`sudo`/`env`/`nice`/`time`/`stdbuf`/`nohup`/`command`/`exec`/`timeout`）解包、`cmd /c` 删除族、Git 工作树状态丢弃类、程序内联直连链、`wsl` 载荷与 `wsl --unregister`、云 / 数据库 / K8s 最高危删除子命令（确认档）。
- **反过度防御**：覆盖缺口不升级为拒绝；非宿主执行域与远端删除按「域 / 命令范围」确认；只读子命令与 `--dry-run`/`--help`/`--version` 不产生判定；正常用法回归（`git status`、`checkout -b`、`switch`、`branch -d`、无 `-delete` 的 `find`、无 `--delete` 的 `rsync`、`kubectl get`、`aws s3 ls`、`psql -c "SELECT 1"`、`docker ps`、`wsl ls`、`sudo ls` 等）是持续门禁。
- **事故类防御**：`rsync --delete` 的目的地必须是字面路径，变量 / 替换派生目的地按范围确认；`wsl` 载荷进入分析。
- **凭据**：词首 `~` 归一为宿主 HOME；内置名单新增精确尾段组合（`.kube/config`、`.docker/config.json`、`.config/gh/hosts.yml`、gcloud 凭据文件、`.azure/accessToken(s).json`）与 `.my.cnf`，仍不按扩展名或目录段整类拦截。
- **修复**：候选类型名对齐执行分析契约（`dynamic-target` → `unverified-effect`）；所有检查故障统一报告 `execution.check-failed`。

## [0.2.1] - 2026-11-15

- **非删除语义误报收敛与定向提示**：非删除语义的解析 unknown（变量 / 环境变量赋值、只读动态参数、只读管道）不再拒绝；动态目标删除、动态命令（`& $cmd`/`iex`）、通配、执行通道、`>20` 与 L1 仍全部拒绝。新增字面 `cd` 跟踪、PowerShell 字面变量常量传播、成员 / 类型能力分级与凭据静态文本扫描；tool-return 统一为 `[GUARDRAILS] DENY|ASK <RULE-ID> (<layer>)` 加 `Why/Trigger/Effect/Next` 五段式，删除类保留强提示。

## [0.2.0] - 2026-11-14

### 灾难性删除标准、Git 分级与框架工具放宽

- **口径调整**：插件只防**灾难性删除**，分三级——L1 直接拒绝（物理设备、宿主系统整树、`.git` 元数据、销毁 Git 历史的子命令）；L2 可识别命令行删除计数，`≤20` 放行、`>20` 拒绝；L3 其余一律放行。不再声称「拦截所有删除」。
- **未知程序名放行**：`Test-Path`/`Copy-Item`/`New-Item`/`whoami` 等未建模程序不再因名字拒绝；执行通道（`env`/`xargs`/`sudo`/`start`/`source`、WSL、无法分析的 shell 脚本、动态命令文本）仍拒绝。
- **Git 分级与证据计数**：`git` 从命令名拒绝表移除，改由分类器判定——允许 `status`/`log`/`add`/`commit`/`branch`/`switch`/`merge`/`rebase`/`fetch`/`pull`/`reflog`/`rev-parse`、`worktree add|list|prune`、`branch -D`、`tag -d`、裸 `gc`；立即拒绝 `stash clear|drop`、`gc --prune=now`、`filter-branch`、`filter-repo`、`push --force/-f/--delete/--mirror`、无路径的 `reset --hard`、`reflog expire --expire=now --all`。`git clean`、`restore <paths>`、`worktree remove <path>` 接入删除计数：超过 20 拒绝；`worktree remove` 要求工作树干净、非分离 HEAD、非主工作树；证据模块不可用一律 fail-closed。
- **框架工具放宽**：`create_worktree`、`terminal_open`、全部 `plugin_manager` 动作放行。
- **`terminal_send` 就地解析**：`text` 按平台方言作为命令行分析，可识别删除按规则计数 / 拒绝，无法分析时拒绝；`run_code` 仍整体拒绝。
- **`copy` 放行 / `move` 计源删除**：`copy` 不删源、不进删除门禁；`move` 的源删除按 L2 计数，`>20` 拒绝。
- **边界口径**：工作区之外的删除同样进入 L2 计数（`>20` 拒绝），不因「在边界外」本身拒绝；物理设备 / 系统树 / `.git` 的 L1 保留。

### 语言运行时放行、Shell 脚本分析与统一删除强提示

- **放行语言运行时脚本**：`node`/`nodejs`/`python`/`python3`/`py`/`perl`/`ruby`/`php`/`deno`/`bun`/`uv` 作为不透明脚本运行器直接允许；内联代码开关（`node -e`、`python -c`、`perl -e`、`ruby -e`、`php -r`、stdin `-` 等）仍拒绝。
- **Shell 脚本文件按内容分析**：`bash`/`sh`/`dash`/`zsh <脚本文件>` 与 `pwsh`/`powershell -File <脚本文件>` 在字面路径、存在、常规非链接文件、`≤1 MiB`、编码可判定时读取文本按方言解析并计数其内删除；缺失 / 非常规 / 过大 / 编码未知 / `source` / `eval` / 动态构造按 unknown 拒绝。
- **统一删除强提示**：所有删除相关的拒绝与受保护文件审批附加同一句英文强提示——要求先列明并核对确切文件集，无法枚举即不得删除。
- 设置页保护范围文案更新：删除需先计数、`>20` 未白名单拒绝；语言运行时脚本放行；Shell 脚本在可分析时按其内容计数、无法证明时拒绝。

### 二次收紧：白名单证据化、挂载边界与边界细化

- 白名单从「形态匹配即减计数」改为**形态匹配加证据证明**双重通过才减计数（`disposable-evidence` 证据适配器）：要求可信项目边界精确段包含、非归档 / 依赖域、非链接逃逸、Git 未跟踪且状态可证，以及配对再生源（Python `.py`、Maven `.java`、TS 有限子集）。未通过一律照常计数。
- **取消 Cargo 依赖产物自动豁免**：`target/*/deps/*` 照常计数；`Cargo.toml` 仅保留为项目边界标记。TypeScript 明确有限子集支持（显式 `tsBuildInfoFile` 与 `rootDir+outDir` 官方公式）。
- 新增**挂载边界**适配器：Linux 用 `/proc/self/mountinfo` 有界一次快照，拒绝删除目标处 / 内部的挂载点与 boundary→target 跨越；挂载清单不可用 / 畸形 / 过期拒绝。
- 新增真实 **`Remove-Item -WhatIf` 预览**语义：预览命令不进入删除清单 / 数量门禁，但仍做路径 / 凭据扫描；`-Confirm` 非预览。
- 新增纯 provider / path 谓词：拒绝 `Registry:`/`Variable:`/`FileSystem::`/`http:`/裸 `C:foo` 等非本地文件系统路径。
- **项目边界与执行 cwd 分离**；边界包含按精确段、区分大小写比较；共享单一扫描预算，超预算拒绝；非法文件名（U+FFFD / 非 well-formed）整次清单拒绝，不漏计。

### 严格删除门禁与固定文件级白名单

- 新增**执行前删除计数与 20 文件硬门禁**：整次调用内统计未命中白名单的常规文件与删除的链接条目，目录去重单独报告；`≤20` 完整枚举，`>20` 硬拒绝，不声称精确总数或并发原子。
- 新增**严格未知 / 不透明拒绝**：未知命令 / 效果、不透明 shell / 解释器 / 脚本、未知可执行、Git hooks / aliases、分页器、`-exec`、启动 / profile 文件、重定向与副作用显式拒绝；未审查工具默认拒绝。
- 新增 **WSL / 跨域删除拒绝**：不假设 `/mnt/X` 映射；Windows 上的 bash 删除域无法对应到 Node 路径时要求改用 literal 的 `Remove-Item`。
- 新增**固定文件级白名单**（Python 字节码、pytest、mypy、Maven class、TypeScript buildinfo 等）：只识别常规文件、不读内容、不整树豁免、不支持用户自加；命中只减计数不减保护。
- 审批 / 自报 / dry-run 不构成删除授权，审批后重新计数。

## [0.1.1] - 2026-11-12

- 声明口径统一：`engines.dsh` 由缺省改为 `>=0.2.1-rc.2 <0.3.0-0`；`@deepseek-ai/dsh-settings` peer 同步为同一区间。
- 行为零变化：不改运行期代码。兼容面覆盖 `0.2.1-rc.2` 与 `0.2.2-rc.1`；上限 `<0.3.0-0` 表示未对 0.3 作承诺。

## [0.1.0] - 2026-10-18

- 首个公开发布。对外版本线自 0.1.0 起，内部 3.x 版本线（从未发布）此前已重置为 0.1.0；0.x 内破坏性变更升 minor、兼容功能 / 修复升 patch，暂不承诺跨宿主版本的 API / 配置稳定。
- 配置键 `credentialsReadAsk` 更名为 `builtinSensitiveAsk`：旧名把范围说窄，实际覆盖系统凭据库与分页 / 休眠文件；不提供别名，旧键按 `unknown config key` 在挂载时显式失败。设置页文案对齐为「敏感文件 / 内置敏感文件」。
- 设置页移除内容宽度上限、改为跟随插件页内容列；字段长说明收进标签旁的 info 展开器，可见区只保留短提示与校验错误。
- 插件卡片与设置页头部使用包图标：36×36 双色盾牌 `icon.svg`（纯静态元数据）。

[Unreleased]: https://github.com/FengZhiHen1/dsh-guardrails/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/FengZhiHen1/dsh-guardrails/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/FengZhiHen1/dsh-guardrails/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/FengZhiHen1/dsh-guardrails/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/FengZhiHen1/dsh-guardrails/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/FengZhiHen1/dsh-guardrails/tree/v0.1.0
