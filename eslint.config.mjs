// ESLint 扁平配置（flat config）。
//
// 检查范围：自有 TypeScript 源码、构建/检查脚本，以及保留的解析器 MJS（Node ESM）。
// `src/client/` 浏览器包不在 Node 规则集内：它按 `window.__ModuleLoader__.load(...)`
// 形态原字节交付，源码结构由 settings-client 测试断言，套用 Node 规则集没有实际收益。
// 测试（test/）与验证（verify/）脚本保持既有编排，由各自入口负责，不在本文件纳入。
import js from '@eslint/js'
import tseslint from 'typescript-eslint'

// Node 运行时全局量：解析器 MJS 与构建脚本会用到。
const nodeGlobals = {
  process: 'readonly',
  console: 'readonly',
  URL: 'readonly',
  Buffer: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
}

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'tmp/**',
      'vendor/**',
      'reports/**',
      'docs/**',
      'test/**',
      'verify/**',
      // 浏览器客户端包：交付形态特殊，不套用 Node 规则集。
      'src/client/**',
      'spike/**/*.mjs',
    ],
  },
  {
    // 自有 TypeScript 源码：TS 推荐集 + 类型感知无关的基础规则。
    files: ['index.ts', 'spike/**/*.ts', 'src/**/*.ts'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
    },
  },
  {
    // 保留的解析器 MJS 与工具脚本：纯 JS 规则集。
    files: ['src/**/*.mjs', 'eslint.config.mjs', 'scripts/**/*.mjs'],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: nodeGlobals,
    },
  },
)
