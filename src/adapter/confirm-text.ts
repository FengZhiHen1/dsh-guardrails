// confirm-text — 共享卡片使用的人类单段确认文案。
//
// 输入契约：一个结构化 `Scope` 对象（与 `Decision` 携带的同一对象）及其规则 id。
// 本模块渲染面向用户的句子，绝不把显示文本反解析回结构——scope 被直接消费。
// 内部字段名（`non-exempt entries`、`entries`、`directories`、`roots`、`unobserved`、标志……）
// 绝不泄漏进卡片；它们被映射为平实语言（en + zh）。
//
// 字段映射与 `core/decision.js` 的 `scopeText`（agent 区块渲染器）保持一致，使两个受众都
// 从同一结构派生：`files` → 目标，`unknown` → 无法枚举的剩余部分，`count` → R-07 的
// “至少 N”短语（经由共享的 `scopeCountText`），`notes` → 已翻译的说明。
//
// 安全：从 scope 取得的每个字符串在显示前都经由共享凭据 redactor 处理，正如旧路径从
// `renderDecision` 的已遮罩 Scope 行继承的行为；遮罩或字符串化抛异常时该值被丢弃（失败关闭），
// 绝不回退为未遮罩原文。长列表仅为显示而截断；计数仍来自真实的结构
// 化计数，因此截断绝不改变机器授权的范围。纯展示性——绝不改变决策。

import { redactText } from '../core/redaction.js'
import { scopeCountText, type Scope } from '../core/decision.js'

/** 从结构化 Scope 派生的一个显示片段。 */
interface Segment {
  key: string
  label: string
  value: string
  items?: string[]
}
/** 一次渲染过程中逐步收缩的列表上限。 */
interface Limits {
  targets: number
  dirs: number
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const LIST_KEYS = new Set([
  'entries',
  'files',
  'links',
  'directories',
  'roots',
  'known scope',
  'unknown',
  'unobserved',
  'protected files',
  'identities',
  'failed checks',
  'non-exempt entries',
  'notes',
])

const ZH_KEY: Record<string, string> = {
  'non-exempt entries': '非豁免条目',
  entries: '目标',
  files: '文件',
  links: '链接',
  directories: '目录',
  roots: '根目录',
  'known scope': '已知范围',
  unknown: '未观察',
  unobserved: '未观察',
  notes: '说明',
  identities: '身份',
  'protected files': '受保护文件',
  'failed checks': '失败检查',
}

const EN_KEY: Record<string, string> = {
  'non-exempt entries': 'non-exempt entries',
  entries: 'targets',
  files: 'files',
  links: 'links',
  directories: 'directories',
  roots: 'roots',
  'known scope': 'known scope',
  unknown: 'unobserved',
  unobserved: 'unobserved',
  notes: 'notes',
  identities: 'identities',
  'protected files': 'protected files',
  'failed checks': 'failed checks',
}

const ACTION_ZH: Record<string, string> = {
  'read-content': '读取内容',
  'copy-content': '复制内容',
  'write-content': '写入内容',
  'truncate-content': '清空内容',
  delete: '删除',
  'move-source': '移动',
  metadata: '查看元数据',
  'git-clean': 'Git 清理',
  'git-restore': 'Git 恢复',
  'git-worktree-remove': '移除工作树',
}

const ACTION_EN: Record<string, string> = {
  'read-content': 'read',
  'copy-content': 'copy',
  'write-content': 'write',
  'truncate-content': 'truncate',
  delete: 'delete',
  'move-source': 'move',
  metadata: 'inspect metadata',
  'git-clean': 'git clean',
  'git-restore': 'git restore',
  'git-worktree-remove': 'remove worktree',
}

/** 为卡片翻译的已知 scope 说明；未知说明保留原文，但标注为“原文”，
 * 使用户仍能分辨它们是什么。 */
const ZH_NOTE: Record<string, string> = {
  'unresolved dynamic operand; credential name referenced in text': '动态操作数无法解析；文本中出现凭据名',
  'recursion unproven for an otherwise known target': '已知目标未能证明递归范围',
  'a preceding write in the same call can change this target set before it executes':
    '同一次调用中前置写入可能改变目标集',
  'stdin stream': '标准输入流',
  'merge state / uncommitted changes': '合并状态 / 未提交改动',
}

/** 显示前遮罩一个从 scope 派生的字符串（共享凭据 redactor）。
 *
 * 失败关闭：字符串化或遮罩任一步抛出（异常的 toString/`Symbol.toPrimitive`、redactor 内部
 * 非预期异常）时**丢弃**该值返回空串，绝不回退为未遮罩原文——否则一旦遮罩异常，凭据会以
 * 明文出现在确认卡片/通知里。空串只会让该片段从展示中省略，不影响机器授权范围。 */
function redactValue(value: unknown): string {
  try {
    const text = typeof value === 'string' ? value : String(value ?? '')
    if (text === '') return ''
    const out = redactText(text)
    return typeof out === 'string' ? out : typeof out?.text === 'string' ? out.text : ''
  } catch {
    return ''
  }
}

/** 遮罩 scope 列表的每个元素；非字符串经 `redactValue`（失败关闭）转换后再遮罩。 */
function redactList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((entry) => redactValue(entry))
}

