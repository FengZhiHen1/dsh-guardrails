# Changelog

本文件记录面向用户的可见变更：每个版本列出新增、变更、修复与移除的行为。内部验证过程、测试日志与环境取证不入此处。版本号序列按时间保留；`3.x` 为版本线重置前的历史（均未发布）。

未发布改动统一记在 Unreleased；只有通过稳定门禁并经用户审查批准的版本才有版本段。下个稳定版为 0.4.0（不跳号）。

## Unreleased

### 判定模型与规则

- **git restore 支持无 `--` 的 pathspec**：`git restore <pathspec>` 正常支持；`--staged` 只改索引放行；目录按清单计数，超阈值仅确认并列出文件。
- **完整 Git 仓库删除改为审批**：删除 `.git` 主体、其子目录（`objects`/`refs`）、bare 仓库目录，或包含 `.git` 目录的目录树时产出**确认**（`data.delete.bulk`/`data.delete.dynamic`，范围说明「complete Git repository metadata (.git) … would be destroyed」），不再 `catastrophic.git-metadata` 绝对拒绝；Git worktree / Linked Worktree（`.git` 是文件指针）按普通删除分档；销毁历史的 Git 子命令仍绝对拒绝。见 [DSR-033](docs/decisions/DSR-033-完整Git仓库删除改为审批.md)。
- **过度防御修正**：`git restore --staged <paths>` 只还原索引，恢复为放行；删除含 `.git` 的目录从拒绝改为**确认**，范围注明「`.git` 元数据将一并销毁」；`scp`/`sftp -i` 身份文件不再触发凭据读确认（正常认证用途）。
- **不变**：不新增规则号；普通只读用法与既有回归（`git status`/`checkout -b`/`find` 无 `-delete`/`rsync` 无 `--delete`/`kubectl get`/`aws s3 ls`/`docker ps`/`ssh host ls`/`nc -l`/`parted -l`/`cmd /c dir` 等）保持放行且零候选。

### 命令/证据覆盖

- **剩余形态补齐**：`ssh host <<EOF` 与 `wsl … bash <<EOF` 的 heredoc 正文按远端 shell 脚本分析；`ssh host powershell|pwsh` 与 `ssh host cmd /c` 按对应方言分析载荷；`sgdisk` 的 `-d`/`-n`/`-t`/`-A`/`-c`/`-Z`/`-o`（`-P` 为预览）与 `parted resizepart` 进入设备变更判定；`tar -C` 按目录重定位 `--remove-files` 成员，`7z a -sdel`/`zip -m` 与 `tar --remove-files` 同档；`unshare` 作为透明包装解包；`git rebase|merge|cherry-pick|revert|am --abort` 仅在只读探测证明有进行中状态时确认（无进行中状态放行，探测失败不升级为检查故障）；PowerShell 管道中无显式路径的删除按相邻上游命令范围确认；`docker run|exec` 的载荷仅在宿主绑定挂载、`--device` 或 `--privileged` 时按容器域分析。见 [DSR-031](docs/decisions/DSR-031-剩余未做项补齐与外传管道边界.md)。
- **删除面与传输面扩展**：云 / 数据库 / 容器 / IaC 的删除与不可逆资源变更按 provider 薄表补齐；新增备份与密钥源删除（`restic`/`borg`/`rclone`/`velero`/`gh`/`vault kv metadata`/`doppler`/`infisical`）；`scp`/`rsync` 上行方向对字面本地源产出读取事实；可恢复的软删除（`vault kv delete`、`restic forget` 不带 `--prune`）按缺口放行。
- **外传面（只做可证边界）**：`curl`/`wget` 访问云元数据端点（8 个 IMDS/ECS/EKS/`metadata.goog` 地址）产出 `unverified-effect` 候选；本地文件上传产出 `read-content` 事实，由既有凭据规则判定；通用出网、通用上传与隧道仍不拦截。
- **修复**：`rsync --delete` 的远端目的地（`host:path`）不再当作宿主相对路径产出删除子树，改为 `unknown` + `knownScope` 的远端范围确认。
- **隧道与传输（灾难防御）**：`nc`/`ncat`/`netcat`/`socat` 的 `-e`/`--exec`/`--sh-exec`/`--lua-exec` 与 `socat EXEC:/SYSTEM:` 是执行通道（确认；`socat` 还要求另一端是网络地址，纯本地放行）；`ssh -R`/`-D` 反向转发与 SOCKS 确认，`ssh -o ProxyCommand=<value>` 的值按本地命令文本分析，`-L`/`-J` 放行；`sftp -b` 批处理确认。见 [DSR-032](docs/decisions/DSR-032-过度防御修正与隧道控制流长尾的灾难防御.md)。
- **归档与分区**：`zip -d`、`tar --delete`、`7z d` 是归档内删除（确认）；`parted` 无写子命令但带设备时是交互式设备写入入口（确认，设备路径可证时进入设备身份判定），只读子命令含缩写 `p/h/q/u` 放行。
- **`cmd.exe` 控制流**：`for`/`if`/`%VAR%`/`!VAR!`/`^`/`(`/`)`/`start`/`call` 且**命令位**出现删除族时按范围确认；`echo`/`rem` 的参数是数据、不误报；`/k` 与 `/c` 同路分析正文。
- **云与数据仓库长尾**：补齐 `aws`（`eks`/`glue batch-delete-*`/`athena`/`redshift`/`kinesis`/`cloudtrail`/`logs`/`s3api delete-object(s)`/`s3 sync --delete`/`ecr batch-delete-image`）、`gcloud`（`storage rm`/`objects delete`/`firestore`/`artifacts`/`iam roles`/`dns managed-zones`/`bigtable`/`projects delete`）、`az`（`keyvault purge`/`account subscription cancel`/`management-group delete`/`acr repository`/`ad app|sp`/`storage blob delete-batch`）、`kubectl apply --force`、`docker compose down -v`、`redis-cli shutdown nosave`、`bq`/`pulumi`/`mc`/`databricks fs rm`/`supabase storage rm`、SQL DDL 对象扩展（`warehouse`/`user`/`role` 等）。
- **Git 引用删除边界**：`git tag -d`/`--delete` 放行（引用删除≠历史销毁）；`git push -d`/`--delete refs/tags/*` 放行；当仅针对 `refs/tags/*` 时 `--force`/`-f`/`--force-with-lease` 不影响放行、`--mirror` 仍为灾难；裸名、`refs/heads/*` 仍按灾难或确认处理。

