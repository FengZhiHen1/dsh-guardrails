// target-shell — 路由 shell 分析单元的行为测试
// （src/adapter/analysis/shell.js + shell/*）。
//
// 真实可信的解析器（随附 shfmt 3.12.0、真实 pwsh helper）演练
// 官方 AST 路径；注入的伪造解析器池演练预算、失败与
// 生命周期路径。此处不执行任何内容：被分析的文本仅为数据。
// 所有文件系统目标都是按测试生成的合成临时目录。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createShellAnalyzer } from '../dist/src/adapter/analysis/shell.js';
import { resolveCommand } from '../dist/src/adapter/analysis/commands.js';
import { createShellParsers } from '../dist/src/adapter/parsers/index.mjs';

/** Create an analyzer plus an emitter recorder for one test. The analyzer's
 * parser pool is disposed when the test finishes so no helper process or stdio
 * handle outlives the test file (otherwise `node --test` never sees the child
 * test process exit). */
function harness(t, options = {}) {
  const calls = { command: [], operation: [], child: [], gap: [], candidate: [], steps: 0, order: [] };
  const env = {
    command: (executable, args, opts) => { calls.command.push({ executable, args, opts }); calls.order.push('command'); },
    operation: (action, target, opts) => { calls.operation.push({ action, target, opts }); calls.order.push('operation'); },
    child: (unit) => { calls.child.push(unit); calls.order.push('child'); },
    gap: (kind, origin) => calls.gap.push({ kind, origin }),
    candidate: (kind, reason, knownScope, origin) => calls.candidate.push({ kind, reason, knownScope, origin }),
    step: (count = 1) => { calls.steps += count; },
  };
  const analyzer = createShellAnalyzer(options);
  t.after(() => analyzer.dispose());
  return { analyzer, calls, env };
}

function shellUnit(text, overrides = {}) {
  return {
    unitId: 'u1',
    source: { kind: 'inline', text },
    language: 'bash',
    context: { domain: 'host' },
    origin: { tool: 'bash' },
    ...overrides,
  };
}

function gapKinds(calls) {
  return calls.gap.map((entry) => entry.kind);
}

function commandNamed(calls, name) {
  return calls.command.find((entry) => entry.executable === name);
}

/** Per-test temporary directory, resolved against 8.3 short-name quirks. */
async function tmpDir(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gr-target-shell-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Spell a path with `/` separators so a POSIX-shell source keeps it literal. */
function shellPath(file) {
  return file.split(path.sep).join('/');
}

test('bash 删除命令作为类型化命令事实产出', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('rm -rf /srv/x'), env);
  const fact = commandNamed(calls, 'rm');
  assert.ok(fact, `期望 rm 事实，实际得到 ${JSON.stringify(calls.command)}`);
  assert.deepEqual(fact.args, ['-rf', '/srv/x']);
  assert.equal(fact.opts.condition, 'certain');
  assert.deepEqual(fact.opts.patterns, [false, false]);
  assert.deepEqual(fact.opts.dataArgs, [false, false]);
  assert.deepEqual(fact.opts.literalOperands, [false, false]);
  assert.equal(fact.opts.context.dialect, 'bash');
  assert.equal(fact.opts.context.domain, 'host');
  assert.deepEqual(fact.opts.origin, { tool: 'bash', commandIndex: 0, commandName: 'rm' });
  assert.deepEqual(gapKinds(calls), []);
  assert.deepEqual(calls.child, []);
});

test('bash -c 内联脚本成为嵌套子单元并消耗包装器', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`bash -c 'rm -rf /srv/x'`), env);
  assert.deepEqual(gapKinds(calls), []);
  assert.deepEqual(calls.command, [], '包装器必须被消耗，不得有重复事实');
  assert.equal(calls.child.length, 1);
  const child = calls.child[0];
  assert.equal(child.unitId, 'u1/0');
  assert.equal(child.source.kind, 'inline');
  assert.equal(child.source.text, 'rm -rf /srv/x');
  assert.equal(child.language, 'bash');
  assert.deepEqual(child.origin, { tool: 'bash', commandIndex: 0, commandName: 'bash' });
});

