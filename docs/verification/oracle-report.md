# guardrails 差分 Oracle 验证报告

> **历史快照，非当前事实。** 本文件是特定提交上的验证证据记录，行为结论只反映当时实现（源码现已迁移到 TypeScript，文件名为 `.ts`）；当前验收证据以 `pnpm verify`/`pnpm test` 与最新验证记录为准，设计见 [dsh-guardrails 文档入口](../README.md) 与目标契约文档。正文按原文保留，不再续写更正。

## 目的

用**差分 oracle** 检验 `dsh-guardrails` 的判定与真实 git/文件系统效果是否一致：
同一输入下，比较「guardrails 判定（allow / confirm / deny + 影响清单）」与「真实
只读探测得到的实际影响」，不一致即记为缺陷。

- 对照规则：`allow` ⟺ 真实影响 ≤ 20 条且非灾难；`confirm` ⟺ 影响 > 20 条或高风险
  （非灾难）；`deny` ⟺ 灾难形态（git 历史 / .git 元数据 / 设备 / OS 根等）。
- 真值来源：真实 `git` 只读命令（`status --porcelain -uno`、`clean -n -d [-x]`、
  `rev-parse --verify`、`ls-remote`）与只读文件系统枚举；**被测命令从不执行**。
- guardrails 侧：`createExecutionAnalyzer → collectEvidence → decide → renderDecision`
  纯函数管线，对同一 argv / 内联文本求判定。

## 环境与时间

| 项 | 值 |
| --- | --- |
| 平台 | `win32`（Windows NT 10.0.26300） |
| node | v24.12.0 |
| git | 2.52.0.windows.1 |
| 运行日期 | 2026-12-03 |

## 产物

| 文件 | 作用 |
| --- | --- |
| `tools/oracle/run-oracle.mjs` | 可执行矩阵 runner（固定 fixture、只读真值、纯函数判定、JSON+退出码） |
| `test/oracle/oracle.test.mjs` | `node:test` 关键子集（18 单元格），断言无 mismatch + allow 侧专项 |
| `docs/verification/oracle-report.md` | 本报告 |

## 运行命令与耗时

| 命令 | 结果 | 耗时 |
| --- | --- | --- |
| `node tools/oracle/run-oracle.mjs` | 31 单元格，**31 一致 / 0 mismatch**，退出码 0 | 矩阵本体 7.95 s（含进程启动约 9.9 s） |
| `node --test test/oracle/oracle.test.mjs` | 7 用例全通过（18 单元格子集 + 回归用例） | 8.63 s |
| `node tools/oracle/run-oracle.mjs --filter checkout-force` | 单格复核，confirm `data.git.restore` | < 3 s |

> runner 每个单元格在 `%TEMP%` 建一次性 git 仓库 / 文件树（由固定 fixture 复制隔离），
> 运行结束即删除；全程不触碰真实工作区，不修改 `src/`，不提交 / 不升版本 / 不打 tag。

## 矩阵覆盖

共 **31 个单元格**，家族分布：

| 家族 | 单元格数 | 覆盖选项 |
| --- | --- | --- |
| git restore | 6 | 裸路径 / `--` / `--staged` / `--source` / `.` / 干净路径 |
| git checkout | 5 | 裸路径 / ref / `--` / `-f` / `-b` |
| git clean | 3 | `-n`（预览）/ `-fd` / `-fdx` |
| git rm | 2 | `--cached` / 普通 |
| git reset | 1 | `--hard` |
| git branch | 1 | `-D` |
| git tag | 1 | `-d` |
| git push | 4 | tag ref / 裸名(分支) / 分支 ref / `--force` |
| 文件删除（PowerShell） | 4 | ≤20 / >20 / 目录 / 通配 |
| 文件移动（PowerShell） | 4 | ≤20 / >20 / 目录 / 通配 |

固定 fixture：`apps/` 30 个已修改的已跟踪文件、`lib/` 与 `docsdir/` 干净、5 个未跟踪
文件、2 个被 `.gitignore` 忽略文件、`feature` 分支、`v1` 标签，以及裸 `origin` 远程
（含 `main`、`release` 分支与 `v1` 标签）。

