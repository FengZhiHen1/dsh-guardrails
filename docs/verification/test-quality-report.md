# dsh-guardrails 测试强度审计报告

- 仓库：`E:\Project\DSH_Plugins\plugins\dsh-guardrails`，HEAD `cd6bd85`
- 审计范围：27 个顶层测试文件（`test/*.test.mjs`）、807 个用例；重点量化 `src/core/decision.js`、`src/adapter/analysis/*`、`src/adapter/evidence/*`
- 方法：变异测试抽样 + Node 内置覆盖率 + 弱断言扫描 + `verify/corpus-replay.mjs` 复跑
- 约束遵守：全部实验在 `tmp/` 源码副本中进行，未改动工作区源码/测试；未提交、未升版本、未打 tag
- 运行时锚点：`DSH_RUNTIME_PATH` 指向 `0.2.2-rc.2` 的 `@deepseek-ai/dsh/package.json`（`.../node_modules/.pnpm/@deepseek-ai+dsh@0.2.2-rc.2_*/node_modules/@deepseek-ai/dsh/package.json`）

## 一、结论

**这套测试能证明什么**：决策核心 `src/core/decision.js` 的测试强度高。21 个抽样变异体中 18 个被杀死（85.7%）；灾难性身份优先级（D3/D9）、受保护项（D4/D5）、配置保护回退（D5/D6）、执行检查失败与不可靠 inventory 的拒绝（D7/D8）、阈值越界与删除计数（I2/I4/I5/I6）等关键语义都有能失败的用例兜底。`commands.js` 的常见破坏形态（`rm` 递归、`find -delete`、`git restore --staged`、ssh 隧道、`--` 选项）也基本被杀死。

**这套测试不能证明什么（本次已证实）**：

1. **`mv` 完全无测试**：`src/adapter/analysis/commands.js` 的 `mv`（`move-source`）分支没有任何用例；递归 `move-source` 变异（C6）存活，且全仓检索不到一条 `mv` 用例。移动类删除的判定实际上未被验证。
2. **恰好 20 条 allow 边界在单元层未覆盖**：`target-policy.test.mjs` 只有 `count:21` 的越界用例，`<=`→`<` 变异（D2）在单元文件存活，只因 `target-evidence.test.mjs` 的 `restore at the allow threshold` 集成用例才发现。边界回归依赖单个集成用例。
3. **`COUNT_THRESHOLD` 是死导出**：`inventory.js` 导出的 `COUNT_THRESHOLD` 未被任何代码引用，真实默认阈值写死在 `src/adapter/evidence/index.js:54` 的 `threshold: 21`。变异它（I1）无法被杀死，且两处数值可无声漂移。
4. **遮罩正确性无验收**：`corpus-replay` 只校验“是否发生遮罩”的布尔（45/100 有判据），不校验遮罩文本/是否残留尾巴。
5. **渲染类用例偏弱**：17 个只断言文案子串的用例（`target-host` 5 个高危），决策种类/rule id 未被断言。

**总体判断**：核心判定逻辑的回归网足够密，可作为“语义回归”的可信门禁；但“移动删除（mv）”“阈值精确边界”“遮罩正确性”“渲染块的结构化判定”是**看起来绿、实际未被证明**的四类区域，需按第七节补测后才可宣称端到端可信。

## 二、方法与基线

- **变异测试**：把 `src/core/decision.js`、`src/adapter/analysis/commands.js`、`src/adapter/evidence/inventory.js` 复制到 `tmp/mutant/`，逐个注入语义变异，运行对应测试文件；任一用例失败即判定“杀死”。为避免并行进程造成的时序抖动（全量并行跑时曾出现 `confirm↔allow` 的伪失败），每个变异体只运行**单个**对应测试文件、串行执行，且先确认该文件单独运行基线为 0 失败：
  - `target-policy.test.mjs`：64 通过 / 0 失败（0.2s）
  - `target-command.test.mjs`：107 通过 / 0 失败（2.4s）
  - `target-remote.test.mjs`：67 通过 / 0 失败（11.8s）
  - `target-evidence.test.mjs`：69 通过 / 0 失败（约 1s，当前 HEAD）
