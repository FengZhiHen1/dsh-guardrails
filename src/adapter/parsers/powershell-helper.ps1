$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

# 一个不引用任何变量的字面值（用于构建常量映射）。
function Get-StaticLiteral($Node) {
    if ($null -eq $Node) { return $null }
    if ($Node -is [System.Management.Automation.Language.StringConstantExpressionAst]) { return $Node.Value }
    if ($Node -is [System.Management.Automation.Language.ConstantExpressionAst]) { return [string]$Node.Value }
    if ($Node -is [System.Management.Automation.Language.ExpandableStringExpressionAst] -and $Node.NestedExpressions.Count -eq 0) { return $Node.Value }
    return $null
}

# 赋值的 Right 是一个语句（通常是包裹 CommandExpression 的 PipelineAst）；
# 拆开它以便检查真正的值表达式。
function Get-AssignmentStaticValue($Right) {
    $expression = $Right
    if ($null -eq $expression) { return $null }
    if ($expression -is [System.Management.Automation.Language.CommandExpressionAst]) {
        $expression = $expression.Expression
    } elseif ($expression -is [System.Management.Automation.Language.PipelineAst]) {
        if ($expression.PipelineElements.Count -ne 1) { return $null }
        $element = $expression.PipelineElements[0]
        if (-not ($element -is [System.Management.Automation.Language.CommandExpressionAst])) { return $null }
        $expression = $element.Expression
    }
    return Get-StaticLiteral $expression
}

# 当前请求内有界的单次赋值字面变量。只有在使用点之前被恰好赋值一次静态字面量的
# 顶层变量才被解析；被重新赋值或非字面量的变量保持动态（失败关闭）。这样无需猜测
# 即可覆盖常见的 `$p = 'literal-path'; ... -LiteralPath $p` 形态。
$script:literalVars = @{}

function Get-Literal($Node) {
    if ($null -eq $Node) { return $null }
    if ($Node -is [System.Management.Automation.Language.StringConstantExpressionAst]) { return $Node.Value }
    if ($Node -is [System.Management.Automation.Language.ConstantExpressionAst]) { return [string]$Node.Value }
    if ($Node -is [System.Management.Automation.Language.VariableExpressionAst]) {
        $userPath = $Node.VariablePath.UserPath
        if ($userPath -ieq 'true') { return '$true' }
        if ($userPath -ieq 'false') { return '$false' }
        $entry = $script:literalVars[$userPath]
        if ($null -ne $entry -and $entry.Offset -lt $Node.Extent.StartOffset) { return $entry.Value }
        return $null
    }
    if ($Node -is [System.Management.Automation.Language.ExpandableStringExpressionAst] -and $Node.NestedExpressions.Count -eq 0) { return $Node.Value }
    return $null
}

# 为诊断渲染有问题的源码片段（单行，限制在 120 个字符以内）。
function Format-Extent($Node) {
    if ($null -eq $Node -or $null -eq $Node.Extent) { return '' }
    $text = [string]$Node.Extent.Text
    $text = ($text -replace '\s+', ' ').Trim()
    if ($text.Length -gt 120) { $text = $text.Substring(0, 120) + '...' }
    return $text
}

# 追加一条诊断，并附上有问题的表达式（保留类别前缀）。
function Add-Unknown($List, $Message, $Node) {
    $text = Format-Extent $Node
    if ([string]::IsNullOrEmpty($text)) { $List.Add($Message) } else { $List.Add($Message + ': ' + $text) }
}

function Add-LiteralArguments($Node, $Arguments) {
    if ($Node -is [System.Management.Automation.Language.ArrayLiteralAst]) {
        foreach ($item in $Node.Elements) { Add-LiteralArguments $item $Arguments }
    } elseif ($Node -is [System.Management.Automation.Language.ArrayExpressionAst]) {
        foreach ($statement in $Node.SubExpression.Statements) {
            if ($statement -is [System.Management.Automation.Language.PipelineAst] -and $statement.PipelineElements.Count -eq 1 -and $statement.PipelineElements[0] -is [System.Management.Automation.Language.CommandExpressionAst]) {
                Add-LiteralArguments $statement.PipelineElements[0].Expression $Arguments
            } else { $Arguments.Add($null) }
        }
    } else { $Arguments.Add((Get-Literal $Node)) }
}