/**
 * 构建结构化 Scope 的内部键控视图。这取代了对渲染后技术 scope 字符串的旧式反解析：
 * 字段直接从领域对象读取，因此分隔符/盘符/截断的含糊性都不会丢弃或错误分类目标。
 * @returns {{key:string,label:string,value:string}[]}
 */
function scopeSegmentsFromStructure(scope: unknown): Segment[] {
  const segments: Segment[] = []
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return segments
  const s = scope as Record<string, unknown>
  const pushList = (key: string, label: string, values: unknown): void => {
    if (Array.isArray(values) && values.length > 0) {
      const items = redactList(values)
      // `items` 保留精确的结构化成员（路径本身可能包含 `; `），因此没有分隔符能拆分或丢弃
      // 目标。`value` 是非删除摘要所用的显示拼接。
      segments.push({ key, label, value: items.join('; '), items })
    }
  }
  if (Array.isArray(s.identities) && s.identities.length > 0) {
    const value = s.identities
      .map((hit) => {
        const path = redactValue(hit?.path || '(unresolved)')
        return `${redactValue(hit?.ruleId)} at ${path} (${redactValue(hit?.action || 'operation')})`
      })
      .join('; ')
    segments.push({ key: 'identities', label: 'identities', value })
  }
  if (Array.isArray(s.protected) && s.protected.length > 0) {
    const value = s.protected.map((hit) => `${redactValue(hit?.path)} (${redactValue(hit?.action)})`).join('; ')
    segments.push({ key: 'protected files', label: 'protected files', value })
  }
  const countText = scopeCountText(scope as Scope | null | undefined)
  if (countText !== undefined) {
    segments.push({ key: 'non-exempt entries', label: 'non-exempt entries', value: countText })
  }
  pushList('entries', 'entries', s.files)
  pushList('links', 'links', s.links)
  pushList('directories', 'directories', s.directories)
  pushList('roots', 'roots', s.roots)
  pushList('known scope', 'known scope', s.knownScope)
  pushList('unobserved', 'unobserved', s.unknown)
  pushList('notes', 'notes', s.notes)
  if (Array.isArray(s.issues) && s.issues.length > 0) {
    const value = s.issues.map((issue) => redactValue(issue?.kind || issue?.reason || 'unspecified stage')).join('; ')
    segments.push({ key: 'failed checks', label: 'failed checks', value })
  }
  if (s.exemptCount !== undefined) {
    segments.push({
      key: 'rebuildable-exempt entries observed',
      label: 'rebuildable-exempt entries observed',
      value: String(s.exemptCount),
    })
  }
  return segments
}

const splitList = (value: unknown): string[] =>
  String(value ?? '')
    .split('; ')
    .map((entry) => entry.trim())
    .filter((entry) => entry && entry !== '…' && entry !== '...')

/** 一个片段的结构化列表成员。优先使用从领域对象捕获的精确数组；
 * 仅对任何遗留形状回退到拆分拼接字符串。 */
