// 调用级只读保护匹配视图（prepareProtection）回归。
//
// 目标：单次可信策略视图 + 预折叠标记集合，逐路径匹配不再重复规范化配置；
// 语义与 isProtectedPath 完全一致（Windows 折叠 / POSIX 严格 / 内置 / 标记 / 非法输入）；
// 取证层可复用它且保留自定义注入缝与配置热更新（每次 collect 重新构造，无全局缓存）。
// 平台显式选择大小写语义。

import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { isProtectedPath, normalizePolicy, prepareProtection } from '../dist/src/core/decision.js'
import { collectEvidence } from '../dist/src/adapter/evidence/index.js'

const hostContext = (cwd) => ({ domain: 'host', cwd, platform: process.platform })

/** 一组覆盖内置/标记/非公共后缀/非法输入的样本，用于逐点与 isProtectedPath 对照。 */
const SAMPLES = [
  'C:/Users/me/.ssh/id_rsa',
  'C:/Users/me/.SSH/ID_RSA',
  'C:/Users/me/.ssh/id_rsa.pub',
  'C:/Windows/System32/config/SAM',
  'C:/Users/me/project/secrets/custom.txt',
  'C:/Users/me/project/secrets/CUSTOM.TXT',
  '/home/me/.netrc',
  '',
  null,
  'x'.repeat(40000),
]

function policies() {
  return [
    normalizePolicy({}),
    normalizePolicy({ sensitiveFiles: ['C:/Users/me/project/secrets/custom.txt'] }),
    normalizePolicy({ builtinSensitiveAsk: false, sensitiveFiles: ['/home/me/.netrc'] }),
    normalizePolicy({ sensitiveFiles: ['C:/Users/me/project/secrets/custom.txt', 'C:\\Users\\me\\project\\secrets\\custom.txt'] }),
  ]
}

test('prepareProtection 与 isProtectedPath 逐点语义一致（win32 折叠 / linux 严格）', () => {
  for (const policy of policies()) {
    for (const platform of ['win32', 'windows', 'linux', 'posix', 'darwin', 'weird-unknown']) {
      const view = prepareProtection(policy, platform)
      for (const sample of SAMPLES) {
        assert.equal(
          view.matches(sample),
          isProtectedPath(sample, policy, platform),
          `policy=${JSON.stringify(policy.sensitiveFiles)} platform=${platform} sample=${String(sample).slice(0, 30)}`,
        )
      }
    }
  }
})

test('prepareProtection 保留外部原始输入校验（非法配置被清洗，仍给出保护性结果）', () => {
  // 原始配置：非法 sensitiveFiles 条目被丢弃，未知键报告，不抛错。
  const view = prepareProtection({ sensitiveFiles: 'not-an-array', builtinSensitiveAsk: true, bogus: 1 }, 'win32')
  assert.equal(view.matches('C:/Users/me/.ssh/id_rsa'), true, '内置匹配不受非法配置影响')
  // builtinSensitiveAsk 非布尔 → 保护性默认（true）保留。
  const view2 = prepareProtection({ builtinSensitiveAsk: 'yes' }, 'linux')
  assert.equal(view2.matches('/home/me/.netrc'), true)
})

test('取证层复用调用级视图：每次 collect 只构造一次、逐路径不再调用注入的 isProtectedPath', async () => {
  let prepareCalls = 0
  let injectedCalls = 0
  const prepare = (policy, platform) => {
    prepareCalls += 1
    return prepareProtection(policy, platform)
  }
  const injected = () => {
    injectedCalls += 1
    return false
  }
  const targets = ['/work/a', '/work/b', '/work/c']
  const analysis = {
    status: 'complete',
    operations: targets.map((t) => ({
      action: 'read-content',
      target: { kind: 'exact', paths: [t] },
      context: hostContext('/work'),
      condition: 'certain',
      recursive: false,
      preview: false,
    })),
    candidates: [],
    gaps: [],
  }
  const evidence = await collectEvidence(analysis, {
    policy: normalizePolicy({}), // 空策略 → 均非受保护，但仍走匹配路径
    platform: process.platform,
    isProtectedPath: injected,
    _prepareProtection: prepare,
  })
  assert.equal(prepareCalls, 1, '每次 collect 只构造一次调用级视图')
  assert.equal(injectedCalls, 0, '提供预构造视图后不再逐路径调用注入的 isProtectedPath')
  assert.ok('protectedHits' in evidence)
})

test('保留自定义注入缝：仅提供 isProtectedPath 时逐路径调用（回退路径）', async () => {
  let injectedCalls = 0
  const target = path.join(process.cwd(), 'secret.txt')
  const analysis = {
    status: 'complete',
    operations: [
      { action: 'read-content', target: { kind: 'exact', paths: [target] }, context: hostContext(process.cwd()), condition: 'certain', recursive: false, preview: false },
    ],
    candidates: [],
    gaps: [],
  }
  const evidence = await collectEvidence(analysis, {
    policy: normalizePolicy({}),
    platform: process.platform,
    isProtectedPath: () => {
      injectedCalls += 1
      return true
    },
  })
  assert.ok(injectedCalls >= 1, '回退路径逐路径调用注入匹配器')
  assert.ok(evidence.protectedHits.length >= 1, '自定义匹配器命中被记录')
})

test('配置热更新：两次 collect 使用各自最新策略，无跨调用陈旧缓存', async () => {
  const marked = path.join(process.cwd(), 'secret.txt')
  const analysis = {
    status: 'complete',
    operations: [
      { action: 'read-content', target: { kind: 'exact', paths: [marked] }, context: hostContext(process.cwd()), condition: 'certain', recursive: false, preview: false },
    ],
    candidates: [],
    gaps: [],
  }
  const prepare = (policy, platform) => prepareProtection(policy, platform)
  // 第一轮：不标记 → 非受保护。
  const first = await collectEvidence(analysis, {
    policy: normalizePolicy({}),
    platform: process.platform,
    isProtectedPath: () => false,
    _prepareProtection: prepare,
  })
  assert.equal(first.protectedHits.length, 0, '第一轮无标记 → 非受保护')
  // 第二轮：标记 → 受保护（策略热更新，未复用陈旧视图）。
  const second = await collectEvidence(analysis, {
    policy: normalizePolicy({ sensitiveFiles: [marked] }),
    platform: process.platform,
    isProtectedPath: () => false,
    _prepareProtection: prepare,
  })
  assert.ok(second.protectedHits.some((hit) => hit.path === marked), '第二轮新策略命中')
})
