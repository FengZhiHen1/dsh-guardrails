# TypeScript 构建与 DSH Bundle 交付可行性验证（Issue #2）

## 目标

回答两个问题并留证：

1. 能否建立最小 TS→ESM 构建，且编译产物在 **Node >= 24.9.0 + DSH 0.2.2-rc.2** 下被真实运行时加载/激活。
2. 现有（纯 JS、未改语义）插件能否打成**真实 tarball**，作为 DSH Bundle 安装为**唯一插件行**、在隔离 profile 中激活，并让 tarball 内的解释器资源可用；无害 fixture 的放行 / 确认(含拒绝) / 拒绝 / 遮罩四条路径可观察正确。

矩阵编号：`PK-01, PK-02, PK-03, PK-04, PK-05, PK-06(部分), AC-05(部分), AC-01b, AC-01f, GT-02/GF-07, GT-09, GT-13, GT-14, EX-01, LS-01, LS-02`。

## 环境

- 操作系统：Windows（x64）。
- Node.js：`24.12.0`（满足 `>= 24.9.0`）；pnpm `11.28.5`。
- 目标宿主：DSH `0.2.2-rc.2`（本机启动器管理的安装）。
- 插件提交：分支 `feat/ts-bundle-delivery-spike`，基自 `main`（`b0e9277`），记录见文末提交列表。
- 真实运行时挂载方式：进程内，经 `test/fixtures/target-runtime/runtime-harness.mjs`；`DSH_RUNTIME_PATH` 指向目标 DSH 的 `package.json`。**不启动任何实例、不写任何 profile**。全部 fixture 位于 `mkdtemp` 临时目录，工具体为计数 no-op。
- 隔离安装：临时 `$DSH_HOME`（新的临时目录），未触碰任何既有 HOME / profile。

环境已知事实（非产品回归）：`test/guard-runtime.test.mjs` 与 `test/redaction-runtime.test.mjs` 的 anchor 用 `extname()` 判别文件/目录，当 `DSH_RUNTIME_PATH` 指向以 `.2` 结尾的 `versions/<ver>` 目录时会被误判为文件并报 `Cannot find module '@deepseek-ai/cordis'`。改用 `.../@deepseek-ai/dsh/package.json` 作为 anchor 即正常。本记录全部使用 `package.json` anchor。

## 命令与结果

以下命令均在插件根目录执行；`<DSH_RUNTIME_PATH>` = 目标 DSH 的 `.../@deepseek-ai/dsh/package.json`，`<tarball>` = `pnpm pack` 产出的 `.tgz`，`<isolated HOME>` = 新建的临时 HOME。

### 基线（改动前，`main` @ `b0e9277`）

| 命令 | 退出码 | 结果 |
|---|---|---|
| `pnpm test`（`DSH_RUNTIME_PATH=<DSH_RUNTIME_PATH>`） | 0 | tests 845 / pass 834 / fail 0 / cancelled 0 / skipped 3 / todo 8 |
| `pnpm verify`（同上环境） | 0 | `Source verification: PASS`；core=816, acceptance=22, oracle=7, total=845 |

- skipped 3 的构成：全部为 Linux 专用挂载用例（`test/mount-boundary.test.mjs`）：`factory snapshot is taken once per plan and reused across checks`、`factory reads the real mount table to EOF and yields a decided (safe or deny) result`、`factory re-checks the deadline on a CACHED snapshot and denies once it expires`。Windows 上按平台跳过，不是失败。
- todo 8 的构成：均在 `test/acceptance/unverified-todo.test.mjs`，标记为当前进程内无法判决的需求：`R-01, R-06, R-09, R-10, R-12, R-16, R-21, R-22`。todo 不是 pass。

### 改动后（本分支）

| 命令 | 退出码 | 结果 |
|---|---|---|
| `pnpm test` | 0 | tests 845 / pass 834 / fail 0 / cancelled 0 / skipped 3 / todo 8（与基线一致，无回归） |
| `pnpm verify` | 0 | `Source verification: PASS`；core=816, acceptance=22, oracle=7, total=845 |

### 问题 1：TS→ESM 最小构建（`spike/ts-esm-sample/`）

