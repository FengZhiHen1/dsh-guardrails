// ESLint flat config.
//
// Scope is intentionally incremental: only TypeScript sources and the new
// toolchain configuration files are linted today. The existing JavaScript
// tree under src/, test/ and verify/ predates this toolchain; enabling lint on
// it would surface a large number of unrelated legacy findings that this task
// is not allowed to bulk-fix. Those directories are added to this config in
// later, staged steps.
import js from '@eslint/js'
import tseslint from 'typescript-eslint'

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
      'index.js',
      // Legacy JavaScript, adopted in later stages.
      'src/**/*.js',
      'src/**/*.mjs',
      'spike/**/*.mjs',
    ],
  },
  {
    files: ['spike/**/*.ts', 'src/**/*.ts'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
    },
  },
  {
    files: ['eslint.config.mjs', 'scripts/**/*.mjs'],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        process: 'readonly',
        console: 'readonly',
        URL: 'readonly',
      },
    },
  },
)
