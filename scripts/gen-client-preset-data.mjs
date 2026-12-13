// 构建期从编译后的 src/core/presets.js 生成浏览器设置页所需的预设/领域包数据，
// 注入到已复制的客户端 bundle 的 markers 之间，避免与 presets.ts 手写重复而漂移。
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const START = '/* @guardrails-preset-data:start */'
const END = '/* @guardrails-preset-data:end */'

const cap = (text) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`

// 以给定生成块替换 bundle 源码中 markers 之间的内容（纯字符串变换）。
export function injectPresetData(source, block) {
  const start = source.indexOf(START)
  const end = source.indexOf(END)
  if (start < 0 || end < 0 || end < start) {
    throw new Error('guardrails: preset-data markers not found in client bundle')
  }
  return `${source.slice(0, start + START.length)}\n${block}\n    ${source.slice(end)}`
}

// 由 core 权威构建数据块文本。
export function renderPresetData({ presetNames, presetPackDefaults, domainPacks }) {
  const labelKeys = Object.fromEntries(presetNames.map((name) => [name, `preset${cap(name)}`]))
  const packs = domainPacks.map((id) => ({ id, labelKey: `pack${cap(id.split('.').pop() ?? id)}` }))
  return [
    '    // 由 scripts/build.mjs 构建期从 src/core/presets.ts 派生，勿手改。',
    `    const PRESET_NAMES = ${JSON.stringify(presetNames)}`,
    `    const PRESET_PACK_DEFAULTS = ${JSON.stringify(presetPackDefaults)}`,
    `    const PRESET_LABEL_KEYS = ${JSON.stringify(labelKeys)}`,
    '    const DOMAIN_PACKS = [',
    ...packs.map((pack) => `      { id: ${JSON.stringify(pack.id)}, labelKey: ${JSON.stringify(pack.labelKey)} },`),
    '    ]',
  ].join('\n')
}

// 构建步骤入口：读 core 权威 → 生成块 → 写回 dist 客户端 bundle。
export async function generateClientPresetData({ dist = join(process.cwd(), 'dist') } = {}) {
  const core = await import(pathToFileURL(join(dist, 'src', 'core', 'presets.js')).href)
  const presetNames = [...core.PRESET_NAMES]
  const presetPackDefaults = Object.fromEntries(presetNames.map((name) => [name, [...core.PRESETS[name].domainPacks]]))
  const block = renderPresetData({
    presetNames,
    presetPackDefaults,
    domainPacks: [...core.KNOWN_DOMAIN_PACKS],
  })
  const bundlePath = join(dist, 'src', 'client', 'settings.js')
  writeFileSync(bundlePath, injectPresetData(readFileSync(bundlePath, 'utf8'), block), 'utf8')
}