test('sh -c 子命令使用 posix dialect', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`sh -c 'rm -f /srv/x'`), env);
  assert.equal(calls.child.length, 1);
  assert.equal(calls.child[0].language, 'posix');
});

test('包装器重定向由外层 shell 连同子单元一起产出', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`bash -c 'rm -f /srv/x' > /srv/log.txt`), env);
  assert.equal(calls.child.length, 1);
  assert.equal(calls.operation.length, 1);
  const op = calls.operation[0];
  assert.equal(op.action, 'truncate-content');
  assert.deepEqual(op.target, { kind: 'exact', paths: ['/srv/log.txt'] });
  assert.equal(op.opts.details.operator, '>');
  assert.deepEqual(op.opts.origin, { tool: 'bash', commandIndex: 0, commandName: 'bash' });
});

test('追加与读取重定向被类型化；heredoc 分隔符不是文件目标', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('printf x >> /srv/app.log\ncat < /srv/in.txt\ncat <<EOF\nhello\nEOF'), env);
  const actions = calls.operation.map((entry) => entry.action);
  assert.ok(actions.includes('write-content'), `期望 write-content，实际得到 ${JSON.stringify(actions)}`);
  assert.ok(actions.includes('read-content'), `期望 read-content，实际得到 ${JSON.stringify(actions)}`);
  assert.ok(!calls.operation.some((entry) => entry.target?.paths?.[0] === 'EOF' || entry.target?.paths?.[0] === 'hello'), 'heredoc 分隔符/正文不得成为文件目标');
});

test('动态重定向目标是未知目标对象', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('rm -f /srv/x > "$OUT"'), env);
  const op = calls.operation.find((entry) => entry.action !== 'read-content');
  assert.ok(op, `期望写操作，实际得到 ${JSON.stringify(calls.operation)}`);
  assert.equal(op.target.kind, 'unknown');
  assert.ok(op.target.reason.length > 0);
  assert.ok(!op.target.reason.includes('$OUT'), '原因不得回显原始源');
});

test('重定向在其所属调用之前建模', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('rm -f /srv/x > /srv/log'), env);
  assert.deepEqual(calls.order, ['operation', 'command']);
});

test('PowerShell 数据文本绝不被读作参数或删除目标', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`Write-Output '--- label ---'`, { language: 'powershell' }), env);
  const fact = commandNamed(calls, 'Write-Output');
  assert.ok(fact, `期望 Write-Output 事实，实际得到 ${JSON.stringify(calls.command)}`);
  assert.deepEqual(fact.args, ['--- label ---']);
  assert.equal(fact.opts.powershell, true);
  assert.deepEqual(fact.opts.dataArgs, [true]);
  assert.equal(fact.opts.literalOperands, undefined, 'literalOperands 仅限 POSIX');
  assert.equal(fact.opts.condition, 'certain');
  assert.deepEqual(gapKinds(calls), []);
});

test('带重定向的 PowerShell 删除产生命令与 truncate-content 操作', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('Remove-Item C:/x -Recurse > C:/log.txt', { language: 'powershell' }), env);
  const fact = commandNamed(calls, 'Remove-Item');
  assert.ok(fact);
  assert.deepEqual(fact.args, ['C:/x', '-Recurse']);
  const op = calls.operation.find((entry) => entry.action === 'truncate-content');
  assert.ok(op, `期望 truncate-content，实际得到 ${JSON.stringify(calls.operation)}`);
  assert.deepEqual(op.target, { kind: 'exact', paths: ['C:/log.txt'] });
});

test('PowerShell 通配符操作数携带 glob 元数据', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`Get-ChildItem C:/ -Include '*.txt'`, { language: 'powershell' }), env);
  const fact = commandNamed(calls, 'Get-ChildItem');
  assert.ok(fact);
  assert.deepEqual(fact.args, ['C:/', '-Include', '*.txt']);
  assert.deepEqual(fact.opts.patterns, [false, false, true]);
});

test('未加引号的 POSIX glob 是模式词；加引号的 glob 保持字面量', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('rm -rf *.txt\nrm -rf "*.txt"'), env);
  const facts = calls.command.filter((entry) => entry.executable === 'rm');
  assert.equal(facts.length, 2);
  assert.deepEqual(facts[0].args, ['-rf', '*.txt']);
  assert.deepEqual(facts[0].opts.patterns, [false, true]);
  assert.deepEqual(facts[1].args, ['-rf', '*.txt']);
  assert.deepEqual(facts[1].opts.patterns, [false, false], 'POSIX shell 中加引号的 glob 是字面数据');
});