function segmentItems(segment: Segment): string[] {
  return Array.isArray(segment.items) ? segment.items : splitList(segment.value)
}

function unique(items: string[]): string[] {
  const out: string[] = []
  for (const item of items) if (item && !out.includes(item)) out.push(item)
  return out
}

/** 从计数值（`21` 或 `at least 21`）取得的数字总数，否则 undefined。 */
function numericCount(countRaw: unknown): number | undefined {
  const text = String(countRaw ?? '').trim()
  if (!text) return undefined
  const atLeast = /at least\s+(\d+)/i.exec(text)
  if (atLeast) return Number(atLeast[1])
  const leading = /^\d+/.exec(text)
  return leading ? Number(leading[0]) : undefined
}

/** 渲染一个列表。`totalOverride`（真实计数）优先于显示长度，使被截断的 `renderList`
 * （`a; b; …`）仍报告真实总数，绝不使用省略号。 */
function formatZhList(items: string[], max: number, totalOverride?: number): string {
  const list = unique(items)
  const total = Number.isFinite(totalOverride) && (totalOverride as number) > list.length ? totalOverride : list.length
  if (total === 0) return ''
  if (total === list.length && list.length <= max) return list.join('、')
  const shown = list.slice(0, max)
  return `${shown.join('、')}${shown.length > 0 ? ' ' : ''}等共 ${total} 项`
}

function formatEnList(items: string[], max: number, totalOverride?: number): string {
  const list = unique(items)
  const total = Number.isFinite(totalOverride) && (totalOverride as number) > list.length ? totalOverride : list.length
  if (total === 0) return ''
  if (total === list.length && list.length <= max) return list.join(', ')
  const shown = list.slice(0, max)
  return `${shown.join(', ')}${shown.length > 0 ? ', ' : ''}and ${total} total`
}

function countEn(value: unknown): string {
  const text = String(value ?? '').trim()
  const atLeast = /at least\s+(\d+)/i.exec(text)
  if (atLeast) return `at least ${atLeast[1]}`
  const leading = /^\d+/.exec(text)
  return leading ? leading[0] : text || 'some'
}

/** 依据前导计数给出条目名词的英文单/复数。 */
function entryWordEn(value: unknown): string {
  const text = String(value ?? '').trim()
  const atLeast = /at least\s+(\d+)/i.exec(text)
  const leading = /^\d+/.exec(text)
  const number = atLeast ? atLeast[1] : leading ? leading[0] : undefined
  return number === '1' ? 'entry' : 'entries'
}

/** 专用移动/worktree 卡片的条目计数短语（缺失时为空）。 */
function countPhraseZh(countRaw: unknown): string {
  const text = String(countRaw ?? '').trim()
  if (!text) return ''
  const atLeast = /at least\s+(\d+)/i.exec(text)
  if (atLeast) return `至少 ${atLeast[1]} 个条目`
  const leading = /^\d+/.exec(text)
  return leading ? `${leading[0]} 个条目` : ''
}

function countPhraseEn(countRaw: unknown): string {
  const text = String(countRaw ?? '').trim()
  if (!text) return ''
  const atLeast = /at least\s+(\d+)/i.exec(text)
  if (atLeast) return `at least ${atLeast[1]} entries`
  const leading = /^\d+/.exec(text)
  return leading ? `${leading[0]} ${entryWordEn(text)}` : ''
}

/** 无多余空格的中文删除开头：若干 / 至少 N / N。 */
function deleteHeadZh(countRaw: unknown): string {
  const text = String(countRaw ?? '').trim()
  if (!text) return '将删除若干条目'
  const atLeast = /at least\s+(\d+)/i.exec(text)
  if (atLeast) return `将删除至少 ${atLeast[1]} 个条目`
  const leading = /^\d+/.exec(text)
  return leading ? `将删除 ${leading[0]} 个条目` : '将删除若干条目'
}