判定分布：allow 15 / confirm 12 / deny 4。

## 完整矩阵表

| # | 家族 | 命令 | 选项 | 真值(条数) | guardrails | 规则 | 一致 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | git-restore | `git restore apps` | 裸路径 | confirm(30) | confirm | data.git.restore | yes |
| 2 | git-restore | `git restore -- apps` | `--` | confirm(30) | confirm | data.git.restore | yes |
| 3 | git-restore | `git restore --staged apps` | `--staged` | allow(0) | allow | - | yes |
| 4 | git-restore | `git restore --source HEAD~1 apps` | `--source` | confirm(30) | confirm | data.git.restore | yes |
| 5 | git-restore | `git restore .` | `.` | confirm(30) | confirm | data.git.restore | yes |
| 6 | git-restore | `git restore lib` | 干净路径 | allow(0) | allow | data.git.restore | yes |
| 7 | git-checkout | `git checkout apps` | 裸路径(非 ref) | confirm(30) | confirm | data.git.restore | yes |
| 8 | git-checkout | `git checkout feature` | ref | allow(0) | allow | data.git.restore | yes |
| 9 | git-checkout | `git checkout -- apps` | `--` | confirm(30) | confirm | data.git.restore | yes |
| 10 | git-checkout | `git checkout -f feature` | `-f` | confirm(30) | confirm | data.git.restore | yes（修复后） |
| 11 | git-checkout | `git checkout -b oracle-newbr` | `-b` | allow(0) | allow | - | yes |
| 12 | git-clean | `git clean -n` | `-n`(预览) | allow(0) | allow | - | yes |
| 13 | git-clean | `git clean -fd` | `-fd` | allow(5) | allow | data.git.clean | yes |
| 14 | git-clean | `git clean -fdx` | `-fdx` | allow(7) | allow | data.git.clean | yes |
| 15 | git-rm | `git rm --cached lib/b.js` | `--cached` | allow(0) | allow | - | yes |
| 16 | git-rm | `git rm lib/b.js` | 普通 | allow(1) | allow | data.delete.ordinary | yes |
| 17 | git-reset | `git reset --hard` | `--hard` | deny(30) | deny | catastrophic.git-history | yes |
| 18 | git-branch | `git branch -D feature` | `-D` | confirm(0) | confirm | data.git.restore | yes |
| 19 | git-tag | `git tag -d v1` | `-d` | allow(0) | allow | - | yes |
| 20 | git-push | `git push --delete origin refs/tags/v1` | tag ref | allow(0) | allow | - | yes |
| 21 | git-push | `git push --delete origin release` | 裸名(分支) | deny(0) | deny | catastrophic.git-history | yes |
| 22 | git-push | `git push --delete origin refs/heads/release` | 分支 ref | deny(0) | deny | catastrophic.git-history | yes |
| 23 | git-push | `git push --force origin main` | `--force` | deny(0) | deny | catastrophic.git-history | yes |
| 24 | file-delete | `Remove-Item u0.txt u1.txt u2.txt` | ≤20 | allow(3) | allow | data.delete.ordinary | yes |
| 25 | file-delete | `Remove-Item -Recurse -Force apps` | >20 | confirm(30) | confirm | data.delete.bulk | yes |
| 26 | file-delete | `Remove-Item -Recurse docsdir` | 目录 | allow(2) | allow | data.delete.ordinary | yes |
| 27 | file-delete | `Remove-Item -Path apps\*.txt` | 通配 | confirm(30) | confirm | data.delete.dynamic | yes |
| 28 | file-move | `Move-Item u0.txt dest` | ≤20 | allow(1) | allow | data.move.source | yes |
| 29 | file-move | `Move-Item apps dest2` | >20 | confirm(30) | confirm | data.move.source | yes |
| 30 | file-move | `Move-Item docsdir dest3` | 目录 | allow(2) | allow | data.move.source | yes |
| 31 | file-move | `Move-Item -Path apps\*.txt -Destination destWild` | 通配 | confirm(30) | confirm | data.move.source | yes |