test('加引号的连字符值被标记为字面量操作数', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`grep -- '-label' /srv/x`), env);
  const fact = commandNamed(calls, 'grep');
  assert.ok(fact);
  assert.deepEqual(fact.args, ['--', '-label', '/srv/x']);
  assert.deepEqual(fact.opts.literalOperands, [false, true, false]);
});

test('对 echo、git -m 与 grep -e 标记数据位置', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`git commit -m 'rm -rf /'\ngrep -e 'rm -rf' /srv/x\necho rm -rf /srv/x`), env);
  const git = commandNamed(calls, 'git');
  assert.deepEqual(git.opts.dataArgs, [false, false, true]);
  const grep = commandNamed(calls, 'grep');
  assert.deepEqual(grep.opts.dataArgs, [false, true, false]);
  const echo = commandNamed(calls, 'echo');
  assert.deepEqual(echo.opts.dataArgs, [true, true, true]);
});

test('循环体命令的条件为「possible」，控制流为缺口', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('for f in a b; do rm -rf "$f"; done'), env);
  const fact = commandNamed(calls, 'rm');
  assert.ok(fact);
  assert.equal(fact.opts.condition, 'possible');
  assert.ok(gapKinds(calls).includes('control-flow'));
});

test('PowerShell 门控顶层作用域条件为「unknown」，带控制流缺口', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('if ($true) { Remove-Item C:/x }', { language: 'powershell' }), env);
  const fact = commandNamed(calls, 'Remove-Item');
  assert.ok(fact);
  assert.equal(fact.opts.condition, 'unknown');
  assert.ok(gapKinds(calls).includes('control-flow'));
});

test('PowerShell 被调用 scriptblock 作用域条件为「possible」', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('& { Remove-Item C:/x }', { language: 'powershell' }), env);
  const fact = commandNamed(calls, 'Remove-Item');
  assert.ok(fact);
  assert.equal(fact.opts.condition, 'possible');
});

// --- PowerShell 管道来源（DSR-031 决策 9） -------------------------

test('PowerShell 管道位置与相邻上游文本搭载在每个命令事实上', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('Get-ChildItem . | Remove-Item -Force', { language: 'powershell' }), env);
  const source = commandNamed(calls, 'Get-ChildItem');
  const remove = commandNamed(calls, 'Remove-Item');
  assert.ok(source && remove, `期望两个事实，实际得到 ${JSON.stringify(calls.command)}`);
  assert.deepEqual(source.opts.pipeline, { index: 0, source: null });
  assert.equal(remove.opts.pipeline.index, 1);
  assert.match(remove.opts.pipeline.source, /Get-ChildItem/);
  assert.deepEqual(gapKinds(calls), []);
});

test('PowerShell 管道来源是相邻上游元素，而非整个管道', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('Get-ChildItem | Where-Object { $_.Length -gt 0 } | Remove-Item', { language: 'powershell' }), env);
  const remove = commandNamed(calls, 'Remove-Item');
  assert.ok(remove);
  assert.equal(remove.opts.pipeline.index, 2);
  // scriptblock 参数不是字面量，因此省略而非臆测；
  // 来源仍指明相邻元素（Where-Object），绝不是 Get-ChildItem。
  assert.equal(remove.opts.pipeline.source, 'Where-Object');
  assert.ok(!remove.opts.pipeline.source.includes('Get-ChildItem'), '不得描述整个管道');
});

test('PowerShell 单命令保持管道索引 0 且无上游来源', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('Remove-Item x', { language: 'powershell' }), env);
  const fact = commandNamed(calls, 'Remove-Item');
  assert.ok(fact);
  assert.deepEqual(fact.opts.pipeline, { index: 0, source: null });
});

test('非 PowerShell 命令事实不携带管道字段', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('rm -rf /srv/x | cat'), env);
  const fact = commandNamed(calls, 'rm');
  assert.ok(fact);
  assert.equal(fact.opts.pipeline, undefined, '管道来源仅限 PowerShell');
});