/** 从未观察到的 "would also be destroyed" 说明中提取 `.git` 路径。 */
function gitDestroyPath(value: unknown): string {
  if (typeof value !== 'string' || !/\.git|git metadata/i.test(value)) return ''
  const cleaned = value.replace(/\s*would also be destroyed.*$/i, '').trim()
  const at = /\bat\s+(.+)$/i.exec(cleaned)
  if (at) return at[1].trim()
  const parenthesized = /\(([^)]*)\)/.exec(value)
  return parenthesized ? parenthesized[1] : ''
}

/** 去掉英文套话，但保留非 git 未观察说明的含义。 */
function unobservedZh(value: unknown): string {
  return String(value)
    .replace(/\s*would also be destroyed\s*/i, ' ')
    .replace(/\bgit metadata\b/gi, 'Git 元数据')
    .replace(/^(.+?)\s+at\s+(.+)$/i, '$1（$2）')
    .trim()
}

function translateActionsZh(value: unknown): string {
  return String(value).replace(/\s*\(([a-z][a-z-]*)\)/g, (match, action) =>
    ACTION_ZH[action] ? `（${ACTION_ZH[action]}）` : match,
  )
}

function translateActionsEn(value: unknown): string {
  return String(value).replace(/\s*\(([a-z][a-z-]*)\)/g, (match, action) =>
    ACTION_EN[action] ? ` (${ACTION_EN[action]})` : match,
  )
}

/** 为中文显示翻译的一条说明（优先用已知映射）。 */
function noteZhValue(note: string): string | undefined {
  return ZH_NOTE[note] ?? ZH_NOTE[note.trim()] ?? undefined
}

/** 用贪心最长匹配把 notes 值拆分为已知说明，使复合已知说明（`a; b`）
 * 绝不会被拆成两个未知片段。 */
function splitNotes(value: unknown): string[] {
  const whole = String(value ?? '').trim()
  if (!whole) return []
  const parts = whole
    .split('; ')
    .map((note) => note.trim())
    .filter(Boolean)
  const notes = []
  let index = 0
  while (index < parts.length) {
    let matched = false
    for (let end = parts.length; end > index; end -= 1) {
      const candidate = parts.slice(index, end).join('; ')
      if (noteZhValue(candidate)) {
        notes.push(candidate)
        index = end
        matched = true
        break
      }
    }
    if (!matched) {
      notes.push(parts[index])
      index += 1
    }
  }
  return notes
}

function renderNotesZh(notes: string[]): string {
  const mapped = []
  const unknown = []
  for (const note of notes) {
    const known = noteZhValue(note)
    if (known) mapped.push(known)
    else if (note) unknown.push(note)
  }
  const parts = []
  if (mapped.length > 0) parts.push(`说明：${mapped.join('；')}`)
  for (const note of unknown) parts.push(`说明（原文）：${note}`)
  return parts.join('；')
}

function renderNotesEn(notes: string[]): string {
  const list = unique(notes)
  return list.length > 0 ? `Note: ${list.join('; ')}` : ''
}

function humanScopeZh(segments: Segment[]): string {
  const parts = []
  for (const segment of segments) {
    if (!segment.key) {
      if (segment.value) parts.push(segment.value)
      continue
    }
    if (segment.key === 'notes') {
      const notes = renderNotesZh(splitNotes(segment.value))
      if (notes) parts.push(notes)
      continue
    }
    const label = ZH_KEY[segment.key] ?? segment.label ?? segment.key
    const value = translateActionsZh(segment.value)
    if (value) parts.push(`${label}：${value}`)
  }
  return parts.join('；')
}

function humanScopeEn(segments: Segment[]): string {
  const parts = []
  for (const segment of segments) {
    if (!segment.key) {
      if (segment.value) parts.push(segment.value)
      continue
    }
    if (segment.key === 'notes') {
      const notes = renderNotesEn(splitNotes(segment.value))
      if (notes) parts.push(notes)
      continue
    }
    const label = EN_KEY[segment.key] ?? segment.label ?? segment.key
    const value = translateActionsEn(
      String(segment.value)
        .replace(/\s*would also be destroyed\s*/i, ' ')
        .trim(),
    )
    if (value) parts.push(`${label}: ${value}`)
  }
  return parts.join('; ')
}

/** 删除族 scope 的共享提取。未知标志/键不进入卡片（它们保留在审计 reason 中）；
 * `notes` 会被携带给卡片。 */
