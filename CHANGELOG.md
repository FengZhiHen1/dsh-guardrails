# 变更日志

这里汇总影响用户的行为、配置和兼容性变更。版本日期取自对应 [Git 标签](https://github.com/FengZhiHen1/dsh-guardrails/tags)指向的提交。各渠道的发布状态请分别查看 [GitHub Releases](https://github.com/FengZhiHen1/dsh-guardrails/releases) 和 [npm](https://www.npmjs.com/package/dsh-guardrails?activeTab=versions)。

## [0.3.2] - 2026-12-15

### 变更

- 适配 DSH `0.3.0-rc.2`：`engines.dsh` 与 `@deepseek-ai/*` 依赖范围跟进到 0.3.0-rc.2（Cordis 4.2.0、Schemastery 3.20.0），工具定义改由 `ToolExecution.definition` 读取。只支持 0.3.0-rc.2，不再承诺 0.2.x。

## [0.3.1] - 2026-12-13

### 新增

- 设置页提供 Minimal、Standard 和 Extended 三种预设。Standard 保留原有默认防护。Minimal 关闭可选检测，仍保留灾难性操作拒绝、必检故障处理和受保护凭据检查。
- Extended 默认启用 Terraform 和 Pulumi 的额外检查，对 `terraform state push`、`pulumi destroy` 和 `pulumi state delete` 请求确认。可单独切换，保存后从下次调用起生效。关闭额外检查仍保留原有防护。
- 会话关闭常规审批时，插件默认通过可用的问答通道请求一次确认。可用 `alwaysAsk` 关闭这条补充通道。拒绝、审批不可用和委派会话分别给出原因。
- 确认卡按界面语言显示操作摘要和影响范围。长列表只展示摘要，确认只对该次调用有效。
- 补充对隧道和传输工具、归档内删除、分区工具、云服务和数据库删除、WSL 与远端脚本的识别。

### 变更

- 删除仓库或其 `.git` 元数据时请求确认。销毁 Git 历史的高风险命令仍会被拒绝。
- `git restore --staged` 仅还原索引时放行。删除明确的标签引用时放行，分支、歧义引用和镜像推送仍按风险处理。
- 保护路径匹配改为每轮取证前构造一次并复用，减少重复策略规范化。

### 修复

- `rsync --delete` 的远端目的地按远端范围确认，避免计入本地文件。`scp` 和 `sftp` 的 `-i` 身份文件仅用于认证时不再触发凭据内容读取确认。
- 修复 Windows 上大小写不同的凭据路径可能漏检的问题。
- PowerShell 持久 helper 的冷启动等待与单次解析预算解耦，排队等待不再误计入单次启动超时。
- PowerShell 逗号分隔的路径数组现在完整计入删除目标，批量删除分级不再只看首项。

### 安全

- 对输出中识别出的凭据按类别遮罩。无法安全替换或检查的内容以占位信息代替。检查范围包括错误结果、确认记录、附加上下文和持久日志。
- 通过 `plugin_manager` 禁用、移除或替换本插件等削弱防护的操作需要确认。适用范围见[自保护设计](https://github.com/FengZhiHen1/dsh-guardrails/blob/main/docs/technical-details/分级自保护设计.md)。

## [0.3.0] - 2026-11-19

### 变更

- 判定改为拒绝、确认和放行三档。可按规则设置例外，项目配置只能收紧保护。灾难性操作不可通过确认或配置放行。
- 覆盖缺口与检查故障分别处理。分析器无法识别某个命令时，不再仅因这一点拒绝执行。需要检查但检查失败时报告 `execution.check-failed`。
- 分析 Bash、PowerShell、Python 和 JavaScript / TypeScript 的内联代码。此版本不读取解释器后接的程序脚本文件正文，Shell 脚本仍按内容分析。

### 安全

- 扩展批量删除、命令包装器、Git 工作树、WSL、云服务、数据库和 Kubernetes 的识别。对无法确定目的地的 `rsync --delete` 请求范围确认。
- 补充 Kubernetes、Docker、GitHub CLI、云服务和数据库的凭据路径识别。

## [0.2.1] - 2026-11-15

### 修复

- 减少变量赋值、只读动态参数和只读管道的误拒绝。改进工作目录跟踪、PowerShell 字面量识别和拒绝原因提示。

## [0.2.0] - 2026-11-14

### 变更

- 对可识别的文件删除按调用计数，超过 20 项时拒绝。移动源文件计入删除，复制不计入。对物理设备、系统整树、Git 元数据与销毁历史的操作单独限制。
- 按子命令处理 Git 操作，区分只读查询、工作区改动与历史丢弃。放宽常见工具及独立程序脚本的限制，Shell 脚本按内容分析。

### 安全

- 仅在项目归属、Git 跟踪状态与再生来源均有证据时豁免可重建文件。取消 Cargo 依赖产物自动豁免，增加挂载边界检查。
- PowerShell `Remove-Item -WhatIf` 按预览处理，仍检查路径和凭据。`-Confirm` 不属于预览。

## [0.1.1] - 2026-11-12

### 变更

- DSH 和 `@deepseek-ai/dsh-settings` 兼容范围统一为 `>=0.2.1-rc.2 <0.3.0-0`，运行时行为不变。

## [0.1.0] - 2026-10-18

### 变更

- 配置键 `credentialsReadAsk` 改名为 `builtinSensitiveAsk`。升级时需手动替换，旧键会导致配置检查失败。
- 设置页宽度跟随插件页，长说明可以展开，插件卡片和设置页使用同一图标。

[0.3.2]: https://github.com/FengZhiHen1/dsh-guardrails/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/FengZhiHen1/dsh-guardrails/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/FengZhiHen1/dsh-guardrails/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/FengZhiHen1/dsh-guardrails/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/FengZhiHen1/dsh-guardrails/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/FengZhiHen1/dsh-guardrails/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/FengZhiHen1/dsh-guardrails/tree/v0.1.0