# 为单个上游 PipelineElements 条目渲染有界展示文本（DSR-031 决定 9）。
# 只渲染可证明的部分：字面命令名加上字面参数
#（参数名按 AST 是字面的；只有解析为字面量时才渲染参数值，且 `$true`/`$false` 值
# 保留参数使用的 `-Name:value` 记号形态）。非命令元素、动态命令名、或
# 无法证明的参数一律省略而非猜测。结果是人可读的范围标签，绝不是路径或谓词；
# 它像 Format-Extent 一样有界。
function Format-PipelineSource($Element) {
    if ($null -eq $Element -or -not ($Element -is [System.Management.Automation.Language.CommandAst])) { return $null }
    $elements = @($Element.CommandElements)
    if ($elements.Count -eq 0) { return $null }
    $name = Get-Literal $elements[0]
    if ($null -eq $name) { return $null }
    $parts = [Collections.Generic.List[string]]::new()
    $parts.Add([string]$name)
    for ($i = 1; $i -lt $elements.Count; $i++) {
        $element = $elements[$i]
        if ($element -is [System.Management.Automation.Language.CommandParameterAst]) {
            $token = '-' + $element.ParameterName
            $literal = if ($null -ne $element.Argument) { Get-Literal $element.Argument } else { $null }
            if ($null -eq $literal) { $parts.Add($token) }
            elseif ($literal -in @('$true', '$false')) { $parts.Add($token + ':' + $literal) }
            else { $parts.Add($token); $parts.Add([string]$literal) }
        } else {
            $literal = Get-Literal $element
            if ($null -ne $literal) { $parts.Add([string]$literal) }
        }
    }
    $text = ($parts.ToArray() -join ' ')
    $text = ($text -replace '\s+', ' ').Trim()
    if ([string]::IsNullOrEmpty($text)) { return $null }
    if ($text.Length -gt 120) { $text = $text.Substring(0, 120) + '...' }
    return $text
}

# 初始化完成、即将进入请求循环时输出一条就绪行并立即刷新。适配器据此把一次性
# 冷启动（进程启动 + 本脚本加载）与每次请求的紧预算分开：冷启动由独立的
# startupTimeoutMs 约束，就绪后的每次往返才使用 timeoutMs。
[Console]::WriteLine('{"ready":true}')
[Console]::Out.Flush()

