# TS ESM 构建样例（Issue #2 可行性验证）

本目录是**独立的可行性样例**，不属于随包发布的插件。根 `package.json` 的 `files` 数组
不包含 `spike/`，因此 `pnpm pack` 不会把它打进任何产物。它只回答一个问题：一个最小的
TypeScript `tsc` 构建能否产出一个 ESM 入口，并让真实的 DSH `0.2.2-rc.2` 运行时把它作为
插件加载并激活？

## 目录结构

- `src/sample-plugin.ts` —— 最小插件，导出 `name`、`inject`、`Config`
  （`@deepseek-ai/schemastery`）和 `apply(ctx, config)`。`apply` 注册一个只读探针工具，
  并递增导出的计数器；除此之外不改动任何东西。
- `src/resource.ts` —— 通过 `import.meta.url` 读取随构建打包的资源文件。
- `src/node-shims.d.ts` —— 样例用到的两个 Node 核心 API 的本地声明，这样样例无需新增
  `@types/node` 开发依赖，也不改动已发布的包。
- `assets/banner.txt` —— 由构建复制到 `dist/resources/` 的资源。
- `build.mjs` —— 运行 `tsc` 并完成资源复制。
- `verify.mjs` —— 基于 `node:test` 的验证，导入编译产物并通过
  `test/fixtures/target-runtime/runtime-harness.mjs` 在真实运行时中挂载。

## 命令

```powershell
# 在插件根目录执行
node spike/ts-esm-sample/build.mjs
node --test spike/ts-esm-sample/verify.mjs
```

`verify.mjs` 的第 2 部分需要把 `DSH_RUNTIME_PATH` 指向已安装的 DSH 包内 package.json
（参见 `test/fixtures/target-runtime/README.md`）；未设置时该部分会带原因跳过。

## tsconfig 要点

`target ES2023`、`module NodeNext`、`moduleResolution NodeNext`、`strict`、`declaration`、
`sourceMap`、`outDir dist`、`rootDir src`。NodeNext 要求相对 ESM 导入显式写出 `.js`
扩展名，因此源码里写的是 `./resource.js`。