### 审批通道与确认卡

- **确认通道回退与归因码**：审批 seam 存在且有效策略 `ask` → 官方审批；策略为 `never` 或审批 seam 缺失且 `alwaysAsk` 开启 → 问答通道；其余拒绝，审批 seam 存在但无应答方直接 `APPROVAL_UNAVAILABLE`、不回退问答。新增 `APPROVAL_POLICY_NEVER`（策略/开关禁止）与 `APPROVAL_DELEGATED`（委派子会话）；`APPROVAL_REJECTED` 仅表示真实拒绝。见 [DSR-034](docs/decisions/DSR-034-插件自有确认通道与never策略回退.md)。
- **确认卡改为标准审批卡外观并按中英切换**：Web 端复用平台共享审批卡工厂（标题、说明、「拒绝」「允许一次」），问题请求带 `intent.display` 中英文案，非中英界面回退英文标题/说明与英文允许标签、拒绝等固定操作按客户端语言包本地化；共享卡工厂缺失时经 `renderFactorySlot` 的 `fallback` 渲染最小卡片。见 [DSR-035](docs/decisions/DSR-035-确认卡外观与模型可见确认记录.md)。
- **确认卡说明单段人话摘要**：共享卡说明区不渲染换行/Markdown，说明为分号分隔的单段摘要（目标/涉及目录/另将销毁/其他标记），长列表截断为「等共 N 项」；`data.git.worktree`/`data.move.source` 用专用句式；`notes` 必须渲染，未知标记标注「原文」；中文卡不混未标注英文。
- **通知**：经确认应答方（可能是用户）放行后，向模型下一步注入 `additionalContexts` notice（`rule`/`confirmed_by=answerer`/`channel=approval-card` 或 `channel=question-card`/`scope`/`this_call_only`），仅接受且非错误时注入，规则直接放行不注入。

### 输出面与文案

- **拒绝/故障文案准确性**：`execution.check-failed` 的 `Trigger` 使用真实 stage/gap 码、不再输出 `not captured` 空行；`APPROVAL_POLICY_NEVER` 只表示策略/开关禁止，无通道改用 `APPROVAL_UNAVAILABLE`；所有拒绝统一声明「未执行任何操作」；`APPROVAL_TIMEOUT` 按规则类别给下一步；所有 `deny` 的 `Next` 带 `Nothing was executed.`。见 [DSR-036](docs/decisions/DSR-036-输出面契约与文案分层.md)。
- **拒绝块字段**：`Why`/`Trigger`/`Effect`/`Scope`/`Next` 五个字段；空或 `not captured` 的 `Trigger`、`Scope` 行省略；已知 stage 用 `STAGE_META` 专用 Effect/Next。
- **用户可见文案说人话**：确认卡摘要去掉内部字段名与标记 token（`non-exempt`、`entries`/`directories`/`roots` 等），未知内部标记仅在审计原文 `reason` 保留。
- **保守拒绝补替代路径**：`catastrophic.git-history`/`git push --delete` 指向 `git tag -d`/`refs/tags/*`；`GUARD_INVALID_SHELL_INPUT` 改单字符串输入或文件原文；`GUARD_WORKDIR_UNRESOLVED` 改绝对路径；`APPROVAL_TIMEOUT`（credential）改用户粘贴脱敏片段或凭据注入；`credential.file.mutate` 请用户手工修改；`APPROVAL_POLICY_NEVER`/`UNAVAILABLE`/`DELEGATED` 启用提示/换会话/回父会话；`data.delete.dynamic` 改字面可枚举路径。
- **内部故障与审批类拒绝补归因/替代**：`execution.check-failed`/`GUARD_DECISION_INVALID`/`GUARD_RENDER_FAILED`/`GUARD_CONFIRM_UNSCOPED` 说明内部守卫失败、无可执行动作并要求报告 rule id；`GUARD_PATCH_PARSE_FAILED`/`GUARD_TARGET_BASE_UNKNOWN` 提供可解析补丁或绝对基准路径（trigger `codes:` 命中 STAGE 文案）；`ANALYSIS_UNAVAILABLE`/`GUARD_RECHECK_FAILED`/`ANALYSIS_DISPOSED`/`ANALYSIS_MISSING` 给出各自重试或字面化路径；`APPROVAL_REJECTED`/`APPROVAL_CANCELLED`/`APPROVAL_FAILED` 给出重试或替代路径。

