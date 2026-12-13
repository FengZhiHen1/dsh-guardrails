import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createShellParsers } from '../dist/src/adapter/parsers/index.mjs';

test('所有随附平台与官方发布 SHA256 校验和一致', async () => {
  const root = new URL('../vendor/shfmt/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('manifest.json', root), 'utf8'));
  const checksums = await readFile(new URL('sha256sums.txt', root), 'utf8');
  assert.equal(manifest.version, 'v3.12.0');
  assert.deepEqual(Object.keys(manifest.binaries).sort(), ['linux-arm64', 'linux-x64', 'win32-x64']);
  for (const entry of Object.values(manifest.binaries)) {
    assert.ok(checksums.includes(`${entry.sha256}  ${entry.file}`));
    const bytes = await readFile(new URL(entry.file, root));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256);
  }
});

for (const dialect of ['powershell', 'bash']) {
  test(`官方 ${dialect} 解析器的字面量、动态、定义与替换`, async t => {
    const parser = createShellParsers();
    t.after(() => parser.dispose());
    const source = dialect === 'bash'
      ? `f() { rm hidden; }; echo 'a b' "$variable" $(touch nested) >output`
      : `function f { Remove-Item hidden }; Write-Output 'a b' "$variable" $(New-Item nested) >output`;
    const result = await parser.parse(dialect, source);
    const outer = result.commands.find(c => c.name === (dialect === 'bash' ? 'echo' : 'Write-Output'));
    assert.deepEqual(outer.args, ['a b', null, null]);
    assert.equal(outer.redirects[0].target, 'output');
    assert.equal(outer.redirects[0].operator, '>');
    assert.ok(result.commands.some(c => c.name === (dialect === 'bash' ? 'touch' : 'New-Item')));
    assert.ok(!result.commands.some(c => ['rm', 'Remove-Item'].includes(c.name)));
    assert.deepEqual((await parser.parse(dialect, '')).commands, []);
    await assert.rejects(parser.parse(dialect, dialect === 'bash' ? 'if' : 'function {'), { code: 'SYNTAX' });
    assert.ok((await parser.parse(dialect, dialect === 'bash' ? 'echo recovered' : 'Write-Output recovered')).commands.length);
  });
}

test('PowerShell 命令 IR 携带管道位置与相邻的字面量上游文本', async t => {
  const parser = createShellParsers();
  t.after(() => parser.dispose());
  const result = await parser.parse('powershell', 'Get-ChildItem . | Where-Object { $_.Length -gt 0 } | Remove-Item');
  const [source, filter, remove] = result.commands;
  assert.equal(source.pipelineIndex, 0);
  assert.equal(source.pipelineSource, undefined, '首个管道元素不携带源键');
  assert.equal(filter.pipelineIndex, 1);
  assert.equal(filter.pipelineSource, 'Get-ChildItem .');
  assert.equal(remove.pipelineIndex, 2);
  assert.equal(remove.pipelineSource, 'Where-Object');

  const single = await parser.parse('powershell', 'Remove-Item x');
  assert.deepEqual(single.commands.map((command) => [command.pipelineIndex, command.pipelineSource]), [[0, undefined]]);

  // 非字面量单词会从上游文本中省略，绝不臆造。
  const dynamic = await parser.parse('powershell', 'Get-ChildItem -Path $p | Remove-Item');
  assert.equal(dynamic.commands[1].pipelineIndex, 1);
  assert.equal(dynamic.commands[1].pipelineSource, 'Get-ChildItem -Path');

  // 表达式元素没有可证明的命令文本。
  const expression = await parser.parse('powershell', '(Get-ChildItem .).Count | Remove-Item');
  const exprRemove = expression.commands.find((command) => command.name === 'Remove-Item');
  assert.equal(exprRemove.pipelineIndex, 1);
  assert.equal(exprRemove.pipelineSource, null);
});

