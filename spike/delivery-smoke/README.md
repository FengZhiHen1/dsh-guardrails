# 交付产物冒烟检查

这些独立检查针对**随包交付的产物**（已安装/解包后的 `dist/index.js` 与
`dist/src/client/settings.js`）运行，而不只是仓库源码。`spike/` 不在根 `package.json` 的
`files` 中，因此这里的内容不会发布。

两个脚本都通过 `test/fixtures/target-runtime/runtime-harness.mjs` 在**进程内**挂载真实的
DSH `0.2.2-rc.2` 运行时。不启动任何 DSH 实例，也不写入 profile。所有 fixture 都位于受管
的 `mkdtemp` 目录中，所有工具主体都是计数用的空操作。

## `verify-delivery.mjs`

针对交付入口的 `apply`/`Config` 运行四条可观察的护栏路径：

- allow：一次普通的删除 5 个文件 -> 主体恰好派发一次。
- confirm + refuse：一次删除 21 个文件 -> 一次确认请求，零派发，`data.delete.bulk`。
- deny：一条破坏历史的 git 子命令 -> `catastrophic.git-history`，零派发。
- mask：工具结果中出现可识别的服务商凭据 -> `[REDACTED:provider]`。

```powershell
$env:DSH_RUNTIME_PATH   = '<目标 DSH 包内的 package.json>'
$env:GR_DELIVERY_ENTRY  = '<已安装或解包的包>/dist/index.js'
node --test spike/delivery-smoke/verify-delivery.mjs
```

profile 安装使用 `autoInstallPeers: false`，因此 `@deepseek-ai/schemastery` 这个 peer 由宿主
提供，而不是装进 profile。当你从普通 Node 进程导入已安装入口（而不是经过会从安装位置解析
peer 的 DSH loader）时，需要让宿主提供的同一份 `3.19.0` 副本能从已安装包目录中解析到，例如
在 `<profile>/node_modules/@deepseek-ai/schemastery` 建一个目录联接（junction）。这样就复现了
生产环境的 peer 解析方式；不会修改任何包源码。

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

两个脚本都不渲染 Web 设置页。页面级的视觉验收仍由用户走查完成，记录为待办，而非通过。