### 遮罩与安全

- **遮罩标记与 withhold**：标记带类别 `[REDACTED:<kind>]`（`kind ∈ pem/bearer/jwt/provider`）；仅当值是纯字符串且输出 schema 无约束时原位替换，其它类型或受约束 schema 含可遮罩内容时整体 withhold（安全优先，避免 `invalid output` 回显原文）。
- **错误结果 value 防御性 withhold**：运行时通常会拒绝替换失败结果的 value；插件仍做防御性 withhold（纵深防御），并有 hook 级测试。
- **错误结果 withhold**：`result.error.message`/`result.error.info`/`result.meta` 命中或 `unknown` → 整条 withhold，模型/PTC 只见固定说明。
- **block.info 替换**：命中时替换为 `{name:'Guardrails', code:'REDACTED'}`，保留 block 渲染与错误身份。
- **meta 类 withhold**：`result.meta` 命中或 `unknown` → withhold（`PostToolDecision` 无 meta 字段）；`presentationMeta` 只投影一次并同样按 clean/`unknown` 判定，避免重复调用副作用。
- **content 分支扫描**：`decision.content` 分支同时扫描 `value`/`result.value`/`meta`，命中即 withhold。
- **additionalContexts**：`decision` 侧任一条 `scan !== 'clean'`（含 text 块含凭据）即整条丢弃该 context；`result` 侧非 text 块（image/file）深扫 clean 即放行，命中/`unknown` → 整条结果 withhold。
- **非 text 字段与块**：`reasoning.text`、`tool-call.arguments`、contexts 的 `source.summary`、块的 `name`/`attachment.name` 参与遮罩；未知块类型整块深扫，命中/`unknown` → withhold。
- **containsMaskable 三态**：`hit|clean|unknown`；越 depth 32 / 数组键 65536 / 字符串 8MB，或 `Map`/`Set`/`Buffer`/`Date`/类实例 → `unknown` → 按不安全处理并 withhold；clean 的超大但未越界对象/数组正常放行（与 EX-04 一致）。
- **PTC durable log 专用遮罩**：对 `tools/ptc-dispatch-log` 中每个 JSON 字符串值遮罩（`id`/`payload`/`arguments`/自定义字段，不依赖字段白名单）；已知块类型且 clean 原样；未知块类型/非 JSON/循环/超上限 → 整块占位；`next()` 非数组或抛错 → 单条固定占位，避免 PTC runtime 失败回退写入原文。

### 配置

- **新增配置项 `alwaysAsk`**（默认 `true`，可热改）：会话审批策略为 `never` 或审批 seam 缺失时，插件经官方问答通道弹出一次确认；设为 `false` 时退回自动拒绝。
- **配置问题写日志告警**：`configIssues` 去重后写 `logger.warn`，消除静默降级。

### 测试体系

- **测试体系：需求矩阵 + 差分 oracle + 强度审计，新套件纳入门禁**：新增 [需求测试矩阵](docs/test-matrix.md)、[差分 oracle 报告](docs/verification/oracle-report.md)、[测试强度审计报告](docs/verification/test-quality-report.md)、`test/acceptance/`、`test/oracle/`、`tools/oracle/run-oracle.mjs` 与 `verify/corpus-replay.mjs`；`npm test` / `npm run verify` 门禁覆盖单元、需求验收与差分 oracle；遮罩位回归由 `verify/corpus-replay.mjs` 复跑。

## 0.3.0