test('PowerShell 持久化 helper 处理并发调用而不执行 stdin', async t => {
  const parser = createShellParsers();
  t.after(() => parser.dispose());
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => parser.parse('pwsh', `Write-Output '${i}'; throw 'SOURCE MUST NOT RUN'`)));
  results.forEach((r, i) => assert.equal(r.commands[0].args[0], String(i)));
});

test('Bash 扫描 heredoc、进程替换、管道、赋值替换', async t => {
  const parser = createShellParsers();
  t.after(() => parser.dispose());
  const result = await parser.parse('bash', 'x=$(touch a); cat <(touch b) | tee c\ncat <<EOF\n$(touch d)\nEOF');
  for (const arg of ['a', 'b', 'd']) assert.ok(result.commands.some(c => c.name === 'touch' && c.args[0] === arg));
});

test('有界输入、队列、取消、超时、释放以及缺失 helper 均显式失败', async () => {
  const parser = createShellParsers({ maxInputBytes: 10 });
  await assert.rejects(parser.parse('bash', 'x'.repeat(11)), { code: 'INPUT_LIMIT' });
  await assert.rejects(parser.parse('other', ''), { code: 'DIALECT' });
  await assert.rejects(parser.parse('bash', '', { signal: AbortSignal.abort() }), { code: 'CANCELLED' });
  parser.dispose();
  parser.dispose();
  await assert.rejects(parser.parse('bash', ''), { code: 'DISPOSED' });
  const missing = createShellParsers({ pwshPath: 'guardrails-nonexistent-pwsh' });
  await assert.rejects(missing.parse('powershell', ''), { code: 'UNAVAILABLE' });
  missing.dispose();
  const slow = createShellParsers({ timeoutMs: 1 });
  await assert.rejects(slow.parse('powershell', 'echo x'), { code: 'TIMEOUT' });
  slow.dispose();
  const bounded = createShellParsers({ maxConcurrent: 1, maxQueue: 1 });
  const first = bounded.parse('powershell', 'echo 1');
  const second = bounded.parse('powershell', 'echo 2');
  await assert.rejects(bounded.parse('powershell', 'echo 3'), { code: 'BUSY' });
  bounded.dispose();
  await assert.rejects(first, { code: 'DISPOSED' });
  await assert.rejects(second, { code: 'DISPOSED' });
});

test('执行范围排除定义，并报告未知本地函数与成员求值', async t => {
  const parser = createShellParsers();
  t.after(() => parser.dispose());
  for (const [dialect, source] of [['powershell', 'function f { Remove-Item x }; f'], ['bash', 'f() { rm x; }; f']]) {
    const result = await parser.parse(dialect, source);
    assert.equal(result.commands.length, 1);
    assert.equal(result.commands[0].name, 'f');
    assert.ok(result.unknown.some(reason => /function/.test(reason)));
  }
  assert.ok((await parser.parse('powershell', '[IO.File]::Delete("x")')).unknown.length);
  const redirect = await parser.parse('powershell', "'text' > output");
  assert.equal(redirect.commands[0].redirects[0].target, 'output');
  const quoted = await parser.parse('bash', "echo '$(rm literal)' \"*.txt\" *.txt $'escape\\n'");
  assert.deepEqual(quoted.commands[0].args, ['$(rm literal)', '*.txt', null, null]);
  assert.equal(quoted.commands.length, 1);
});

test('PowerShell 存储的 scriptblock 保持惰性，而被调用的块与字面量数组保留事实', async t => {
  const parser = createShellParsers();
  t.after(() => parser.dispose());
  const inert = await parser.parse('powershell', "$saved = { Remove-Item C:/Windows -Recurse }; Write-Output $saved");
  assert.ok(!inert.commands.some(command => command.name === 'Remove-Item'));
  const invoked = await parser.parse('powershell', '& { Get-Content -LiteralPath a,b }; 1 | ForEach-Object { Get-Content c }');
  assert.deepEqual(invoked.commands.find(command => command.name === 'Get-Content').args, ['-LiteralPath', 'a', 'b']);
  assert.equal(invoked.commands.filter(command => command.name === 'Get-Content').length, 2);
  const switches = await parser.parse('powershell', 'Remove-Item /etc -Recurse:$false -WhatIf:$true');
  assert.deepEqual(switches.commands[0].args, ['/etc', '-Recurse:$false', '-WhatIf:$true']);
});

