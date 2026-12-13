# dsh-guardrails 测试强度审计报告

> **历史快照，非当前事实。** 本文件针对审计基线 HEAD `cd6bd85`（复验 `a6a6ae1`）的测试强度，对应当时代码结构（源码现已迁移到 TypeScript，文件名为 `.ts`）；当前验收证据以 `pnpm verify`/`pnpm test` 与最新验证记录为准，设计见 [dsh-guardrails 文档入口](../README.md) 与目标契约文档。正文按原文保留，不再续写更正。

- 仓库：`dsh-guardrails`；审计基线 HEAD `cd6bd85`，**修复后复验 HEAD `a6a6ae1`**
- 审计范围：27 个顶层测试文件（`test/*.test.mjs`）、修复后复验 816 个用例；重点量化 `src/core/decision.js`、`src/adapter/analysis/*`、`src/adapter/evidence/*`
- 方法：变异测试抽样 + Node 内置覆盖率 + 弱断言扫描 + `verify/corpus-replay.mjs` 复跑
- 约束遵守：全部实验在 `tmp/` 源码副本中进行，未改动工作区源码/测试；未提交、未升版本、未打 tag
- 运行时锚点：`DSH_RUNTIME_PATH` 指向 `0.2.2-rc.2` 的 `@deepseek-ai/dsh/package.json`（`.../node_modules/.pnpm/@deepseek-ai+dsh@0.2.2-rc.2_*/node_modules/@deepseek-ai/dsh/package.json`）

## 一、结论

**这套测试能证明什么（修复后复验，HEAD a6a6ae1）**：21 个抽样变异体**全部被杀死（100%）**。灾难性身份优先级（D3/D9）、受保护项（D4/D5）、配置保护回退（D5/D6）、执行检查失败与不可靠 inventory 的拒绝（D7/D8）、阈值越界与删除计数（D1/D2/I2/I4/I5/I6）、`rm` 递归 / `find -delete` / `git restore --staged` / ssh 隧道 / `--` 选项（C1–C5）、`mv` 递归 move-source（C6）、阈值常量与 `git restore -- <pathspec>`（I1/I3）均有能失败的用例兜底。核心判定 `decision.js` 与命令分析 `commands.js` 的回归网足够密。

**这套测试仍不能证明什么（复验后剩余，均为“文案级/边界假设”问题，非逻辑回归缺口）**：

1. **corpus 覆盖不完整（脚本机制已较强，覆盖率不足）**：`corpus-replay` 现校验“遮罩位 + 残留/kinds/骨架”，但 45/100 条文本用例有判据、55 条跳过，且 51 条 commandCases 不在脚本范围（第六节）。
2. **4/5 高危渲染断言仍是文案级**：`target-host` 743 / 928 / 943 / 1460 仅 `assert.match` 文案，未断言 `decision.kind` / `ruleId`（759 已补结构化断言，见第五节）。
3. **8 个 `renderDecision` 用例仍只匹配文案子串**：错误决策仍可能渲染出含子串的块。
4. **26 个用例块依赖手写 `gitRun` 输出**：证明解析逻辑对给定 git 输出正确，不证明真实 `git` 输出形状被正确消费。

**总体判断**：修复后核心强度达标（变异杀死率 100%），可作为“语义回归”的可信门禁；剩余薄弱集中在“corpus 覆盖完整性”和“渲染类用例的结构化断言”两类，按第七节继续补强即可，不影响已修复的判定逻辑回归。

## 二、方法与基线

- **变异测试**：把 `src/core/decision.js`、`src/adapter/analysis/commands.js`、`src/adapter/evidence/inventory.js` 复制到 `tmp/mutant/`，逐个注入语义变异，运行对应测试文件；任一用例失败即判定“杀死”。为避免并行进程造成的时序抖动（全量并行跑时曾出现 `confirm↔allow` 的伪失败），每个变异体只运行**单个**对应测试文件、串行执行，且先确认该文件单独运行基线为 0 失败：
  - `target-policy.test.mjs`：67 通过 / 0 失败（复验 HEAD）
  - `target-command.test.mjs`：109 通过 / 0 失败（复验 HEAD）
  - `target-evidence.test.mjs`：71 通过 / 0 失败（复验 HEAD）
  - `target-host.test.mjs`：97 通过 / 0 失败（复验 HEAD）