- **判定模型重构（三档 + 契约规则号）**：动作收敛为拒绝 / 确认 / 放行；默认放行，只兜「不可逆且高后果」。规则号成为契约（`catastrophic.*`、`data.*`、`credential.*`、`execution.*`），支持按规则号放行、一次性放行与 `tightenOnly` 项目层收紧；灾难身份不可确认、不可配置覆盖。取代 0.2.x 的 L1/L2/L3 口径。见 [DSR-025](docs/decisions/DSR-025-定位重定位与判定模型重构.md)、[规则模型](docs/technical-details/规则模型.md)。
- **统一执行分析契约**：Bash、PowerShell、Python、JavaScript/TypeScript 共用同一入口与结果形状 `{status, operations, candidates, gaps}`，目标按 `exact|pattern|subtree|unknown` 表达，覆盖缺口与检查故障分离。见 [DSR-027](docs/decisions/DSR-027-统一执行分析契约.md)、[执行分析](docs/technical-details/执行分析.md)。
- **解释器脚本文件正文不读取（RR-5）**：`python`/`node`/`tsx`/`deno`/`bun` 后接脚本文件只保留外层命令事实并记 `script-file-body-not-analyzed` 缺口放行；Shell 脚本文件仍按内容分析。见 [DSR-028](docs/decisions/DSR-028-解释器脚本文件正文不读取.md)。
- **覆盖补齐（默认放行不变）**：`find -delete`/`-exec rm`、`xargs`/`parallel` 加字面删除 argv、`shred`、`rsync --delete`、透明包装器（`sudo`/`env`/`nice`/`time`/`stdbuf`/`nohup`/`command`/`exec`/`timeout`）解包、`cmd /c` 删除族、git 工作树状态丢弃类（`checkout -- <path>`/`--force`、`switch --force`、`reset --merge`、`branch -D`、`tag -d`）、程序内联的 `require(...)` 直连链与字面量成员、`wsl` 载荷与 `wsl --unregister`、云/数据库/K8s 的最高危删除子命令（确认档）。见 [DSR-029](docs/decisions/DSR-029-参考覆盖面补齐与反过度防御边界.md)。
- **反过度防御**：覆盖缺口不升级为拒绝；非宿主执行域与远端删除不落本地盘存，按「域 / 命令范围」确认；只读子命令与 `--dry-run`/`--help`/`--version` 不产生判定；正常用法回归（`git status`/`checkout -b`/`switch`/`branch -d`、无 `-delete` 的 `find`、无 `--delete` 的 `rsync`、`kubectl get`、`aws s3 ls`、`psql -c "SELECT 1"`、`docker ps`、`wsl ls`、`sudo ls` 等）是持续门禁。
- **事故类防御**：跨层展开的删除目的一律按不可证处理——`rsync --delete` 的目的地必须是字面路径，变量/替换派生目的地按范围确认（2026-11-14 事故根因）；`wsl` 载荷进入分析。
- **凭据**：词首 `~` 归一为宿主 HOME；内置名单新增精确尾段组合（`.kube/config`、`.docker/config.json`、`.config/gh/hosts.yml`、gcloud 凭据文件、`.azure/accessToken(s).json`）与 `.my.cnf`，仍不按扩展名或目录段整类拦截。
- **修复**：候选类型名对齐执行分析契约（`dynamic-target` → `unverified-effect`）；所有检查故障统一报告 `execution.check-failed`，不再外泄内部编号。

## 0.2.1

- **非删除语义误报收敛与定向提示（v6）**：非删除语义的解析 unknown 不再拒绝（变量/环境变量赋值、只读动态参数、只读管道），动态目标删除、动态命令（`& $cmd`/`iex`）、通配、执行通道、`>20`、L1 仍全部拒绝；字面 `cd` 跟踪、PowerShell 字面变量常量传播、成员/类型能力分级与凭据静态文本扫描；tool-return 统一为 `[GUARDRAILS] DENY|ASK <RULE-ID> (<layer>)` + `Why/Trigger/Effect/Next` 五段式（删除类保留强提示）。决策见 [DSR-021](docs/decisions/DSR-021-非删除unknown放行.md)。

## 0.2.0

### 灾难性删除标准、git 分级与框架工具放宽（v4）

