// V2 目标模型数据形状测试：窄化的内置凭据清单与
// 用户标记的文件通道。清单位于 rules.js（单一维护点）；
// 这些测试锁定窄化的 V2 形状，使已退役的 V1 广度（目录片段、
// 键后缀、浏览器/DPAPI 组合）不会悄悄回流。行为匹配
// 针对生产匹配器在 credential-match.test.mjs 中覆盖。
// 运行：node --test test/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CRED_BASENAMES,
  CRED_COMBOS,
} from '../dist/src/core/rules.js'

test('V2 内置清单是窄化的文件级集合（DSR-015）', () => {
  // 仅限具名凭据文件。
  for (const name of ['id_rsa', 'id_ed25519', '.npmrc', '.netrc', '.git-credentials', '.pgpass', '.pypirc']) {
    assert.ok(CRED_BASENAMES.has(name), `${name} 必须保留在内置清单中`)
  }
  // 已退役的 V1 广度绝不可通过基名清单触达。
  for (const retired of ['.pem', '.key', '.p12']) {
    assert.equal(
      [...CRED_BASENAMES].some((n) => n.endsWith(retired)),
      false,
      `后缀式匹配（${retired}）必须保持退役`,
    )
  }
  // 已确认的组合：AWS 凭据、系统注册表配置单元，以及 2026-11 的 CLI/云
  // 凭据载体（按精确的尾部片段组合，绝不按目录）。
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

test('基名清单不引入扩展名类别，并排除普通 .env 名称', () => {
  // 基名清单未引入任何扩展名类别（仅精确的 `.my.cnf` 名称被纳入）。
  assert.equal([...CRED_BASENAMES].some((n) => n.endsWith('.cnf') && n !== '.my.cnf'), false)
  assert.equal(CRED_BASENAMES.has('.pem'), false)
  assert.equal(CRED_BASENAMES.has('.key'), false)
  // R-05：普通 dotenv 名称及其模板/近似形式都不是凭据载体。
  for (const name of [
    '.env', '.env.local', '.env.production.local', '.env.development.local',
    '.env.example', '.env.sample', '.env.template', '.envrc', '.env.', '.env..local',
  ]) {
    assert.equal(CRED_BASENAMES.has(name), false, name)
  }
})