- **覆盖率**：`node --test --experimental-test-coverage test/*.test.mjs`（设置 `DSH_RUNTIME_PATH`），读取 Node 内置报告。
- **弱断言扫描**：按 `test(...)` 代码块统计其全部断言；仅当块内没有任何结构性断言（结构化 `equal`、`deepEqual`、`throws` 等）时记为弱断言。分类：`match-only`（只有 `assert.match` 文案子串）、`changed-only`（只断言 `.changed` 布尔）、`isError-only`（只断言 `.isError`）。另统计依赖手写 `gitRun` 输出的用例块。

## 三、覆盖率表

基线运行 `node --test --experimental-test-coverage test/*.test.mjs`（当前 HEAD，807 用例，0 失败）：

| 文件 | 行 % | 分支 % | 函数 % | 未覆盖关键行 |
| --- | ---: | ---: | ---: | --- |
| `src/core/decision.js` | 99.47 | 91.38 | 100.00 | 306、675-676、1203-1206 |
| `src/adapter/analysis/commands.js` | 91.50 | 83.38 | 95.24 | 多处稀有选项/包装/错误分支（2588-2591 等） |
| `src/adapter/analysis/commands-remote.js` | 92.86 | 75.50 | 96.19 | 大量稀有分支 |
| `src/adapter/analysis/index.js` | 86.60 | 68.53 | 96.43 | 39、65-66、101-102、111-123、175-177 等 |
| `src/adapter/analysis/cmd.js` | 87.61 | 69.44 | 100.00 | 31-32、37-39、57-59、87-89、95-97 |
| `src/adapter/analysis/program.js` | 98.41 | 80.70 | 100.00 | 106、132-133 |
| `src/adapter/analysis/program/common.js` | 95.88 | 50.00 | 100.00 | 81、91-92、96 |
| `src/adapter/analysis/program/js.js` | 82.78 | 72.30 | 94.44 | 大量 JS 语义分支 |
| `src/adapter/analysis/program/python.js` | 89.89 | 55.56 | 77.27 | 40-47、66、131、137-139、141、162-164、171-172 |
| `src/adapter/analysis/shell.js` | 100.00 | 85.33 | 72.73 | — |
| `src/adapter/analysis/shell/facts.js` | 97.55 | 74.67 | 100.00 | 88-90、148 |
| `src/adapter/analysis/shell/posix-parser.js` | 96.75 | 78.15 | 80.00 | 182-184、202-203、243-245 |
| `src/adapter/analysis/shell/wrappers.js` | 83.80 | 77.05 | 71.43 | 155-156、173-185、188-199、204-210、213-216 |
| `src/adapter/evidence/inventory.js` | 86.63 | 72.02 | 93.33 | fs 域错误分支 632-670、checkout/`git-state-scope` 探测 817-880 与 951-984、`.git` scope 803-806、walk 错误 389-432 |
| `src/adapter/evidence/index.js` | 95.33 | 74.21 | 96.55 | 163-165、237-238、262-264、380-383、426-428、436-437、464、478-480、486-487 |
| `src/adapter/evidence/git-proof.js` | 95.98 | 68.12 | 100.00 | 81-82、107-108、182-183、194-195 |
| `src/adapter/evidence/identity.js` | 66.05 | 41.94 | 69.23 | 50-52、75-100、115-122、138-150、159-174、188、198-215（最低） |
| `src/adapter/evidence/internal.js` | 100.00 | 79.41 | 100.00 | — |
| `src/adapter/mount-boundary.js` | 80.47 | 86.73 | 80.00 | 253-280、300-337 |
| 全部文件 | 92.51 | 79.80 | 94.40 | — |

**未覆盖的关键分支（需要补测）**

- `decision.js:675-676`：`readInventory` 的“非法/非有限 count → `kind='unreliable'`”分支未被任何用例触发。这是“不能证明安全就必须拒绝”的关键降级路径。
- `decision.js:306`：`foldsCase` 的“未知平台字符串 → 折叠（true）”回退分支未覆盖。
- `decision.js:1203-1206`：`decide` 内部异常兜底 `catch` 未覆盖（防御性路径，难以触发，可接受但应知情）。
- `inventory.js`：`domain:'fs'` 的 `fsProvider` 错误/缺省分支、`git checkout` 歧义 ref 探测（`checkoutRefState`/`observeCheckoutAmbiguous`）大段未覆盖；`.git` 元数据 scope 记录 `803-806` 未覆盖。
- `identity.js`（66%/42%）与 `analysis/index.js`（68.5% 分支）：系统树身份匹配与执行分析分派分支覆盖偏低。

