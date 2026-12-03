// Path-level rule unit tests for src/core/path-check.js (V2 sensitive-read
// matching: builtin credential list + user-marked exact paths).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  baseNameOf,
  checkSensitiveRead,
  isAbsolutePath,
  normCompare,
  resolvePath,
  segmentsOf,
  slash,
} from '../src/core/path-check.js'

const RULES = { sensitiveFiles: [], builtinSensitiveAsk: true }
const MARKED = {
  sensitiveFiles: ['E:/Project/app/.env.production', 'C:/Users/me/.kube/config'],
  builtinSensitiveAsk: true,
}
const BASE = 'E:/Project/DSH_Plugins'

test('resolvePath: absolute, relative, dot-dot folding, separators', () => {
  assert.equal(resolvePath(BASE, 'C:/abs/path'), 'C:/abs/path')
  assert.equal(resolvePath(BASE, 'C:\\abs\\path'), 'C:/abs/path') // backslash form
  assert.equal(resolvePath(BASE, '/abs/path'), '/abs/path')
  assert.equal(resolvePath(BASE, 'sub/file.txt'), 'E:/Project/DSH_Plugins/sub/file.txt')
  assert.equal(resolvePath(BASE, '../other'), 'E:/Project/other')
  assert.equal(resolvePath(BASE, './x/./y'), 'E:/Project/DSH_Plugins/x/y')
  assert.equal(resolvePath('', 'x'), 'x')
  assert.equal(resolvePath('/workspace/app', '../secret'), '/workspace/secret')
  assert.equal(resolvePath('/workspace', '/a/../b'), '/b')
})

test('segmentsOf / baseNameOf / normCompare / slash basics', () => {
  assert.deepEqual(segmentsOf('a/b/c'), ['a', 'b', 'c'])
  assert.deepEqual(segmentsOf('a\\b\\c'), ['a', 'b', 'c'])
  assert.deepEqual(segmentsOf('./a/'), ['a'])
  assert.equal(baseNameOf('a/b/c.txt'), 'c.txt')
  assert.equal(normCompare('A:\\B'), 'a:/b')
  assert.equal(slash('a\\b'), 'a/b')
  assert.equal(isAbsolutePath('C:/x'), true)
  assert.equal(isAbsolutePath('/x'), true)
  assert.equal(isAbsolutePath('x/y'), false)
})

test('POSIX comparisons preserve case and credential combos require the exact file', () => {
  const rules = { sensitiveFiles: ['/workspace/Secret'], builtinSensitiveAsk: true }
  assert.equal(checkSensitiveRead('/workspace/Secret', rules), 'marked')
  assert.equal(checkSensitiveRead('/workspace/secret', rules), null)
  assert.equal(checkSensitiveRead('/home/me/.SSH/ID_RSA', rules), null)
  assert.equal(checkSensitiveRead('/home/me/.aws/credentials/other', rules), null)
})

test('checkSensitiveRead: builtin credential hits', () => {
  assert.equal(checkSensitiveRead(resolvePath(BASE, 'C:/Users/me/.ssh/id_rsa'), RULES), 'credentials')
  assert.equal(checkSensitiveRead(resolvePath(BASE, 'C:/Users/me/.npmrc'), RULES), 'credentials')
  assert.equal(checkSensitiveRead(resolvePath(BASE, 'C:/Users/me/.aws/credentials'), RULES), 'credentials')
  // 2026-11 confirmed combo additions and the .my.cnf basename.
  assert.equal(checkSensitiveRead(resolvePath(BASE, 'C:/Users/me/.kube/config'), RULES), 'credentials')
  assert.equal(checkSensitiveRead(resolvePath(BASE, 'C:/Users/me/.docker/config.json'), RULES), 'credentials')
  assert.equal(checkSensitiveRead(resolvePath(BASE, 'C:/Users/me/.config/gcloud/credentials.db'), RULES), 'credentials')
  assert.equal(checkSensitiveRead(resolvePath(BASE, 'C:/Users/me/.azure/accessTokens.json'), RULES), 'credentials')
  assert.equal(checkSensitiveRead(resolvePath(BASE, 'C:/Users/me/.my.cnf'), RULES), 'credentials')
  // Near-misses stay free even though their directory looks like a carrier directory.
  assert.equal(checkSensitiveRead(resolvePath(BASE, 'C:/Users/me/.kube/config.bak'), RULES), null)
  assert.equal(checkSensitiveRead(resolvePath(BASE, 'C:/Users/me/notes/.kube/readme.md'), RULES), null)
})

