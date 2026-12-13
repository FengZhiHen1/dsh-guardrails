// 浏览器入口在 VM 中加载；不启动浏览器、不写 profile、也不派发 shell 命令。
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'
const source = await readFile(new URL('../dist/src/client/settings.js', import.meta.url), 'utf8')
const localeZh = JSON.parse(await readFile(new URL('../locale/zh.json', import.meta.url), 'utf8'))
const localeEn = JSON.parse(await readFile(new URL('../locale/en.json', import.meta.url), 'utf8'))
let plugin
vm.runInNewContext(source, { window: { __ModuleLoader__: { load(entry) {
  plugin = entry.factory(name => {
    assert.equal(name, 'react')
    return { createElement(type, props) { return { type, props } } }
  })
} } } })
const plain = value => JSON.parse(JSON.stringify(value))

test('settings 将秒转换为毫秒，且不丢失遗留值或路径中的确切空格', () => {
  const draft = plugin.toDraft({ sensitiveFiles: ['E:/a b/x', '/tmp/with trailing space '], builtinSensitiveAsk: false, askTimeoutMs: 1501 })
  assert.equal(draft.seconds, '1.501')
  assert.deepEqual(plain(plugin.parseDraft(draft).value), { sensitiveFiles: ['E:/a b/x', '/tmp/with trailing space '], builtinSensitiveAsk: false, alwaysAsk: true, askTimeoutMs: 1501, preset: 'standard', domainPacks: { 'native.terraform': false, 'native.pulumi': false } })
  assert.equal(plugin.toDraft({ sensitiveFiles: [], builtinSensitiveAsk: true, askTimeoutMs: 0 }).seconds, '120')
})

test('settings 在任何 Host 变更前拒绝非法草稿', () => {
  const draft = { files: '', builtin: true, seconds: '120' }
  for (const seconds of ['', '-1', '0', '3601', '0.0001', 'NaN']) assert.equal(plugin.parseDraft({ ...draft, seconds }).error, 'timeoutError')
  for (const files of ['relative/x', 'C:/x/*.txt', '/a\0b', Array(1025).fill('/file').join('\n')]) assert.equal(plugin.parseDraft({ ...draft, files }).error, 'pathError')
  assert.deepEqual(plain(plugin.parseDraft(draft).value.sensitiveFiles), [])
})

