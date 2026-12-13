// 远程处理器和声明式规则共享选项拼写，各自决定大小写匹配方式。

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
