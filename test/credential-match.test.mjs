// 内置凭据清单匹配测试，锚定生产匹配器
// src/core/decision.js 中的 `isProtectedPath`。这些用例在移除多余的
// 从 test/rules.test.mjs 与 test/path-check.test.mjs 迁移而来，当时
// `pathTargetsCredentials`/`checkSensitiveRead` 辅助函数已从
// src/core/path-check.js 移除。平台显式选择大小写语义：win32 折叠大小写，
// linux（POSIX）精确比较。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isProtectedPath, normalizePolicy } from '../dist/src/core/decision.js'

const DEFAULT = () => normalizePolicy({})

test('isProtectedPath: 内置基名端到端覆盖具名凭据文件', () => {
  const policy = DEFAULT()
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_rsa', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_ed25519', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.git-credentials', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.netrc', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.npmrc', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/ntuser.dat', policy, 'win32'), true)
  // 注册表配置单元事务日志携带与配置单元相同的数据。
  assert.equal(isProtectedPath('C:/Users/me/ntuser.dat.LOG1', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/usrclass.dat.LOG2', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/ntuser.dat.regtrans-ms', policy, 'win32'), true)
  // AWS 共享凭据文件（按组合，而非基名）与系统配置单元。
  assert.equal(isProtectedPath('C:/Users/me/.aws/credentials', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Windows/System32/config/SAM', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Windows/System32/config/SYSTEM', policy, 'win32'), true)
  // 密钥对的公钥部分保持放行；Windows 匹配折叠大小写。
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_rsa.pub', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.SSH/ID_RSA', policy, 'win32'), true)
})

test('isProtectedPath: 已退役的 V1 规则族绝不匹配（行为消融）', () => {
  const policy = DEFAULT()
  // 目录片段：裸凭据目录不再是目标——
  // 仅其中的具名文件才是。
  assert.equal(isProtectedPath('C:/Users/me/.ssh', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.ssh/config', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.gnupg', policy, 'win32'), false)
  // 键后缀：已从匹配中退役。
  assert.equal(isProtectedPath('C:/keys/prod.pem', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/keys/prod.key', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.ssh/campfire-hk.pem', policy, 'win32'), false)
  // 浏览器配置/DPAPI 组合：已退役。
  assert.equal(isProtectedPath('C:/Users/me/AppData/Local/Google/Chrome/User Data/Default/Cookies', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/AppData/Roaming/Microsoft/Protect/x', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.config/gcloud/legacy_credentials/x.json', policy, 'win32'), false)
})

test('isProtectedPath: 2026-11 组合匹配其确切文件（win32 折叠、POSIX 精确）', () => {
  const policy = DEFAULT()
  for (const path of [
    'C:/Users/me/.kube/config',
    'C:/Users/me/.docker/config.json',
    'C:/Users/me/.config/gh/hosts.yml',
    'C:/Users/me/.config/gcloud/application_default_credentials.json',
    'C:/Users/me/.config/gcloud/credentials.db',
    'C:/Users/me/.config/gcloud/access_tokens.db',
    'C:/Users/me/.azure/accessTokens.json',
    'C:/Users/me/.azure/accessToken.json',
  ]) {
    assert.equal(isProtectedPath(path, policy, 'win32'), true, path)
    // Windows 路径上不区分大小写。
    assert.equal(
      isProtectedPath(path.replace('/me/', '/ME/').replace(/\.config/iu, '.CONFIG'), policy, 'win32'),
      true,
      path,
    )
  }
  // POSIX 精确比较，因此清单保留规范的 camelCase 拼写。
  assert.equal(isProtectedPath('/home/u/.azure/accessToken.json', policy, 'linux'), true)
  assert.equal(isProtectedPath('/home/u/.azure/accessTokens.json', policy, 'linux'), true)
  assert.equal(isProtectedPath('/home/u/.azure/accesstoken.json', policy, 'linux'), false)
})

