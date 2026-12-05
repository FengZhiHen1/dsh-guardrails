// #11：target-paths 纯模块的确定性单测（无 I/O、无共享状态）。

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  selectorFromDeviceMutation,
  deviceMutationPaths,
  firstExactPath,
  gitHistoryIdentityPath,
} from '../dist/src/adapter/evidence/target-paths.js'

test('selectorFromDeviceMutation：仅提取器形状的 {diskNumber}/{driveLetter}', () => {
  assert.deepEqual(selectorFromDeviceMutation({ diskNumber: 2 }), { diskNumber: 2 })
  assert.deepEqual(selectorFromDeviceMutation({ driveLetter: 'D' }), { driveLetter: 'D' })
  assert.deepEqual(selectorFromDeviceMutation({ diskNumber: 1, driveLetter: 'E', other: 'x' }), {
    diskNumber: 1,
    driveLetter: 'E',
  })
  // 字符串/数组/空对象/非安全整数 -> null
  assert.equal(selectorFromDeviceMutation('C:/foo'), null)
  assert.equal(selectorFromDeviceMutation([]), null)
  assert.equal(selectorFromDeviceMutation({}), null)
  assert.equal(selectorFromDeviceMutation({ diskNumber: 1.5 }), null)
  assert.equal(selectorFromDeviceMutation(null), null)
})

test('deviceMutationPaths：字符串路径或携带 path 的对象', () => {
  assert.deepEqual(deviceMutationPaths('/dev/sdb'), ['/dev/sdb'])
  assert.deepEqual(deviceMutationPaths({ path: '/dev/sdc' }), ['/dev/sdc'])
  assert.deepEqual(deviceMutationPaths({}), [])
  assert.deepEqual(deviceMutationPaths({ path: '' }), [])
  assert.deepEqual(deviceMutationPaths(''), [])
  assert.deepEqual(deviceMutationPaths(null), [])
})

test('firstExactPath：exact 取首个非空路径、subtree 取 root', () => {
  assert.equal(firstExactPath({ kind: 'exact', paths: ['/a', '/b'] }), '/a')
  assert.equal(firstExactPath({ kind: 'exact', paths: ['', '/b'] }), '/b')
  assert.equal(firstExactPath({ kind: 'exact', paths: [] }), null)
  assert.equal(firstExactPath({ kind: 'subtree', root: '/r' }), '/r')
  assert.equal(firstExactPath({ kind: 'unknown' }), null)
  assert.equal(firstExactPath({ kind: 'pattern', base: '/p' }), null)
})

test('gitHistoryIdentityPath：有界探测的公共目录优先，回退 cwd，非绝对 cwd 回退空串', async () => {
  const cwd = process.cwd()
  const withCommon = { commonDirFor: async () => '/repo/common' }
  const withoutCommon = { commonDirFor: async () => null }
  assert.equal(await gitHistoryIdentityPath({ context: { cwd } }, withCommon), '/repo/common')
  // commonDirFor 返回 null -> 回退到（规范化的）cwd。
  assert.equal(await gitHistoryIdentityPath({ context: { cwd } }, withoutCommon), cwd)
  // 非绝对或缺失 cwd -> 无基准，返回空串。
  assert.equal(await gitHistoryIdentityPath({ context: { cwd: 'relative/dir' } }, withCommon), '')
  assert.equal(await gitHistoryIdentityPath({ context: {} }, withCommon), '')
})