- **覆盖率**：`node --test --experimental-test-coverage test/*.test.mjs`（设置 `DSH_RUNTIME_PATH`），读取 Node 内置报告。
- **弱断言扫描**：按 `test(...)` 代码块统计其全部断言；仅当块内没有任何结构性断言（结构化 `equal`、`deepEqual`、`throws` 等）时记为弱断言。分类：`match-only`（只有 `assert.match` 文案子串）、`changed-only`（只断言 `.changed` 布尔）、`isError-only`（只断言 `.isError`）。另统计依赖手写 `gitRun` 输出的用例块。

## 三、覆盖率表

基线运行 `node --test --experimental-test-coverage test/*.test.mjs`（修复后复验 HEAD，816 用例，0 失败）：

| 文件 | 行 % | 分支 % | 函数 % | 未覆盖关键行 |
| --- | ---: | ---: | ---: | --- |
| `src/core/decision.js` | 99.70 | 91.82 | 100.00 | 1203-1206（306、675-676 已补测覆盖） |
| `src/adapter/analysis/commands.js` | 92.25 | 84.34 | 96.03 | 多处稀有选项/包装/错误分支 |
| `src/adapter/analysis/commands-remote.js` | 92.86 | 75.50 | 96.19 | 大量稀有分支 |
| `src/adapter/analysis/index.js` | 86.60 | 68.53 | 96.43 | 39、65-66、101-102、111-123、175-177 等 |
| `src/adapter/analysis/cmd.js` | 87.61 | 69.44 | 100.00 | 31-32、37-39、57-59、87-89、95-97 |
| `src/adapter/analysis/program.js` | 90.48 | 76.67 | 100.00 | 106、132-133、152-171 |
| `src/adapter/analysis/program/common.js` | 95.88 | 50.00 | 100.00 | 81、91-92、96 |
| `src/adapter/analysis/program/js.js` | 82.78 | 72.30 | 94.44 | 大量 JS 语义分支 |
| `src/adapter/analysis/program/python.js` | 89.89 | 55.56 | 77.27 | 40-47、66、131、137-139、141、162-164、171-172 |
| `src/adapter/analysis/shell.js` | 100.00 | 85.33 | 72.73 | — |
| `src/adapter/analysis/shell/facts.js` | 97.55 | 74.67 | 100.00 | 88-90、148 |
| `src/adapter/analysis/shell/posix-parser.js` | 96.75 | 78.15 | 80.00 | 182-184、202-203、243-245 |
| `src/adapter/analysis/shell/wrappers.js` | 83.80 | 77.05 | 71.43 | 155-156、173-185、188-199、204-210、213-216 |
| `src/adapter/evidence/inventory.js` | 86.63 | 71.58 | 93.33 | fs 域错误分支 632-670、checkout/`git-state-scope` 探测 817-880 与 951-984、`.git` scope 803-806、walk 错误 389-432 |
| `src/adapter/evidence/index.js` | 95.33 | 73.75 | 96.55 | 163-165、237-238、262-264、380-383、426-428、436-437、464、478-480、486-487 |
| `src/adapter/evidence/git-proof.js` | 95.98 | 68.12 | 100.00 | 81-82、107-108、182-183、194-195 |
| `src/adapter/evidence/identity.js` | 66.05 | 41.94 | 69.23 | 50-52、75-100、115-122、138-150、159-174、188、198-215（最低） |
| `src/adapter/evidence/internal.js` | 100.00 | 79.41 | 100.00 | — |
| `src/adapter/mount-boundary.js` | 80.47 | 86.73 | 80.00 | 253-280、300-337 |
| 全部文件 | 92.50 | 79.95 | 94.59 | — |

**未覆盖的关键分支（需要补测）**

- `decision.js:1203-1206`：`decide` 内部异常兜底 `catch` 未覆盖（防御性路径，难以触发，可接受但应知情）。原审计基线的 `306`（未知平台折叠）与 `675-676`（非法 count→unreliable）已在复验 HEAD 补测覆盖。
- `inventory.js`：`domain:'fs'` 的 `fsProvider` 错误/缺省分支、`git checkout` 歧义 ref 与 `git-state-scope` 探测（817-880、951-984）大段未覆盖；`.git` 元数据 scope 记录 `803-806` 未覆盖。
- `identity.js`（66%/42%）与 `analysis/index.js`（68.5% 分支）：系统树身份匹配与执行分析分派分支覆盖偏低。

## 四、变异测试杀死率表

方法见第二节。**修复后复验（HEAD a6a6ae1）：21 个抽样变异体全部被杀死，杀死率 100%**。原始审计基线（HEAD cd6bd85）为 18/21（85.7%）；3 个存活变异 C6 / I1 / I3 经修复补齐测试后复验均已杀死（见下表“修复后复验”说明）。

