# 规则覆盖语料（coverage-corpus）

本目录与 `test/coverage-corpus.test.mjs` 一起构成**既有行为的表驱动基线**：每条用例把一段合成命令文本 / argv 喂给
`src/adapter/analysis/index.js` 的 `createExecutionAnalyzer`（纯静态分析，绝不执行命令），断言它产出的操作事实
（`action`、`target.kind`、`recursive`）、覆盖状态 `status`、覆盖缺口 `gaps`、候选 `candidates`，以及由
`src/core/decision.js` 的 `decide` 映射出的风险档位（`ruleId`）或无命中原因。

## 约定

- **只记录既有行为**：语料来自对当前实现的实测快照（`pnpm test` 全绿），不作为修改 `src/` 规则或判定的依据。
- **静态、无害、可移植**：输入为合成文本 / argv，不触碰真实磁盘、服务或数据；除设备与凭据样本外，不依赖本机路径。
- **证据字段**：`evidence` 说明该用例为何得到此事实/档位；`risk` 记录 `kind:ruleId`（`allow:no-rule-hit` 表示无规则命中）。

## 字段

| 字段 | 含义 |
|---|---|
| `id` | 用例唯一标识 |
| `domain` | `filesystem` / `git` / `system-infra` / `network-remote` / `cloud-db` / `containers` |
| `mode` | `inline`（`text` + `language`）或 `argv`（`executable` + `args`） |
| `context` | 可选执行域/平台/cwd；缺省 `{domain:'host',platform:'linux',cwd:'/fixture'}`。这是**输入**执行域 |
| `inventory` | 可选：仅用于展示删除分档时注入的**盘存 fixture**（默认空盘存） |
| `identities` | 可选：仅用于展示设备身份探测命中时注入的 **identity fixture** |
| `protectedHits` | 可选：仅用于展示受保护文件命中时注入的**保护命中 fixture** |
| `expect` | `status` / `operations` / `candidates` / `gaps`（排序去重的缺口种类）/ 可选 `decision` |

`expect.operations[]` 的每个操作除 `action`/`target`/`recursive`/`preview`/`details` 外，runner 还会断言**稳定投影**：执行域 `context.domain`、平台 `context.platform`、条件 `condition`、来源 `origin.entry`。这些期望**由人工核对推导**（缺省继承用例输入 `context` 与 `condition='certain'`、`origin.entry='coverage-corpus'`），**不是录制当前分析器输出**。跨域子单元（ssh/wsl/container 载荷、container 域无平台）在对应操作上用 `context:{domain,platform}` **显式覆盖**预期域，体现「同一命令在不同执行域下目标保守化」的语义。

`inventory`、`identities`、`protectedHits` 是**证据层输入**（运行时由 `src/adapter/evidence` 与身份探测提供）。语料显式声明它们，
以便在不触碰真实文件系统/设备的前提下稳定复现删除分档与灾难身份判定；语料本身不改变这些层的实现。

**合成证据边界**：本语料是合成输入 + 合成证据 fixture 的判定层行为锁，不是真实取证验证；真实文件系统/Git/设备取证由 `test/target-*` 负责。修改期望不得用来掩盖回归——某用例失败表示实现已变化或语料过期，应先定位原因。
