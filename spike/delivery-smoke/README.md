# 交付产物冒烟检查

这些独立检查针对**随包交付的产物**（已安装/解包后的 `dist/index.js` 与
`dist/src/client/settings.js`）运行，而不只是仓库源码。`spike/` 不在根 `package.json` 的
`files` 中，因此这里的内容不会发布。

`verify-delivery.mjs` 通过 `test/fixtures/target-runtime/runtime-harness.mjs` 在**进程内**挂载真实
DSH `0.2.2-rc.2` 运行时；`verify-client.mjs` 不挂载运行时，只在 VM 桩内加载客户端入口与 locale。
两者都不启动任何 DSH 实例，也不写入 profile。所有 fixture 都位于受管的 `mkdtemp` 目录中，所有
工具主体都是计数用的空操作。

两个脚本共享同目录的 `delivery-config.mjs`（包根/布局判定、前置条件汇总、对等依赖解析）：包根
只由入口按精确布局（`<pkgRoot>/dist/index.js`、`<pkgRoot>/dist/src/client/settings.js`）用
`path.resolve` 规范化后按路径段精确比较推出，给了入口却不合布局即报错、不回退；普通日志与跳过
原因只含环境变量名和相对布局，不含绝对目录。

## `verify-delivery.mjs`

`verify-delivery.mjs` 是可复现的**已安装产物核验路径**：它校验真实交付物能否被宿主加载，
并针对交付入口的 `apply`/`Config` 运行四条可观察的护栏路径：

- allow：一次普通的删除 5 个文件 -> 主体恰好派发一次。
- confirm + refuse：一次删除 21 个文件 -> 一次确认请求，零派发，`data.delete.bulk`。
- deny：一条破坏历史的 git 子命令 -> `catastrophic.git-history`，零派发。
- mask：工具结果中出现可识别的服务商凭据 -> `[REDACTED:provider]`。

### 前置条件与产物完整性
脚本在加载期先做前置检查，要求：
- `DSH_RUNTIME_PATH` 指向目标 DSH 包内的 `package.json`（用于解析宿主提供的对等依赖）；缺文件或不存在即视为不满足。
- `GR_DELIVERY_ENTRY` 指向已安装/解包包的 `dist/index.js`。
- 包根下存在交付必需产物：`dist/index.js`、`dist/src/client/settings.js`、
  `dist/src/adapter/parsers/powershell-helper.ps1`、
  `dist/src/adapter/analysis/program/python-ast-helper.py`、`dist/vendor/shfmt`、
  `locale/en.json`、`locale/zh.json`、`cordis.patch.yml`、`package.json`。

### 两种模式：显式核验必须失败，普通测试带范围跳过（两个脚本都适用）
- **显式核验（发布/CI）**：设置 `GR_DELIVERY_REQUIRE=1`。任何所需宿主依赖、入口或产物
  缺失都会**失败**（非零退出），绝不降级为跳过。这保证"选用这条路径"时，环境/产物不全
  不会被误报为通过。`verify-delivery.mjs` 与 `verify-client.mjs` 均遵守该模式。
- **普通测试**：未设置 `GR_DELIVERY_REQUIRE` 时，缺少环境会带明确原因**跳过**，并声明覆盖
  范围（进程内真实运行时组合 + 合成工具；不覆盖实例启动、GUI）。跳过不计为通过。

### 宿主对等依赖解析（不复制依赖，且按包根路径边界限定）
已安装包声明 `schemastery`/`cordis`/`dsh-settings` 为对等依赖（profile 安装用
`autoInstallPeers: false`，不装进 profile）。脚本仿 DSH loader，用一个 `registerHooks` 的
resolve 钩子，把对等依赖解析到宿主（`DSH_RUNTIME_PATH` 锚定的真实副本）。钩子**按给定入口
推导出的包根**（`<pkgRoot>/dist/index.js` → `<pkgRoot>` 的 realpath 规范成 file URL 前缀）做
路径边界判断：只拦截**该包根目录内**模块发起的对等依赖导入，而不是匹配任意名为
`dsh-guardrails` 的目录。它不复制、不链接依赖，也不改动运行时包或其它安装目录的解析。

```powershell
# 显式核验已安装/解包包的产物（缺任何环境或产物即失败）
$env:DSH_RUNTIME_PATH    = '<目标 DSH 包内的 package.json>'
$env:GR_DELIVERY_ENTRY   = '<已安装或解包的包>/dist/index.js'
$env:GR_DELIVERY_REQUIRE = '1'
node --test spike/delivery-smoke/verify-delivery.mjs
```

## `verify-client.mjs`

- 首选根据 `GR_DELIVERY_ENTRY`（`<pkgRoot>/dist/index.js`）**推导同一包**的客户端入口
  （`<pkgRoot>/dist/src/client/settings.js`）与 locale 目录（`<pkgRoot>/locale`），确保客户端
  与 locale 来自同一个包，**避免混用**。未提供 `GR_DELIVERY_ENTRY` 时才用 `GR_CLIENT_ENTRY` /
  `GR_LOCALE_DIR` 显式指定；两者须同包，混用即报错。给了 `GR_DELIVERY_ENTRY` 却不合精确布局
  视为错误，不回退到显式变量。
- 用一个打桩的 `window.__ModuleLoader__` 加载交付的客户端入口，断言注册的入口
  （`id: 'dsh-guardrails'`）与工厂导出形状
  （`inject: ['slots','locale']`、`apply`、`toDraft`、`parseDraft`、`selectGuardrailsApproval`）。
- 解析 locale 的 `en.json` 与 `zh.json`，断言二者都是合法 JSON，键集一致且完整，并带有
  `meta.title`/`meta.description`。
- **显式核验（`GR_DELIVERY_REQUIRE=1`）同样适用**：客户端入口或 locale 缺失、或客户端与
  locale 来自不同包（混用）都会**失败**而非跳过；普通测试无环境时带范围原因跳过。

```powershell
# 首选：由同一个交付入口推导客户端与 locale（可与 verify-delivery 共用同一包）
$env:GR_DELIVERY_ENTRY   = '<package>/dist/index.js'
$env:GR_DELIVERY_REQUIRE = '1'
node --test spike/delivery-smoke/verify-client.mjs

# 备选：显式指定（两者须属于同一包）
$env:GR_CLIENT_ENTRY = '<package>/dist/src/client/settings.js'
$env:GR_LOCALE_DIR   = '<package>/locale'
node --test spike/delivery-smoke/verify-client.mjs
```

## 覆盖范围与边界
- 以上脚本证明的是**已安装产物**在**进程内合成运行时组合 + 合成工具**下的加载与四路径行为。
- 它们**不**启动 DSH 实例、不写入 profile、不覆盖实例级启动激活、也不做 Web 设置页视觉走查；
  这些属于独立的现场/人工验收，记录为待办，不以本脚本通过替代。