| ID | 模块 | 注入的语义变异 | 运行测试 | 结果 | 失败用例数 |
| --- | --- | --- | --- | --- | ---: |
| D1 | decision | `ALLOW_THRESHOLD` 20→19 | target-policy | 杀死 | 1 |
| D2 | decision | allow 判定 `<=`→`<`（恰好 20 条改为 confirm） | target-policy / target-evidence | 杀死 | 复验 HEAD `target-policy` 已含恰好阈值边界用例（378-384：`ALLOW_THRESHOLD`→allow、`+1`→confirm），单元层即可杀死 |
| D3 | decision | 去掉 `catastrophic.git-history` 判定 | target-policy | 杀死 | 2 |
| D4 | decision | 去掉 `metadata` 命中跳过（元数据观察会 confirm） | target-policy | 杀死 | 1 |
| D5 | decision | `tightenOnly` 保护默认 true→false | target-policy | 杀死 | 5 |
| D6 | decision | `askTimeoutMs` 0 不再映射默认值 | target-policy | 杀死 | 1 |
| D7 | decision | 反转 `unobserved`（有未知区段当作完整） | target-policy | 杀死 | 4 |
| D8 | decision | 去掉不可靠 inventory 的 `execution.check-failed` | target-policy | 杀死 | 1 |
| D9 | decision | 去掉 `catastrophic.device` 身份处理 | target-policy | 杀死 | 3 |
| C1 | commands | 删除 POSIX 文件命令的 `--` 结束选项处理 | target-command | 杀死 | 1 |
| C2 | commands | 删除 `indexOnlyRestore` 分支（`git restore --staged` 变为破坏） | target-command | 杀死 | 1 |
| C3 | commands | `rm` 递归标志不再识别 | target-command | 杀死 | 4 |
| C4 | commands | `find … -delete` 不再进入删除模式 | target-command | 杀死 | 5 |
| C5 | commands | `ssh -R/-D` 隧道候选被丢弃 | target-command | 杀死 | 3（target-remote 未覆盖，由 target-command 杀死） |
| C6 | commands | 递归 `move-source` 不再产出 subtree | target-command | **杀死（修复后复验）** | 1（新增 `mv` 用例 `mv and Move-Item report recursive move-source targets` 杀死） |
| I1 | inventory | `COUNT_THRESHOLD` 21→20 | target-evidence / target-policy | **杀死（修复后复验）** | target-evidence 5；`evidence/index.js:47,54` 现引用常量（单源无漂移），改阈值即被测出（target-policy 用合成 inventory，0） |
| I2 | inventory | `restorePathsFromDetails` 去掉 checkout 的 `--` 处理 | target-evidence | 杀死 | 1 |
| I3 | inventory | `restorePathspecsFromArgs` 去掉 `--` 分隔符处理 | target-evidence | **杀死（修复后复验）** | 1（新增 `git restore -- -dashname treats a leading-dash token as a pathspec` 杀死） |
| I4 | inventory | `finalizeInventory` 失败不再降级为 `unreliable` | target-evidence | 杀死 | 3 |
| I5 | inventory | `noteFailure` 不再置 `failed` | target-evidence | 杀死 | 3 |
| I6 | inventory | `countFile` 阈值 `>=`→`>`（阈值处差 1） | target-evidence | 杀死 | 3 |

## 五、弱断言清单（按严重性）

复验 HEAD 扫描 775 个 `test(...)` 代码块：**弱断言（无结构性断言）15 个**，全部为 `match-only`（只断言文案子串）；`changed-only` 0、`isError-only` 0（结构性断言块 760 个）。相比审计基线（17 个）：`target-host.test.mjs:759` 已补结构化 `decision.kind`/`ruleId`、`redaction-runtime.test.mjs` 相应用例已结构化，故各减少 1。

另：**26 个用例块依赖手写 `gitRun` 输出**（`target-evidence.test.mjs` 24 个、`target-analysis.test.mjs` 2 个）。

