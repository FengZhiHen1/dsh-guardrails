// Feasibility check for Issue #2 task (f): are the shipped client entry and locale
// resources importable / well-formed without a browser?
//
// Run (from the plugin root):
//   $env:GR_CLIENT_ENTRY = '<abs path to package/src/client/settings.js>'
//   $env:GR_LOCALE_DIR   = '<abs path to package/locale>'
//   node --test spike/delivery-smoke/verify-client.mjs
//
// This proves the client module registers a factory with the expected export shape and
// that both locale files are valid JSON with matching, complete key sets. It cannot and
// does not render the Web settings page — that remains a user visual walkthrough.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const clientEntry = process.env.GR_CLIENT_ENTRY
const localeDir = process.env.GR_LOCALE_DIR
const skip = !clientEntry ? 'Set GR_CLIENT_ENTRY to the shipped client entry' : undefined

test('client entry registers the expected factory export shape', { skip }, async () => {
  const captured = []
  globalThis.window = { __ModuleLoader__: { load: (entry) => captured.push(entry) } }
  try {
    await import(pathToFileURL(clientEntry).href)
  } finally {
    delete globalThis.window
  }
  assert.equal(captured.length, 1, 'the module registers exactly one loader entry')
  const entry = captured[0]
  assert.equal(entry.id, 'dsh-guardrails', 'the loader entry id is the plugin namespace')
  assert.equal(typeof entry.factory, 'function', 'the entry exposes a factory function')
  // A minimal React stub: the factory only needs createElement at construction time.
  const React = { createElement: () => ({}) }
  const mod = entry.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected client require: ${name}`)
  })
  assert.deepEqual(mod.inject, ['slots', 'locale'], 'the client declares slots + locale injection')
  for (const key of ['apply', 'toDraft', 'parseDraft', 'selectGuardrailsApproval']) {
    assert.equal(typeof mod[key], 'function', `the client exports ${key}`)
  }
  // A non-matching pending interaction must not be claimed by this plugin.
  assert.equal(mod.selectGuardrailsApproval({ kind: 'question', questions: [] }), null)
})

test('locale files are valid JSON with matching, complete key sets', { skip: !localeDir && 'Set GR_LOCALE_DIR' }, async () => {
  const flatten = (value, prefix = '', out = {}) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out)
    } else {
      out[prefix] = value
    }
    return out
  }
  const en = JSON.parse(await readFile(join(localeDir, 'en.json'), 'utf8'))
  const zh = JSON.parse(await readFile(join(localeDir, 'zh.json'), 'utf8'))
  assert.ok(en.meta?.title && en.meta?.description, 'en.json carries meta.title and meta.description')
  assert.ok(zh.meta?.title && zh.meta?.description, 'zh.json carries meta.title and meta.description')
  const enKeys = Object.keys(flatten(en)).sort()
  const zhKeys = Object.keys(flatten(zh)).sort()
  assert.ok(enKeys.length > 0, 'en.json is non-empty')
  assert.deepEqual(zhKeys, enKeys, 'zh.json key set matches en.json')
})
