# 交付产物冒烟检查

这些独立检查针对**随包交付的产物**（已安装/解包后的 `dist/index.js` 与
`dist/src/client/settings.js`）运行，而不只是仓库源码。`spike/` 不在根 `package.json` 的
`files` 中，因此这里的内容不会发布。

两个脚本都通过 `test/fixtures/target-runtime/runtime-harness.mjs` 在**进程内**挂载真实的
DSH `0.2.2-rc.2` 运行时。不启动任何 DSH 实例，也不写入 profile。所有 fixture 都位于受管
的 `mkdtemp` 目录中，所有工具主体都是计数用的空操作。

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

### 两种模式：显式核验必须失败，普通测试带范围跳过
- **显式核验（发布/CI）**：设置 `GR_DELIVERY_REQUIRE=1`。任何所需宿主依赖、入口或产物
  缺失都会**失败**（非零退出），绝不降级为跳过。这保证"选用这条路径"时，环境/产物不全
  不会被误报为通过。
- **普通测试**：未设置 `GR_DELIVERY_REQUIRE` 时，缺少环境会带明确原因**跳过**，并声明覆盖
  范围（进程内真实运行时组合 + 合成工具；不覆盖实例启动、GUI）。跳过不计为通过。

### 宿主对等依赖解析（不复制依赖）
已安装包声明 `schemastery`/`cordis`/`dsh-settings` 为对等依赖（profile 安装用
`autoInstallPeers: false`，不装进 profile）。脚本仿 DSH loader，用一个 `registerHooks` 的
resolve 钩子，把**仅属于 `dsh-guardrails/` 的导入**中的这些对等依赖解析到宿主
（`DSH_RUNTIME_PATH` 锚定的真实副本）。它不复制、不链接依赖，也不改动运行时包自身的解析。

```powershell
# 显式核验已安装/解包包的产物（缺任何环境或产物即失败）
$env:DSH_RUNTIME_PATH    = '<目标 DSH 包内的 package.json>'
$env:GR_DELIVERY_ENTRY   = '<已安装或解包的包>/dist/index.js'
$env:GR_DELIVERY_REQUIRE = '1'
node --test spike/delivery-smoke/verify-delivery.mjs
```

## `verify-client.mjs`

- 用一个打桩的 `window.__ModuleLoader__` 加载交付的 `dist/src/client/settings.js`，断言注册的入口
  （`id: 'dsh-guardrails'`）与工厂导出形状
  （`inject: ['slots','locale']`、`apply`、`toDraft`、`parseDraft`、`selectGuardrailsApproval`）。
- 解析 `locale/en.json` 与 `locale/zh.json`，断言二者都是合法 JSON，键集一致且完整，并带有
  `meta.title`/`meta.description`。

```powershell
$env:GR_CLIENT_ENTRY = '<package>/dist/src/client/settings.js'
$env:GR_LOCALE_DIR   = '<package>/locale'
node --test spike/delivery-smoke/verify-client.mjs
```

## 覆盖范围与边界
- 以上脚本证明的是**已安装产物**在**进程内合成运行时组合 + 合成工具**下的加载与四路径行为。
- 它们**不**启动 DSH 实例、不写入 profile、不覆盖实例级启动激活、也不做 Web 设置页视觉走查；
  这些属于独立的现场/人工验收，记录为待办，不以本脚本通过替代。
