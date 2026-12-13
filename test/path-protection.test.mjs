// prepareProtection 只读匹配视图的可推翻期望值回归。
//
// 不比较两个实现是否相等（那是自比自）；这里直接列出每个 (策略, 平台, 路径) 的期望真值，
// 若实现漂移会被这些硬编码期望推翻。大小写语义由平台显式决定：win32 折叠、linux 严格。

import test from 'node:test'
import assert from 'node:assert/strict'
import { isProtectedPath, normalizePolicy, prepareProtection } from '../dist/src/core/decision.js'

// 期望用例：policy 构造 → [platform, path, expected]。
const CASES = [
  {
    name: '默认策略：内置凭据载体按平台折叠命中',
    policy: () => normalizePolicy({}),
    rows: [
      ['win32', 'C:/Users/me/.ssh/id_rsa', true],
      ['win32', 'C:/Users/me/.SSH/ID_RSA', true], // win32 折叠
      ['linux', 'C:/Users/me/.SSH/ID_RSA', false], // linux 严格，大小写不符 → 不命中
      ['win32', 'C:/Users/me/.ssh/id_rsa.pub', false], // 公钥后缀不是载体
      ['win32', 'C:/Windows/System32/config/SAM', true],
      ['linux', '/home/me/.netrc', true],
      ['linux', '/home/me/notes.txt', false],
    ],
  },
  {
    name: '内置关闭：仅标记生效',
    policy: () => normalizePolicy({ builtinSensitiveAsk: false }),
    rows: [
      ['win32', 'C:/Users/me/.ssh/id_rsa', false], // 内置关闭且无标记
      ['linux', '/home/me/.netrc', false],
    ],
  },
  {
    name: '标记精确路径：win32 折叠、linux 严格',
    policy: () => normalizePolicy({ sensitiveFiles: ['C:/proj/secret.txt'] }),
    rows: [
      ['win32', 'C:/proj/secret.txt', true],
      ['win32', 'C:/proj/SECRET.txt', true], // 折叠命中
      ['linux', 'C:/proj/secret.txt', true],
      ['linux', 'C:/proj/SECRET.txt', false], // 严格不符
      ['win32', 'C:/proj/other.txt', false],
    ],
  },
  {
    name: '非法路径恒为 false',
    policy: () => normalizePolicy({}),
    rows: [
      ['win32', '', false],
      ['win32', null, false],
      ['win32', 'x'.repeat(40000), false], // 超过长度上限
      ['linux', 'has\0nul', false],
    ],
  },
]

for (const { name, policy, rows } of CASES) {
  test(`prepareProtection: ${name}`, () => {
    for (const [platform, path, expected] of rows) {
      assert.equal(
        prepareProtection(policy(), platform).matches(path),
        expected,
        `platform=${platform} path=${String(path).slice(0, 24)}`,
      )
    }
  })
}

test('isProtectedPath 与 prepareProtection 同一批期望值（对外入口一致）', () => {
  for (const { policy, rows } of CASES) {
    for (const [platform, path, expected] of rows) {
      assert.equal(isProtectedPath(path, policy(), platform), expected, `platform=${platform}`)
    }
  }
})