while ($null -ne ($line = [Console]::ReadLine())) {
    try {
        $request = ConvertFrom-Json -InputObject $line
        $tokens = $null
        $errors = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseInput([string]$request.source, [ref]$tokens, [ref]$errors)
        if ($errors.Count -gt 0) { throw 'PowerShell syntax error' }
        $commands = [Collections.Generic.List[object]]::new()
        $unknown = [Collections.Generic.List[string]]::new()
        # 为本请求构建有界的字面变量映射（见 Get-Literal）。
        $script:literalVars = @{}
        $assignCounts = @{}
        $literalCandidates = @{}
        $allAssignments = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] }, $true)
        foreach ($assignment in $allAssignments) {
            $left = $assignment.Left
            if ($left -is [System.Management.Automation.Language.ConvertExpressionAst]) { continue } # 类型化赋值：跳过映射
            if (-not ($left -is [System.Management.Automation.Language.VariableExpressionAst])) { continue }
            $varPath = $left.VariablePath.UserPath
            if ($varPath -imatch '^env:') { continue } # 环境变量不是常量
            # 只信任直线式的顶层赋值。
            $blocked = $false
            $ancestor = $assignment.Parent
            while ($null -ne $ancestor) {
                if ($ancestor -is [System.Management.Automation.Language.FunctionDefinitionAst] -or
                    $ancestor -is [System.Management.Automation.Language.ScriptBlockExpressionAst] -or
                    $ancestor -is [System.Management.Automation.Language.LoopStatementAst] -or
                    $ancestor -is [System.Management.Automation.Language.IfStatementAst] -or
                    $ancestor -is [System.Management.Automation.Language.SwitchStatementAst] -or
                    $ancestor -is [System.Management.Automation.Language.TryStatementAst]) { $blocked = $true; break }
                $ancestor = $ancestor.Parent
            }
            if ($blocked) { continue }
            $assignCounts[$varPath] = 1 + [int]($assignCounts[$varPath])
            $staticValue = Get-AssignmentStaticValue $assignment.Right
            if ($null -ne $staticValue) { $literalCandidates[$varPath] = @{ Value = $staticValue; Offset = $assignment.Extent.EndOffset } }
        }
        foreach ($varPath in @($literalCandidates.Keys)) {
            if ([int]($assignCounts[$varPath]) -eq 1) { $script:literalVars[$varPath] = $literalCandidates[$varPath] }
        }
        $definitions = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)
        $functionNames = @($definitions | ForEach-Object { $_.Name })
        $nodes = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] -or ($n -is [System.Management.Automation.Language.CommandExpressionAst] -and $n.Redirections.Count -gt 0) }, $true)
        # pipeline -> (元素 -> 索引) 映射，每个 PipelineAst 只构建一次。这样
        # pipelineIndex 查找整体保持线性，而无需重复扫描每条管道。
        $pipelinePositions = @{}
        foreach ($node in $nodes) {
            $parent = $node.Parent
            $defined = $false
            $scope = 'script'
            while ($null -ne $parent) {
                if ($parent -is [System.Management.Automation.Language.FunctionDefinitionAst]) { $defined = $true; break }
                if ($parent -is [System.Management.Automation.Language.ScriptBlockExpressionAst]) {
                    $owner = $parent.Parent
                    $invoked = $false
                    if ($owner -is [System.Management.Automation.Language.CommandAst]) {
                        $ownerName = $owner.GetCommandName()
                        $invoked = (($owner.CommandElements[0] -eq $parent) -and ([string]$owner.InvocationOperator -in @('Ampersand', 'Dot'))) -or ($ownerName -in @('ForEach-Object', 'Where-Object', 'foreach', 'where', '%', '?', 'Invoke-Command'))
                    }
                    if (-not $invoked) { $defined = $true; break }
                    $scope = 'scriptblock'
                }
                if ($parent -is [System.Management.Automation.Language.SubExpressionAst]) { $scope = 'subexpression' }
                $parent = $parent.Parent
            }
            if ($defined) { continue }
            $elements = @($node.CommandElements)
            $name = $null
            if ($node -is [System.Management.Automation.Language.CommandAst]) { $name = Get-Literal $elements[0] }
            if ($null -ne $name -and $functionNames -contains $name) { Add-Unknown $unknown 'Invocation of locally defined PowerShell function' $node }
            $arguments = [Collections.Generic.List[object]]::new()
            for ($i = 1; $i -lt $elements.Count; $i++) {
                $element = $elements[$i]
                if ($element -is [System.Management.Automation.Language.CommandParameterAst]) {
                    $arguments.Add('-' + $element.ParameterName)
                    if ($null -ne $element.Argument) {
                        $literal = Get-Literal $element.Argument
                        if ($literal -in @('$true', '$false')) {
                            $arguments[$arguments.Count - 1] = '-' + $element.ParameterName + ':' + $literal
                        } else { $arguments.Add($literal) }
                    }
                } else { Add-LiteralArguments $element $arguments }
            }
            # 空的命令 NAME 是执行通道（未知）。空的 ARGUMENT 不在此标记：
            # 各语法（delete/move/read）自行决定；带动态操作数的 delete 由删除意图拒绝，
            # 而非由本解析器诊断拒绝。
            if ($null -eq $name) { Add-Unknown $unknown 'Dynamic command or argument' $node }
            $redirects = [Collections.Generic.List[object]]::new()
            foreach ($redirect in $node.Redirections) {
                if ($redirect -is [System.Management.Automation.Language.FileRedirectionAst]) {
                    $redirects.Add(@{ operator = $(if ($redirect.Append) { '>>' } else { '>' }); target = (Get-Literal $redirect.Location) })
                } else { $redirects.Add(@{ operator = 'merge'; target = [string]$redirect.ToStream }) }
            }
            # 管道位置（DSR-031 决定 9）：本节点在其最近 PipelineAst 中的 0 基槽位，
            # 加上紧邻前一个元素的有界文本。`pipelineIndex` 始终存在（单元素管道为 0）；
            # `pipelineSource` 仅在索引 > 0 时存在，且当上游元素是表达式或其他
            # 无法证明形态时为 $null。
            $pipelineIndex = 0
            $pipelineSource = $null
            $pipeline = $node.Parent
            while ($null -ne $pipeline -and -not ($pipeline -is [System.Management.Automation.Language.PipelineAst])) { $pipeline = $pipeline.Parent }
            if ($null -ne $pipeline) {
                $positions = $pipelinePositions[$pipeline]
                if ($null -eq $positions) {
                    $positions = @{}
                    for ($position = 0; $position -lt $pipeline.PipelineElements.Count; $position++) {
                        $positions[$pipeline.PipelineElements[$position]] = $position
                    }
                    $pipelinePositions[$pipeline] = $positions
                }
                if ($positions.ContainsKey($node)) { $pipelineIndex = [int]$positions[$node] }
                if ($pipelineIndex -gt 0) { $pipelineSource = Format-PipelineSource $pipeline.PipelineElements[$pipelineIndex - 1] }
            }
            $command = @{ name = $name; args = @($arguments.ToArray()); redirects = @($redirects.ToArray()); scope = $scope; pipelineIndex = $pipelineIndex }
            if ($pipelineIndex -gt 0) { $command['pipelineSource'] = $pipelineSource }
            $commands.Add($command)
        }
        # 非命令表达式求值可调用方法与构造函数。按能力分级：
        # 属性/索引访问完全不在本扫描中；变量/属性/字符串目标上的纯字符串/格式化
        # 实例方法允许；每个静态类型成员调用和所有其他方法保持显式未知。不执行任何东西。
        $stringMethodWhitelist = @('replace', 'substring', 'trim', 'trimstart', 'trimend', 'toupper', 'tolower', 'tostring', 'padleft', 'padright', 'split', 'indexof', 'lastindexof', 'startswith', 'endswith', 'contains', 'normalize')
        $expressions = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.InvokeMemberExpressionAst] -or $n -is [System.Management.Automation.Language.TypeExpressionAst] }, $true)
        foreach ($expression in $expressions) {
            $parent = $expression.Parent
            $defined = $false
            while ($null -ne $parent) {
                if ($parent -is [System.Management.Automation.Language.FunctionDefinitionAst]) { $defined = $true; break }
                $parent = $parent.Parent
            }
            if ($defined) { continue }
            if ($expression -is [System.Management.Automation.Language.TypeExpressionAst]) {
                # 作为静态成员调用目标的类型表达式由下方 InvokeMember 分支处理
                #（因此携带成员细节）；裸类型表达式（类型转换）无法证明没有
                # 转换副作用。
                if ($expression.Parent -is [System.Management.Automation.Language.InvokeMemberExpressionAst]) { continue }
                Add-Unknown $unknown 'PowerShell member/type expression' $expression
                continue
            }
            $target = $expression.Expression
            $isStatic = $target -is [System.Management.Automation.Language.TypeExpressionAst]
            $memberName = $null
            if ($expression.Member -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $memberName = $expression.Member.Value }
            $allowedTarget = ($target -is [System.Management.Automation.Language.VariableExpressionAst]) -or
                ($target -is [System.Management.Automation.Language.MemberExpressionAst]) -or
                ($target -is [System.Management.Automation.Language.StringConstantExpressionAst]) -or
                ($target -is [System.Management.Automation.Language.InvokeMemberExpressionAst]) -or
                (($target -is [System.Management.Automation.Language.ExpandableStringExpressionAst]) -and ($target.NestedExpressions.Count -eq 0))
            # 白名单仅适用于变量/属性/字符串目标上的实例方法。
            # 静态类型调用（[IO.File]::Delete）或不确定的目标一律拒绝。
            if ((-not $isStatic) -and $allowedTarget -and $null -ne $memberName -and ($stringMethodWhitelist -contains $memberName.ToLower())) { continue }
            Add-Unknown $unknown 'PowerShell member/type expression' $expression
        }
        # 使状态失效的语句语义。这些构造可能改变变量、环境或工作目录，或对执行
        # 加以门控/重复，因此任何由字面命令列表推导出的固定目标集都不可信。即便没有
        # 产生命令节点也显式标记（例如裸 `$env:X = 'v'` 赋值）。
        $assignNodes = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] }, $true)
        foreach ($a in $assignNodes) {
            $isEnv = $false
            $left = $a.Left
            if ($left -is [System.Management.Automation.Language.ConvertExpressionAst]) { $left = $left.Child }
            if ($left -is [System.Management.Automation.Language.VariableExpressionAst] -and $left.VariablePath.UserPath -imatch '^env:') { $isEnv = $true }
            if ($isEnv) { Add-Unknown $unknown 'PowerShell environment variable assignment changes state' $a }
            else { Add-Unknown $unknown 'PowerShell variable assignment changes state' $a }
        }
        $loopNodes = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.LoopStatementAst] }, $true)
        foreach ($loop in $loopNodes) { Add-Unknown $unknown 'PowerShell loop statement repeats execution' $loop }
        $ifNodes = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.IfStatementAst] }, $true)
        foreach ($ifNode in $ifNodes) { Add-Unknown $unknown 'PowerShell conditional statement gates execution' $ifNode }
        $tryNodes = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.TryStatementAst] }, $true)
        foreach ($tryNode in $tryNodes) { Add-Unknown $unknown 'PowerShell try/catch statement gates execution' $tryNode }
        $switchNodes = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.SwitchStatementAst] }, $true)
        foreach ($switchNode in $switchNodes) { Add-Unknown $unknown 'PowerShell switch statement gates execution' $switchNode }
        $trapNodes = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.TrapStatementAst] }, $true)
        foreach ($trapNode in $trapNodes) { Add-Unknown $unknown 'PowerShell trap statement installs a handler' $trapNode }
        # 隐式启动代码：`#requires` 可在运行时（任何命令执行之前）自动导入模块/程序集/
        # 管理单元。非空的 requirements 可执行，且不能仅凭命令列表证明。裸的
        # `#requires -Version` 门控是良性的。
        $req = $ast.ScriptRequirements
        if ($null -ne $req) {
            if ($null -ne $req.RequiredModules -and $req.RequiredModules.Count -gt 0) { $unknown.Add('#requires -Modules auto-imports modules at runtime') }
            if ($null -ne $req.RequiredAssemblies -and $req.RequiredAssemblies.Count -gt 0) { $unknown.Add('#requires -Assembly loads assemblies at runtime') }
            if ($null -ne $req.RequiredPSSnapins -and $req.RequiredPSSnapins.Count -gt 0) { $unknown.Add('#requires -PSSnapin loads snapins at runtime') }
        }
        # `using` 语句在命令执行之前运行模块/程序集/命名空间解析。
        # 标记每一个 using 语句（包括 `using namespace`），使未命名的启动时解析
        # 永不静默地被信任；此处不执行任何东西。
        if ($null -ne $ast.UsingStatements -and $ast.UsingStatements.Count -gt 0) {
            $unknown.Add('PowerShell using statement runs module/assembly/namespace resolution at startup')
        }
        # 可执行/声明式构造，能运行代码或加载类型但不产生 CommandAst
        #（属性参数、类型/类定义、data 块、动态参数）。保守地标记。
        # TypeConstraintAst 在下方单独处理。
        $executableTypes = @(
            'System.Management.Automation.Language.TypeDefinitionAst',
            'System.Management.Automation.Language.FunctionMemberAst',
            'System.Management.Automation.Language.DataStatementAst',
            'System.Management.Automation.Language.DynamicParamBlockAst',
            'System.Management.Automation.Language.AttributeAst'
        )
        $execNodes = $ast.FindAll({ param($n) $executableTypes -contains $n.GetType().FullName }, $true)
        foreach ($execNode in $execNodes) {
            $typeName = $execNode.GetType().Name
            Add-Unknown $unknown "PowerShell $typeName construct can execute or load code" $execNode
        }
        # TypeConstraintAst 对内置基元类型是纯转换/声明（例如 [int]$x = 3）；那些允许。
        # 自定义/未知类型约束可能运行类型转换器/初始化器，保持未知。`::` 静态成员调用
        # 已由上方 InvokeMember/TypeExpression 分支拒绝，与此无关。
        $primitiveTypes = @(
            'int', 'int16', 'int32', 'int64', 'uint16', 'uint32', 'uint64', 'byte', 'sbyte', 'short', 'ushort', 'long', 'ulong',
            'single', 'float', 'double', 'decimal', 'bool', 'boolean', 'string', 'char', 'object', 'void', 'guid', 'datetime', 'timespan', 'intptr', 'uintptr',
            'system.int16', 'system.int32', 'system.int64', 'system.uint16', 'system.uint32', 'system.uint64', 'system.byte', 'system.sbyte',
            'system.single', 'system.double', 'system.decimal', 'system.boolean', 'system.string', 'system.char', 'system.object', 'system.void',
            'system.guid', 'system.datetime', 'system.timespan', 'system.intptr', 'system.uintptr'
        )
        $constraintNodes = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.TypeConstraintAst] }, $true)
        foreach ($constraintNode in $constraintNodes) {
            $typeFullName = ''
            if ($null -ne $constraintNode.TypeName) {
                $typeFullName = [string]$constraintNode.TypeName.FullName
                if ([string]::IsNullOrEmpty($typeFullName)) { $typeFullName = [string]$constraintNode.TypeName.Name }
            }
            if ($primitiveTypes -contains $typeFullName.ToLower()) { continue }
            Add-Unknown $unknown 'PowerShell TypeConstraintAst construct can execute or load code' $constraintNode
        }
        # 去重未知原因并保持顺序。
        $unknownUnique = [Collections.Generic.List[string]]::new()
        $seenUnknown = @{}
        foreach ($reason in $unknown) { if (-not $seenUnknown.ContainsKey($reason)) { $seenUnknown[$reason] = $true; $unknownUnique.Add($reason) } }
        $response = @{ reqId = $request.reqId; commands = @($commands.ToArray()); unknown = @($unknownUnique.ToArray()) }
        [Console]::WriteLine((ConvertTo-Json -InputObject $response -Depth 20 -Compress))
    } catch {
        [Console]::WriteLine((ConvertTo-Json -InputObject @{ reqId = $request.reqId; error = 'PowerShell parser rejected input' } -Compress))
    }
}