test('协议请求 ID 拒绝不匹配，陈旧子输出不能授权新请求', async t => {
  const children = [];
  const requests = [];
  // 真实 helper 就绪后才发请求，因此假 helper 需先输出就绪行；flush 让就绪与发请求完成。
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const parser = createShellParsers({ spawnProcess: () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({ write(chunk, _encoding, callback) {
      requests.push(JSON.parse(chunk.toString())); callback();
    } });
    child.kill = () => { queueMicrotask(() => child.emit('close', 0)); return true; };
    children.push(child);
    setImmediate(() => child.stdout.write('{"ready":true}\n'));
    return child;
  } });
  t.after(() => parser.dispose());
  const first = parser.parse('pwsh', 'echo one');
  await flush();
  assert.equal(requests.length, 1, '就绪后应发出首个请求');
  children[0].stdout.write(JSON.stringify({ reqId: requests[0].reqId + 1, commands: [], unknown: [] }) + '\n');
  await assert.rejects(first, { code: 'PROTOCOL' });
  const second = parser.parse('pwsh', 'echo two');
  await flush();
  const latest = requests.at(-1);
  // 旧（已终止的）子进程输出不得授权新请求。
  children[0].stdout.write(JSON.stringify({ reqId: latest.reqId, commands: [{ name: 'wrong', args: [] }], unknown: [] }) + '\n');
  children.at(-1).stdout.write(JSON.stringify({ reqId: latest.reqId, commands: [{ name: 'echo', args: ['two'] }], unknown: [] }) + '\n');
  assert.equal((await second).commands[0].args[0], 'two');
});

test('有界输出与进行中中止会关闭 helper', async () => {
  const small = createShellParsers({ maxOutputBytes: 10 });
  await assert.rejects(small.parse('powershell', 'echo hello'), { code: 'OUTPUT_LIMIT' });
  await assert.rejects(small.parse('bash', 'echo hello'), { code: 'OUTPUT_LIMIT' });
  small.dispose();
  const parser = createShellParsers();
  const abort = new AbortController();
  const pending = parser.parse('powershell', 'echo hi', { signal: abort.signal });
  abort.abort();
  await assert.rejects(pending, { code: 'CANCELLED' });
  assert.equal((await parser.parse('powershell', 'echo recovered')).commands[0].args[0], 'recovered');
  parser.dispose();
});

// --- 冷启动与单次解析预算解耦（确定性回归，不依赖真实偶然超时）----------------

/** 假 PowerShell helper：startupDelay 到点前既不发送就绪行、也不读取或应答请求；
 *  到点后先发 `{"ready":true}` 就绪行，再应答（含启动前缓冲的）请求。 */
function fakeHelper({ startupDelayMs = 0, ready = true, respond = true, answerDelayMs = 0 } = {}) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let live = false; // 仅 startupDelay 到点、发出就绪行之后才应答请求
    const pending = [];
    const answer = (request) => {
      if (!respond) return;
      const emit = () => child.stdout.write(JSON.stringify({ reqId: request.reqId, commands: [{ name: 'Write-Output', args: ['ok'] }], unknown: [] }) + '\n');
      // answerDelayMs 模拟就绪后的慢往返，使「在途请求」有可取消的时间窗口。
      if (answerDelayMs) setTimeout(emit, answerDelayMs); else emit();
    };
    child.stdin = new Writable({ write(chunk, _encoding, callback) {
      const request = JSON.parse(chunk.toString());
      // 就绪前只暂存、不应答；就绪后立即应答。
      if (live) answer(request); else pending.push(request);
      callback();
    } });
    child.kill = () => { queueMicrotask(() => child.emit('close', 0)); return true; };
    if (ready) {
      setTimeout(() => {
        child.stdout.write('{"ready":true}\n'); // 先就绪行
        live = true;
        for (const request of pending.splice(0)) answer(request); // 再应答启动前收到的请求
      }, startupDelayMs);
    }
    return child;
  };
}