test('管道元数据不改变门控作用域条件', async (t) => {
  // 在门控正文中用管道镜像上面的 `if` 断言。
  const gated = harness(t);
  await gated.analyzer.analyze(shellUnit('if ($true) { Get-ChildItem . | Remove-Item C:/x }', { language: 'powershell' }), gated.env);
  const conditional = commandNamed(gated.calls, 'Remove-Item');
  assert.equal(conditional.opts.condition, 'unknown');
  assert.equal(conditional.opts.pipeline.index, 1);
  assert.equal(conditional.opts.pipeline.source, 'Get-ChildItem .');
  assert.ok(gapKinds(gated.calls).includes('control-flow'));

  // 在块中用管道镜像上面的被调用 scriptblock 断言。
  const invoked = harness(t);
  await invoked.analyzer.analyze(shellUnit('& { Get-ChildItem . | Remove-Item C:/x }', { language: 'powershell' }), invoked.env);
  const block = commandNamed(invoked.calls, 'Remove-Item');
  assert.equal(block.opts.condition, 'possible');
  assert.equal(block.opts.pipeline.index, 1);
  assert.equal(block.opts.pipeline.source, 'Get-ChildItem .');

  // 字符串子表达式内的管道也保持「possible」。
  const sub = harness(t);
  await sub.analyzer.analyze(shellUnit('Write-Output "$(Get-ChildItem . | Remove-Item C:/x)"', { language: 'powershell' }), sub.env);
  const nested = commandNamed(sub.calls, 'Remove-Item');
  assert.equal(nested.opts.condition, 'possible');
  assert.equal(nested.opts.pipeline.index, 1);
  assert.equal(nested.opts.pipeline.source, 'Get-ChildItem .');
});

test('字面量中间片段证明相邻性，而非首元素', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('Get-ChildItem . | Select-Object Name | Remove-Item', { language: 'powershell' }), env);
  const remove = commandNamed(calls, 'Remove-Item');
  assert.equal(remove.opts.pipeline.index, 2);
  assert.equal(remove.opts.pipeline.source, 'Select-Object Name');
});

test('字面量 cd 进入已验证目录会为后续命令细化 context.cwd', async (t) => {
  const { analyzer, calls, env } = harness(t);
  const dir = await tmpDir(t);
  const sub = path.join(dir, 'sub');
  await fs.mkdir(sub);
  await analyzer.analyze(shellUnit('cd sub\nrm -rf x', { context: { domain: 'host', cwd: dir } }), env);
  const fact = commandNamed(calls, 'rm');
  assert.ok(fact);
  assert.equal(fact.opts.context.cwd, sub);
  assert.deepEqual(gapKinds(calls), []);
});

test('WSL 路由单元保持 POSIX cwd 语义并保留发行版/用户', async (t) => {
  const { analyzer, calls, env } = harness(t);
  const unit = shellUnit('rm -rf /srv/x', {
    context: { domain: 'wsl', cwd: '/srv/app', platform: 'linux', distribution: 'Ubuntu', user: 'dev' },
  });
  await analyzer.analyze(unit, env);
  const fact = commandNamed(calls, 'rm');
  assert.ok(fact);
  assert.equal(fact.opts.context.cwd, '/srv/app', 'POSIX 绝对 cwd 在 Windows 主机上仍可证明');
  assert.equal(fact.opts.context.platform, 'linux');
  assert.equal(fact.opts.context.distribution, 'Ubuntu');
  assert.equal(fact.opts.context.user, 'dev');
  assert.deepEqual(gapKinds(calls), []);
});

test('不可证明的 cd 会从后续事实中移除可证明的 cwd', async (t) => {
  const { analyzer, calls, env } = harness(t);
  const dir = await tmpDir(t);
  await analyzer.analyze(shellUnit('cd missing_dir\nrm -rf x', { context: { domain: 'host', cwd: dir } }), env);
  const fact = commandNamed(calls, 'rm');
  assert.ok(fact);
  assert.equal(fact.opts.context.cwd, undefined, '不可证明的 cd 之后不得保留 cwd');
  assert.ok(gapKinds(calls).includes('state-mutation'));
});

