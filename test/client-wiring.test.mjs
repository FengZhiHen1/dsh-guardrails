// 原生配置槽与 Host 展示归属于插件生命周期。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as guardrails from '../dist/index.js'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')

test('包声明原生配置槽客户端及其 provider 依赖', () => {
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.equal(manifest.exports['./client'], './dist/src/client/settings.js')
  assert.equal(manifest.exports['.'].default, './dist/index.js')
})

test('bundle 为既有设置保留 guardrails 行标识', () => {
  assert.equal(guardrails.SETTINGS_NS, 'guardrails')
  assert.match(patch, /\bid:\s*guardrails\b/)
  assert.match(patch, /\bname:\s*dsh-guardrails\b/)
})

test('Host 不请求 client 服务即可禁用重复生成', async () => {
  const effects = []
  const configurations = []
  const ctx = {
    fiber: { name: 'synthetic-settings-owner' },
    tools: { guard: () => () => {} },
    get: () => undefined,
    effect(fn) { const off = fn(); if (typeof off === 'function') effects.push(off) },
    on: () => () => {},
    inject(deps, consumer) {
      assert.deepEqual(deps, ['settings'])
      consumer({ ...ctx, settings: { configure(presentation, owner) {
        configurations.push({ presentation, owner })
        return () => { configurations.pop() }
      } } })
    },
  }
  guardrails.apply(ctx)
  try {
    assert.deepEqual(configurations, [{ presentation: { auto: false }, owner: ctx.fiber }])
    const bound = guardrails.Config({})
    assert.deepEqual(Object.keys(bound).sort(), ['alwaysAsk', 'askTimeoutMs', 'builtinSensitiveAsk', 'domainPacks', 'preset', 'rules', 'sensitiveFiles', 'tightenOnly'])
    for (const value of Object.values(bound)) assert.equal(typeof value.get, 'function')
  } finally {
    while (effects.length) await effects.pop()()
  }
  assert.deepEqual(configurations, [])
})