- **口径调整**：插件只防**灾难性删除**，分三级——L1 直接拒绝（物理设备、宿主系统整树、`.git` 元数据、销毁 git 历史的子命令）；L2 可识别命令行删除计数，≤20 放行、>20 拒绝；L3 其余一律放行。不再声称“拦截所有删除”。
- **未知程序名放行**：`Test-Path`/`Copy-Item`/`New-Item`/`whoami` 等未建模程序不再因名字拒绝。执行通道（`env/xargs/sudo/start/source`、WSL、无法分析的 shell 脚本、动态命令文本）仍拒绝。
- **git 分级与证据计数**：`git` 从命令名拒绝表移除，改由 `assessGit` 分类——允许 `status/log/add/commit/branch/switch/merge/rebase/fetch/pull/reflog/rev-parse`、`worktree add|list|prune`、`branch -D`、`tag -d`、裸 `gc`；立即拒绝 `stash clear|drop`、`gc --prune=now`、`filter-branch`、`filter-repo`、`push --force/-f/--delete/--mirror`、无路径的 `reset --hard`、`reflog expire --expire=now --all`（`DI-GIT-REFUSE`）。`git clean`（非 `-n`）/`restore <paths>`/`worktree remove <path>` 接入 `git-evidence` 模块计数：clean 与 restore >20 拒绝；worktree remove 要求工作树干净（零未跟踪/未提交改动）、非分离 HEAD、非主 worktree、可重建之外的可忽略条目 ≤20；证据模块不可用一律 fail-closed。git 的 allow 命令不进入通用文件扫描。
- **框架工具放宽**：`create_worktree`、`terminal_open`、**全部** `plugin_manager` 动作放行。
- **`terminal_send` 就地解析**：其 `text` 按平台方言作为命令行分析——可识别删除照常计数/拒绝，无法分析的文本拒绝；`run_code` 仍整体拒绝。
- **`copy` 放行 / `move` 计源删除**：`copy` 不删源、不进删除门禁；`move` 的源删除按 L2 计数，>20 拒绝。
- **边界口径**：工作区之外的删除同样进入 L2 计数（>20 拒绝），不因“在边界外”本身拒绝；物理设备/系统树/`.git` 的 L1 保留。
- 设置页保护范围与能力边界文案按灾难标准改写（中英一致）。决策见 [DSR-020](docs/decisions/DSR-020-灾难性删除标准.md)。

### 语言运行时放行、shell 脚本分析与统一删除强提示（v3）

- **放行语言运行时脚本**：`node/nodejs/python/python3/py/perl/ruby/php/deno/bun/uv` 作为不透明脚本运行器直接允许（不产生删除操作、不计数）。内联代码开关（`node -e/--eval/-p/--print/-i`、`python -c`、`perl -e/-E`、`ruby -e`、`php -r`、stdin `-`）仍以 `DI-INLINE-CODE` 拒绝。
- **shell 脚本文件 AST 分析**：`bash/sh/dash/zsh <脚本文件>` 与 `pwsh/powershell -File <脚本文件>` 在字面路径、存在、常规非链接文件、≤1MiB、编码可判定（UTF-8（含 BOM）、UTF-16LE BOM）时读取文本按该方言解析并计数其内删除；缺失/非常规/过大/编码未知/`source`/`eval`/动态构造→unknown 拒绝。不支持 `./x.sh` 路径限定可执行或 `cmd /c file.bat`。既有 `bash -c`/`pwsh -Command` 语义不变。
- **统一删除强提示**（`DELETION_DOCTRINE`）：所有删除相关的拒绝与受保护文件审批附加同一句英文强提示——要求先列明并核对确切文件集，无法枚举即不得删除。
- 设置页保护范围文案更新：删除需先计数、>20 未白名单拒绝；语言运行时脚本放行；shell 脚本在可分析时按其内容计数、无法证明时拒绝。

### 二次收紧：白名单证据化、挂载边界、预览与边界细化

- 白名单从「形态匹配即减计数」改为**形态匹配 + 证据证明**双重通过才减计数（新增 `disposable-evidence` 证据适配器）：要求可信项目边界精确段包含、非归档/依赖域、非链接逃逸、Git 未跟踪且状态可证、以及配对再生源（Python `.py`、Maven `.java`、TS 有限子集）。未通过一律照常计数。
- **取消 Cargo 依赖产物自动豁免**：`target/*/deps/*` 照常计数；`Cargo.toml` 仅保留为项目边界 marker。TypeScript 明确**有限子集**支持（显式 `tsBuildInfoFile` 与 `rootDir+outDir` 官方公式；仅 `outFile` 无覆盖时照常计数）。
- 新增**挂载边界**适配器：Linux 用 `/proc/self/mountinfo` 有界一次快照，拒绝删除目标处/内部的挂载点（含同设备 bind 挂载）与 boundary→target 跨越；挂载清单不可用/畸形/过期→拒绝。Windows 保留既有 metadata/junction 行为。
- 新增**真实 `Remove-Item -WhatIf` 预览**语义：预览命令不进入删除清单/数量门禁，但仍做路径/凭据扫描；混合调用中真实删除部分仍全量计数；`-Confirm` 非预览。
- 新增**纯 provider/path 谓词**（`isUnsupportedProviderPath`）：拒绝 `Registry:`/`Variable:`/`FileSystem::`/`http:`/裸 `C:foo` 等非本地文件系统路径，在解析前统一拒绝。
- **项目边界与执行 cwd 分离**；边界包含按精确段、区分大小写比较；共享单一扫描预算，超预算拒绝；非法文件名（U+FFFD / 非 well-formed）整次清单拒绝，不漏计。