test('子 shell 的 cd 不传播到父级，也不是缺口', async (t) => {
  const { analyzer, calls, env } = harness(t);
  const dir = await tmpDir(t);
  await analyzer.analyze(shellUnit('(cd sub)\nrm -rf x', { context: { domain: 'host', cwd: dir } }), env);
  const fact = commandNamed(calls, 'rm');
  assert.ok(fact);
  assert.equal(fact.opts.context.cwd, dir, '父级 cwd 仍可证明');
  assert.deepEqual(gapKinds(calls), []);
});

test('子 shell 内的命令没有可证明的 cwd', async (t) => {
  const { analyzer, calls, env } = harness(t);
  const dir = await tmpDir(t);
  await analyzer.analyze(shellUnit('(cd sub; rm -rf x)', { context: { domain: 'host', cwd: dir } }), env);
  const fact = commandNamed(calls, 'rm');
  assert.ok(fact);
  assert.equal(fact.opts.context.cwd, undefined, '子 shell cwd 未被跟踪');
  assert.deepEqual(gapKinds(calls), []);
});

test('状态变更命令是可见事实，带状态变更缺口', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`source ./env.sh\nrm -f /srv/x`), env);
  assert.ok(commandNamed(calls, 'source'), '源必须保持可见');
  assert.ok(commandNamed(calls, 'rm'));
  assert.ok(gapKinds(calls).includes('state-mutation'));
});

test('pwsh -NoProfile -Command 成为 powershell 子命令且无缺口', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`pwsh -NoProfile -Command 'Remove-Item /srv/x'`), env);
  assert.deepEqual(calls.command, [], '包装器已消耗');
  assert.equal(calls.child.length, 1);
  assert.equal(calls.child[0].language, 'powershell');
  assert.equal(calls.child[0].source.text, 'Remove-Item /srv/x');
  assert.deepEqual(gapKinds(calls), []);
});

test('无 -NoProfile 的嵌套 pwsh 仍提取子命令并标记 profile', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`pwsh -Command 'Remove-Item /srv/x'`), env);
  assert.equal(calls.child.length, 1);
  assert.ok(gapKinds(calls).includes('pwsh-profile'));
});

test('pwsh -File 保持为共享目录的直接命令事实', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('pwsh -NoProfile -File C:/x/clean.ps1'), env);
  const fact = commandNamed(calls, 'pwsh');
  assert.ok(fact);
  assert.deepEqual(fact.args, ['-NoProfile', '-File', 'C:/x/clean.ps1']);
  assert.deepEqual(calls.child, [], '脚本文件由 main 路由，而非 shell');
  assert.deepEqual(gapKinds(calls), []);
});

test('编码命令作为缺口暴露', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('pwsh -NoProfile -EncodedCommand QQBBAA=='), env);
  assert.ok(commandNamed(calls, 'pwsh'));
  assert.ok(gapKinds(calls).includes('encoded-command'));
  assert.deepEqual(calls.child, []);
});

test('动态内联脚本保留包装器事实并报告 dynamic-script 缺口', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`bash -c "$CMD"`), env);
  const fact = commandNamed(calls, 'bash');
  assert.ok(fact);
  assert.deepEqual(fact.args, ['-c', null]);
  assert.ok(gapKinds(calls).includes('dynamic-script'));
  assert.deepEqual(calls.child, []);
});

test('不支持的内联解释器保持直接事实并带缺口', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`zsh -c 'rm -rf /srv/x'`), env);
  assert.ok(commandNamed(calls, 'zsh'));
  assert.ok(gapKinds(calls).includes('unsupported-interpreter'));
  assert.deepEqual(calls.child, []);
});

test('cmd /c 保持直接事实且无法解析', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('cmd /c del C:\\x'), env);
  assert.ok(commandNamed(calls, 'cmd'));
  assert.ok(gapKinds(calls).includes('cmd-inline'));
});

test('带路径限定的解释器名绝不被消耗', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`/tmp/bash -c 'rm -rf /srv/x'`), env);
  const fact = commandNamed(calls, '/tmp/bash');
  assert.ok(fact);
  assert.ok(gapKinds(calls).includes('untrusted-interpreter-path'));
  assert.deepEqual(calls.child, []);
});

