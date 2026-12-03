// Issue #2 问题 1 的可行性检查。先运行 build.mjs：
//   node --test spike/ts-esm-sample/verify.mjs
// 第 1 部分证明编译产物是可加载的 ESM 模块且导出符合预期。
// 第 2 部分通过共享运行时 harness 把编译后的 dist 入口挂载进真实的 DSH 0.2.2-rc.2
// 运行时（不启动任何 DSH 实例，也不写入 profile），证明插件能激活并通过探针工具应答。
//
// DSH_RUNTIME_PATH 必须指向已安装的运行时（参见 test/fixtures/target-runtime/README.md）。
// 未提供时第 2 部分会带明确原因跳过；跳过不等于通过。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as harness from '../../test/fixtures/target-runtime/runtime-harness.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const entry = join(here, 'dist', 'sample-plugin.js')
const entryUrl = pathToFileURL(entry).href

test('编译后的 TS 产物可作为 ESM 导入且导出符合预期', async () => {
  const mod = await import(entryUrl)
  assert.equal(mod.name, 'ts-esm-sample')
  assert.equal(typeof mod.apply, 'function')
  assert.ok(mod.Config, 'schemastery 的 Config 导出存在')
  assert.deepEqual(mod.inject, ['tools'])
  assert.equal(mod.readResource(), 'guardrails-ts-sample-resource', '复制的资源可通过 import.meta.url 解析')
})

test('编译后的 TS 插件在真实 DSH 运行时中激活，探针工具可运行', { skip: harness.runtimeSkipReason }, async (t) => {
  const mod = await import(entryUrl)
  const before = mod.state.activations
  const { ctx, root } = await harness.mount(t, { gate: mod, config: { greeting: 'ts-sample-active' }, label: 'ts-esm' })
  assert.equal(mod.state.activations, before + 1, '挂载时 apply() 恰好执行一次')
  const agent = harness.makeAgent(root, ctx).agent
  const result = await harness.runTool(ctx, agent, 'ts_esm_sample_probe', {})
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(mod.state.executions, 1, '探针工具主体恰好派发一次')
  assert.equal(mod.state.lastOutput, 'ts-sample-active | resource=guardrails-ts-sample-resource')
})
