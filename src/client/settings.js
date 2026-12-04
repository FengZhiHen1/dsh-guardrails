// Native plugin configuration: edit exact files, save once, then confirm acceptance.
// DSH owns navigation, accepted values, revisions, persistence and theme.
window.__ModuleLoader__.load({
  id: 'dsh-guardrails',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    // Copy the host settings form's field and save geometry; only --dsw-alias-* and
    // official design tokens are shared. Harness Client packages are internal shell
    // build inputs without a plugin support contract, so this bundle must not require them.
    function SaveButton({ children, ...rest }) {
      return h('button', { type: 'button', className: 'gr-save', ...rest }, children)
    }
    // Copy the host info glyph; the disclosure itself stays a native button.
    function InfoIcon() {
      return h('svg', { width: 12, height: 12, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M12.5757 7.00012C12.5757 3.92085 10.0794 1.42463 7.00012 1.42456C3.9208 1.42456 1.42456 3.9208 1.42456 7.00012C1.42463 10.0794 3.92085 12.5757 7.00012 12.5757C10.0793 12.5756 12.5756 10.0793 12.5757 7.00012ZM13.8002 7.00012C13.8001 10.7559 10.7559 13.8001 7.00012 13.8002C3.2443 13.8002 0.199291 10.7559 0.199219 7.00012C0.199219 3.24426 3.24426 0.199219 7.00012 0.199219C10.7559 0.199291 13.8002 3.2443 13.8002 7.00012Z', fill: 'currentColor' }),
        h('path', { d: 'M7.6127 3.18921V4.55986H6.38735V3.18921H7.6127Z', fill: 'currentColor' }),
        h('path', { d: 'M7.6127 5.68921V10.8109H6.38735V5.68921H7.6127Z', fill: 'currentColor' }))
    }
    const dictionaries = {
      zh: {
        summary: '拦截灾难性操作，对敏感文件与高风险执行请求单次确认，并遮罩可识别凭据。',
        files: '自定义敏感文件', filesShort: '每行一个完整文件路径。', filesHelpLabel: '自定义敏感文件说明',
        filesHint: '读取、修改、删除或移动这些文件需要单次批准。仅填写文件路径，不支持目录规则、通配符或相对路径（仅查看元数据不触发）。',
        empty: '尚未添加自定义文件。',
        builtin: '内置敏感文件', builtinHelpLabel: '内置敏感文件说明',
        builtinHint: '对内置名单（私钥、工具凭据文件、系统凭据库、分页与休眠文件）的内容操作请求批准。关闭后，自定义敏感文件清单仍生效。',
        alwaysAsk: '宿主审批关闭时仍弹确认', alwaysAskHelpLabel: '关于审批关闭时的确认',
        alwaysAskHint: '当宿主以关闭审批的方式运行（例如完全访问）时，改经交互问答通道弹确认，而不是静默拒绝。没有客户端应答的无人值守会话，以及委派给子代理的会话，仍会拒绝（子代理无法询问用户，请回到父会话执行）。',
        timeout: '审批等待时间', seconds: '秒', timeoutShort: '默认 120 秒，最长 3600 秒。', timeoutHelpLabel: '审批等待时间说明',
        timeoutHint: '超时或取消后拒绝本次操作，迟到的批准不再生效。',
        preset: '防护预设', presetHint: '标准为当前出厂默认；最小仅保留强制底线；扩展在标准上启用领域识别包。',
        presetHelpLabel: '关于防护预设',
        presetHelp: '标准：全部可配置检测启用，等于当前默认。最小：仅保留灾难性拒绝、必检故障与受保护凭据，关闭其余检测与领域包；不推荐用于可能发生不可逆破坏的环境。扩展：标准并启用全部领域识别包。任何预设都不能关闭灾难性拒绝、必检故障与受保护凭据。',
        presetMinimal: '最小', presetStandard: '标准（默认）', presetExtended: '扩展',
        domainPacks: '领域识别包', domainPacksHint: '为特定工具域补充命令识别；启用只会增加识别，不改变强制保护。实际识别随规则包分析接入后生效。',
        domainPacksHelpLabel: '关于领域识别包',
        domainPacksHelp: '领域包为 Terraform、Pulumi 等工具域补充命令识别与语义事实，命中只产出结构化风险证据，不会关闭其他规则或强制保护。',
        packTerraform: 'Terraform', packPulumi: 'Pulumi',
        loading: '正在读取配置…', unavailable: '当前无法读取此插件配置。请确认插件已启用并重新打开此页。',
        readOnly: '当前连接只允许查看配置。', save: '保存', saving: '保存中…',
        approvalAllow: '允许一次', approvalReject: '拒绝',
        failed: '保存未成功，输入已保留。配置可能已在别处修改，请重新打开此页后核对并重试。',
        pathError: '请填写最多 1024 个绝对文件路径；不支持通配符，每个路径最长 32768 个字符。必须是绝对路径（不支持相对路径）。',
        timeoutError: '请输入大于 0 且不超过 3600 的秒数，精度最多为毫秒。',
        scope: '保护范围', scopeHelpLabel: '保护范围说明',
        scopeBody: '灾难性操作会被拒绝。删除超过 20 个受管目标时，插件会列出范围并请求一次确认。受保护文件的内容操作也需要限时确认。插件按实际操作及目标判定，Shell 命令、程序与文件工具共用同一套规则。此外，无法准确枚举的删除、移动来源、Git 清理/恢复/工作树移除，以及无法静态解析的执行，也会请求一次确认。',
        limits: '能力与边界', limitsBody: '检查覆盖已接入的 DSH 工具。分析缺口会留下诊断，并结合该调用的其他证据判定。文件系统可能在检查后变化。插件遮罩可识别的凭据文本，结构化结果、错误与元数据的覆盖取决于宿主接口。配置中的无效规则项会被忽略，并写入一条日志告警。',
      },
      en: {
        summary: 'Block catastrophic operations, request one-time confirmation for sensitive files and high-risk executions, and mask recognizable credentials.',
        files: 'Custom sensitive files', filesShort: 'One complete file path per line.', filesHelpLabel: 'About custom sensitive files',
        filesHint: 'Reading, changing, deleting or moving these files requires one-time approval. Directory rules, wildcards and relative paths are unsupported. (metadata-only inspection does not prompt)',
        empty: 'No custom files added.',
        builtin: 'Built-in sensitive files', builtinHelpLabel: 'About built-in sensitive files',
        builtinHint: 'Request approval for content operations on the built-in list: private keys, tool credential files, system credential stores, and page/hibernation files. Turning this off keeps your custom sensitive-file list active.',
        alwaysAsk: 'Ask even when the session approval policy is off', alwaysAskHelpLabel: 'About asking when approvals are off',
        alwaysAskHint: 'When the host runs with approvals disabled (for example full access), ask through the interactive question channel instead of refusing silently. Headless sessions without a client, and delegated subagent sessions, still refuse (a child cannot ask you; run it from the parent session).',
        timeout: 'Approval wait', seconds: 'seconds', timeoutShort: 'Default: 120 seconds. Maximum: 3600 seconds.', timeoutHelpLabel: 'About the approval wait',
        timeoutHint: 'Timeout or cancellation refuses the operation; late approval cannot authorize it.',
        preset: 'Protection preset', presetHint: 'Standard is the current default; Minimal keeps only forced safety; Extended adds domain-recognition packs to Standard.',
        presetHelpLabel: 'About protection presets',
        presetHelp: 'Standard: every configurable detection enabled, equal to the current default. Minimal: keeps only catastrophic denies, check failures and protected credentials; every other detection and domain pack is off, and it is not recommended where irreversible damage is possible. Extended: Standard plus every domain-recognition pack. No preset can disable catastrophic denies, check failures or protected credentials.',
        presetMinimal: 'Minimal', presetStandard: 'Standard (default)', presetExtended: 'Extended',
        domainPacks: 'Domain-recognition packs', domainPacksHint: 'Adds command recognition for specific tool domains; enabling one only adds recognition and never changes forced protections. Recognition takes effect once rule-pack analysis is wired in.',
        domainPacksHelpLabel: 'About domain-recognition packs',
        domainPacksHelp: 'Domain packs add command recognition and semantic facts for tool domains such as Terraform and Pulumi. A hit only produces structured risk evidence; it never disables another rule or a forced protection.',
        packTerraform: 'Terraform', packPulumi: 'Pulumi',
        loading: 'Loading settings…', unavailable: 'Settings are unavailable. Confirm the plugin is enabled and reopen this page.',
        readOnly: 'This connection can only view settings.', save: 'Save', saving: 'Saving…',
        approvalAllow: 'Allow once', approvalReject: 'Reject',
        failed: 'Save failed; your input is retained. Settings may have changed elsewhere. Reopen this page, review the values and retry.',
        pathError: 'Enter up to 1024 absolute file paths without wildcards, each at most 32768 characters. Paths must be absolute; relative paths are not supported.',
        timeoutError: 'Enter seconds greater than 0 and at most 3600, with at most millisecond precision.',
        scope: 'Protection scope', scopeHelpLabel: 'About protection scope',
        scopeBody: 'Guardrails refuses catastrophic operations. When deletion affects more than 20 managed targets, Guardrails lists the scope and requests one-time approval. Content operations on protected files also require bounded approval. Shell commands, programs and file tools use the same rules for equivalent operations and targets. Deletions that cannot be enumerated, move sources, Git clean/restore, worktree removal, and executions that cannot be statically resolved also request one-time approval.',
        limits: 'Capabilities and limits', limitsBody: 'Checks cover supported DSH tools. Coverage gaps are recorded and evaluated alongside other evidence for the call. Files can change after inspection. Guardrails masks recognizable credentials in text. Coverage of structured results, errors and metadata depends on the host interface. Invalid per-rule configuration is ignored and logged as a warning.',
      },
    }
    const helpContent = {
      files: ['filesHelpLabel', 'filesHint'],
      builtin: ['builtinHelpLabel', 'builtinHint'],
      alwaysAsk: ['alwaysAskHelpLabel', 'alwaysAskHint'],
      timeout: ['timeoutHelpLabel', 'timeoutHint'],
      preset: ['presetHelpLabel', 'presetHelp'],
      domainPacks: ['domainPacksHelpLabel', 'domainPacksHelp'],
      scope: ['scopeHelpLabel', 'scopeBody'],
    }
    // The shipped preset names and their default domain-pack sets. Kept in sync with
    // src/core/presets.ts by hand: this browser bundle is copied verbatim and cannot
    // import the TypeScript core, so the small stable list is duplicated here.
    const PRESET_NAMES = ['minimal', 'standard', 'extended']
    const PRESET_PACK_DEFAULTS = { minimal: [], standard: [], extended: ['native.terraform', 'native.pulumi'] }
    const PRESET_LABEL_KEYS = { minimal: 'presetMinimal', standard: 'presetStandard', extended: 'presetExtended' }
    const DOMAIN_PACKS = [
      { id: 'native.terraform', labelKey: 'packTerraform' },
      { id: 'native.pulumi', labelKey: 'packPulumi' },
    ]
    const css = `
.gr-settings{box-sizing:border-box;display:flex;flex-direction:column;width:100%;min-width:0;color:var(--dsw-alias-label-primary);font:inherit}
.gr-settings .gr-note{margin:0 0 12px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.gr-settings .gr-field{display:flex;flex-direction:column;gap:6px;padding:12px 0;min-width:0}
.gr-settings .gr-field + .gr-field{border-top:.5px solid var(--dsw-alias-border-l2)}
.gr-settings .gr-label-row{display:flex;align-items:center;gap:4px;min-width:0}
.gr-settings .gr-field > label:not(.gr-check){margin:0;font-size:13px;font-weight:500;line-height:1.5;color:var(--dsw-alias-label-primary)}
.gr-settings .gr-label-row > label:not(.gr-check){flex:0 1 auto;min-width:0;margin:0;font-size:13px;font-weight:500;line-height:1.5;color:var(--dsw-alias-label-primary)}
.gr-settings .gr-help-button{display:inline-flex;align-items:center;justify-content:center;flex:none;width:24px;height:24px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:none;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.gr-settings .gr-help-button:hover,.gr-settings .gr-help-button[aria-expanded=true]{background:var(--dsw-alias-bg-layer-4);color:var(--dsw-alias-label-secondary)}
.gr-settings .gr-help-button:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.gr-settings .gr-help{padding:10px 0 0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.gr-settings .gr-help p{margin:0}
.gr-settings .gr-help p + p{margin-top:8px}
.gr-settings .gr-hint,.gr-settings .gr-empty{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.gr-settings .gr-input,.gr-settings .gr-textarea{box-sizing:border-box;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.5}
.gr-settings .gr-input{height:34px;padding:0 12px}
.gr-settings .gr-textarea{width:100%;min-height:110px;padding:6px 12px;resize:vertical}
.gr-settings .gr-input:focus-visible,.gr-settings .gr-textarea:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary)}
.gr-settings .gr-input:disabled,.gr-settings .gr-textarea:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}
.gr-settings [aria-invalid=true]{border-color:var(--dsw-alias-state-error-primary)}
.gr-settings .gr-check-row{display:flex;align-items:center;gap:4px;min-width:0}
.gr-settings .gr-check{display:inline-flex;align-items:center;gap:6px;min-width:0;font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary);cursor:pointer}
.gr-settings .gr-check input{flex:0 0 auto;width:16px;height:16px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:inherit}
.gr-settings .gr-check input:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.gr-settings .gr-check:has(input:disabled){cursor:default;opacity:.5}
.gr-settings .gr-check-list{display:flex;flex-direction:column;gap:6px}
.gr-settings .gr-select{width:100%;max-width:320px;cursor:pointer}
.gr-settings .gr-number{display:flex;align-items:center;gap:8px}
.gr-settings .gr-number .gr-input{width:120px}
.gr-settings .gr-suffix{font-size:13px;color:var(--dsw-alias-label-secondary)}
.gr-settings .gr-footer{display:flex;align-items:center;gap:8px;padding-top:16px}
.gr-settings .gr-failed{flex:1;min-width:0;margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-error)}
.gr-settings .gr-save{appearance:none;border:1px solid transparent;border-radius:var(--dsw-radius-md);padding:5px 14px;font:inherit;font-size:13px;line-height:1.5;cursor:pointer;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}
.gr-settings .gr-save:disabled{opacity:.4;cursor:default}
.gr-settings .gr-save:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.gr-settings .gr-section{display:flex;flex-direction:column;gap:6px;padding:12px 0;border-top:.5px solid var(--dsw-alias-border-l2)}
.gr-settings .gr-section-head{display:flex;align-items:center;gap:8px;min-width:0}
.gr-settings .gr-section-head h3{flex:0 1 auto;min-width:0}
.gr-settings .gr-section h3{margin:0;font-size:13px;font-weight:500;line-height:1.5;color:var(--dsw-alias-label-primary)}
.gr-settings .gr-error{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary)}
.gr-settings .gr-detail{margin:0;padding-top:4px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.gr-settings details{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.5}
.gr-settings summary{cursor:pointer;padding:4px 0;width:fit-content}
`
    // Defensive: a served section can lag the schema, so never assume field shapes.
    function toDraft(value) {
      const files = Array.isArray(value?.sensitiveFiles) ? value.sensitiveFiles.filter(entry => typeof entry === 'string') : []
      const builtin = typeof value?.builtinSensitiveAsk === 'boolean' ? value.builtinSensitiveAsk : true
      const alwaysAsk = typeof value?.alwaysAsk === 'boolean' ? value.alwaysAsk : true
      const timeout = Number.isInteger(value?.askTimeoutMs) && value.askTimeoutMs > 0 ? value.askTimeoutMs : 120000
      const preset = PRESET_NAMES.includes(value?.preset) ? value.preset : 'standard'
      const served = value?.domainPacks && typeof value.domainPacks === 'object' && !Array.isArray(value.domainPacks) ? value.domainPacks : {}
      const defaults = PRESET_PACK_DEFAULTS[preset]
      const domainPacks = {}
      for (const pack of DOMAIN_PACKS) {
        domainPacks[pack.id] = typeof served[pack.id] === 'boolean' ? served[pack.id] : defaults.includes(pack.id)
      }
      return { files: files.join('\n'), builtin, alwaysAsk, seconds: String(timeout / 1000), preset, domainPacks }
    }
    function parseDraft(draft) {
      const sensitiveFiles = draft.files.split(/\r?\n/).filter(line => line.trim() !== '')
      const seconds = Number(draft.seconds)
      const milliseconds = Math.round(seconds * 1000)
      if (!draft.seconds.trim() || !Number.isFinite(seconds) || seconds <= 0 || seconds > 3600 || Math.abs(milliseconds - seconds * 1000) > 0.000001) return { error: 'timeoutError' }
      if (sensitiveFiles.length > 1024 || sensitiveFiles.some(path => path.length > 32768 || /[\0*?]/.test(path) || !(/^[A-Za-z]:[\\/]/.test(path) || path.startsWith('/') || path.startsWith('\\\\')))) return { error: 'pathError' }
      const preset = PRESET_NAMES.includes(draft.preset) ? draft.preset : 'standard'
      const defaults = PRESET_PACK_DEFAULTS[preset]
      const domainPacks = {}
      for (const pack of DOMAIN_PACKS) {
        domainPacks[pack.id] = typeof draft.domainPacks?.[pack.id] === 'boolean' ? draft.domainPacks[pack.id] : defaults.includes(pack.id)
      }
      return { value: { sensitiveFiles, builtinSensitiveAsk: draft.builtin, alwaysAsk: draft.alwaysAsk !== false, askTimeoutMs: milliseconds, preset, domainPacks } }
    }
    function Editor({ form, t }) {
      const snapshot = form?.state

      const [edit, setEdit] = React.useState(null)
      const [outcome, setOutcome] = React.useState('idle')
      const [openHelp, setOpenHelp] = React.useState(null)
      const busy = React.useRef(false)
      const mounted = React.useRef(true)
      const uid = React.useId()
      React.useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
      }, [])
      if (snapshot?.status === 'loading') return h('div', { className: 'gr-settings' }, h('style', null, css), h('p', { role: 'status', className: 'gr-note' }, t('loading')))
      if (snapshot?.status !== 'ready' || snapshot.value === undefined) return h('div', { className: 'gr-settings' }, h('style', null, css), h('p', { role: 'status', className: 'gr-note' }, t('unavailable')))
      const baseline = toDraft(snapshot.value)
      const draft = edit?.draft ?? baseline
      const parsed = parseDraft(draft)
      const packsEqual = DOMAIN_PACKS.every(pack => draft.domainPacks[pack.id] === baseline.domainPacks[pack.id])
      const dirty = edit !== null && (draft.files !== baseline.files || draft.builtin !== baseline.builtin || draft.alwaysAsk !== baseline.alwaysAsk || draft.seconds !== baseline.seconds || draft.preset !== baseline.preset || !packsEqual)
      const locked = !snapshot.writable || outcome === 'saving'
      function change(key, value) {
        setEdit(previous => ({ revision: previous?.revision ?? snapshot.revision, draft: { ...(previous?.draft ?? baseline), [key]: value } }))
        setOutcome('idle')
      }
      // Selecting a preset resets the pack toggles to that preset's own defaults; the
      // user may then toggle individual packs.
      function changePreset(preset) {
        const defaults = PRESET_PACK_DEFAULTS[preset] ?? []
        setEdit(previous => {
          const current = previous?.draft ?? baseline
          const domainPacks = {}
          for (const pack of DOMAIN_PACKS) domainPacks[pack.id] = defaults.includes(pack.id)
          return { revision: previous?.revision ?? snapshot.revision, draft: { ...current, preset, domainPacks } }
        })
        setOutcome('idle')
      }
      function changePack(id, on) {
        setEdit(previous => {
          const current = previous?.draft ?? baseline
          return { revision: previous?.revision ?? snapshot.revision, draft: { ...current, domainPacks: { ...current.domainPacks, [id]: on } } }
        })
        setOutcome('idle')
      }
      async function save(event) {
        event.preventDefault()
        if (busy.current || !dirty || parsed.error || !snapshot.writable || !Number.isInteger(edit?.revision)) return
        busy.current = true
        setOutcome('saving')
        try {
          const accepted = await form.mutate(Object.entries(parsed.value).map(([key, value]) => ({ op: 'set', path: [key], value })), edit.revision)
          if (mounted.current) { setOutcome(accepted ? 'idle' : 'failed'); if (accepted) setEdit(null) }
        } catch (error) {
          // Transport diagnostics may contain config values; show only safe localized feedback.
          if (mounted.current) setOutcome('failed')
        }
        finally { busy.current = false }
      }
      const helpId = key => uid + '-' + key + '-help'
      const helpButton = key => h('button', {
        type: 'button', className: 'gr-help-button',
        'aria-label': t(helpContent[key][0]), 'aria-expanded': openHelp === key, 'aria-controls': helpId(key),
        onClick: () => setOpenHelp(current => current === key ? null : key),
      }, h(InfoIcon))
      const helpRegion = key => openHelp === key
        ? h('div', { id: helpId(key), className: 'gr-help', role: 'region', 'aria-label': t(helpContent[key][0]) }, h('p', null, t(helpContent[key][1])))
        : null
      const describedBy = (...ids) => ids.filter(Boolean).join(' ') || undefined
      return h('form', { className: 'gr-settings', onSubmit: save, 'aria-busy': outcome === 'saving' },
        h('style', null, css),
        !snapshot.writable ? h('p', { role: 'status', className: 'gr-note' }, t('readOnly')) : null,
        h('div', { className: 'gr-field' },
          h('div', { className: 'gr-label-row' }, h('label', { htmlFor: uid + '-preset' }, t('preset')), helpButton('preset')),
          h('select', { id: uid + '-preset', className: 'gr-input gr-select', value: draft.preset, disabled: locked,
            'aria-describedby': describedBy(uid + '-preset-short', openHelp === 'preset' ? helpId('preset') : ''),
            onChange: event => changePreset(event.target.value) },
            ...PRESET_NAMES.map(name => h('option', { key: name, value: name }, t(PRESET_LABEL_KEYS[name])))),
          h('p', { id: uid + '-preset-short', className: 'gr-hint' }, t('presetHint')),
          helpRegion('preset')),
        h('div', { className: 'gr-field' },
          h('div', { className: 'gr-label-row' }, h('label', null, t('domainPacks')), helpButton('domainPacks')),
          h('div', { className: 'gr-check-list' },
            ...DOMAIN_PACKS.map(pack => h('label', { key: pack.id, className: 'gr-check' },
              h('input', { type: 'checkbox', checked: draft.domainPacks[pack.id] === true, disabled: locked, onChange: event => changePack(pack.id, event.target.checked) }),
              t(pack.labelKey)))),
          h('p', { className: 'gr-hint' }, t('domainPacksHint')),
          helpRegion('domainPacks')),
        h('div', { className: 'gr-field' },
          h('div', { className: 'gr-label-row' }, h('label', { htmlFor: uid + '-files' }, t('files')), helpButton('files')),
          h('textarea', { id: uid + '-files', className: 'gr-textarea', rows: 5, value: draft.files, disabled: locked, spellCheck: false,
            'aria-describedby': describedBy(uid + '-files-short', parsed.error === 'pathError' ? uid + '-files-error' : (!draft.files.trim() ? uid + '-files-empty' : ''), openHelp === 'files' ? helpId('files') : ''),
            'aria-invalid': parsed.error === 'pathError', onChange: event => change('files', event.target.value) }),
          h('p', { id: uid + '-files-short', className: 'gr-hint' }, t('filesShort')),
          parsed.error === 'pathError' ? h('p', { role: 'alert', id: uid + '-files-error', className: 'gr-error' }, t('pathError')) : null,
          !draft.files.trim() && parsed.error !== 'pathError' ? h('p', { id: uid + '-files-empty', className: 'gr-empty' }, t('empty')) : null,
          helpRegion('files')),
        h('div', { className: 'gr-field' },
          h('div', { className: 'gr-check-row' },
            h('label', { className: 'gr-check' }, h('input', { type: 'checkbox', checked: draft.builtin, disabled: locked, 'aria-describedby': describedBy(openHelp === 'builtin' ? helpId('builtin') : ''), onChange: event => change('builtin', event.target.checked) }), t('builtin')),
            helpButton('builtin')),
          helpRegion('builtin')),
        h('div', { className: 'gr-field' },
          h('div', { className: 'gr-check-row' },
            h('label', { className: 'gr-check' }, h('input', { type: 'checkbox', checked: draft.alwaysAsk, disabled: locked, 'aria-describedby': describedBy(openHelp === 'alwaysAsk' ? helpId('alwaysAsk') : ''), onChange: event => change('alwaysAsk', event.target.checked) }), t('alwaysAsk')),
            helpButton('alwaysAsk')),
          helpRegion('alwaysAsk')),
        h('div', { className: 'gr-field' },
          h('div', { className: 'gr-label-row' }, h('label', { htmlFor: uid + '-wait' }, t('timeout')), helpButton('timeout')),
          h('div', { className: 'gr-number' }, h('input', { id: uid + '-wait', className: 'gr-input', type: 'number', min: 0.001, max: 3600, step: 0.001, value: draft.seconds, disabled: locked,
            'aria-describedby': describedBy(parsed.error === 'timeoutError' ? uid + '-wait-error' : uid + '-wait-short', openHelp === 'timeout' ? helpId('timeout') : ''),
            'aria-invalid': parsed.error === 'timeoutError', onChange: event => change('seconds', event.target.value) }), h('span', { className: 'gr-suffix' }, t('seconds'))),
          parsed.error === 'timeoutError'
            ? h('p', { role: 'alert', id: uid + '-wait-error', className: 'gr-error' }, t('timeoutError'))
            : h('p', { id: uid + '-wait-short', className: 'gr-hint' }, t('timeoutShort')),
          helpRegion('timeout')),
        h('div', { className: 'gr-section' },
          h('div', { className: 'gr-section-head' }, h('h3', null, t('scope')), helpButton('scope')),
          helpRegion('scope'),
          h('details', null, h('summary', null, t('limits')), h('p', { className: 'gr-detail' }, t('limitsBody')))),
        h('div', { className: 'gr-footer' },
          outcome === 'failed' ? h('p', { role: 'status', className: 'gr-failed' }, t('failed')) : null,
          h(SaveButton, { type: 'submit', disabled: locked || !dirty || Boolean(parsed.error) }, t(outcome === 'saving' ? 'saving' : 'save'))))
    }
    // Guardrails asks its own one-shot question; only that approval-shaped request
    // becomes the shared decision card, and every other interaction keeps its renderer.
    function selectGuardrailsApproval(pendingInteraction) {
      if (pendingInteraction?.kind !== 'question' || pendingInteraction.questions?.length !== 1) return null
      const item = pendingInteraction.questions[0]
      if (item?.id !== 'guardrails-confirm' || item.intent?.kind !== 'approval') return null
      return { pending: pendingInteraction, item, intent: item.intent }
    }
    // Native-looking fallback only for a client without the shared factory; it copies the
    // card geometry from tokens and never leaves the pending question unrendered.
    const approvalCss = `
.gr-approval{box-sizing:border-box;width:100%;min-width:0;font:inherit;color:var(--dsw-alias-label-primary)}
.gr-approval-card{display:flex;flex-direction:column;gap:8px;padding:12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3)}
.gr-approval-title{margin:0;font-size:14px;font-weight:500;line-height:1.5;color:var(--dsw-alias-label-primary)}
.gr-approval-description{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.gr-approval-actions{display:flex;justify-content:flex-end;gap:8px}
.gr-approval-actions button{appearance:none;font:inherit;font-size:13px;line-height:1.5;padding:5px 14px;border-radius:var(--dsw-radius-md);cursor:pointer}
.gr-approval-reject{border:.5px solid var(--dsw-alias-border-l4);background:transparent;color:var(--dsw-alias-label-primary)}
.gr-approval-allow{border:1px solid transparent;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}
.gr-approval-actions button:disabled{opacity:.4;cursor:default}
.gr-approval-actions button:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
`
    function GuardrailsApproval(props) {
      const { matched, resolveText, renderFactorySlot, t } = props
      // The selector guarantees the shape; the values stay defensive because a stale
      // served question may omit display copy or the answer channel.
      const { pending, item, intent } = matched
      // A closed channel rejects the answer; the card is already settled then, so the
      // expected refusal must not surface as an unhandled rejection.
      const answer = label => {
        try {
          const settled = pending.answer({ answers: [{ id: item.id, selected: [label] }] })
          if (settled && typeof settled.catch === 'function') settled.catch(() => {})
        } catch (error) {
          // The pending question left the registry before this click; nothing to answer.
        }
      }
      const copy = (text, fallback) => typeof resolveText === 'function' ? resolveText(text) : fallback
      const title = intent.display ? copy(intent.display.question, item.question) : item.question
      const description = item.detail === undefined ? undefined : (intent.display?.detail ? copy(intent.display.detail, item.detail) : item.detail)
      const allowLabel = intent.display?.approve ? copy(intent.display.approve, intent.approve) : intent.approve
      const canAnswer = () => {
        if (typeof pending.snapshot !== 'function') return false
        const snapshot = pending.snapshot()
        return snapshot?.channel !== 'none' && !snapshot?.closed
      }
      const label = (key, fallback) => {
        const text = typeof t === 'function' ? t(key) : undefined
        return text ?? fallback
      }
      const disabled = !canAnswer()
      // The framework always injects the factory, so its own miss renders this card as a
      // fallback; a client without the factory renders it directly. Never a blank slot.
      const renderMinimalCard = () => h('div', { className: 'gr-approval', 'data-approval-key': pending.key },
        h('style', null, approvalCss),
        h('div', { className: 'gr-approval-card' },
          h('p', { className: 'gr-approval-title' }, title),
          description === undefined ? null : h('p', { className: 'gr-approval-description' }, description),
          h('div', { className: 'gr-approval-actions' },
            h('button', { type: 'button', className: 'gr-approval-reject', disabled, onClick: () => answer(intent.reject) }, label('approvalReject', intent.reject)),
            h('button', { type: 'button', className: 'gr-approval-allow', disabled, onClick: () => answer(intent.approve) }, label('approvalAllow', allowLabel)))))
      if (typeof renderFactorySlot === 'function') {
        return renderFactorySlot('conversation.approval.card', {
          requestKey: pending.key,
          title,
          ...(description === undefined ? {} : { description }),
          allowLabel,
          canAnswer,
          onAllow: () => answer(intent.approve),
          onReject: () => answer(intent.reject),
        }, { fallback: renderMinimalCard() })
      }
      return renderMinimalCard()
    }
    return {
      inject: ['slots', 'locale'], toDraft, parseDraft, selectGuardrailsApproval,
      apply(ctx) {
        for (const [language, dictionary] of Object.entries(dictionaries)) ctx.effect(() => ctx.locale.register('guardrails-settings', language, dictionary))
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config', key: 'dsh-guardrails#guardrails', locale: 'guardrails-settings',
        }, props => props.view === 'summary' ? props.t('summary') : h(Editor, { form: props.form, t: props.t })))
        ctx.slots.inject('conversation.composer', () => ctx.slots.register({
          name: 'conversation.composer', priority: -1, locale: 'guardrails-settings',
          select: ({ pendingInteraction }) => selectGuardrailsApproval(pendingInteraction),
          inject: () => ({ resolveText: text => ctx.locale.resolveText(text) }),
        }, GuardrailsApproval))
      },
    }
  },
})