## 四、变异测试杀死率表

方法见第二节。共 21 个变异体，18 个被杀死（**85.7%**）；3 个存活中，2 个是等价变异（不改变可观察行为），1 个为真实测试缺口（`mv` 无任何用例）。

| ID | 模块 | 注入的语义变异 | 运行测试 | 结果 | 失败用例数 |
| --- | --- | --- | --- | --- | ---: |
| D1 | decision | `ALLOW_THRESHOLD` 20→19 | target-policy | 杀死 | 1 |
| D2 | decision | allow 判定 `<=`→`<`（恰好 20 条改为 confirm） | target-policy / target-evidence | 杀死 | 1（target-policy 单元未覆盖恰好 20 边界，由 target-evidence 集成用例 `restore at the allow threshold` 杀死） |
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
| C6 | commands | 递归 `move-source` 不再产出 subtree | target-command | **存活** | 0（全仓无任何 `mv` 用例，真实缺口） |
| I1 | inventory | `COUNT_THRESHOLD` 21→20 | target-evidence | **存活（等价）** | 0（该导出未被任何代码引用，真实默认在 `evidence/index.js:54`） |
| I2 | inventory | `restorePathsFromDetails` 去掉 checkout 的 `--` 处理 | target-evidence | 杀死 | 1 |
| I3 | inventory | `restorePathspecsFromArgs` 去掉 `--` 分隔符处理 | target-evidence | **存活（近似等价）** | 0（仅对 `--` 后以 `-` 开头的 pathspec 才有差异，现有用例均为普通名） |
| I4 | inventory | `finalizeInventory` 失败不再降级为 `unreliable` | target-evidence | 杀死 | 3 |
| I5 | inventory | `noteFailure` 不再置 `failed` | target-evidence | 杀死 | 3 |
| I6 | inventory | `countFile` 阈值 `>=`→`>`（阈值处差 1） | target-evidence | 杀死 | 3 |

## 五、弱断言清单（按严重性）

扫描 765 个 `test(...)` 代码块：**结构性断言 748 个**、**弱断言（无结构性断言）17 个**，全部为 `match-only`（只断言文案子串）；`changed-only` 0 个（`redaction.test.mjs:22/25` 的 `.changed` 断言同时配有 `assert.equal(masked.text,...)` 与 `assert.deepEqual(masked.kinds,...)`，属强断言）；`isError-only` 0 个（单独的 `isError` 断言总是伴随 `counter`/`approvalRequests` 等结构化断言）。

另：**24 个用例块依赖手写 `gitRun` 输出**（`target-evidence.test.mjs` 22 个、`target-analysis.test.mjs` 2 个）。

