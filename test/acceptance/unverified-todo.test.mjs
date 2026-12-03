// 独立验收：本进程内无法判定的需求，用 todo 标注，使套件可运行且缺口可见。
// todo 不是 pass：它只声明「当前无法在此环境给出可观察判决」，并指向既有证据与所需实测。
// 这些需求的既有覆盖见 docs/test-matrix.md；此处给出未验证的具体阻塞原因。

import test from 'node:test'

const reason = (text) => ({ todo: text })

test('R-01: 可安装 bundle 在目标组合唯一生效、导入与激活实测通过', reason(
  '需真实 DSH 实例的安装/激活与功能冒烟（AC-05 现场门禁）；本进程内只能核对清单与打包，不能替代激活实测。',
), () => {})

test('R-06: 干净 worktree remove 放行；脏树/分离 HEAD 升级为确认', reason(
  '判定级 gitRisk→data.git.worktree 已在 target-policy、真实 worktree fixture 在 target-evidence 覆盖；真实脏树/分离 HEAD 的端到端删除分档需隔离 git fixture 实跑，未在本次断言。',
), () => {})

test('R-09: 确认超时/取消/迟到批准/无效通道均不执行，确认后重新盘存', reason(
  '超时、取消、迟到批准与重新盘存需 approval seam 与注入计时器的端到端测试（target-host 已覆盖部分分支）；范围列举已由 decision-acceptance 断言。',
), () => {})

test('R-10: Native/PTC 各出口遮罩与 withhold 的残余面如实记录', reason(
  '核心 redactText 已由 decision-acceptance 与 redaction 单测覆盖；真实 ToolRuntime 的 content/value/meta/error/additionalContexts 出口（EX-02/03/04）需运行时实测，且残余面必须如实记录。',
), () => {})

test('R-12: Windows 与 Linux 分平台实跑与检查服务故障安全处理', reason(
  '分平台实跑（PL-01..03）与 pwsh helper 故障注入（GF-02）需现场隔离环境；解析器校验和已在 parser.test 覆盖，但不等于分平台运行时判决。',
), () => {})

test('R-16: 已接入文件工具（terminal_send/run_code/apply_patch）真实前门与派发', reason(
  '需目标运行时真实 ToolRuntime 验收（GT-01/09/14/15）；target-host 合成 ctx 已覆盖前门分类与 terminal_send/apply_patch 形状，但不能替代真实注册与派发。',
), () => {})

test('R-21: 宿主 never 策略下插件自有问答确认与归因码端到端', reason(
  '需真实问答 seam、委派子会话与 headless 实测（DSR-034 待实测项）；APPROVAL_* 码选择逻辑已由 target-host 覆盖。',
), () => {})

test('R-22: Web 标准审批卡外观与模型可见 notice 的真实呈现', reason(
  '需刷新页面目视审批卡外观与真实会话下一步 notice（DSR-035 待实测项）；intent.display/displayReason/notice 构造已由 target-host 与 client-approval 覆盖。',
), () => {})