### 严格删除门禁与固定文件级白名单

- 新增**执行前删除计数与 20 文件硬门禁**：整次调用内统计未命中白名单的常规文件 + 删除的链接条目，目录去重单独报告；`<=20` 完整枚举，`>20` 硬拒绝，不声称精确总数或并发原子。
- 新增**严格未知/不透明拒绝**：未知命令/效果、不透明 shell/解释器/脚本、未知可执行、Git hooks/aliases、分页器、`-exec`、启动/profile 文件、重定向与副作用显式拒绝；未审查工具默认拒绝。
- 新增 **WSL/跨域删除拒绝**：不假设 `/mnt/X` 映射；Windows 上的 bash 删除域无法对应到 Node 路径时要求改用 literal 的 `Remove-Item`。
- 新增**固定文件级白名单**（Python 字节码、pytest、mypy、Maven class、TypeScript buildinfo 等）：只识别常规文件、不读内容、不整树豁免、不支持用户自加；命中只减计数不减保护。
- 新增决策 DSR-019，明确并发与授权边界：审批/自报/dry-run 不构成删除授权，审批后重新计数。

## 0.1.1

- 声明口径统一：`engines.dsh` 由缺省改为 `>=0.2.1-rc.2 <0.3.0-0`；`@deepseek-ai/dsh-settings` peer 同步为同一区间。
- 行为零变化：不改运行期代码。兼容面覆盖 `0.2.1-rc.2` 与 `0.2.2-rc.1`；上限 `<0.3.0-0` 表示未对 0.3 作承诺。

## 0.1.0（版本线重置，未发布）

- 版本线从 3.2.1 重置为 0.1.0：DSH 仍处 0.2.1-rc.2 预发布，插件暂不承诺跨宿主版本的 API/配置稳定性；0.x 内破坏性变更升 minor，兼容功能/修复升 patch。
- 当前源码包含此前未发布的 3.2.0 配置键改名与 3.2.1 设置页改动；旧 3.x 条目保留为历史。
- 插件卡片与设置页头部使用包图标：36×36 双色盾牌 `icon.svg`（纯静态元数据）。

## 3.2.1（未发布）

- 设置页移除内容宽度 680px 上限，改为跟随 Plugins 页内容列（最大 960px）。
- 设置页优先简洁：字段长说明收进标签旁的 info 展开器，可见区只保留短提示与校验错误。

## 3.2.0（未发布）

- 配置键 `credentialsReadAsk` 更名为 `builtinSensitiveAsk`：旧名把范围说窄成“凭据”、动作说窄成“读”，而名单实际包含系统凭据库与分页/休眠文件。不提供别名，旧键按 `unknown config key` 在挂载时显式失败。决定见 [DSR-018](docs/decisions/DSR-018-内置敏感文件名单改名.md)。
- 设置页文案对齐：字段「敏感文件」改为「自定义敏感文件」，开关改为「内置敏感文件」。

## 3.1.0（适配 DSH 0.2.1-rc.2，未发布）

- 目标运行时升级到 `0.2.1-rc.2`：`@deepseek-ai/dsh-settings` peer 下限抬到 `^0.2.1-rc.2`；0.2.0 及更早会被 peer 门禁禁用。
- 设置页改用官方 `plugins.row.config` + `ctx.configForms.get('guardrails')`：订阅 Host 快照、读取 revision/writable、一次 `mutate` 提交三字段；字段几何、保存键与文案对齐官方 `SettingsForm`/`fields`；只用主题 token，不引用 Harness Client 包。
- `run_code` 适配 0.2.1 的 Agent `ctx`/`workingDirectory` 契约；仅测试夹具适配，生产防护语义不变。

## 3.0.0（实施中、未发布）

- 方案对应计划包版本 3.0.0：从 ask-only/依赖 Auto Review 改为 Full Access 下 `Deny > Ask > Allow`；官方持久 pwsh helper + 固定官方 shfmt v3.12.0 typed AST，目标 Windows x64、Linux x64/arm64，不保留自研 tokenizer 回退。决定见 [DSR-017](docs/decisions/DSR-017-官方AST与最终硬门禁.md)。
- 异步 pre-execute 分析，以同 execution 对象 WeakMap 关联，同步 guard 做最终门禁；解析器/协议/关联结果故障 fail-closed。
- `sensitiveFiles` 保持 Profile 精确文件；审批自有默认 120000 ms，legacy `0` 映射 120000 ms。
- 候选 Git/链删/云/数据库/容器/系统逐命令矩阵不默认启用。

## 2.1.0（未发布）

**新增：插件自有审批超时**（`askTimeoutMs`），决策见 [DSR-016](docs/decisions/DSR-016-插件自有审批超时.md)——收窄 DSR-015 的 T-A 边界（全局等待上限仍属上游，本插件只约束自己发起的 ask）。