| 严重性 | file:line | 类型 | 用例 | 通过的薄弱点 |
| --- | --- | --- | --- | --- |
| 高 | `target-host.test.mjs:743` | match-only | internal invariant faults all tell the user to report the rule id | 只校验文案含“report”，未断言 `decision.kind`/`ruleId`，分类错也可能通过 |
| 高 | `target-host.test.mjs:759` | match-only | a git-evidence check failure is a rendered recovery block, not an internal error | 只匹配渲染块文案，未断言决策种类与 rule id |
| 高 | `target-host.test.mjs:925` | match-only | plugin unload aborts the lifetime; the guard refuses afterwards | 只匹配拒绝文案子串，未断言拒绝原因/种类 |
| 高 | `target-host.test.mjs:939` | match-only | a cancelled guard refusal is a rendered fault block, not a single line | 只匹配 fault 文案，未校验结构化判定 |
| 高 | `target-host.test.mjs:1455` | match-only | the Git metadata flag is shown in human words when no destruction note exists | 只匹配“human words”文案，未断言 scope/flag 数据 |
| 中 | `target-policy.test.mjs:790` | match-only | an unknown internal fault points only at reporting it to the user | renderDecision 只匹配 1 条文案，未断言 ruleId/五段结构 |
| 中 | `target-policy.test.mjs:796` | match-only | the recheck/disposed/missing stages each carry their specific alternative | 只匹配各阶段替代文案 |
| 中 | `target-policy.test.mjs:819` | match-only | a fault names the real gap code instead of a crash/protocol guess (N4/R8) | 只匹配 gap code 文案 |
| 中 | `target-policy.test.mjs:846` | match-only | catastrophic.git-history offers concrete tag/branch alternatives | 只匹配替代文案子串 |
| 中 | `target-policy.test.mjs:886` | match-only | renderDecision: a GUARD_SCOPE_CHANGED stage replaces the generic effect and next | 只匹配 effect/next 文案 |
| 中 | `target-policy.test.mjs:899` | match-only | renderDecision: confirm block names the rule and lists scope | 只匹配 rule 名与 scope 文案，未断言 `decision.kind==='confirm'` |
| 中 | `target-policy.test.mjs:907` | match-only | renderDecision: bulk scope states at least 21 and never a precise total | 只匹配“at least 21”文案 |
| 中 | `target-policy.test.mjs:933` | match-only | renderDecision: check-failed block uses the stable id and execution category | 只匹配 stable id 文案 |
| 中 | `redaction-runtime.test.mjs:327` | match-only | real ToolRuntime admits real tool shapes within the raised scan bounds | 仅 `isError`+文案匹配，未校验出口 value/遮罩正确性 |
| 中 | `settings-client.test.mjs:32` | match-only | settings copies the native settings form and disables save until dirty | 对生成的 client 源码做正则匹配，运行时 UI 未验证 |
| 中 | `settings-client.test.mjs:47` | match-only | settings puts long explanations behind the info disclosure | 同上，静态源码匹配 |
| 低 | `client-approval.test.mjs:198` | match-only | the client half never requires a Harness Client package and keeps token-only styles | 静态约束（禁用 Harness Client 导入/硬编码颜色）本身就是文案级契约，弱但符合意图 |

**判断**：高危 5 条集中在 `target-host` 的“渲染块”断言——它们验证的是输出文案，真实的行为契约（决策种类、rule id、scope 数据）没有断言，若判定层把某类拒绝误归为另一类，文案里仍可能命中子串而通过。中危的 `renderDecision` 组属于“渲染即契约”，但当渲染断言不附带 `decision.kind`/`ruleId` 时，错误决策仍能渲染出含子串的块。

**依赖手写 `gitRun`（24 块）**：`target-evidence` 的 git 用例把 `git status --porcelain` / `rev-parse` 等输出以 `gitRun: async () => ({stdout: '...'})` 直接注入（例如 `target-evidence.test.mjs:423/439/455/478/498/531/550/569/587/604/843/866/886/903/921/945/1030` 等）。它们证明“解析与计数逻辑对给定 git 输出正确”，但不证明真实 `git` 二进制在各平台/版本下的输出形状被正确消费，也未验证命令装配本身。

## 六、`verify/corpus-replay.mjs` 复跑分析

复跑命令与结果：

```
node verify/corpus-replay.mjs test/fixtures/review-corpus/credential-cases.json tmp/corpus-report.json
→ { total: 100, checked: 45, skipped: 55, mismatched: 0 }
```

语料组成：`commandCases: 51`、`textCases: 100`；其 `expectedChangedLegend` 明确 `unverified` 表示“设计未给确定答案，不得据此断言实现正确或错误”。

- **只验什么**：对 `textCases` 中带布尔 `expectedChanged` 的 45 条，调用 `redactText(text)`，仅比较 **`changed` 布尔**是否与 `expectedChanged` 一致。它只能证明“是否发生了遮罩”这一位信息，其中 `expectedChanged=false` 的用例还能证“不误报”。
- **漏什么**：
  1. 不校验遮罩后的 **文本/值**——不检查是否整段替换、是否残留前后缀、`kinds` 是否正确。“遮罩发生但遮错了/留了尾巴”不会被发现。
  2. 不校验 `redactText` 之外的出口（Native/PTC 运行时、value 通道、content 通道）——这些只在设置 `DSH_RUNTIME_PATH` 的 `redaction-runtime.test.mjs` 里覆盖。
  3. 完全不消费 `commandCases`（51 条）：命令级凭据/破坏判定不在本脚本范围。
  4. 55/100 文本用例因“无独立判据”被跳过，只有 45% 用例提供了可核验断言；`corpus.test.mjs` 仅额外断言 `checked>0`、`mismatched==0`、id 唯一。

