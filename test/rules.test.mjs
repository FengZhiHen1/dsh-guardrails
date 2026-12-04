// V2 target-model data-shape tests: the narrow builtin credential list and the
// user-marked file channel. The lists live in rules.js (single maintenance point);
// these tests pin the narrow V2 shape so the retired V1 breadth (directory segments,
// key suffixes, browser/DPAPI combos) cannot creep back silently. Behavioral matching
// is covered against the production matcher in credential-match.test.mjs.
// Run: node --test test/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CRED_BASENAMES,
  CRED_COMBOS,
} from '../dist/src/core/rules.js'

test('V2 builtin list is the narrow file-level set (DSR-015)', () => {
  // Named credential files only.
  for (const name of ['id_rsa', 'id_ed25519', '.npmrc', '.netrc', '.git-credentials', '.pgpass', '.pypirc']) {
    assert.ok(CRED_BASENAMES.has(name), `${name} must stay in the builtin list`)
  }
  // The retired V1 breadth must NOT be reachable through the basename list.
  for (const retired of ['.pem', '.key', '.p12']) {
    assert.equal(
      [...CRED_BASENAMES].some((n) => n.endsWith(retired)),
      false,
      `suffix-style matching (${retired}) must stay retired`,
    )
  }
  // The confirmed combos: AWS credentials, system hives, and the 2026-11 CLI/cloud
  // credential carriers (exact trailing segment combinations, never directories).
  assert.deepEqual(
    CRED_COMBOS.map((c) => c.join('/')).sort(),
    [
      '.aws/credentials', '.azure/accessToken.json', '.azure/accessTokens.json', '.config/gcloud/access_tokens.db',
      '.config/gcloud/application_default_credentials.json', '.config/gcloud/credentials.db',
      '.config/gh/hosts.yml', '.docker/config.json', '.kube/config',
      'system32/config/sam', 'system32/config/security', 'system32/config/system',
    ],
  )
})

test('basename list adds no extension class and keeps ordinary .env names out', () => {
  // No extension class entered the basename list (only the exact `.my.cnf` name did).
  assert.equal([...CRED_BASENAMES].some((n) => n.endsWith('.cnf') && n !== '.my.cnf'), false)
  assert.equal(CRED_BASENAMES.has('.pem'), false)
  assert.equal(CRED_BASENAMES.has('.key'), false)
  // R-05: ordinary dotenv names and their template/near-miss forms are not carriers.
  for (const name of [
    '.env', '.env.local', '.env.production.local', '.env.development.local',
    '.env.example', '.env.sample', '.env.template', '.envrc', '.env.', '.env..local',
  ]) {
    assert.equal(CRED_BASENAMES.has(name), false, name)
  }
})