- 配置新增 `askTimeoutMs`（整数毫秒，默认 `0` = 关闭，上限 3600000，全 `.volatile()`）；`0` 时仍返回原生 `{ kind: 'ask' }`，行为零变化。
- `> 0` 时插件自己调用 `approval.request`：到点 abort，客户端弹窗随 `signal` 收起，工具调用以明确的自动拒绝结束（文案明示“不是用户拒绝、不要反复重试”）。
- 审批层失败改为 **fail-closed**；判定层异常仍 fail-open（DSR-015 不变）。
- 配置页新增「审批超时（毫秒）」行（数字输入 + 本地校验 + 覆盖/重置徽标）。

## 2.0.0（未发布）

**不兼容重构：从「guard 硬阻断」到「pre-execute 原生审批」的职责收缩**，决策见 [DSR-015](docs/decisions/DSR-015-审批式敏感读与职责收缩.md)。

- **不再拒绝任何调用**：删除 `ctx.tools.guard` 钩子与全部 deny 路径；对敏感文件**内容读取**返回 `tools/pre-execute` `{ kind: 'ask' }`，由 DSH 原生一次性审批（allow-once）决定。
- **规则收缩为两层**：内置窄凭据名单 + 用户标记的精确绝对路径（`sensitiveFiles`）。
- **退役类别**：`.env` 全局拦截、`.git` 内部拦截、系统区写、破坏性命令子族、`unverifiable` fail-safe、目录段/密钥后缀/浏览器/DPAPI 规则——上下文相关判断交 DSH 原生 Auto Review 与 OS 权限。
- **触发面收窄为读取**：`read`/`read_image`/单文件 `grep`；`glob`、目录级搜索、一切写改删不触发。
- **配置换代**：`sensitiveFiles: string[]` + `credentialsReadAsk: boolean`，两字段全 `.volatile()`；v1 的六键配置不再被接受。

## 1.7.0

### 安全修复：深度上界曾可致「系统区写」绕过（DSR-012 后果条更正）

- **原判被实测推翻**：子表达式展开深度上限的注释原称“停止展开是保守方向，因为外层已看见文本”。实测证明该论断只对全文本正则类成立，对片段解析类不成立——`Set-Content <系统区路径>` 经多层 `Write-Output "$( ... )"` 包裹可绕过；到界现改为 **fail-closed**。
- 误伤实测：真实命令语料中嵌套深度 ≥ 上限的条目为 0，新增误伤 0。

### 安全修复：私钥后缀进入命令文本通道（DSR-014）

- **缺口**：后缀规则此前只在路径层，文本层没有，故密钥搬出 `.ssh` 后命令文本通道可放行。
- **决定**：新增文本后缀匹配（含 `.pem/.p12/.pfx/.ppk`，有意排除 `.key` 以避免属性访问误报）；两套引用集都含该分支，`.pub` 照旧排除。

### SSH 可用性：`~/.ssh/config` 读放行 + 别名引导（DSR-013）

- **问题**：凭据目录段规则把 `.ssh` 下一切文件当密钥物质，堵死了“用别名”的正路，且把配置读取与密钥物质混为一谈。
- **决定**：新增具名最小例外——`~/.ssh/config` 在**读/列举**通道放行；`id_rsa`、`*.pem`、`known_hosts`、`config.bak`、`sub/config`、`glob ~/.ssh`、写通道、`.kube/config` 全部维持拦截。读写通道同宽，避免从 pwsh 通道溜过。

### 误报修复：裸引号输出语句不再被当成动态命令（DSR-012）

- **现象**：真实语料中大量以裸双引号插值字符串打头的输出语句被误判“命令名动态”而拦截。
- **根因**：命令名动态判定存在范畴错误——裸引号串是输出语句，不是命令位置。
- **同批补上方向相反的漏防**：双引号内 `$(...)` 子表达式曾逃过内容引用、系统区写、破坏性三层，修复为递归跑全部规则。
- **效果**：被拦率显著下降，新增误伤 0。

### 修复：审计日志此前无法定位命令

- 审计行上限过短，拒绝消息前缀占满后日志里命令几乎不可见；改为更长上限并对 pwsh 追加独立 `denied input:` 行。

## 1.6.0（未发布）

### 破坏性变更：适配 DSH `0.1.7-rc.2`（新基线 settings / client 模型换代）