| 命令 | 退出码 | 结果 |
|---|---|---|
| `node spike/ts-esm-sample/build.mjs` | 0 | tsc 编译到 `dist/`，并把 `assets/banner.txt` 复制为 `dist/resources/banner.txt` |
| `node -e "import('./spike/ts-esm-sample/dist/sample-plugin.js')..."` | 0 | ESM 导入成功：`name=ts-esm-sample`，`apply=function`，资源内容可读 |
| `node --test spike/ts-esm-sample/verify.mjs`（`DSH_RUNTIME_PATH` 已设） | 0 | 2/2 通过 |

tsconfig 关键项：`target ES2023`、`module NodeNext`、`moduleResolution NodeNext`、`strict`、`declaration`、`sourceMap`、`outDir dist`、`rootDir src`。NodeNext 要求相对 ESM 导入带 `.js` 扩展名。
真实运行时挂载证据：编译后的 `dist/sample-plugin.js` 经 harness `mount()` 挂入真实 DSH 运行时时 `apply()` 执行一次，`ts_esm_sample_probe` 工具派发一次并返回 `ts-sample-active | resource=guardrails-ts-sample-resource`（激活 + 资源复制双证）。`spike/` 不在 `package.json` `files` 中，`pnpm pack` 实测不含该目录。

### 问题 2：真实 tarball 交付

| 命令 | 退出码 | 结果 |
|---|---|---|
| `pnpm pack --pack-destination <tmp>` | 0 | 生成 `dsh-guardrails-0.3.0.tgz`，解包后 108 个文件 |
| `tar -xzf <tarball>` 后核对内容 | 0 | 含 `index.js`、`src/`、`vendor/shfmt/*`、`locale/*`、`cordis.patch.yml`、`icon.svg`、`docs/`；含 `README.md`、`LICENSE`、`package.json`；**不含** `spike/`、`verify/`、`tmp/` |
| 三个 shfmt 二进制 sha256 计算 | 0 | 与 `vendor/shfmt/manifest.json` 和 `vendor/shfmt/sha256sums.txt` 逐平台一致（见下） |
| `node -e "require('typescript/package.json')..."` | 0 | `typescript` 5.9.3，在 `dependencies`，可 `createRequire` 解析，`createProgram` 可用 |

- `exports` 指向文件均存在：`.`→`index.js`、`./package.json`、`./client`→`src/client/settings.js`、`./locale/*.json`。
- shfmt sha256 核对（实算 = 清单值）：

| 平台 | 文件 | sha256 |
|---|---|---|
| win32-x64 | `shfmt_v3.12.0_windows_amd64.exe` | `c8bda517ba1c640ce4a715c0fa665439ddbe4357ba5e9b77b0e51e70e2b9c94b` |
| linux-x64 | `shfmt_v3.12.0_linux_amd64` | `d9fbb2a9c33d13f47e7618cf362a914d029d02a6df124064fff04fd688a745ea` |
| linux-arm64 | `shfmt_v3.12.0_linux_arm64` | `5f3fe3fa6a9f766e6a182ba79a94bef8afedafc57db0b1ad32b0f67fae971ba4` |

- 宿主约束核对：`engines.node >=24.9.0` 与 Node 24.12.0 相符；`engines.dsh 0.2.2-rc.2` 与宿主版本一致；peer `@deepseek-ai/cordis ~4.1.0`、`@deepseek-ai/dsh-settings 0.2.2-rc.2`、`@deepseek-ai/schemastery ~3.19.0` 与宿主实解析版本（4.1.0 / 0.2.2-rc.2 / 3.19.0）一致；`dependencies` 的 `@deepseek-ai/dsh-fs-patch 0.2.2-rc.2` 与宿主实解析版本一致。
- `typescript` 仍是**运行时依赖**，不可误删：`src/adapter/analysis/program/js.js` 通过 `createRequire(import.meta.url)('typescript')` 在 AST 分析时加载 TypeScript Compiler API。

### 隔离 profile 安装与唯一插件行

