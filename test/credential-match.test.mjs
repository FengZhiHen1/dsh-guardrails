// Builtin credential-list matching tests pinned against the production matcher
// `isProtectedPath` in src/core/decision.js. These cases were migrated from
// test/rules.test.mjs and test/path-check.test.mjs when the redundant
// `pathTargetsCredentials`/`checkSensitiveRead` helpers were removed from
// src/core/path-check.js. Platform selects case semantics explicitly: win32 folds,
// linux (POSIX) compares exactly.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isProtectedPath, normalizePolicy } from '../dist/src/core/decision.js'

const DEFAULT = () => normalizePolicy({})

test('isProtectedPath: builtin basenames cover the named credential files end-to-end', () => {
  const policy = DEFAULT()
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_rsa', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_ed25519', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.git-credentials', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.netrc', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.npmrc', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/ntuser.dat', policy, 'win32'), true)
  // Hive transaction logs carry the same data as the hive.
  assert.equal(isProtectedPath('C:/Users/me/ntuser.dat.LOG1', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/usrclass.dat.LOG2', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/ntuser.dat.regtrans-ms', policy, 'win32'), true)
  // The AWS shared-credentials file (combo, not a basename) and the system hives.
  assert.equal(isProtectedPath('C:/Users/me/.aws/credentials', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Windows/System32/config/SAM', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Windows/System32/config/SYSTEM', policy, 'win32'), true)
  // Public half of a key pair stays free; Windows matching folds case.
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_rsa.pub', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.SSH/ID_RSA', policy, 'win32'), true)
})

test('isProtectedPath: retired V1 rule families never match (behavioral ablation)', () => {
  const policy = DEFAULT()
  // Directory segments: a bare credential DIRECTORY is no longer a target —
  // only named files inside it are.
  assert.equal(isProtectedPath('C:/Users/me/.ssh', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.ssh/config', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.gnupg', policy, 'win32'), false)
  // Key suffixes: retired from matching.
  assert.equal(isProtectedPath('C:/keys/prod.pem', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/keys/prod.key', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.ssh/campfire-hk.pem', policy, 'win32'), false)
  // Browser profiles / DPAPI combos: retired.
  assert.equal(isProtectedPath('C:/Users/me/AppData/Local/Google/Chrome/User Data/Default/Cookies', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/AppData/Roaming/Microsoft/Protect/x', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.config/gcloud/legacy_credentials/x.json', policy, 'win32'), false)
})

test('isProtectedPath: 2026-11 combos match their exact files (win32 fold and POSIX exact)', () => {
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
    // Case-insensitive on Windows paths.
    assert.equal(
      isProtectedPath(path.replace('/me/', '/ME/').replace(/\.config/iu, '.CONFIG'), policy, 'win32'),
      true,
      path,
    )
  }
  // POSIX compares exactly, so the manifest keeps the canonical camelCase spellings.
  assert.equal(isProtectedPath('/home/u/.azure/accessToken.json', policy, 'linux'), true)
  assert.equal(isProtectedPath('/home/u/.azure/accessTokens.json', policy, 'linux'), true)
  assert.equal(isProtectedPath('/home/u/.azure/accesstoken.json', policy, 'linux'), false)
})