- **Host settings 接线整体重写**：改为全 `.volatile()` 字段 + `settings.configure({ auto: false })` 声明自绘页面，guard 每次判定读活值。
- **Client 接线整体重写**：改为 `ctx.configForms` 读写 + `plugins.row.config` 槽位注册。
- **settings 命名空间改名**：命名空间 = loader 条目 id，由 `dsh-guardrails` 改为 `guardrails`。
- **`dsh.client.inject` 修正**：移除不存在的旧 runtime 名，加入真实依赖。
- **peer 范围抬到目标运行时**：`cordis` / `dsh-settings` / `schemastery` 同步；旧运行时不满足时整行自动禁用（不静默降级）。
- **部署顺序是硬性的**：旧运行时上 `Config` 在 import 期调用 `.volatile()` 会抛错、整行不加载；必须先把实例升到 `0.1.7-rc.2`，再挂载/更新本版本。

### 误报修复：引用敏感名不再被当成访问它（DSR-010）

- **现象**：文本引用检查按文本出现判定，于是命令里**引用**敏感名（如提交信息里写着 `.git`/`.env`/`.ssh`）也被误拦。
- **修复**：新增 `maskTextSpans()`，仅对散文分段与文本/模式参数值做引用豁免；路径能力参数一律不豁免，真实路径引用照旧拦截。

## 1.5.0

### 安全增强（DSR-009——用户数据误删事故复盘入闸）

- **无门控链删**：同一调用内 move/copy/rename 之后经无错误门分隔符接带爆炸半径标志的删除 → 硬阻断（`&&` 链或 `-EA Stop` 视为已设门放行）。
- **参数误用**：`-Literal*` 参数值含通配符、或 removal/mutator 的位置/`-Path` 目标含 `[ ]` 通配类 → 拒绝并给出正解。
- **词法分隔符保真**：`&&`/`||` 保留双字符原值，避免“有无错误门”在词法层丢失。
- 配置叶子 6 → 8（`destructive` 增加 `chain`、`misuse`，缺省开、独立可关）。

## 1.4.0（未发布）

### 修复

- **判定基准目录来源失效（DSR-007）**：旧实现读会话公开面不存在的字段，base 静默落到部署 fallback 根；改为与官方工具链同一身份的 `sandboxPolicy.resolve().workspaceRoot`。
- **设置写入静默吞异常**：浏览器半侧写入失败的裸 `.catch(() => {})` 改为 `console.warn` 留痕。

### 变更

- **结构对齐 core/adapter 单包分层约定**：领域逻辑迁 `src/core/`（禁 `@deepseek-ai/*` import），入口迁 `src/adapter/host.js`，浏览器半侧迁 `src/client/card.js`。
- **设置卡片改统一保存模型**：叶子开关编辑进本地草稿，「保存」原子提交全部脏字段，「放弃」丢弃草稿。
- **包元数据对齐（核心包声明按危险类别归位）**：`cordis` 与携带 service key 的 `@deepseek-ai/dsh-*` 用 module-local 身份、必须 peer；`schemastery` 用全局注册表身份、可 deps。

## 1.3.0（未发布）

### 修复

- **设置卡片渲染崩溃**：注入面误用保留键导致组件解构 `undefined`；改为与官方同构的平铺面。
- **cordis 4.x 兼容**：`ctx.inject()` 不再接受裸字符串依赖名，改为数组形式。
- **设置卡片外观对齐官方 PluginCard 几何**：折叠卡片 + 主题 token，图标缺失时降级为文本箭头。

### 变更

- **设置页配置入口（官方 settings 卡片范式）**：配置可出现在 设置 → 插件 → 插件配置；Host 注册命名空间 + 浏览器半侧注册卡片。

## 1.2.0（未发布）

### 变更

- **配置入口按 DSH 官方范式**：导出 Schemastery `Config` schema，loader 在 `apply` 前验证并填充默认值；插件形态改为官方具名导出。
- **bundle 行不再显式列默认值**：默认值只属于 schema 的 `.default()`。

### 发布与开源

- 开源协议 MIT；源码仓库 `github.com/FengZhiHen1/dsh-guardrails`。

## 1.1.0（未发布）

### 变更

- **防御层全量配置化（DSR-006）**：所有防御层改为叶子级可配——类别键接受布尔（整类开关）或对象（按操作/子族细分，缺省全开）；`destructive` 拆为 git/machine/eval/cli/bulk/target 六子族；新增 `unverifiable` 键。
- **向后兼容**：v1 五键布尔写法继续有效；非法配置挂载即失败。

## 1.0.0（未发布）

### 变更

- **sessions 类别移除**：`.dsh` 目录（含会话历史）不再被拦截，读写改删与列举全部放行；凭据文件名单不受影响。

### 安全增强

- **system 类别（W0）**：写入 Windows 系统区（`C:\Windows` 等）、用户启动目录、PowerShell Profile 硬阻断；读与列举放行。
- **credentials 范围 B 名单**：扩充 `.git-credentials`、注册表 Hive、分页/休眠文件、浏览器资料与 DPAPI 等；命令文本引用同步扩充。
- **绝对盘根删除拦截**：盘根删除及通配形态不再放行；工作区根删除并入判定。
