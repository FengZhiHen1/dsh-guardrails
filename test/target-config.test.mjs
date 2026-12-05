import assert from 'node:assert/strict'
import test from 'node:test'
import { Config } from '../dist/index.js'
import { createConfigIssueWarner } from '../dist/src/adapter/host.js'
import { normalizePolicy } from '../dist/src/core/decision.js'

function effective(raw) {
  const parsed = Config(raw)
  return normalizePolicy(Object.fromEntries(Object.entries(parsed).map(([key, value]) =>
    [key, typeof value?.get === 'function' ? value.get() : value])))
}

test('非法输入回退到保护性默认值，且不会导致 bundle 加载失败', () => {
  const config = effective({ sensitiveFiles: 'not a list', builtinSensitiveAsk: 0, askTimeoutMs: -1, tightenOnly: false })
  assert.deepEqual(config.sensitiveFiles, [])
  assert.equal(config.builtinSensitiveAsk, true)
  assert.equal(config.askTimeoutMs, 120_000)
  // 显式 false 不能放宽受保护项；导出边界保持 true。
  assert.equal(config.tightenOnly, true)
})

test('合法的自定义文件与较短的确认时间可通过导出的 Config 边界', () => {
  const config = effective({ sensitiveFiles: ['/home/fixture/protected.txt'], askTimeoutMs: 250 })
  assert.deepEqual(config.sensitiveFiles, ['/home/fixture/protected.txt'])
  assert.equal(config.askTimeoutMs, 250)
})

test('配置问题告警对去重后的代码只打印一次，且绝不打印原始值', () => {
  const warnings = []
  const warn = createConfigIssueWarner({ warn: (...args) => warnings.push(args.join(' ')) })
  const policy = {
    configIssues: [
      { code: 'unknown-config-key', detail: 'secret-value', count: 1 },
      { code: 'always-ask-invalid', count: 1 },
    ],
  }
  warn(policy)
  warn(policy)
  warn({ configIssues: policy.configIssues.map((issue) => ({ ...issue })) })
  assert.equal(warnings.length, 1, '相同代码签名恰好告警一次')
  assert.match(warnings[0], /always-ask-invalid/)
  assert.match(warnings[0], /unknown-config-key/)
  assert.doesNotMatch(warnings[0], /secret-value/, '原始配置值绝不进入日志')

  warn({ configIssues: [{ code: 'ask-timeout-invalid', count: 1 }] })
  assert.equal(warnings.length, 2, '签名变化后会再次告警')

  warn({ configIssues: [] })
  warn(policy)
  assert.equal(warnings.length, 3, '空集合会重置签名，之后再次出现时仍会告警')
})