test('checkSensitiveRead: user-marked exact paths (case-insensitive, separator-insensitive)', () => {
  assert.equal(
    checkSensitiveRead(resolvePath('E:/Project/app', '.env.production'), MARKED),
    'marked',
  )
  assert.equal(checkSensitiveRead('e:/project/app/.env.production', MARKED), 'marked')
  assert.equal(checkSensitiveRead('E:\\Project\\app\\.env.production', MARKED), 'marked')
  // `.kube/config` joined the builtin combo list (2026-11): the builtin channel
  // reports first, so a coinciding user mark reads as 'credentials', not 'marked'.
  assert.equal(checkSensitiveRead('c:/users/ME/.KUBE/config', MARKED), 'credentials')
  // A sibling or subpath is NOT the marked file. `.env` itself is not a builtin
  // carrier (R-05), so a non-carrier sibling is used to show marking does not spread.
  assert.equal(checkSensitiveRead('E:/Project/app/.envrc', MARKED), null)
  assert.equal(checkSensitiveRead('E:/Project/app/.env.production.bak', MARKED), null)
  assert.equal(checkSensitiveRead('E:/Project/app/sub/.env.production', MARKED), null)
})

test('checkSensitiveRead: ordinary files and unmarked .env stay free; only marked or carrier names hit', () => {
  assert.equal(checkSensitiveRead(resolvePath(BASE, 'src/core/rules.js'), RULES), null)
  // R-05: ordinary unmarked dotenv files are not protected; only a Profile mark does.
  assert.equal(checkSensitiveRead(resolvePath(BASE, '.env'), RULES), null)
  assert.equal(checkSensitiveRead(resolvePath(BASE, '.env.local'), RULES), null)
  assert.equal(checkSensitiveRead(resolvePath(BASE, '.env.prod.local'), RULES), null)
  assert.equal(checkSensitiveRead(resolvePath(BASE, '.env.example'), RULES), null)
  assert.equal(checkSensitiveRead(resolvePath(BASE, '.env.sample'), RULES), null)
  assert.equal(checkSensitiveRead(resolvePath(BASE, '.env.template'), RULES), null)
  assert.equal(checkSensitiveRead(resolvePath(BASE, '.env.production'), RULES), null)
  assert.equal(checkSensitiveRead(resolvePath(BASE, '.git/config'), RULES), null)
  assert.equal(checkSensitiveRead(resolvePath(BASE, 'C:/Windows/System32/drivers/etc/hosts'), RULES), null)
})

test('checkSensitiveRead: builtin toggle off removes only the builtin channel', () => {
  const off = { ...RULES, builtinSensitiveAsk: false }
  assert.equal(checkSensitiveRead('C:/Users/me/.ssh/id_rsa', off), null)
  assert.equal(checkSensitiveRead('E:/Project/app/.env.production', { ...off, sensitiveFiles: MARKED.sensitiveFiles }), 'marked')
})

test('checkSensitiveRead: marked beats nothing but credentials wins ties', () => {
  // A marked file that also matches the builtin list reports 'credentials'.
  const both = { sensitiveFiles: ['C:/Users/me/.ssh/id_rsa'], builtinSensitiveAsk: true }
  assert.equal(checkSensitiveRead('C:/Users/me/.ssh/id_rsa', both), 'credentials')
})