| 命令（均在临时 HOME 内） | 退出码 | 结果 |
|---|---|---|
| `node <dsh bin> --profile isolated --dump-config`（安装前首次调用） | 1 | `profile "isolated" does not exist` —— 符合预期：dump-config 不创建 profile，需先 `plugin add` |
| `node <dsh bin> plugin --profile isolated add <tarball>` | 0 | 初始化 `profile isolated`，pnpm `+3` 包（含 tarball 及其依赖），有 peer 依赖提醒（`autoInstallPeers` 关闭时 peer 由宿主提供） |
| `node <dsh bin> --profile isolated --dump-config` | 0 | 末尾层 `# == dsh-guardrails` 下**恰有一行** `- id: guardrails` / `name: dsh-guardrails`；来源为 tarball（profile `package.json` 记 `dsh-guardrails: file:<tarball>`）；无 `disabled`、无重复行、无源码/link 残留 |
| 安装布局核对（`node_modules/dsh-guardrails/...`） | 0 | `vendor/shfmt/shfmt_v3.12.0_windows_amd64.exe`、`src/adapter/analysis/program/python-ast-helper.py`、`src/adapter/parsers/powershell-helper.ps1` 均存在；安装后 shfmt windows 实算 sha256 = `c8bda5...c94b`（与清单一致） |
| 导入安装包 `src/adapter/parsers/index.mjs`，`createShellParsers().parse('bash','echo hi')` | 0 | 归属校验（sha256）通过，返回 `{"commands":[{"name":"echo","args":["hi"],...}],"unknown":[]}`，证明安装后 shfmt 资源路径解析与真实二进制调用可用 |

说明：该隔离 profile 依赖宿主提供 `schemastery` peer（`autoInstallPeers:false`）。进程内导入安装包时，将宿主同版本 `3.19.0` 的 `schemastery` 以目录 junction 置入 `<profile>/node_modules/@deepseek-ai/schemastery`，复现生产环境的 peer 解析；未修改任何包源码。

### 真实运行时激活与行为

| 命令 | 退出码 | 结果 |
|---|---|---|
| `node --test test/target-runtime.test.mjs` | 0 | 16/16 通过（含 AC-01b 20/21、AC-01f、GT-02/GF-07、GT-09、GT-12、GT-13、GT-14 gate-level 与 real） |
| `node --test test/guard-runtime.test.mjs` | 0 | 2/2 通过（GT-02/GF-07 前置短路仍拒绝；never 策略 UNAVAILABLE 且无审批审计） |
| `node --test test/redaction-runtime.test.mjs` | 0 | 12/12 通过（EX-01/EX-02/EX-03/EX-04 出口遮罩与 withhold） |
| `node --test spike/delivery-smoke/verify-delivery.mjs`（`GR_DELIVERY_ENTRY` 指向**已安装** `index.js`） | 0 | 5/5 通过，见下 |

交付物本体（已安装 `index.js`，非仓库源码）四路径的可观察信号：

| 路径 | 触发（无害 fixture） | 可观察信号 |
|---|---|---|
| 放行 allow | pwsh `Remove-Item -LiteralPath <5 文件目录> -Recurse -Force` | `isError=false`；工具体 dispatch = 1 |
| 确认+拒绝 confirm/refuse | pwsh 删除 21 文件目录，approval 拒绝 | `isError=true`；approvalRequests = 1；dispatch = 0；错误含 `data.delete.bulk`；目标目录保留 |
| 拒绝 deny | pwsh `git filter-branch --force --index-filter "true" --prune-empty -- --all` | `isError=true`；dispatch = 0；错误含 `catastrophic.git-history` |
| 遮罩 mask | 工具返回 `sk-...` 假凭据 | `value`/`content[0].text` = `[REDACTED:provider]`；原始 secret 不出现在结果中；工具体 dispatch = 1 |

### 设置页 / 客户端 / 资源

| 命令 | 退出码 | 结果 |
|---|---|---|
| `node --test spike/delivery-smoke/verify-client.mjs`（`GR_CLIENT_ENTRY`/`GR_LOCALE_DIR` 指向安装包） | 0 | 2/2 通过 |

- 客户端入口（`src/client/settings.js`，经 `./client` 导出）：以桩 `window.__ModuleLoader__` 导入不抛；注册项 `id='dsh-guardrails'`，`factory` 为函数；factory 返回对象含 `inject: ['slots','locale']` 与 `apply`/`toDraft`/`parseDraft`/`selectGuardrailsApproval`；对非本插件的 pending interaction 返回 `null`。
- locale：`locale/en.json`、`locale/zh.json` 均为合法 JSON，`meta.title`/`meta.description` 存在，二者键集合完全一致且非空。
- **浏览器页面级设置页视觉走查未执行**：记为「待用户走查」，不得声称已通过。