test('POSIX 近似解释器名保持不透明', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`BASH -c 'echo safe'`), env);
  assert.ok(commandNamed(calls, 'BASH'));
  assert.ok(gapKinds(calls).includes('opaque-interpreter'));
  assert.ok(!calls.command.some((entry) => entry.executable === 'echo'), '不得展开');
});

test('WSL 调用是共享目录的直接命令事实', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('wsl --exec rm -rf /data'), env);
  const fact = commandNamed(calls, 'wsl');
  assert.ok(fact);
  assert.deepEqual(fact.args, ['--exec', 'rm', '-rf', '/data']);
  assert.deepEqual(gapKinds(calls), []);
  assert.deepEqual(calls.child, []);
});

test('动态命令名成为动态执行候选', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('& $cmd', { language: 'powershell' }), env);
  assert.equal(calls.candidate.length, 1);
  const signal = calls.candidate[0];
  assert.equal(signal.kind, 'dynamic-execution');
  assert.ok(signal.reason.length > 0);
  assert.ok(!signal.reason.includes('$cmd'), '原因不得回显原始源');
  assert.deepEqual(signal.origin, { tool: 'bash', commandIndex: 0, commandName: null });
  assert.deepEqual(calls.command, [], '动态名命令没有可执行事实');
});

test('bash 动态变量命令名是动态执行候选', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('$cmd -rf /srv/x'), env);
  assert.equal(calls.candidate.length, 1);
  assert.equal(calls.candidate[0].kind, 'dynamic-execution');
});

test('解析器语法失败是 parse-error 缺口，而非抛出', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('if'), env);
  assert.deepEqual(gapKinds(calls), ['parse-error']);
  assert.deepEqual(calls.command, []);
});

test('PowerShell 语法失败是 parse-error 缺口', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('if ($true', { language: 'powershell' }), env);
  assert.deepEqual(gapKinds(calls), ['parse-error']);
});

test('PowerShell 启动面（#requires、using）是缺口', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('#requires -Modules EvilModule\nWrite-Output safe', { language: 'powershell' }), env);
  assert.ok(gapKinds(calls).includes('startup-code'));
  assert.ok(commandNamed(calls, 'Write-Output'));
});

test('不支持的语言路由为缺口而不解析', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('rm(x)', { language: 'python' }), env);
  assert.deepEqual(gapKinds(calls), ['unsupported-language']);
  assert.deepEqual(calls.command, []);
});

test('畸形单元或 env 以 TypeError 快速失败', async (t) => {
  const { analyzer, env } = harness(t);
  await assert.rejects(
    analyzer.analyze({ unitId: 'u1', source: { kind: 'file', path: 'x' }, language: 'bash' }, env),
    TypeError,
  );
  await assert.rejects(
    analyzer.analyze({ unitId: '', source: { kind: 'inline', text: '' }, language: 'bash' }, env),
    TypeError,
  );
  await assert.rejects(analyzer.analyze(shellUnit('rm x'), null), TypeError);
});

test('中止信号取消解析', async (t) => {
  const controller = new AbortController();
  controller.abort();
  const { analyzer, env } = harness(t);
  await assert.rejects(
    analyzer.analyze(shellUnit('rm x', { source: { kind: 'inline', text: 'rm x' } }), { ...env, signal: controller.signal }),
    (error) => error?.code === 'CANCELLED',
  );
});

test('命令预算限制产出事实并报告缺口', async (t) => {
  const commands = Array.from({ length: 20 }, (_, i) => ({ name: `c${i}`, args: [], redirects: [], scope: 'script' }));
  // 注入的池服务 PowerShell dialect；mock 测试经其路由。
  const { analyzer, calls, env } = harness(t, { parsers: { parse: async () => ({ commands, unknown: [] }) }, limits: { maxCommands: 5 } });
  await analyzer.analyze(shellUnit('ignored', { language: 'powershell' }), env);
  assert.equal(calls.command.length, 5);
  assert.deepEqual(gapKinds(calls), ['budget-commands']);
  assert.ok(calls.steps >= 6);
});