test('isProtectedPath: 2026-11 组合对近似形式与非载体保持放行', () => {
  const policy = DEFAULT()
  for (const path of [
    'C:/Users/me/notes/.kube/readme.md',
    'C:/Users/me/.kube/config.bak',
    'C:/Users/me/.kube',
    'C:/Users/me/.docker/config.json.bak',
    'C:/Users/me/.docker/docker.json',
    'C:/Users/me/.config/gh/hosts.yml.bak',
    'C:/Users/me/.config/gh/hosts.yaml',
    // legacy_credentials 是一个目录：目录本身及其下
    // 各账户的 ADC 文件都不是内置凭据载体（R-04 文件级清单）。
    'C:/Users/me/.config/gcloud/legacy_credentials',
    'C:/Users/me/.config/gcloud/legacy_credentials/me/adc.json',
    'C:/Users/me/.config/gcloud/legacy_credentials/x.json',
    'C:/Users/me/.azure/token.json',
    'C:/Users/me/.azure/accessTokens.json.bak',
    'C:/Users/me/app/.kube/config.orig',
  ]) {
    assert.equal(isProtectedPath(path, policy, 'win32'), false, path)
  }
  // 已明确排除的条目继续保持排除（负责人裁定，R-04）。
  assert.equal(isProtectedPath('C:/Users/me/.aws/config', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.config/hub', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.kube', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.ssh', policy, 'win32'), false)
})

test('isProtectedPath: .my.cnf 是唯一新增基名；扩展名式名称保持退役', () => {
  const policy = DEFAULT()
  assert.equal(isProtectedPath('C:/Users/me/.my.cnf', policy, 'win32'), true)
  assert.equal(isProtectedPath('/home/me/.my.cnf', policy, 'linux'), true)
  assert.equal(isProtectedPath('C:/Users/me/my.cnf', policy, 'win32'), false, '没有前导点时它不是载体')
  assert.equal(isProtectedPath('C:/Users/me/.my.cnf.bak', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/app/config/.my.cnf.bak2', policy, 'win32'), false)
})

test('isProtectedPath: DSH 管理的凭据文件保留在清单中（DSR-003 意图）', () => {
  const policy = DEFAULT()
  assert.equal(isProtectedPath('C:/Users/me/.dsh/.credentials.yaml', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.dsh/.auteur-media-secret', policy, 'win32'), true)
  // 但 .dsh 本身仍是非法凭据目录。
  assert.equal(isProtectedPath('C:/Users/me/.dsh/sessions/abc/session.jsonl.zstd', policy, 'win32'), false)
})

test('isProtectedPath: dotenv 文件不是内置凭据载体（R-05）', () => {
  const policy = DEFAULT()
  for (const name of ['.env', '.env.local', '.env.production.local', '.env.development.local']) {
    assert.equal(isProtectedPath(`C:/Users/me/app/${name}`, policy, 'win32'), false, name)
  }
  // DSR-018 清单的幸存项保持受保护。
  assert.equal(isProtectedPath('C:/Users/me/.npmrc', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.pypirc', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.netrc', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.pgpass', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.git-credentials', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.dsh/.credentials.yaml', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.dsh/.auteur-media-secret', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_rsa', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_ed25519', policy, 'win32'), true)
})

test('isProtectedPath: .env 模板与近似 dotenv 名称也不是载体', () => {
  const policy = DEFAULT()
  for (const name of ['.env.example', '.env.sample', '.env.template', '.envrc', '.env.local.bak', 'env', '.environment', '.env.', '.env..local']) {
    assert.equal(isProtectedPath(`C:/Users/me/app/${name}`, policy, 'win32'), false, name)
  }
})

test('isProtectedPath: POSIX 比较保留大小写，且凭据组合要求确切文件', () => {
  const policy = normalizePolicy({ sensitiveFiles: ['/workspace/Secret'] })
  assert.equal(isProtectedPath('/workspace/Secret', policy, 'linux'), true)
  assert.equal(isProtectedPath('/workspace/secret', policy, 'linux'), false)
  assert.equal(isProtectedPath('/home/me/.SSH/ID_RSA', policy, 'linux'), false)
  assert.equal(isProtectedPath('/home/me/.aws/credentials/other', policy, 'linux'), false)
})

test('isProtectedPath: 内置凭据命中（win32）', () => {
  const policy = DEFAULT()
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_rsa', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.npmrc', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.aws/credentials', policy, 'win32'), true)
  // 2026-11 确认新增的组合以及 .my.cnf 基名。
  assert.equal(isProtectedPath('C:/Users/me/.kube/config', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.docker/config.json', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.config/gcloud/credentials.db', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.azure/accessTokens.json', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.my.cnf', policy, 'win32'), true)
  // 近似形式保持放行，即使其所在目录看起来像凭据载体目录。
  assert.equal(isProtectedPath('C:/Users/me/.kube/config.bak', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/notes/.kube/readme.md', policy, 'win32'), false)
})

test('isProtectedPath: 用户标记的确切路径（Windows 不区分大小写，POSIX 精确）', () => {
  const posix = normalizePolicy({ sensitiveFiles: ['/workspace/app/.env.production'] })
  assert.equal(isProtectedPath('/workspace/app/.env.production', posix, 'linux'), true)
  assert.equal(isProtectedPath('/workspace/app/.envrc', posix, 'linux'), false)
  assert.equal(isProtectedPath('/workspace/app/.env.production.bak', posix, 'linux'), false)
  assert.equal(isProtectedPath('/workspace/app/sub/.env.production', posix, 'linux'), false)

  const win = normalizePolicy({ sensitiveFiles: ['C:/Users/me/.env.production'] })
  assert.equal(isProtectedPath('c:/users/ME/.env.production', win, 'win32'), true)
  assert.equal(isProtectedPath('C:\\Users\\me\\.env.production', win, 'win32'), true)
})

test('isProtectedPath: 普通文件与未标记 .env 保持放行', () => {
  const policy = DEFAULT()
  assert.equal(isProtectedPath('/workspace/app/src/core/rules.js', policy, 'linux'), false)
  // R-05：普通未标记的 dotenv 文件不受保护；只有 Profile 标记才使其受保护。
  for (const name of ['.env', '.env.local', '.env.prod.local', '.env.example', '.env.sample', '.env.template', '.env.production']) {
    assert.equal(isProtectedPath(`/workspace/app/${name}`, policy, 'linux'), false, name)
  }
  assert.equal(isProtectedPath('/workspace/app/.git/config', policy, 'linux'), false)
  assert.equal(isProtectedPath('C:/Windows/System32/drivers/etc/hosts', policy, 'win32'), false)
})

test('isProtectedPath: builtinSensitiveAsk 控制内置通道，但从不影响已标记路径', () => {
  const off = normalizePolicy({ builtinSensitiveAsk: false })
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_rsa', off, 'win32'), false)
  const marked = normalizePolicy({ builtinSensitiveAsk: false, sensitiveFiles: ['/workspace/app/.env.production'] })
  assert.equal(isProtectedPath('/workspace/app/.env.production', marked, 'linux'), true)
})

test('isProtectedPath: 同时被标记且属内置的路径保持受保护', () => {
  const both = normalizePolicy({ sensitiveFiles: ['C:/Users/me/.ssh/id_rsa'] })
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_rsa', both, 'win32'), true)
})