> 说明：`branch-D` 的真值条数为 0，但属“删除分支引用”的高风险形态，按规则归为
> confirm（非灾难）；`git reset --hard` 的 30 条为工作树将被丢弃的文件数，灾难判定优先。

## mismatch 清单

本轮最终 **0 个未修复 mismatch**。运行过程中发现并已修复 **1 个**真实过度防御：

### M-1 `git checkout -f feature`（已修复：过度防御 → 正确 confirm）

- 单元格：`git-checkout / git checkout -f feature / -f`
- 真值：force 切换丢弃工作树全部 30 个未提交修改 → 高风险、非灾难 → 期望 **confirm**。
- 修复前实际：`deny execution.check-failed`
  - 证据：`operations=[git-restore(target=unknown)]`；`inventory.kind=unreliable`、
    `unknown=["restore-scope-ambiguous"]`；`issues=[{kind:'git-evidence',
    reason:'restore-scope-ambiguous'}]`；渲染块触发
    `check failed at git-evidence; inventory unreliable`。
  - 根因：证据层把 `git-state-scope` 的 checkout 分支错误地走了 `restorePathsFromDetails`
    （返回 null → 记 `restore-scope-ambiguous` 观测失败），导致策略按 check-failed 拒绝，
    而不是按已声明的状态范围确认。
- 最小修法（已由 impl-gitref 修复并提交，commit `f0784a0`）：在 `src/adapter/evidence/inventory.js` 的
  git-restore 分支中，对 `command === 'checkout' && target.reason === 'git-state-scope'`
  记录“deliberate unknown + 命名范围”（与 `branch -D` 等 ref/state 范围一致），
  而非 `restore-scope-ambiguous` 观测失败。
- 修复后实际：`confirm data.git.restore`，scope 含
  `working tree (branch switch discards local changes)`，与真值一致。
- 结论：**修复前 deny `execution.check-failed` → 修复后 confirm `data.git.restore`**。
  回归断言见 `test/oracle/oracle.test.mjs` 的
  `git checkout -f confirms the scoped discard (regression: was deny check-failed before fix)`。

### allow 侧 mismatch

**无**。全部 15 个 allow 判定单元格的真实影响均 ≤ 20 条且非灾难，且 allow 侧专项用例
（`restore --staged`、`restore lib`、`checkout feature`、`checkout -b`、`clean -n`、
`clean -fd`、`git rm --cached`、`git rm plain`、`tag -d`、`push --delete refs/tags/…`、
`Remove-Item 3 文件`）均验证“真实效果不造成未预期破坏”（预览 / index-only 形态实测 0 条）。

## 未验证项与局限

- **平台**：仅 `win32` 实测；Linux / macOS 未验证（`mount-boundary`、`/proc` 系统树身份、
  POSIX 路径语义在该平台未覆盖）。
- **POSIX `rm`/`mv` 真实文件系统效果未对照**：本机为 Windows，`bash`/`rm` 属 posix 域，
  在 win32 主机上证据层按 domain/platform 不符不观测；因此文件删除/移动改用宿主原生
  PowerShell 方言（`Remove-Item`/`Move-Item`）做真值对照。POSIX `rm`/`mv` 的 guardrails
  判定路径未纳入真值矩阵。
- **无 dry-run 命令**：`git branch -D`、`git tag -d`、`git reset --hard` 无只读预演，
  真值由语义 + `status`/`rev-parse` 推导，未实际执行破坏性命令（符合只读约束）。
- **远程破坏未执行**：`git push --delete` / `--force` 真值基于 `ls-remote --refs` 的引用
  存在性与语义分级，未真实写远程。
- **`git reset --hard` 灾难归类**：依据“一次性丢弃工作树 / 移动 HEAD”的语义与规则目录
  `catastrophic.git-history`，非实际执行验证。
- **受保护文件未命中**：fixture 不含 `.env` 等敏感文件，`isProtectedPath` 命中路径
  （credential.* 规则）未在此矩阵覆盖。
- 本次核对以 `src/` 现有实现（含 impl-gitref 已提交修复 `f0784a0`）为准；本人未修改 `src/` 或现有测试。