function deleteClauses(segments: Segment[]): {
  countRaw: string
  gitPath: string
  includesGitMetadata: boolean
  targets: string[]
  dirs: string[]
  unenumerable: string[]
  notes: string[]
} {
  let countRaw = ''
  let gitPath = ''
  const targets = []
  const dirs = []
  const rawFlags = []
  const unenumerable = []
  const notes = []
  for (const segment of segments) {
    if (!segment.key) {
      if (segment.value) rawFlags.push(segment.value)
      continue
    }
    switch (segment.key) {
      case 'non-exempt entries':
        countRaw = segment.value
        break
      case 'entries':
      case 'files':
      case 'links':
      case 'known scope':
        targets.push(...segmentItems(segment))
        break
      case 'directories':
      case 'roots':
        // 彼此重复的 roots 与 directories 在显示时去重。
        dirs.push(...segmentItems(segment))
        break
      case 'unobserved':
      case 'unknown':
        for (const item of segmentItems(segment)) {
          // git 标志被折叠进“另将销毁 Git 元数据”，绝不在此列出。
          if (item === 'git-metadata-inside-tree') {
            rawFlags.push(item)
            continue
          }
          const path = gitDestroyPath(item)
          if (path) {
            if (!gitPath) gitPath = path
          } else {
            unenumerable.push(unobservedZh(item))
          }
        }
        break
      case 'notes':
        notes.push(...(Array.isArray(segment.items) ? segment.items : splitNotes(segment.value)))
        break
      default:
        // 未知的键控片段：只保留其值；卡片把类似 token 的值标注为“原文”，
        // 而不是泄漏内部键标签。
        unenumerable.push(segment.value)
    }
  }
  // 已知标志：当 .git 销毁说明已经涵盖它时，`git-metadata-inside-tree` 是冗余的；
  // 否则它变成人类可读的“范围内含 Git 元数据”。
  let includesGitMetadata = false
  for (const flag of rawFlags) {
    if (flag === 'git-metadata-inside-tree') {
      if (gitPath) continue
      includesGitMetadata = true
    }
  }
  return { countRaw, gitPath, includesGitMetadata, targets, dirs, unenumerable, notes }
}

/** 中文的一个不可枚举部分：类似 token 的值加上“原文”标记。 */
function unenumerableEntryZh(item: unknown): string {
  const text = String(item ?? '').trim()
  if (!text) return ''
  return /[\s*]/.test(text) ? text : `原文：${text}`
}

function renderDeleteZh(segments: Segment[], ruleIds: string[], limits: Limits): string {
  const { countRaw, gitPath, includesGitMetadata, targets, dirs, unenumerable, notes } = deleteClauses(segments)
  const head = `${deleteHeadZh(countRaw)}（规则 ${ruleIds.join(',')}）`
  const clauses = []
  const shownTargets = formatZhList(targets, limits.targets, numericCount(countRaw))
  if (shownTargets) clauses.push(`目标：${shownTargets}`)
  const shownDirs = formatZhList(dirs, limits.dirs)
  if (shownDirs) clauses.push(`涉及目录：${shownDirs}`)
  if (gitPath) clauses.push(`另将销毁：.git 元数据（${gitPath}）`)
  if (includesGitMetadata) clauses.push('范围内含 Git 元数据')
  const unenumerableText = formatZhList(unenumerable.map(unenumerableEntryZh), 2)
  if (unenumerableText) clauses.push(`另含无法枚举的部分：${unenumerableText}`)
  const noteText = renderNotesZh(notes)
  if (noteText) clauses.push(noteText)
  const tail = clauses.length > 0 ? `${head}。${clauses.join('；')}` : head
  return `需要你确认（仅本次）：${tail}。批准只对本次调用有效。`
}