test('冷启动慢于单次解析预算但低于 startupTimeout 时仍成功', async (t) => {
  const parser = createShellParsers({
    timeoutMs: 40, // 单次往返预算（紧）
    startupTimeoutMs: 2000, // 冷启动预算（有界、宽松）
    spawnProcess: fakeHelper({ startupDelayMs: 150 }), // 冷启动 150ms 远超 40ms 往返预算
  });
  t.after(() => parser.dispose());
  const result = await parser.parse('powershell', 'Write-Output ok');
  assert.equal(result.commands[0].args[0], 'ok');
});

test('helper 永不就绪时在 startupTimeout 内 fail-closed 而不挂死', async (t) => {
  const parser = createShellParsers({
    timeoutMs: 40,
    startupTimeoutMs: 80,
    spawnProcess: fakeHelper({ ready: false }),
  });
  t.after(() => parser.dispose());
  const started = performance.now();
  await assert.rejects(parser.parse('powershell', 'Write-Output ok'), { code: 'STARTUP_TIMEOUT' });
  assert.ok(performance.now() - started < 2000, '必须在有界 startupTimeout 内失败，不挂死');
});

// --- 冷启动等待期间的取消与共享 helper 隔离 -----------------------------------

/** 记录 spawn 次数、可配置冷启动延迟的假 helper；用于验证取消不误杀共享 helper。 */
function countingHelper(config = {}, spawnCounter = { count: 0 }) {
  return () => {
    spawnCounter.count++;
    return fakeHelper(config)();
  };
}

test('就绪等待期间取消一个请求，不拆除正在共享冷启动的 helper', async (t) => {
  const spawnCounter = { count: 0 };
  const parser = createShellParsers({
    timeoutMs: 5000,
    startupTimeoutMs: 5000,
    spawnProcess: countingHelper({ startupDelayMs: 200 }, spawnCounter),
  });
  t.after(() => parser.dispose());
  const ac = new AbortController();
  const first = parser.parse('powershell', 'a', { signal: ac.signal });
  // 第二个请求在首个仍处冷启动等待时排队，随后应复用同一 helper 成功完成。
  const second = parser.parse('powershell', 'b');
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(first, { code: 'CANCELLED' });
  const result = await second;
  assert.equal(result.commands[0].args[0], 'ok');
  // 取消等待中的请求不得终止共享 helper：整个流程只应 spawn 一次。
  assert.equal(spawnCounter.count, 1, '取消就绪等待不得触发 helper 重启');
});

test('在途请求被取消时终止 helper，后续请求重新冷启动并成功', async (t) => {
  const spawnCounter = { count: 0 };
  const parser = createShellParsers({
    timeoutMs: 5000,
    startupTimeoutMs: 5000,
    spawnProcess: countingHelper({ startupDelayMs: 10, answerDelayMs: 400 }, spawnCounter),
  });
  t.after(() => parser.dispose());
  const ac = new AbortController();
  const first = parser.parse('powershell', 'a', { signal: ac.signal });
  setTimeout(() => ac.abort(), 80); // 已在途（就绪后 400ms 才应答），此时取消
  await assert.rejects(first, { code: 'CANCELLED' });
  const result = await parser.parse('powershell', 'b');
  assert.equal(result.commands[0].args[0], 'ok');
  // 在途取消应终止旧 helper，下一次请求触发新冷启动（spawn 计数 +1）。
  assert.ok(spawnCounter.count >= 2, '在途取消后应重建 helper');
});

