// rules — Profile 自有的精确文件集合，以及继承而来的窄口径凭据名单。
// 未经策略批准，不新增候选凭据族。

/** 继承而来的精确凭据载体文件名；公钥仍被排除。普通（未标记）的 `.env` 文件故意不在
 * 其中：只有 Profile 的 `sensitiveFiles` 标记才保护它们（需求 R-05，DSR-015 C+A）；模板名
 * `.env.example`/`.env.sample`/`.env.template` 从来不是凭据载体。 */
export const CRED_BASENAMES: Set<string> = new Set([
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'id_ed25519_sk',
  'id_ecdsa_sk',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.pgpass',
  '.git-credentials',
  '.my.cnf',
  '.credentials.yaml',
  '.auteur-media-secret',
  'ntuser.dat',
  'usrclass.dat',
  'pagefile.sys',
  'hiberfil.sys',
])
/** 精确的末尾路径段，绝不匹配整个凭据目录。以下条目是已确认的核心 CLI/云凭据载体
 * （kubectl、docker、gh、gcloud、azure、MariaDB/MySQL 选项文件）；扩展名类
 * （`.pem`/`.key`）与目录级条目仍被排除（R-04）。 */
export const CRED_COMBOS: string[][] = [
  ['.aws', 'credentials'],
  ['system32', 'config', 'sam'],
  ['system32', 'config', 'security'],
  ['system32', 'config', 'system'],
  ['.kube', 'config'],
  ['.docker', 'config.json'],
  ['.config', 'gh', 'hosts.yml'],
  ['.config', 'gcloud', 'application_default_credentials.json'],
  ['.config', 'gcloud', 'credentials.db'],
  ['.config', 'gcloud', 'access_tokens.db'],
  // `.config/gcloud/legacy_credentials` 是一个目录（按账号区分的 ADC 文件位于
  // `<account>/adc.json` 之下）；目录级条目仍被排除（R-04）。
  // 路径段在 POSIX 上精确比较、在 Windows 上大小写折叠后比较；条目保留真实凭据
  // 载体的规范拼写。
  // MS Learn 将旧版 ADAL 缓存同时命名为 `accessToken.json` 和
  // `accessTokens.json`；两种精确拼写都保留。
  ['.azure', 'accessTokens.json'],
  ['.azure', 'accessToken.json'],
]
/** Hive 事务日志保留继承而来的保护。 */
export const CRED_BASENAME_PREFIXES: string[] = ['ntuser.dat', 'usrclass.dat']
/** 从凭据载体匹配中排除的公钥后缀。 */
export const PUBLIC_KEY_SUFFIX = '.pub'

/** 用于大小写不敏感凭据名文本扫描的小写文件名集合。 */
const CRED_BASENAME_SET: Set<string> = new Set([...CRED_BASENAMES].map((name) => name.toLowerCase()))
/** 自由命令文本中的 PEM/DER 私钥头部。 */
const PRIVATE_KEY_HEADER = /-----\s*BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/i

/**
 * 对被分析的命令、终端或脚本文本做静态、内存分配有界的凭据载体名扫描（规则模型「凭据防泄露」R-04）。
 * 仅匹配完整文件名，因此路径前缀不会命中；普通未标记的 `.env` 名不在名单中，永不命中（R-05）。
 * 它回答“该文本是否引用了某个携带凭据的文件名或私钥头部？”；只能发起确认，绝不授予放行。
 */
export function textMentionsCredential(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false
  if (PRIVATE_KEY_HEADER.test(text)) return true
  // eslint-disable-next-line no-useless-escape -- 该正则按加固版分词器原文保留。
  const tokens = text.split(/[\s"'`=:;,,()\[\]{}<>|&]+/)
  for (const token of tokens) {
    if (!token) continue
    const base = token.replace(/\\/g, '/').split('/').pop()
    if (!base) continue
    if (CRED_BASENAME_SET.has(base.toLowerCase())) return true
  }
  return false
}

/** 即使无人值守的 Profile，交互等待上限也为 1 小时。 */
export const ASK_TIMEOUT_MAX = 3_600_000
/** 2 分钟既能完成交互决策，又能限制无人值守调用。 */
export const DEFAULT_ASK_TIMEOUT_MS = 120_000
