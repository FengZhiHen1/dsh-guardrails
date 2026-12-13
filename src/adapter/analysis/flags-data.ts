// Pulumi 与 Terraform 命令的共享选项清单：单一数据源，供远程处理器（commands-remote）
// 与原生规则包的声明式匹配共同引用，避免两处各维护一份相同参数表而漂移。
//
// 这里只放精确的选项拼写，不含任何比较/大小写/默认规则——各消费方按自身语义处理：
// 远程处理器以小写化后的值查表（大小写不敏感），声明式匹配保留逐规则的大小写设定。

/** Pulumi 全局/操作数中需要消费一个值的选项（`--flag value` / `--flag=value`）。 */
export const PULUMI_VALUE_FLAGS = [
  '-s',
  '--stack',
  '--cwd',
  '-C',
  '--color',
  '--logfile',
  '--logflow',
  '--logtostderr',
  '--logverbose',
  '--profiling',
  '--otel',
  '--tracing',
] as const

/** Pulumi 全局/操作数中的布尔选项（不消费值）。 */
export const PULUMI_BOOL_FLAGS = [
  '-y',
  '--yes',
  '-f',
  '--force',
  '--preserve-config',
  '--remove',
  '--non-interactive',
  '--json',
  '-v',
  '--verbose',
  '-d',
  '--debug',
  '-t',
  '--trace',
  '-h',
  '--help',
] as const

/** Terraform 的 help/version 探测选项：行内任意位置出现即为只读预览。 */
export const TERRAFORM_HELP_VERSION_FLAGS = ['--help', '-help', '-h', '--version', '-version', '-v'] as const