test('同时取消两个排队请求：都取消且共享 helper 不被误杀，随后仍可分析', async (t) => {
  const spawnCounter = { count: 0, kills: 0 };
  const spawn = () => {
    spawnCounter.count++;
    const child = fakeHelper({ startupDelayMs: 150 })();
    const originalKill = child.kill.bind(child);
    child.kill = () => {
      spawnCounter.kills++;
      return originalKill();
    };
    return child;
  };
  const parser = createShellParsers({ timeoutMs: 5000, startupTimeoutMs: 5000, spawnProcess: spawn });
  t.after(() => parser.dispose());
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const first = parser.parse('powershell', 'a', { signal: ac1.signal });
  const second = parser.parse('powershell', 'b', { signal: ac2.signal });
  setTimeout(() => {
    ac1.abort();
    ac2.abort();
  }, 40);
  await assert.rejects(first, { code: 'CANCELLED' });
  await assert.rejects(second, { code: 'CANCELLED' });
  // 两个都在就绪等待中被取消：不得因取消而杀掉共享 helper（否则后续要重启冷启动）。
  assert.equal(spawnCounter.kills, 0, '同时取消等待中的请求不得终止共享 helper');
  const third = await parser.parse('powershell', 'c');
  assert.equal(third.commands[0].args[0], 'ok');
  assert.equal(spawnCounter.count, 1, '共享 helper 复用，不应重启');
});

test('冷启动期间销毁：挂起请求被拒绝，helper 进程被真实释放', async () => {
  const counter = { count: 0, kills: 0 };
  const spawn = () => {
    counter.count++;
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({ write(_chunk, _enc, cb) { cb(); } });
    child.kill = () => {
      counter.kills++;
      queueMicrotask(() => child.emit('close', 0));
      return true;
    };
    // 永不发就绪行：模拟卡在冷启动；dispose 必须能终止并回收该进程。
    return child;
  };
  const parser = createShellParsers({ timeoutMs: 5000, startupTimeoutMs: 100000, spawnProcess: spawn });
  const pending = parser.parse('powershell', 'a');
  // 让请求进入冷启动等待，再销毁。
  await new Promise((resolve) => setTimeout(resolve, 20));
  const started = performance.now();
  await parser.dispose();
  await assert.rejects(pending, { code: 'DISPOSED' });
  assert.ok(performance.now() - started < 2000, '销毁必须在有界时间内完成，不挂死');
  assert.equal(counter.count, 1, '冷启动期间只应 spawn 一次');
  assert.ok(counter.kills >= 1, '销毁必须真实终止卡在冷启动的 helper 进程');
});

test('排队等待不计入单任务冷启动预算：前序慢请求超过 startupTimeoutMs 后，排队请求仍在 helper 就绪后成功', async (t) => {
  // helper 很快就绪（10ms），但每个应答慢 600ms：前序请求占用 helper 远超 startupTimeoutMs(300ms)，
  // 第二请求在队列里等待同样超 300ms。冷启动计时器只在出队等待 helper 就绪时才武装，故排队等待
  // 不得让第二请求被判 STARTUP_TIMEOUT；helper 已 ready 后它应正常完成。
  const spawnCounter = { count: 0 };
  const parser = createShellParsers({
    timeoutMs: 2000, // 往返预算充足（> 600ms 应答）
    startupTimeoutMs: 300, // 冷启动预算（紧，远小于排队/前序占用时长）
    spawnProcess: countingHelper({ startupDelayMs: 10, answerDelayMs: 600 }, spawnCounter),
  });
  t.after(() => parser.dispose());
  const first = parser.parse('powershell', 'a');
  const second = parser.parse('powershell', 'b'); // 在队列等待，累计等待 > 300ms
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.commands[0].args[0], 'ok');
  assert.equal(r2.commands[0].args[0], 'ok', '排队请求在 helper 就绪后仍应成功，不因排队超冷启动预算被误杀');
  assert.equal(spawnCounter.count, 1, '共享 helper 复用，不重启');
});