test('子预算保留包装器事实并报告缺口', async (t) => {
  const commands = Array.from({ length: 6 }, () => ({ name: 'bash', args: ['-c', 'rm -f /srv/x'], redirects: [], scope: 'script' }));
  const { analyzer, calls, env } = harness(t, { parsers: { parse: async () => ({ commands, unknown: [] }) }, limits: { maxChildren: 2 } });
  await analyzer.analyze(shellUnit('ignored', { language: 'powershell' }), env);
  assert.equal(calls.child.length, 2);
  assert.equal(calls.command.length, 4, '不可路由的包装器保持可见');
  assert.deepEqual(gapKinds(calls), ['budget-children']);
});

test('注入的解析器池不被 analyzer.dispose 释放', async (t) => {
  let disposed = 0;
  const fake = { parse: async () => ({ commands: [], unknown: [] }), dispose: () => { disposed += 1; } };
  const { analyzer, env } = harness(t, { parsers: fake });
  await analyzer.analyze(shellUnit('true', { language: 'powershell' }), env);
  await analyzer.dispose();
  assert.equal(disposed, 0, '注入的池由 main 拥有');
});

test('自有解析器池干净释放', async (t) => {
  const { analyzer } = harness(t);
  await analyzer.dispose();
});

test('步数核算覆盖解析、事实、操作与子命令', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`bash -c 'rm -f /srv/x' > /srv/log`), env);
  // 1 次解析 + 1 个子命令 + 1 个操作
  assert.equal(calls.steps, 3);
});

test('DSR-024 复现的误报不产生缺口与候选', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`git clone $REPO`), env);
  const clone = commandNamed(calls, 'git');
  assert.ok(clone);
  assert.deepEqual(clone.args, ['clone', null]);
  assert.deepEqual(gapKinds(calls), [], '动态操作数是事实，而非缺口');
  assert.deepEqual(calls.candidate, []);
  const { analyzer: a2, calls: c2, env: e2 } = harness(t);
  await a2.analyze(shellUnit(`Get-ChildItem C:/ -Include`, { language: 'powershell' }), e2);
  assert.deepEqual(gapKinds(c2), [], '带裸选项的已知命令不得使单元失败');
});

test('被分析的文本绝不执行', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`echo SOURCE_MUST_NOT_RUN; rm -f /srv/x`), env);
  assert.ok(commandNamed(calls, 'echo'));
  assert.ok(commandNamed(calls, 'rm'));
});

/** Feed one emitted command fact through the shared catalog and collect operations. */
function resolveFact(fact, context = { domain: 'host', platform: process.platform, cwd: os.tmpdir() }) {
  const operations = [];
  const gaps = [];
  const candidates = [];
  // 事实自身的上下文（dialect 来源）绝不可遮蔽 fixture 的 cwd。
  resolveCommand(fact.executable, fact.args, {
    ...fact.opts, context, origin: { tool: 'fixture' },
  }, {
    operation: (action, target, opts) => operations.push({ action, target, ...opts }),
    gap: (kind) => gaps.push(kind),
    candidate: (kind) => candidates.push(kind),
    command: () => {},
    step: () => {},
  });
  return { operations, gaps, candidates };
}

test('未加引号的前导波浪号词保持字面文本并经目录展开', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('rm -rf ~/proj', { context: { domain: 'host', platform: process.platform } }), env);
  const fact = commandNamed(calls, 'rm');
  assert.ok(fact, `期望 rm 事实，实际得到 ${JSON.stringify(calls.command)}`);
  assert.deepEqual(fact.args, ['-rf', '~/proj'], '波浪号词以字面文本到达');
  assert.deepEqual(gapKinds(calls), []);
  const result = resolveFact(fact);
  assert.equal(result.operations[0].action, 'delete');
  assert.equal(result.operations[0].target.kind, 'subtree');
  assert.equal(result.operations[0].target.root, path.join(os.homedir(), 'proj'));
});

test('波浪号凭据读取展开为受保护的主目录路径', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('cat ~/.aws/credentials', { context: { domain: 'host', platform: process.platform } }), env);
  const fact = commandNamed(calls, 'cat');
  assert.ok(fact);
  assert.deepEqual(fact.args, ['~/.aws/credentials']);
  const result = resolveFact(fact);
  assert.equal(result.operations[0].action, 'read-content');
  assert.deepEqual(result.operations[0].target, { kind: 'exact', paths: [path.join(os.homedir(), '.aws', 'credentials')] });
});