| 严重性 | file:line | 类型 | 用例 | 通过的薄弱点 |
| --- | --- | --- | --- | --- |
| 高 | `target-host.test.mjs:743` | match-only | internal invariant faults all tell the user to report the rule id | 只校验文案含“report”，未断言 `decision.kind`/`ruleId`，分类错也可能通过 |
| 高 | `target-host.test.mjs:928` | match-only | plugin unload aborts the lifetime; the guard refuses afterwards | 只匹配拒绝文案子串，未断言拒绝原因/种类 |
| 高 | `target-host.test.mjs:943` | match-only | a cancelled guard refusal is a rendered fault block, not a single line | 只匹配 fault 文案，未校验结构化判定 |
| 高 | `target-host.test.mjs:1460` | match-only | the Git metadata flag is shown in human words when no destruction note exists | 只匹配“human words”文案，未断言 scope/flag 数据 |
| 中 | `target-policy.test.mjs:826` | match-only | an unknown internal fault points only at reporting it to the user | renderDecision 只匹配 1 条文案，未断言 ruleId/五段结构 |
| 中 | `target-policy.test.mjs:832` | match-only | the recheck/disposed/missing stages each carry their specific alternative | 只匹配各阶段替代文案 |
| 中 | `target-policy.test.mjs:855` | match-only | a fault names the real gap code instead of a crash/protocol guess (N4/R8) | 只匹配 gap code 文案 |
| 中 | `target-policy.test.mjs:882` | match-only | catastrophic.git-history offers concrete tag/branch alternatives | 只匹配替代文案子串 |
| 中 | `target-policy.test.mjs:922` | match-only | renderDecision: a GUARD_SCOPE_CHANGED stage replaces the generic effect and next | 只匹配 effect/next 文案 |
| 中 | `target-policy.test.mjs:935` | match-only | renderDecision: confirm block names the rule and lists scope | 只匹配 rule 名与 scope 文案，未断言 `decision.kind==='confirm'` |
| 中 | `target-policy.test.mjs:943` | match-only | renderDecision: bulk scope states at least 21 and never a precise total | 只匹配“at least 21”文案 |
| 中 | `target-policy.test.mjs:969` | match-only | renderDecision: check-failed block uses the stable id and execution category | 只匹配 stable id 文案 |
| 中 | `settings-client.test.mjs:32` | match-only | settings copies the native settings form and disables save until dirty | 对生成的 client 源码做正则匹配，运行时 UI 未验证 |
| 中 | `settings-client.test.mjs:47` | match-only | settings puts long explanations behind the info disclosure | 同上，静态源码匹配 |
| 低 | `client-approval.test.mjs:198` | match-only | the client half never requires a Harness Client package and keeps token-only styles | 静态约束（禁用 Harness Client 导入/硬编码颜色）本身就是文案级契约，弱但符合意图 |

**判断**：高危 4 条（原 5 条中 `target-host:759` 已修复为结构化断言）集中在 `target-host` 的“渲染块”断言——只验证文案，未断言决策种类/rule id/scope 数据，若判定层把某类拒绝误归类，文案仍可能命中子串而通过。中危的 `renderDecision` 组同理（8 条）；`target-host:759` 已补 `assert.equal(decision.kind,'deny')`+`ruleId`，可作为其余渲染断言修补样板。

**依赖手写 `gitRun`（26 块）**：`target-evidence` 的 git 用例把 `git status --porcelain` / `rev-parse` 等输出以 `gitRun: async () => ({ stdout: ... })` 直接注入。它们证明“解析与计数逻辑对给定 git 输出正确”，但不证明真实 `git` 二进制在各平台/版本下的输出形状被正确消费，也未验证命令装配本身。

## 六、`verify/corpus-replay.mjs` 复跑分析（复验 HEAD a6a6ae1）

复跑命令与结果：

```
node verify/corpus-replay.mjs test/fixtures/review-corpus/credential-cases.json tmp/corpus2.json
→ { total: 100, checked: 45, skipped: 55, mismatched: 0, strict: 42, basic: 3, kindsChecked: 22,
    commandCases: { total: 51, inScope: 0 } }
```

语料组成：`commandCases: 51`、`textCases: 100`；其 `expectedChangedLegend` 明确 `unverified` 表示“设计未给确定答案，不得据此断言实现正确或错误”。

- **现在验什么（a6a6ae1 已升级，较审计基线 cd6bd85 明显增强）**：对 45 条带布尔 `expectedChanged` 的文本用例，除比较 `changed` 外，`expectedChanged=true` 还验证：遮罩后不含可识别残留（`redactText(遮罩结果).changed===false`）、长度收缩、原始片段未被保留、非凭据骨架一致，并核对 `kinds` 列表（22 条带 `expectedKinds` 的用例做集合核对）；`expectedChanged=false` 验证原文不变（`not-equal`）。结果为 42 条 `strict` + 3 条 `basic`。
- **仍漏什么**：
  1. 55/100 文本用例因“无独立判据”被跳过（`not-run`），仅 45% 用例有可核验断言。
  2. `commandCases`（51 条）不在脚本范围（`inScope: 0`），命令级判定交给 target policy 套件。
  3. 仅作用于 `redactText`（core），不覆盖 Native/PTC 运行时与各出口通道（另由 `redaction-runtime.test.mjs` 覆盖，需 `DSH_RUNTIME_PATH`）。
  4. 无精确 span 时以“子序列/骨架”近似校验，属较弱判据。

