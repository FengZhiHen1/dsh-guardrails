// 核心事实和判定不能反向依赖适配层。按语法树检查跨行导入和类型转出。
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

for (const name of ['facts', 'decision']) {
  test(`core/${name}.ts 不依赖适配层或宿主 SDK`, () => {
    const text = readFileSync(new URL(`../src/core/${name}.ts`, import.meta.url), 'utf8')
    const source = ts.createSourceFile(`${name}.ts`, text, ts.ScriptTarget.Latest)
    for (const node of source.statements) {
      if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue
      const specifier = node.moduleSpecifier
      if (specifier && ts.isStringLiteral(specifier)) {
        assert.doesNotMatch(specifier.text, /(?:^|\/)adapter\/|^@deepseek-ai\//u)
      }
    }
  })
}