test('加引号的波浪号词被标记为字面量操作数，绝非展开', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit(`cat '~/.aws/credentials'`), env);
  const fact = commandNamed(calls, 'cat');
  assert.ok(fact);
  assert.deepEqual(fact.opts.literalOperands, [true]);
  const result = resolveFact(fact);
  assert.deepEqual(result.operations[0].target, { kind: 'exact', paths: ['~/.aws/credentials'] });
});

test('花括号展开与变量词保持其动态事实', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('echo {a,b}'), env);
  const braces = commandNamed(calls, 'echo');
  assert.deepEqual(braces.args, [null], '花括号展开保持为不可证明的动态词');
  const second = harness(t);
  await second.analyzer.analyze(shellUnit('rm -rf $X', { context: { domain: 'host', platform: process.platform } }), second.env);
  const fact = commandNamed(second.calls, 'rm');
  assert.deepEqual(fact.args, ['-rf', null], '变量操作数保持动态');
  const result = resolveFact(fact);
  assert.equal(result.operations[0].action, 'delete');
  assert.equal(result.operations[0].target.kind, 'unknown');
});

test('透明 `command` 执行且无状态变更缺口', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('command rm -rf /srv/x'), env);
  const fact = commandNamed(calls, 'command');
  assert.ok(fact, `期望命令事实，实际得到 ${JSON.stringify(calls.command)}`);
  assert.deepEqual(fact.args, ['rm', '-rf', '/srv/x']);
  assert.deepEqual(gapKinds(calls), []);
  const result = resolveFact(fact, { domain: 'host', platform: 'linux', cwd: '/srv' });
  assert.equal(result.operations[0].action, 'delete');
  assert.deepEqual(result.operations[0].target, { kind: 'subtree', root: '/srv/x' });
  assert.deepEqual(result.candidates, []);
});

// --- heredoc 正文随接收者的命令事实一起传递 ----------------------

test('加引号的 heredoc 正文以原始脚本文本到达接收者事实', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit("bash <<'EOF'\nrm -rf /srv/x\necho hi\nEOF"), env);
  const fact = commandNamed(calls, 'bash');
  assert.ok(fact, `期望 bash 事实，实际得到 ${JSON.stringify(calls.command)}`);
  assert.deepEqual(fact.args, []);
  assert.deepEqual(fact.opts.heredocs, [{ operator: '<<', body: 'rm -rf /srv/x\necho hi\n' }]);
  assert.deepEqual(gapKinds(calls), ['interactive-shell'], '不支持 heredoc 的 stdin 脚本模式在分析器中保持为缺口');
});

test('未加引号的 heredoc 正文为目录保留其原始展开', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('bash <<EOF\nrm -rf /srv/x $VAR\nEOF'), env);
  const fact = commandNamed(calls, 'bash');
  assert.ok(fact);
  assert.deepEqual(fact.opts.heredocs, [{ operator: '<<', body: 'rm -rf /srv/x $VAR\n' }]);
});

test('heredoc 只附属于接收命令，绝不成为文件目标', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit("cat <<'EOF'\nrm -rf /srv/x\nEOF\nssh host bash <<'EOF'\nrm -rf /x\nEOF"), env);
  const cat = commandNamed(calls, 'cat');
  assert.ok(cat);
  assert.deepEqual(cat.opts.heredocs, [{ operator: '<<', body: 'rm -rf /srv/x\n' }]);
  const ssh = commandNamed(calls, 'ssh');
  assert.ok(ssh);
  assert.deepEqual(ssh.opts.heredocs, [{ operator: '<<', body: 'rm -rf /x\n' }]);
  assert.ok(!calls.operation.some((entry) => entry.target?.paths?.[0] === 'EOF' || entry.target?.paths?.[0] === 'x'));
});

test('非 heredoc 操作符的 here-string 与 heredoc 重定向保持不动', async (t) => {
  const { analyzer, calls, env } = harness(t);
  await analyzer.analyze(shellUnit('cat <<<"$(rm -rf /srv/x)"\ncat < /srv/in.txt'), env);
  const herestring = commandNamed(calls, 'cat');
  assert.ok(herestring);
  assert.equal(herestring.opts.heredocs, undefined, 'here-string 不是 stdin 脚本正文');
});