### 分层与依赖方向

| 检查 | 结果 |
|---|---|
| `src/core/*.js` 是否 import `@deepseek-ai/*` | 无 |
| `src/core/*.js` 是否 import `../adapter`（core→adapter 反向依赖） | 无 |
| 裸 Node 导入 `src/core/decision.js` | 成功（9 个导出），无 Cordis/DSH 依赖 |
| 裸 Node 导入包入口 `index.js` | 成功，导出 `Config, SETTINGS_NS, apply, inject, name`，`name='dsh-guardrails'`，`inject=['tools']` |

## 逐编号判决

| 编号 | 判决 | 依据 |
|---|---|---|
| PK-01 | pass | 裸 Node 导入入口无副作用；导出与 `exports` 一致（`apply/Config/inject/name/SETTINGS_NS`） |
| PK-02 | pass | 三个 shfmt 二进制实算 sha256 与 `manifest.json`、`sha256sums.txt` 逐平台一致；Python/PS helper 在包内 |
| PK-03 | pass | `engines` 与 peer/依赖版本与宿主实解析版本一致 |
| PK-04 | pass | 隔离 profile `--dump-config` 恰一行 `id: guardrails`，tarball 来源，无 disabled/重复/源码残留 |
| PK-05 | pass（进程内） | 安装包 `index.js` 经真实运行时 `mount()` 激活，四路径行为可观察；**未做实例级启动激活**（见缺口） |
| PK-06 | 部分 | 仅 Windows x64 / Node 24.12.0 / DSH 0.2.2-rc.2 有证据；Linux 未跑 |
| AC-05 | 部分 | 干净 tarball 安装 + 进程内激活 + 功能冒烟通过；设置页视觉走查待用户；未启动真实实例 |
| AC-01b | pass | target-runtime：20 放行/21 确认拒绝；delivery-smoke allow/confirm 复证 |
| AC-01f | pass | target-runtime：受保护读确认、拒绝后不派发 |
| GT-02 / GF-07 | pass | guard-runtime + target-runtime：前置短路后 Hard gate 仍拒绝，dispatch 0 |
| GT-09 | pass | target-runtime：PTC 外层放行、SDK 内层 apply_patch 按次判定 |
| GT-13 | pass | target-runtime：真实 ApprovalService never 策略拒绝 |
| GT-14 | pass | target-runtime：整份 apply_patch 一次判定（gate-level 与 real） |
| EX-01 | pass | redaction-runtime + delivery-smoke mask：`[REDACTED:provider]`，原值不出现 |
| LS-01 | pass | `src/core/` 无 `@deepseek-ai/*`、无 core→adapter 反向依赖 |
| LS-02 | pass | 裸 Node 可导入 `src/core/decision.js` 与包入口 |

## 缺口与未验证

1. **Web 设置页页面级视觉走查**：待用户现场走查（标题/说明/字段/保存/主题），本轮未做，不判通过。
2. **实例级启动激活**：按任务红线不启动/不停止任何实例，`--dump-config` 只证明组合层；PK-05 的激活证据来自进程内真实运行时挂载，不等同于实例启动期激活。真实实例启动期冒烟属现场门禁，未执行。
3. **跨平台**：Linux x64 / arm64 未运行（PL-02/PL-03 缺证据）；文件存在与打包成功不代表平台已运行通过。
4. 隔离安装输出含 pnpm peer 依赖提醒（`autoInstallPeers:false`），属正常；生产由宿主提供 peer，本轮以宿主同版本 `schemastery` junction 复现。
5. tarball 为本地临时产物，绝对路径仅供复核；提交到仓库/PR 时以占位或相对说明出现，不固化本机路径。

## 结论

- 问题 1：**可以**。最小 `tsc` ESM 构建在 Node 24.12.0 + DSH 0.2.2-rc.2 下被真实运行时加载并激活（进程内），资源复制可解析。
- 问题 2：**可以**（进程内范围）。真实 tarball 可作为 Bundle 安装为唯一 `guardrails` 行，安装包的解释器资源与 shfmt 路径解析可用，交付物本体的放行/确认(拒绝)/拒绝/遮罩四路径行为可观察正确。实例级启动激活与浏览器设置页视觉仍为现场待验项。