function renderDeleteEn(segments: Segment[], ruleIds: string[], limits: Limits): string {
  const { countRaw, gitPath, includesGitMetadata, targets, dirs, unenumerable, notes } = deleteClauses(segments)
  const head = `it will delete ${countEn(countRaw)} ${entryWordEn(countRaw)} (rule ${ruleIds.join(',')})`
  const clauses = []
  const shownTargets = formatEnList(targets, limits.targets, numericCount(countRaw))
  if (shownTargets) clauses.push(`Targets: ${shownTargets}`)
  const shownDirs = formatEnList(dirs, limits.dirs)
  if (shownDirs) clauses.push(`directories: ${shownDirs}`)
  if (gitPath) clauses.push(`also destroys: Git metadata (${gitPath})`)
  if (includesGitMetadata) clauses.push('also includes Git metadata')
  const unenumerableText = formatEnList(unenumerable.map(String), 2)
  if (unenumerableText) clauses.push(`Not enumerable: ${unenumerableText}`)
  const noteText = renderNotesEn(notes)
  if (noteText) clauses.push(noteText)
  const tail = clauses.length > 0 ? `${head}. ${clauses.join('; ')}` : head
  return `Confirmation needed (this call only): ${tail}. The approval applies to this call only.`
}

function worktreeNoteZh(notes: string[]): string {
  const mapped = notes.map((note) => noteZhValue(note) ?? `原文：${note}`)
  return mapped.join('；')
}

function worktreeNoteEn(notes: string[]): string {
  return notes.join('; ')
}

function renderWorktreeZh(segments: Segment[], ruleIds: string[], limits: Limits): string {
  const { countRaw, targets, dirs, notes } = deleteClauses(segments)
  const noteText = worktreeNoteZh(notes)
  const countText = countPhraseZh(countRaw)
  const extras = []
  const shownTargets = formatZhList(targets, limits.targets)
  if (shownTargets) extras.push(`目标：${shownTargets}`)
  const shownDirs = formatZhList(dirs, limits.dirs)
  if (shownDirs) extras.push(`涉及目录：${shownDirs}`)
  const listText = extras.length > 0 ? `${extras.join('；')}；` : ''
  return `需要你确认（仅本次）：将移除 Git 工作树${noteText ? `（${noteText}）` : ''}${countText ? `，涉及 ${countText}` : ''}。${listText}批准只对本次调用有效。`
}

function renderWorktreeEn(segments: Segment[], ruleIds: string[], limits: Limits): string {
  const { countRaw, targets, dirs, notes } = deleteClauses(segments)
  const noteText = worktreeNoteEn(notes)
  const countText = countPhraseEn(countRaw)
  const extras = []
  const shownTargets = formatEnList(targets, limits.targets)
  if (shownTargets) extras.push(`Targets: ${shownTargets}`)
  const shownDirs = formatEnList(dirs, limits.dirs)
  if (shownDirs) extras.push(`directories: ${shownDirs}`)
  const listText = extras.length > 0 ? `${extras.join('; ')}. ` : ''
  return `Confirmation needed (this call only): it will remove a Git worktree${noteText ? ` (${noteText})` : ''}${countText ? `, affecting ${countText}` : ''}. ${listText}The approval applies to this call only.`
}

function renderMoveZh(segments: Segment[], ruleIds: string[], limits: Limits): string {
  const { countRaw, targets, dirs, notes } = deleteClauses(segments)
  const countText = countPhraseZh(countRaw)
  const noteText = renderNotesZh(notes)
  const extras = []
  const shownTargets = formatZhList(targets, limits.targets)
  if (shownTargets) extras.push(`目标：${shownTargets}`)
  const shownDirs = formatZhList(dirs, limits.dirs)
  if (shownDirs) extras.push(`涉及目录：${shownDirs}`)
  const listText = extras.length > 0 ? `${extras.join('；')}。` : ''
  return `需要你确认（仅本次）：将移动这些来源（原位置不再保留）${countText ? `，涉及 ${countText}` : ''}。${listText}${noteText ? `${noteText}。` : ''}批准只对本次调用有效。`
}