test('settings 复制原生设置表单，并在未变脏前禁用保存', () => {
  assert.doesNotMatch(source, /require\('@deepseek-ai\//)
  assert.match(source, /h\(SaveButton, \{ type: 'submit', disabled: locked \|\| !dirty \|\| Boolean\(parsed\.error\)/)
  assert.match(source, /if \(busy\.current \|\| !dirty \|\| parsed\.error \|\| !snapshot\.writable/)
  assert.match(source, /\.gr-settings \.gr-field \+ \.gr-field\{/)
  assert.match(source, /\.gr-settings\{[^}]*width:100%/)
  assert.doesNotMatch(source, /\.gr-settings\{[^}]*max-width/)
  assert.match(source, /\.gr-settings \.gr-save\{/)
  assert.match(source, /--dsw-alias-label-primary/)
  assert.match(source, /save: '保存', saving: '保存中…'/)
  assert.doesNotMatch(source, /保存设置|Save settings/)
  assert.doesNotMatch(source, /#[0-9a-fA-F]{3,8}\b/)
  assert.doesNotMatch(source, /(?:rgba?|hsla?)\(/)
})

test('settings 将长说明放在信息展开项之后', () => {
  assert.match(source, /className: 'gr-help-button'/)
  assert.match(source, /'aria-expanded': openHelp === key/)
  assert.match(source, /'aria-controls': helpId\(key\)/)
  assert.match(source, /role: 'region'/)
  assert.match(source, /helpRegion\('files'\)/)
  assert.match(source, /helpRegion\('builtin'\)/)
  assert.match(source, /helpRegion\('alwaysAsk'\)/)
  assert.match(source, /helpRegion\('timeout'\)/)
  assert.match(source, /helpRegion\('preset'\)/)
  assert.match(source, /helpRegion\('domainPacks'\)/)
  assert.match(source, /helpRegion\('scope'\)/)
  assert.match(source, /filesHelpLabel/)
  assert.match(source, /alwaysAskHelpLabel/)
  assert.match(source, /scopeHelpLabel/)
})

test('settings 渲染预设选择器与领域包开关，带双语文案', () => {
  // 预设下拉与逐包复选框存在，并遵循现有字段几何。
  assert.match(source, /className: 'gr-input gr-select'/)
  assert.match(source, /className: 'gr-check-list'/)
  assert.match(source, /PRESET_NAMES\.map\(name => h\('option'/)
  assert.match(source, /DOMAIN_PACKS\.map\(pack => h\('label'/)
  assert.match(source, /onChange: event => changePreset\(event\.target\.value\)/)
  assert.match(source, /onChange: event => changePack\(pack\.id, event\.target\.checked\)/)
  // 新键在两种语言字典中都存在（该块对称）。
  for (const key of ['preset', 'presetMinimal', 'presetStandard', 'presetExtended', 'domainPacks', 'packTerraform', 'packPulumi']) {
    assert.ok(source.includes(`${key}: `), key)
  }
  assert.ok(source.includes('防护预设'))
  assert.ok(source.includes('Protection preset'))
  assert.ok(source.includes('领域识别包'))
  assert.ok(source.includes('Domain-recognition packs'))
})

test('settings 的预设/领域包数据由 presets.ts 单一权威构建期派生（无手写漂移）', async () => {
  // 取出构建期注入的 markers 数据块，在隔离 VM 中求值，与 src/core/presets.ts 权威逐项比对。
  const start = source.indexOf('/* @guardrails-preset-data:start */')
  const end = source.indexOf('/* @guardrails-preset-data:end */')
  assert.ok(start >= 0 && end > start, '客户端 bundle 必须含预设数据 markers 区')
  const block = source.slice(start, end)
  const exported = {}
  vm.runInNewContext(`${block}\n;globalThis.__data = { PRESET_NAMES, PRESET_PACK_DEFAULTS, PRESET_LABEL_KEYS, DOMAIN_PACKS }`, { globalThis: exported })
  const data = exported.__data

  const core = await import('../dist/src/core/presets.js')
  assert.deepEqual(plain(data.PRESET_NAMES), [...core.PRESET_NAMES], '预设名清单与 presets.ts 一致')
  const expectedDefaults = {}
  for (const name of core.PRESET_NAMES) expectedDefaults[name] = [...core.PRESETS[name].domainPacks]
  assert.deepEqual(plain(data.PRESET_PACK_DEFAULTS), expectedDefaults, '各预设默认领域包与 presets.ts 一致')
  assert.deepEqual(
    plain(data.DOMAIN_PACKS).map((pack) => pack.id),
    [...core.KNOWN_DOMAIN_PACKS],
    '领域包清单与 presets.ts 的 KNOWN_DOMAIN_PACKS 一致',
  )
  // 派生的标签键必须在客户端 zh/en 两套字典中都存在（字典在 settings 源内，不在 locale 清单），
  // 避免生成后出现无文案的键。每种语言各出现一次，故按出现次数 ≥ 2 断言双语齐全。
  const occurrences = (needle) => source.split(needle).length - 1
  for (const key of Object.values(plain(data.PRESET_LABEL_KEYS))) assert.ok(occurrences(`${key}: `) >= 2, `${key} 需在 zh/en 双语字典中`)
  for (const pack of plain(data.DOMAIN_PACKS)) assert.ok(occurrences(`${pack.labelKey}: `) >= 2, `${pack.labelKey} 需在 zh/en 双语字典中`)
})

test('settings 从部分或过时的已提供区段推导安全草稿', () => {
  assert.deepEqual(plain(plugin.toDraft({})), { files: '', builtin: true, alwaysAsk: true, seconds: '120', preset: 'standard', domainPacks: { 'native.terraform': false, 'native.pulumi': false } })
  assert.deepEqual(plain(plugin.toDraft({ sensitiveFiles: [1, '/ok'], builtinSensitiveAsk: 'no', askTimeoutMs: -5 })), { files: '/ok', builtin: true, alwaysAsk: true, seconds: '120', preset: 'standard', domainPacks: { 'native.terraform': false, 'native.pulumi': false } })
})

test('settings 往返保护预设与领域包开关', () => {
  // 默认（未提供预设）即随附默认：standard，所有可选包关闭。
  const defaults = plain(plugin.toDraft({}))
  assert.equal(defaults.preset, 'standard')
  assert.deepEqual(defaults.domainPacks, { 'native.terraform': false, 'native.pulumi': false })

  // Extended 默认开启每个可选包；显式提供的开关优先。
  const extended = plain(plugin.toDraft({ preset: 'extended' }))
  assert.equal(extended.preset, 'extended')
  assert.deepEqual(extended.domainPacks, { 'native.terraform': true, 'native.pulumi': true })
  const overridden = plain(plugin.toDraft({ preset: 'extended', domainPacks: { 'native.pulumi': false } }))
  assert.deepEqual(overridden.domainPacks, { 'native.terraform': true, 'native.pulumi': false })

  // parseDraft 保留显式选择，并将非法预设回退为 standard。
  const draft = { files: '', builtin: true, seconds: '120', preset: 'minimal', domainPacks: { 'native.terraform': true } }
  const parsed = plain(plugin.parseDraft(draft).value)
  assert.equal(parsed.preset, 'minimal')
  assert.deepEqual(parsed.domainPacks, { 'native.terraform': true, 'native.pulumi': false })
  assert.equal(plain(plugin.parseDraft({ ...draft, preset: 'bogus' }).value).preset, 'standard')
  assert.equal(plain(plugin.parseDraft({ ...draft, preset: 'bogus' }).value).domainPacks['native.terraform'], true)
  // 不含 preset/domainPacks 的遗留草稿保留安全默认值。
  const legacy = plain(plugin.parseDraft({ files: '', builtin: true, seconds: '120' }).value)
  assert.equal(legacy.preset, 'standard')
  assert.deepEqual(legacy.domainPacks, { 'native.terraform': false, 'native.pulumi': false })
})

test('settings 往返 alwaysAsk，使开关可保存并读回', () => {
  const draft = plugin.toDraft({ sensitiveFiles: [], builtinSensitiveAsk: true, alwaysAsk: false, askTimeoutMs: 120000 })
  assert.equal(draft.alwaysAsk, false)
  const parsed = plain(plugin.parseDraft(draft).value)
  assert.equal(parsed.alwaysAsk, false)
  // 不含该键的遗留草稿保留保护性默认值（true）。
  assert.equal(plain(plugin.parseDraft({ files: '', builtin: true, seconds: '120' }).value).alwaysAsk, true)
})

test('settings 用两种语言解释子代理拒绝与不可枚举的审批', () => {
  const copy = [
    '没有客户端应答的无人值守会话，以及委派给子代理的会话，仍会拒绝（子代理无法询问用户，请回到父会话执行）',
    'Headless sessions without a client, and delegated subagent sessions, still refuse (a child cannot ask you; run it from the parent session)',
    '此外，无法准确枚举的删除、移动来源、Git 清理/恢复/工作树移除，以及无法静态解析的执行，也会请求一次确认',
    'Deletions that cannot be enumerated, move sources, Git clean/restore, worktree removal, and executions that cannot be statically resolved also request one-time approval',
    '必须是绝对路径（不支持相对路径）',
    'Paths must be absolute; relative paths are not supported.',
    '（仅查看元数据不触发）',
    '(metadata-only inspection does not prompt)',
  ]
  for (const text of copy) assert.ok(source.includes(text), text)
})

test('settings 摘要与包显示描述在两种语言下均一致', () => {
  assert.ok(localeZh.meta.description.includes('拦截'), localeZh.meta.description)
  assert.ok(localeZh.meta.description.includes('高风险执行'), localeZh.meta.description)
  assert.ok(localeEn.meta.description.includes('Block catastrophic operations'), localeEn.meta.description)
  assert.ok(localeEn.meta.description.includes('high-risk executions'), localeEn.meta.description)
  assert.ok(source.includes(`summary: '${localeZh.meta.description}'`), 'zh 摘要等于 locale/zh.json 描述')
  assert.ok(source.includes(`summary: '${localeEn.meta.description}'`), 'en 摘要等于 locale/en.json 描述')
})

test('settings 使用受管目标措辞，并提示被忽略的非法规则', () => {
  assert.ok(source.includes('删除超过 20 个受管目标'))
  assert.ok(source.includes('more than 20 managed targets'))
  assert.ok(source.includes('配置中的无效规则项会被忽略，并写入一条日志告警。'))
  assert.ok(source.includes('Invalid per-rule configuration is ignored and logged as a warning.'))
})

test('settings 持有双语字典与行槽资源以便卸载', () => {
  const disposers = []
  const registrations = []
  const keys = []
  const form = { state: { status: 'loading' } }
  const ctx = {
    effect(callback) { disposers.push(callback()) },
    locale: { register(ns, language, dictionary) { keys.push(Object.keys(dictionary).sort()); registrations.push(language); return () => registrations.pop() } },
    slots: {
      inject(name, callback) {
        assert.ok(name === 'plugins.row.config' || name === 'conversation.composer', name)
        disposers.push(callback())
      },
      register(options, render) {
        assert.equal(options.locale, 'guardrails-settings')
        if (options.name === 'plugins.row.config') {
          assert.equal(options.key, 'dsh-guardrails#guardrails')
          assert.equal(render({ view: 'page', form, t: String }).props.form, form)
        } else {
          assert.equal(options.name, 'conversation.composer')
          assert.equal(options.priority, -1)
        }
        return () => registrations.push('slot-disposed')
      },
    },
  }
  plugin.apply(ctx)
  assert.deepEqual(keys[0], keys[1])
  assert.deepEqual(registrations, ['zh', 'en'])
  while (disposers.length) disposers.pop()()
  assert.equal(disposers.length, 0)
})