test('isProtectedPath: 2026-11 combos keep near-misses and non-carriers free', () => {
  const policy = DEFAULT()
  for (const path of [
    'C:/Users/me/notes/.kube/readme.md',
    'C:/Users/me/.kube/config.bak',
    'C:/Users/me/.kube',
    'C:/Users/me/.docker/config.json.bak',
    'C:/Users/me/.docker/docker.json',
    'C:/Users/me/.config/gh/hosts.yml.bak',
    'C:/Users/me/.config/gh/hosts.yaml',
    // legacy_credentials is a DIRECTORY: the directory itself and the per-account
    // ADC files under it are not builtin carriers (R-04 file-level list).
    'C:/Users/me/.config/gcloud/legacy_credentials',
    'C:/Users/me/.config/gcloud/legacy_credentials/me/adc.json',
    'C:/Users/me/.config/gcloud/legacy_credentials/x.json',
    'C:/Users/me/.azure/token.json',
    'C:/Users/me/.azure/accessTokens.json.bak',
    'C:/Users/me/app/.kube/config.orig',
  ]) {
    assert.equal(isProtectedPath(path, policy, 'win32'), false, path)
  }
  // Explicitly ruled-out entries stay out (Leader ruling, R-04).
  assert.equal(isProtectedPath('C:/Users/me/.aws/config', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.config/hub', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.kube', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/.ssh', policy, 'win32'), false)
})

test('isProtectedPath: .my.cnf is the only new basename; extension-style names stay retired', () => {
  const policy = DEFAULT()
  assert.equal(isProtectedPath('C:/Users/me/.my.cnf', policy, 'win32'), true)
  assert.equal(isProtectedPath('/home/me/.my.cnf', policy, 'linux'), true)
  assert.equal(isProtectedPath('C:/Users/me/my.cnf', policy, 'win32'), false, 'without the leading dot it is not the carrier')
  assert.equal(isProtectedPath('C:/Users/me/.my.cnf.bak', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/app/config/.my.cnf.bak2', policy, 'win32'), false)
})

test('isProtectedPath: DSH-managed credential files stay on the list (DSR-003 intent)', () => {
  const policy = DEFAULT()
  assert.equal(isProtectedPath('C:/Users/me/.dsh/.credentials.yaml', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.dsh/.auteur-media-secret', policy, 'win32'), true)
  // But .dsh itself remains a non-credential directory.
  assert.equal(isProtectedPath('C:/Users/me/.dsh/sessions/abc/session.jsonl.zstd', policy, 'win32'), false)
})

test('isProtectedPath: dotenv files are NOT builtin credential carriers (R-05)', () => {
  const policy = DEFAULT()
  for (const name of ['.env', '.env.local', '.env.production.local', '.env.development.local']) {
    assert.equal(isProtectedPath(`C:/Users/me/app/${name}`, policy, 'win32'), false, name)
  }
  // The DSR-018 list survivors stay protected.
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

test('isProtectedPath: .env templates and near-miss dotenv names are not carriers either', () => {
  const policy = DEFAULT()
  for (const name of ['.env.example', '.env.sample', '.env.template', '.envrc', '.env.local.bak', 'env', '.environment', '.env.', '.env..local']) {
    assert.equal(isProtectedPath(`C:/Users/me/app/${name}`, policy, 'win32'), false, name)
  }
})

test('isProtectedPath: POSIX comparisons preserve case and credential combos require the exact file', () => {
  const policy = normalizePolicy({ sensitiveFiles: ['/workspace/Secret'] })
  assert.equal(isProtectedPath('/workspace/Secret', policy, 'linux'), true)
  assert.equal(isProtectedPath('/workspace/secret', policy, 'linux'), false)
  assert.equal(isProtectedPath('/home/me/.SSH/ID_RSA', policy, 'linux'), false)
  assert.equal(isProtectedPath('/home/me/.aws/credentials/other', policy, 'linux'), false)
})

test('isProtectedPath: builtin credential hits (win32)', () => {
  const policy = DEFAULT()
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_rsa', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.npmrc', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.aws/credentials', policy, 'win32'), true)
  // 2026-11 confirmed combo additions and the .my.cnf basename.
  assert.equal(isProtectedPath('C:/Users/me/.kube/config', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.docker/config.json', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.config/gcloud/credentials.db', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.azure/accessTokens.json', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/.my.cnf', policy, 'win32'), true)
  // Near-misses stay free even though their directory looks like a carrier directory.
  assert.equal(isProtectedPath('C:/Users/me/.kube/config.bak', policy, 'win32'), false)
  assert.equal(isProtectedPath('C:/Users/me/notes/.kube/readme.md', policy, 'win32'), false)
})

test('isProtectedPath: user-marked exact paths (case-insensitive on Windows, exact on POSIX)', () => {
  const posix = normalizePolicy({ sensitiveFiles: ['/workspace/app/.env.production'] })
  assert.equal(isProtectedPath('/workspace/app/.env.production', posix, 'linux'), true)
  assert.equal(isProtectedPath('/workspace/app/.envrc', posix, 'linux'), false)
  assert.equal(isProtectedPath('/workspace/app/.env.production.bak', posix, 'linux'), false)
  assert.equal(isProtectedPath('/workspace/app/sub/.env.production', posix, 'linux'), false)

  const win = normalizePolicy({ sensitiveFiles: ['C:/Users/me/.env.production'] })
  assert.equal(isProtectedPath('c:/users/ME/.env.production', win, 'win32'), true)
  assert.equal(isProtectedPath('C:\\Users\\me\\.env.production', win, 'win32'), true)
})

test('isProtectedPath: ordinary files and unmarked .env stay free', () => {
  const policy = DEFAULT()
  assert.equal(isProtectedPath('/workspace/app/src/core/rules.js', policy, 'linux'), false)
  // R-05: ordinary unmarked dotenv files are not protected; only a Profile mark does.
  for (const name of ['.env', '.env.local', '.env.prod.local', '.env.example', '.env.sample', '.env.template', '.env.production']) {
    assert.equal(isProtectedPath(`/workspace/app/${name}`, policy, 'linux'), false, name)
  }
  assert.equal(isProtectedPath('/workspace/app/.git/config', policy, 'linux'), false)
  assert.equal(isProtectedPath('C:/Windows/System32/drivers/etc/hosts', policy, 'win32'), false)
})

test('isProtectedPath: builtinSensitiveAsk gates the builtin channel but never marked paths', () => {
  const off = normalizePolicy({ builtinSensitiveAsk: false })
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_rsa', off, 'win32'), false)
  const marked = normalizePolicy({ builtinSensitiveAsk: false, sensitiveFiles: ['/workspace/app/.env.production'] })
  assert.equal(isProtectedPath('/workspace/app/.env.production', marked, 'linux'), true)
})

test('isProtectedPath: a path that is both marked and builtin stays protected', () => {
  const both = normalizePolicy({ sensitiveFiles: ['C:/Users/me/.ssh/id_rsa'] })
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_rsa', both, 'win32'), true)
})