**结论**：`corpus-replay` 是“遮罩位标志的回归网”，不是“遮罩正确性的验收”。它能拦住“该遮罩却没遮/不该遮却遮”的粗粒度回归，不能证明泄密面已被消除。

## 七、最小改进建议（针对现有用例，不写代码修复）

1. **补阈值边界的行为断言**：在 `target-policy.test.mjs` 增加 `count === ALLOW_THRESHOLD`（allow）与 `count === ALLOW_THRESHOLD + 1`（confirm `data.delete.bulk`）的结构化断言（`decision.kind` + `ruleId`），覆盖 `ALLOW_THRESHOLD` 与 `<=` 两处语义。
2. **补 `decision.js` 未覆盖分支**：新增“非法 count（NaN/负数/超 MAX_SAFE_INTEGER）→ inventory `unreliable` → `execution.check-failed`”用例（覆盖 675-676）；新增未知平台字符串折叠用例（306）。
3. **补 `inventory.js`**：为 `domain:'fs'` 的 `fsProvider` 缺失/`stat` 抛错/`other` 形态补用例；为 `git checkout <operand>` 歧义 ref 探测的 `unknown`（fail-closed）与 `not-ref` 两条路径补用例（覆盖 817-880）。
4. **升级高危弱断言**：`target-host` 的 5 个渲染块用例在 `assert.match` 之外，追加 `assert.equal(decision.kind,...)` 与 `assert.equal(decision.ruleId,...)`，把文案断言变成“行为+文案”双断言。
5. **renderDecision 用例**：为 allow 补 `assert.equal(renderDecision(decision), null)`；为 deny/confirm 补“块以 rule id/类别开头”的结构断言，避免只靠子串。
6. **gitRun 用例**：至少保留 1–2 个真实 `git`（在临时 `git init` 仓库上）的 restore/checkout 计数集成用例，或显式标注“手写 git 输出是对上游约定的假设”这一边界。
7. **扩展 corpus-replay**：对 45 条已校验用例追加“输出不含原凭据子串”的断言；对可判定的 55 条尽快补独立判据，提高有判据覆盖率。
8. 针对第四节中**存活**的变异体补充定向回归（见下节“未验证项”若存在存活项）。
9. **补 `mv` / 递归 `move-source` 用例**（对应存活变异 C6）：`commands.js` 的 `mv` 分支当前**零覆盖**。至少新增 `mv -r src/ dst/` 应产出 `move-source` subtree 并经 `data.move.source`/`data.delete.*` 分档的用例。
10. **消除阈值重复**：`inventory.js` 的 `COUNT_THRESHOLD` 是死导出（真实默认在 `evidence/index.js:54`）。让默认 `threshold` 引用该常量（或删除导出），并加一条“默认阈值=21”断言，防止两处数值无声漂移。

## 八、未验证项与限制

- 变异测试为**抽样**（21 个），不是穷举；同文件其他语义点可能仍无覆盖。
- 每个变异体先跑其“主对应文件”；若怀疑被其它文件覆盖，再对覆盖文件复跑确认（D2 由 `target-evidence` 杀死、C5 由 `target-command` 杀死，均已在表中标注）。只有真正无任何覆盖的（C6）或等价变异（I1、I3）才判为存活。
- 全量并行运行（`node --test test/*.test.mjs`）在本机高负载下出现过时序相关的伪失败（`confirm` 与 `allow` 抖动），说明**部分集成用例对机器负载敏感**；本报告所有判定均在单文件串行、低负载下完成。
- 审计期间工作区 HEAD 发生了前进（`inventory.js` 新增 `git-state-scope` 分支、`target-evidence.test.mjs` 新增 1 个用例，`test/acceptance`、`test/oracle` 出现新目录）。本报告的覆盖率与变异结论均已基于**当前** HEAD 重新执行；`test/acceptance/`、`test/oracle/` 两个子目录不在 `test/*.test.mjs` 口径内，本报告未纳入。
- `DSH_RUNTIME_PATH` 的真实运行时用例（Native/PTC）已在本机跑通，但依赖本机安装的 `0.2.2-rc.2`，不代表其它环境。
