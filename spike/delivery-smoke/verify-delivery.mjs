// 交付冒烟检查：随包交付的入口（已安装/解包包的 dist/index.js，即真实 tarball 产物）
// 能否在真实的 DSH 0.2.2-rc.2 运行时中激活，并在四条可观察路径上表现正确？
//
// 运行方式（在插件根目录）：
//   $env:GR_DELIVERY_ENTRY = '<指向已安装/解包包的 dist/index.js 绝对路径>'
//   $env:DSH_RUNTIME_PATH  = '<目标 DSH 包内的 package.json>'
//   node --test spike/delivery-smoke/verify-delivery.mjs
//
// 显式"必须核验"模式：设置 GR_DELIVERY_REQUIRE=1 时，任何所需宿主依赖、入口或产物
// 缺失都会**失败**而不是跳过——这是发布/CI 里"已安装产物核验"必须过的路径。未设置该
// 变量时（普通测试），缺少环境会带明确原因跳过并声明覆盖范围，绝不把跳过计为通过。
//
// 不启动任何 DSH 实例，也不写入 profile：本检查通过 test/fixtures/target-runtime/runtime-harness.mjs
// 在进程内挂载真实运行时。每个 fixture 都是受管的 mkdtemp 目录，每个工具主体都是计数用的空操作，
// 不会执行任何破坏性操作。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import * as harness from '../../test/fixtures/target-runtime/runtime-harness.mjs'
import {
  installPeerResolution,
  resolveHostContext,
  settle,
} from './delivery-config.mjs'

const entryPath = process.env.GR_DELIVERY_ENTRY
const runtimePath = process.env.DSH_RUNTIME_PATH

const host = resolveHostContext({ entry: entryPath, runtime: runtimePath })
const { skip } = settle(host.problems, {
  label: '已安装产物核验',
  scope: '进程内真实运行时组合 + 合成工具，不覆盖实例启动/GUI',
})

let gate
let gateImportError
if (!skip) {
  try {
    installPeerResolution({ runtime: runtimePath, pkgRoot: host.pkgRoot })
    gate = await import(pathToFileURL(host.hostEntry).href)
  } catch (error) {
    gateImportError = error
  }
}
function gateOrThrow() {
  if (gateImportError) throw gateImportError
  if (!gate) throw new Error('交付入口 dist/index.js 未加载')
  return gate
}

// 一个返回值的计数空操作工具，这样无需任何真实副作用即可检验脱敏边界。
function registerValueTool(ctx, name, value, counter) {
  ctx.tools.register({
    name,
    description: 'Synthetic delivery-smoke fixture tool.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    execute: async () => { counter.calls += 1; return value },
  })
}

test('交付入口导出宿主插件契约', { skip }, () => {
  const entry = gateOrThrow()
  assert.equal(typeof entry.apply, 'function', 'apply 已导出')
  assert.ok(entry.Config, 'Config（schemastery schema）已导出')
  assert.equal(entry.name, 'dsh-guardrails', 'name 已导出')
  assert.deepEqual(entry.inject, ['tools'], 'inject 已导出')
})

test('allow：普通删除 5 个文件时主体派发一次', { skip }, async t => {
  const root = await harness.fixtureRoot(t, 'allow')
  const dir = await harness.writeTree(root, 'delete-me', 5)
  const { ctx } = await harness.mount(t, { label: 'allow', workingDirectory: root, gate: gateOrThrow() })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'pwsh', counter)
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'pwsh',
    { command: `Remove-Item -LiteralPath ${harness.psLiteral(dir)} -Recurse -Force` })
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(counter.calls, 1, 'verdict=allow -> 主体恰好派发一次')
})

test('confirm（被拒绝）：删除 21 个文件时请求一次确认，拒绝后零派发', { skip }, async t => {
  const root = await harness.fixtureRoot(t, 'confirm')
  const dir = await harness.writeTree(root, 'delete-me', 21)
  const { ctx, approvalRequests } = await harness.mount(t, { label: 'confirm', workingDirectory: root, gate: gateOrThrow(), approval: 'rejected' })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'pwsh', counter)
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'pwsh',
    { command: `Remove-Item -LiteralPath ${harness.psLiteral(dir)} -Recurse -Force` })
  assert.equal(result.isError, true, '被拒绝的确认会以错误形式呈现')
  assert.equal(counter.calls, 0, 'verdict=confirm+refuse -> 零派发')
  assert.equal(approvalRequests.length, 1, '恰好请求了一次确认')
  assert.match(result.error?.message ?? '', /data\.delete\.bulk/, 'bulk 删除规则被识别')
  assert.equal(existsSync(dir), true, '受管目标未被改动')
})

test('deny：破坏历史的 git 子命令被拒绝且零派发', { skip }, async t => {
  const root = await harness.fixtureRoot(t, 'deny')
  const { ctx } = await harness.mount(t, { label: 'deny', workingDirectory: root, gate: gateOrThrow() })
  const counter = { calls: 0 }
  harness.registerCounting(ctx, 'pwsh', counter)
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'pwsh',
    { command: 'git filter-branch --force --index-filter "true" --prune-empty -- --all' })
  assert.equal(result.isError, true, '灾难性身份操作被拒绝')
  assert.equal(counter.calls, 0, 'verdict=deny -> 零派发')
  assert.match(result.error?.message ?? '', /catastrophic\.git-history/, '灾难性规则被识别')
})

test('mask：工具结果中可识别的凭据被替换为 [REDACTED:<kind>]', { skip }, async t => {
  const secret = `sk-${'Az78'.repeat(12)}`
  const root = await harness.fixtureRoot(t, 'mask')
  const { ctx } = await harness.mount(t, { label: 'mask', workingDirectory: root, gate: gateOrThrow() })
  const counter = { calls: 0 }
  registerValueTool(ctx, 'leak', secret, counter)
  const result = await harness.runTool(ctx, harness.makeAgent(root, ctx).agent, 'leak', {})
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(counter.calls, 1, 'fixture 主体运行一次')
  assert.equal(result.value, '[REDACTED:provider]', '值被原地脱敏')
  assert.equal(result.content[0].text, '[REDACTED:provider]', 'content 文本被脱敏')
  assert.ok(!JSON.stringify(result).includes(secret), '原始凭据不再出现')
})