function renderMoveEn(segments: Segment[], ruleIds: string[], limits: Limits): string {
  const { countRaw, targets, dirs, notes } = deleteClauses(segments)
  const countText = countPhraseEn(countRaw)
  const noteText = renderNotesEn(notes)
  const extras = []
  const shownTargets = formatEnList(targets, limits.targets)
  if (shownTargets) extras.push(`Targets: ${shownTargets}`)
  const shownDirs = formatEnList(dirs, limits.dirs)
  if (shownDirs) extras.push(`directories: ${shownDirs}`)
  const listText = extras.length > 0 ? `${extras.join('; ')}. ` : ''
  return `Confirmation needed (this call only): it will move these sources (the original locations will not remain)${countText ? `, affecting ${countText}` : ''}. ${listText}${noteText ? `${noteText}. ` : ''}The approval applies to this call only.`
}

const LIMIT_START: Limits = { targets: 6, dirs: 3 }
const MAX_LENGTH = 600

/** 以逐步收缩的列表上限构建直到适配，最后作为兜底硬截断。 */
function renderLimited(
  render: (segments: Segment[], ruleIds: string[], limits: Limits) => string,
  segments: Segment[],
  ruleIds: string[],
): string {
  let limits = { ...LIMIT_START }
  let out = render(segments, ruleIds, limits)
  while (out.length > MAX_LENGTH && (limits.targets > 1 || limits.dirs > 1)) {
    limits = {
      targets: Math.max(1, limits.targets - 1),
      dirs: Math.max(1, limits.dirs - 1),
    }
    out = render(segments, ruleIds, limits)
  }
  return out.length > MAX_LENGTH ? `${out.slice(0, MAX_LENGTH)}…` : out
}

const DELETE_PREFIXES = ['data.delete.', 'data.git.', 'data.move.']

/**
 * 为一个结构化裁决 scope 生成人类单段确认文案。
 * 仅展示：直接消费 `Scope` 对象（绝不解析文本）。
 * @param {object|null|undefined} scope 来自 Decision 的结构化 Scope
 * @param {string[]} ruleIds
 * @returns {{ en: string, zh: string }} 绝不抛出，绝不为空。
 */
export function confirmSummary(scope: unknown, ruleIds: unknown): { en: string; zh: string } {
  const ids = Array.isArray(ruleIds) ? ruleIds.map(String).filter(Boolean) : []
  // 未知/空 scope 的安全回退——绝不为 undefined，也绝不含内部字段名。
  const fallback = {
    zh: `需要你确认（仅本次）：该操作（规则 ${ids.join(',')}）。批准只对本次调用有效。`,
    en: `Confirmation needed (this call only): this operation (rule ${ids.join(',')}). The approval applies to this call only.`,
  }
  // “绝不抛出”契约：从 scope 派生到渲染的任一步抛出（异常 toString、getter、Symbol、
  // 遮罩器内部异常等）时，用单一保护边界回退到安全整句，使确认卡片/后执行通知的呈现不会
  // 因展示层异常而中断授权流程。分段渲染只需一个 try：派生与渲染同属一次纯展示计算，
  // 任一缺口都应得到同一安全回退，无需两处。
  try {
    const segments = scopeSegmentsFromStructure(scope)
    if (segments.length === 0) return fallback
    const isDelete = ids.some((id) => DELETE_PREFIXES.some((prefix) => id.startsWith(prefix)))
    if (isDelete) {
      if (ids.includes('data.git.worktree')) {
        return {
          zh: renderLimited(renderWorktreeZh, segments, ids),
          en: renderLimited(renderWorktreeEn, segments, ids),
        }
      }
      if (ids.includes('data.move.source')) {
        return {
          zh: renderLimited(renderMoveZh, segments, ids),
          en: renderLimited(renderMoveEn, segments, ids),
        }
      }
      return {
        zh: renderLimited(renderDeleteZh, segments, ids),
        en: renderLimited(renderDeleteEn, segments, ids),
      }
    }
    const zhScope = humanScopeZh(segments)
    const enScope = humanScopeEn(segments)
    return {
      zh: `需要你确认（仅本次）：${zhScope || '该操作'}（规则 ${ids.join(',')}）。批准只对本次调用有效。`,
      en: `Confirmation needed (this call only): ${enScope || 'this operation'} (rule ${ids.join(',')}). The approval applies to this call only.`,
    }
  } catch {
    return fallback
  }
}