**结论**：修复版 `corpus-replay` 已是“遮罩位标志 + 残留/kinds/骨架”的较强回归网，能拦住“遮错了/留尾巴/类型不符”；主要剩余缺口是覆盖率（55 条跳过、51 条命令用例不在范围），而非机制缺失。

## 七、最小改进建议（针对现有用例，不写代码修复）

1. **补阈值边界的行为断言**：在 `target-policy.test.mjs` 增加 `count === ALLOW_THRESHOLD`（allow）与 `count === ALLOW_THRESHOLD + 1`（confirm `data.delete.bulk`）的结构化断言（`decision.kind` + `ruleId`），覆盖 `ALLOW_THRESHOLD` 与 `<=` 两处语义。 **（已修复：复验 HEAD `target-policy` 378-384 已含恰好阈值边界用例）**
2. **补 `decision.js` 未覆盖分支**：新增“非法 count→`unreliable`→`check-failed`”与“未知平台折叠”用例。 **（已修复：复验 HEAD 已覆盖 306/675-676；仅 1203-1206 防御性路径未覆盖）**
3. **补 `inventory.js`**：为 `domain:'fs'` 的 `fsProvider` 缺失/`stat` 抛错/`other` 形态补用例；为 `git checkout <operand>` 歧义 ref 探测的 `unknown`（fail-closed）与 `not-ref` 两条路径补用例（覆盖 817-880）。
4. **升级高危弱断言**：`target-host` 的渲染块用例（原 5 个；`759` 已修复，剩 4 个）在 `assert.match` 之外，追加 `assert.equal(decision.kind,...)` 与 `assert.equal(decision.ruleId,...)`，把文案断言变成“行为+文案”双断言。
5. **renderDecision 用例**：为 allow 补 `assert.equal(renderDecision(decision), null)`；为 deny/confirm 补“块以 rule id/类别开头”的结构断言，避免只靠子串。
6. **gitRun 用例**：至少保留 1–2 个真实 `git`（在临时 `git init` 仓库上）的 restore/checkout 计数集成用例，或显式标注“手写 git 输出是对上游约定的假设”这一边界。
7. **扩展 corpus-replay**：**已部分修复**——现校验“残留/kinds/骨架”，但仍有 55/100 条被跳过、51 条 commandCases 不在范围；建议为可判定的 55 条补独立判据，并逐步纳入命令用例。
8. **已完成**：原存活变异 C6/I1/I3 的定向回归已补齐，复验 21/21 全部杀死，无存活变异体。
9. **补 `mv` / 递归 `move-source` 用例（已完成）**：新增 `mv and Move-Item report recursive move-source targets` 与映射用例，C6 已被杀死。
10. **消除阈值重复（已完成）**：`evidence/index.js:47,54` 现引用 `COUNT_THRESHOLD` 作为默认 `threshold`，单源无漂移；I1 复验被杀死。

## 八、未验证项与限制

- 变异测试为**抽样**（21 个），不是穷举；同文件其他语义点可能仍无覆盖。
- 原始基线（HEAD cd6bd85）的 3 个存活变异 C6/I1/I3 已在复验 HEAD（a6a6ae1）重新注入对应测试并确认全部被杀死；其余变异沿用原判定（杀死）。本次复验为只读，未改动工作区源码/测试。
- 全量并行运行（`node --test test/*.test.mjs`）在本机高负载下出现过时序相关的伪失败（`confirm` 与 `allow` 抖动），说明**部分集成用例对机器负载敏感**；本报告所有判定均在单文件串行、低负载下完成。
- 审计基线（`cd6bd85`）之后仓库前进至 `a6a6ae1`（“重建测试体系并补齐强度缺口”）；本报告第四节的 C6/I1/I3 复验、第三节覆盖率、第五节弱断言均为在 `a6a6ae1` 重新执行的结果。`test/acceptance/`、`test/oracle/` 两个子目录不在 `test/*.test.mjs` 口径内，本报告未纳入。
- `DSH_RUNTIME_PATH` 的真实运行时用例（Native/PTC）已在本机跑通，但依赖本机安装的 `0.2.2-rc.2`，不代表其它环境。
