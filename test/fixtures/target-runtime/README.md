# target-runtime fixtures — 可复用的真实运行时 harness

`runtime-harness.mjs` 为 guardrails 验收测试挂载一个隔离的**真实 DSH 0.2.2-rc.2
运行时**组合。它是 `test/target-runtime.test.mjs` 唯一的支撑文件，也可在本包的其他
测试文件中安全复用。

## 运行时锚点

运行时只通过 `DSH_RUNTIME_PATH` 定位。接受的形态：

- 启动器安装目录，例如 `<launcher>/versions/0.2.2-rc.2`（harness 锚定在其
  `node_modules/@deepseek-ai/dsh`）；
- 含 `package.json` 的运行时包目录；
- 直接的 `package.json` 路径。

没有 `DSH_RUNTIME_PATH` 时，每个消费者测试都以明确原因跳过；跳过绝不等于通过。

针对锚点核实过的事实（对启动器安装探测，2026-11-18）：

- 运行时依赖被 pnpm 隐藏：锚点必须经其 **realpath**（`realpathSync`）解析，
  否则同级的 `@deepseek-ai/*` 包无法解析。
- `tools.execute` 要求每个 scope 恰好挂载一个 executor：
  直接调用用 `@deepseek-ai/dsh-tool-executor-native`，执行程序（`run_code`）时用
  `@deepseek-ai/dsh-tool-executor-ptc`。PTC executor 注入 `systemPrompt` 与
  `ptcRuntime` 服务，且只接纳 `run_code` 作为直接调用；其他每个工具都只能作为
  程序内的 SDK 子派发触达，各自经完整的 pre-execute / approval / guard 管线并带
  自己的 `ToolExecution` 对象。

## 隔离规则

- 不启动 DSH 实例，不写 profile。
- 每个文件系统目标都是 `os.tmpdir()` 下的托管 `mkdtemp` 目录，测试结束时删除；
  fixture 只由 harness 创建。
- harness 注册的工具体都是计数 no-op。执行超出自身 fixture 任何内容的测试必须在
  其头部注释中说明。
- 被测门禁的挂载与生产插件完全一致：
  `ctx.plugin({ name, inject: ['tools'], apply: gate.apply }, config)`。

## 导出

`runtime`、`runtimeSkipReason`、`mount(t, options)`、`fixtureRoot(t, label)`、
`makeAgent(root, ctx)`、`realSession(id)`、`registerCounting(ctx, name, counter)`、
`toolCall`、`resultOf`、`runTool(ctx, agent, name, args, signal?)`、
`observePreExecute(ctx, log?)`、`fixturePtcRuntime(run)`、`writeTree(root, name, count)`、
`psLiteral(value)`、`patchText(operations)`。

`observePreExecute` 追加在门禁**之后**，故其条目只显示门禁用 `next()` 放行的执行；
`nested` 标记 SDK 子派发（携带 parent 令牌的 `ToolExecution`）。

## 验证状态

- harness 机制（锚点解析、native + PTC 组合、观察者、SDK 嵌套派发）针对真实运行时
  执行——各验收轮的运行记录见 `docs/verification/`。
- 门禁行为用例位于 `test/target-runtime.test.mjs`，编码 `docs/technical-details/`
  的目标契约（DSR-025…027）。在新包入口（`index.js`：apply/Config/name/inject）
  接入前它们会跳过。
