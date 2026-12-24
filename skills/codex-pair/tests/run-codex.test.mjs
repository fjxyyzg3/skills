import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  DEFAULT_EFFORT,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
  MAX_STDERR_SUMMARY_CHARS,
  buildCodexArgs,
  classifyFailure,
  parseCliArgs,
  runCodex,
  summarizeStderr,
} from '../scripts/run-codex.mjs';

const execFileAsync = promisify(execFile);
const scriptEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/run-codex.mjs');

async function createFakeCodex(tempDir, behaviorJs, name = 'fake-codex') {
  const scriptPath = path.join(tempDir, `${name}.mjs`);
  await writeFile(scriptPath, behaviorJs, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = path.join(tempDir, `${name}.cmd`);
    await writeFile(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }
  const shPath = path.join(tempDir, `${name}.sh`);
  await writeFile(
    shPath,
    `#!/usr/bin/env sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    'utf8',
  );
  await chmod(shPath, 0o755);
  return shPath;
}

test('buildCodexArgs always pins gpt-6.3-astra, max effort, read-only sandbox and memory isolation', () => {
  assert.equal(DEFAULT_MODEL, 'gpt-6.3-astra');
  assert.equal(DEFAULT_EFFORT, 'max');

  const args = buildCodexArgs({
    cwd: '/repo/root',
    outputPath: '/tmp/out/last-message.md',
    skipGitRepoCheck: false,
  });
  assert.deepEqual(args, [
    'exec',
    '-m',
    'gpt-6.3-astra',
    '--effort',
    'max',
    '-s',
    'read-only',
    '--ephemeral',
    '--no-read-memories',
    '-C',
    '/repo/root',
    '-o',
    '/tmp/out/last-message.md',
    '-',
  ]);

  const withSkip = buildCodexArgs({
    cwd: '/tmp/non-git',
    outputPath: '/tmp/out/last-message.md',
    skipGitRepoCheck: true,
  });
  assert.ok(withSkip.includes('--skip-git-repo-check'));
  assert.equal(withSkip.at(-1), '-');
});

test('runCodex passes multiline Chinese prompt via stdin, preserves spaces and %VAR% paths, omits verbose stderr on success, and cleans up temp dir', async () => {
  const sandbox = await mkdtemp(path.join(os.tmpdir(), 'codex-pair-test-'));
  const targetDir = path.join(sandbox, 'repo 100%USERNAME% spaces');
  const tempRoot = path.join(sandbox, 'tmp-root');
  await mkdir(targetDir, { recursive: true });
  await mkdir(tempRoot, { recursive: true });

  const captureFile = path.join(sandbox, 'captured.json');
  const fakeBin = await createFakeCodex(
    sandbox,
    `
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const outIdx = args.indexOf('-o');
const outPath = args[outIdx + 1];
const stdinText = readFileSync(0, 'utf8');
console.error('verbose codex debug log '.repeat(200));
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ args, stdinText }), 'utf8');
writeFileSync(outPath, '### F1 [P1] 示例发现\\n- 证据：测试输出\\n', 'utf8');
`,
  );

  try {
    const prompt = '第一行：只读审查\n第二行：包含 "双引号" 与 `反引号` 与 $变量\n第三行：中文边界测试';
    const result = await runCodex({
      cwd: targetDir,
      role: 'code-blind-reviewer',
      prompt,
      codexBin: fakeBin,
      tmpBaseDir: tempRoot,
    });

    assert.equal(result.ok, true);
    assert.equal(result.status, 'ok');
    assert.equal(result.role, 'code-blind-reviewer');
    assert.equal(result.model, 'gpt-6.3-astra');
    assert.equal(result.effort, 'max');
    assert.equal(result.exitCode, 0);
    assert.equal(result.failureStage, null);
    assert.equal(result.error, null);
    assert.equal(result.stderr, '', 'successful run must not dump verbose stderr into result JSON');
    assert.equal(result.cleanupError, null);
    assert.match(result.output, /### F1 \[P1\] 示例发现/u);
    assert.ok(typeof result.durationMs === 'number' && result.durationMs >= 0);

    const captured = JSON.parse(await readFile(captureFile, 'utf8'));
    assert.equal(captured.stdinText, prompt);
    assert.equal(captured.args[0], 'exec');
    assert.equal(captured.args[captured.args.indexOf('-s') + 1], 'read-only');
    assert.ok(captured.args.includes('--ephemeral'));
    assert.ok(captured.args.includes('--no-read-memories'));
    assert.equal(captured.args[captured.args.indexOf('-m') + 1], 'gpt-6.3-astra');
    assert.equal(captured.args[captured.args.indexOf('--effort') + 1], 'max');
    assert.equal(captured.args[captured.args.indexOf('-C') + 1], targetDir);
    assert.equal(captured.args.at(-1), '-');

    const remainingTemp = await readdir(tempRoot);
    assert.deepEqual(remainingTemp, [], 'temporary output directory must be cleaned up');
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('runCodex enforces fixed model/effort for standard roles and permits overrides only for custom role', async () => {
  const rejectedModel = await runCodex({
    role: 'code-blind-reviewer',
    model: 'other-model',
    prompt: 'test',
  });
  assert.equal(rejectedModel.ok, false);
  assert.equal(rejectedModel.failureStage, 'input');
  assert.match(rejectedModel.error, /gpt-6\.3-astra/u);

  const rejectedEffort = await runCodex({
    role: 'spec-challenger',
    effort: 'low',
    prompt: 'test',
  });
  assert.equal(rejectedEffort.ok, false);
  assert.equal(rejectedEffort.failureStage, 'input');
  assert.match(rejectedEffort.error, /max/u);

  const sandbox = await mkdtemp(path.join(os.tmpdir(), 'codex-pair-custom-'));
  const fakeBin = await createFakeCodex(
    sandbox,
    `
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(args), 'utf8');
`,
  );
  try {
    const customOk = await runCodex({
      cwd: sandbox,
      role: 'custom',
      model: 'custom-model',
      effort: 'high',
      prompt: 'test',
      codexBin: fakeBin,
    });
    assert.equal(customOk.ok, true);
    assert.equal(customOk.model, 'custom-model');
    assert.equal(customOk.effort, 'high');
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('runCodex reads multiline prompt from --prompt-file cleanly and CLI entry emits valid JSON without truncation', async () => {
  const sandbox = await mkdtemp(path.join(os.tmpdir(), 'codex-pair-cli-'));
  const promptFile = path.join(sandbox, 'prompt.md');
  const prompt = '只读挑刺任务\n- 核查边界条件\n- 不修改任何文件';
  await writeFile(promptFile, prompt, 'utf8');

  const bigChineseOutput = '中文长输出校验行：确认管道输出不会在退出时被截断。\n'.repeat(1200);
  const fakeBin = await createFakeCodex(
    sandbox,
    `
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const outPath = args[args.indexOf('-o') + 1];
const stdinText = readFileSync(0, 'utf8');
writeFileSync(outPath, stdinText + '\\n---\\n' + ${JSON.stringify(bigChineseOutput)}, 'utf8');
`,
  );

  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [scriptEntry, '--cwd', sandbox, '--role', 'spec-challenger', '--prompt-file', promptFile, '--codex-bin', fakeBin],
      { maxBuffer: 10 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.status, 'ok');
    assert.ok(parsed.output.startsWith(prompt));
    assert.ok(parsed.output.length > 20000);

    // Invalid CLI flag must still emit structured JSON on stdout with exit code 2
    let badExitCode = 0;
    let badStdout = '';
    try {
      await execFileAsync(process.execPath, [scriptEntry, '--unknown-flag']);
    } catch (err) {
      badExitCode = err.code;
      badStdout = err.stdout;
    }
    assert.equal(badExitCode, 2);
    const badJson = JSON.parse(badStdout);
    assert.equal(badJson.ok, false);
    assert.equal(badJson.failureStage, 'input');
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('runCodex classifies all five Fail-open failure modes, handles sync spawn/tempdir/cleanup errors, and cleans up temp dir', async () => {
  const sandbox = await mkdtemp(path.join(os.tmpdir(), 'codex-pair-fail-'));
  const tempRoot = path.join(sandbox, 'tmp-root');
  await mkdir(tempRoot, { recursive: true });

  try {
    // 1. unavailable (ENOENT)
    const missing = await runCodex({
      cwd: sandbox,
      role: 'debug-consultant',
      prompt: 'test',
      codexBin: path.join(sandbox, 'definitely-missing-codex-binary'),
      tmpBaseDir: tempRoot,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 'unavailable');
    assert.equal(missing.failureStage, 'spawn');
    assert.ok(missing.error);

    // 2. auth_error (even when followed by >20KB of verbose trailing stderr)
    const authBin = await createFakeCodex(
      sandbox,
      `console.error('Error: Not logged in. Please run codex login (401 Unauthorized)\\n' + 'debug trailing log\\n'.repeat(1500)); process.exit(1);`,
      'auth',
    );
    const authRes = await runCodex({
      cwd: sandbox,
      role: 'static-reviewer',
      prompt: 'test',
      codexBin: authBin,
      tmpBaseDir: tempRoot,
    });
    assert.equal(authRes.ok, false);
    assert.equal(authRes.status, 'auth_error');
    assert.equal(authRes.failureStage, 'auth');
    assert.equal(authRes.exitCode, 1);

    // 3. exec_error (including bare 401 line number that must NOT be misclassified as auth_error)
    const execErrBin = await createFakeCodex(
      sandbox,
      `console.error('at line 401: network socket hang up\\n' + 'x'.repeat(4000)); process.exit(2);`,
      'execerr',
    );
    const execRes = await runCodex({
      cwd: sandbox,
      role: 'code-blind-reviewer',
      prompt: 'test',
      codexBin: execErrBin,
      tmpBaseDir: tempRoot,
    });
    assert.equal(execRes.ok, false);
    assert.equal(execRes.status, 'exec_error');
    assert.equal(execRes.failureStage, 'exec');
    assert.equal(execRes.exitCode, 2);
    assert.ok(execRes.stderr.length <= MAX_STDERR_SUMMARY_CHARS + 32, 'stderr summary must be bounded');

    // 4. empty_output
    const emptyBin = await createFakeCodex(sandbox, `process.exit(0);`, 'empty');
    const emptyRes = await runCodex({
      cwd: sandbox,
      role: 'spec-challenger',
      prompt: 'test',
      codexBin: emptyBin,
      tmpBaseDir: tempRoot,
    });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.status, 'empty_output');
    assert.equal(emptyRes.failureStage, 'output');
    assert.equal(emptyRes.exitCode, 0);

    // 5. timeout
    const slowBin = await createFakeCodex(sandbox, `setTimeout(() => {}, 5000);`, 'slow');
    const timeoutRes = await runCodex({
      cwd: sandbox,
      role: 'code-blind-reviewer',
      prompt: 'test',
      codexBin: slowBin,
      timeoutMs: 250,
      tmpBaseDir: tempRoot,
    });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.status, 'timeout');
    assert.equal(timeoutRes.failureStage, 'timeout');
    assert.ok(timeoutRes.durationMs < 3500, `timeout should settle promptly, got ${timeoutRes.durationMs}ms`);

    // 6. synchronous spawn exception (must not throw ReferenceError on timer)
    const syncThrow = await runCodex({
      cwd: sandbox,
      role: 'code-blind-reviewer',
      prompt: 'test',
      tmpBaseDir: tempRoot,
      spawnFn: () => {
        const err = new Error('sync spawn boom');
        err.code = 'EACCES';
        throw err;
      },
    });
    assert.equal(syncThrow.ok, false);
    assert.equal(syncThrow.status, 'unavailable');
    assert.equal(syncThrow.failureStage, 'spawn');
    assert.match(syncThrow.error, /sync spawn boom/u);

    // 7. mkdtemp failure returns structured JSON
    const badTmp = await runCodex({
      cwd: sandbox,
      role: 'code-blind-reviewer',
      prompt: 'test',
      codexBin: emptyBin,
      tmpBaseDir: path.join(sandbox, 'non-existent-parent', 'nested'),
    });
    assert.equal(badTmp.ok, false);
    assert.equal(badTmp.failureStage, 'tempdir');

    // Verify all prior normal/failure runs (1-7) left zero residual temp directories
    const remainingBeforeCleanupTest = await readdir(tempRoot);
    assert.deepEqual(remainingBeforeCleanupTest, [], 'failed runs 1-7 must leave no residual temp dirs');

    // 8. cleanup failure is explicitly surfaced in an isolated temp root without overwriting primary result
    const isolatedCleanupRoot = path.join(sandbox, 'tmp-cleanup-fail');
    await mkdir(isolatedCleanupRoot, { recursive: true });
    const okBin = await createFakeCodex(
      sandbox,
      `
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
writeFileSync(args[args.indexOf('-o') + 1], 'done', 'utf8');
`,
      'okcleanup',
    );
    const cleanupFail = await runCodex({
      cwd: sandbox,
      role: 'spec-challenger',
      prompt: 'test',
      codexBin: okBin,
      tmpBaseDir: isolatedCleanupRoot,
      rmFn: async () => {
        throw new Error('EBUSY simulated lock');
      },
    });
    assert.equal(cleanupFail.ok, true);
    assert.match(cleanupFail.cleanupError, /EBUSY simulated lock/u);
    assert.equal((await readdir(isolatedCleanupRoot)).length, 1);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('classifyFailure and summarizeStderr avoid 401 false positives and bound stderr size', () => {
  assert.deepEqual(
    classifyFailure({ stderr: 'Authentication failed: token expired' }),
    { status: 'auth_error', failureStage: 'auth' },
  );
  assert.deepEqual(
    classifyFailure({ stderr: 'HTTP 401 Unauthorized' }),
    { status: 'auth_error', failureStage: 'auth' },
  );
  assert.deepEqual(
    classifyFailure({ stderr: 'failed at line 401 in parser.mjs' }),
    { status: 'exec_error', failureStage: 'exec' },
  );
  const longText = 'a'.repeat(5000);
  const summary = summarizeStderr(longText, 100);
  assert.ok(summary.startsWith('...(truncated)\n'));
  assert.ok(summary.length <= 120);
});

test('dual timeout defaults to 30m total and 5m idle, resets idle timer on live output, kills silent hangs on idle timeout, and enforces total timeout cap', async () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 1_800_000);
  assert.equal(DEFAULT_IDLE_TIMEOUT_MS, 300_000);

  const parsedDefaults = parseCliArgs([]);
  assert.equal(parsedDefaults.timeoutMs, 1_800_000);
  assert.equal(parsedDefaults.idleTimeoutMs, 300_000);

  const parsedCustom = parseCliArgs(['--timeout-ms', '900000', '--idle-timeout-ms', '120000']);
  assert.equal(parsedCustom.timeoutMs, 900_000);
  assert.equal(parsedCustom.idleTimeoutMs, 120_000);

  const parsedMax = parseCliArgs(['--timeout-ms', '2147483647', '--idle-timeout-ms', '2147483647']);
  assert.equal(parsedMax.timeoutMs, 2_147_483_647);
  assert.equal(parsedMax.idleTimeoutMs, 2_147_483_647);

  assert.throws(() => parseCliArgs(['--idle-timeout-ms']), /Missing value for --idle-timeout-ms/u);
  assert.throws(() => parseCliArgs(['--idle-timeout-ms', '0']), /--idle-timeout-ms/u);
  assert.throws(() => parseCliArgs(['--idle-timeout-ms', '-10']), /--idle-timeout-ms/u);
  assert.throws(() => parseCliArgs(['--idle-timeout-ms', 'abc']), /--idle-timeout-ms/u);
  assert.throws(() => parseCliArgs(['--idle-timeout-ms', 'Infinity']), /--idle-timeout-ms/u);
  assert.throws(() => parseCliArgs(['--idle-timeout-ms', '2147483648']), /--idle-timeout-ms/u);
  assert.throws(() => parseCliArgs(['--timeout-ms', '2147483648']), /--timeout-ms/u);

  const sandbox = await mkdtemp(path.join(os.tmpdir(), 'codex-pair-dual-timeout-'));
  const tempRoot = path.join(sandbox, 'tmp-root');
  await mkdir(tempRoot, { recursive: true });

  try {
    // 1a. Live stdout-only output past idleTimeoutMs resets idle timer independently and succeeds
    const stdoutOnlyBin = await createFakeCodex(
      sandbox,
      `
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const outPath = args[args.indexOf('-o') + 1];
let ticks = 0;
process.stdout.write('stdout 0\\n');
const iv = setInterval(() => {
  ticks += 1;
  process.stdout.write('stdout heartbeat ' + ticks + '\\n');
  if (ticks >= 7) {
    clearInterval(iv);
    writeFileSync(outPath, 'stdout ok', 'utf8');
    process.exit(0);
  }
}, 120);
`,
      'stdout-only',
    );
    const stdoutRes = await runCodex({
      cwd: sandbox,
      role: 'spec-challenger',
      prompt: 'test stdout liveness',
      codexBin: stdoutOnlyBin,
      idleTimeoutMs: 500,
      timeoutMs: 10_000,
      tmpBaseDir: tempRoot,
    });
    assert.equal(stdoutRes.ok, true);
    assert.equal(stdoutRes.status, 'ok');
    assert.equal(stdoutRes.output, 'stdout ok');
    assert.ok(stdoutRes.durationMs >= 700, `expected stdout-only run to exceed idleTimeoutMs, got ${stdoutRes.durationMs}ms`);

    // 1b. Live stderr-only output past idleTimeoutMs resets idle timer independently and succeeds
    const stderrOnlyBin = await createFakeCodex(
      sandbox,
      `
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const outPath = args[args.indexOf('-o') + 1];
let ticks = 0;
process.stderr.write('stderr 0\\n');
const iv = setInterval(() => {
  ticks += 1;
  process.stderr.write('stderr heartbeat ' + ticks + '\\n');
  if (ticks >= 7) {
    clearInterval(iv);
    writeFileSync(outPath, 'stderr ok', 'utf8');
    process.exit(0);
  }
}, 120);
`,
      'stderr-only',
    );
    const stderrRes = await runCodex({
      cwd: sandbox,
      role: 'spec-challenger',
      prompt: 'test stderr liveness',
      codexBin: stderrOnlyBin,
      idleTimeoutMs: 500,
      timeoutMs: 10_000,
      tmpBaseDir: tempRoot,
    });
    assert.equal(stderrRes.ok, true);
    assert.equal(stderrRes.status, 'ok');
    assert.equal(stderrRes.output, 'stderr ok');
    assert.ok(stderrRes.durationMs >= 700, `expected stderr-only run to exceed idleTimeoutMs, got ${stderrRes.durationMs}ms`);

    // 2a. Silent hang from start triggers idle timeout promptly even when total timeout is much larger
    const silentHangBin = await createFakeCodex(sandbox, `setTimeout(() => {}, 10000);`, 'silent-hang');
    const idleRes = await runCodex({
      cwd: sandbox,
      role: 'spec-challenger',
      prompt: 'test silent hang',
      codexBin: silentHangBin,
      idleTimeoutMs: 350,
      timeoutMs: 10_000,
      tmpBaseDir: tempRoot,
    });
    assert.equal(idleRes.ok, false);
    assert.equal(idleRes.status, 'timeout');
    assert.equal(idleRes.failureStage, 'timeout');
    assert.match(idleRes.error, /idle timeout/u);
    assert.match(idleRes.error, /350ms/u);
    assert.ok(idleRes.durationMs < 4000, `idle timeout should settle promptly, got ${idleRes.durationMs}ms`);

    // 2b. Active output followed by silence measures idle timeout from the last output
    const stallAfterOutputBin = await createFakeCodex(
      sandbox,
      `
let ticks = 0;
process.stderr.write('initial\\n');
const iv = setInterval(() => {
  ticks += 1;
  process.stderr.write('tick ' + ticks + '\\n');
  if (ticks >= 3) {
    clearInterval(iv);
    setTimeout(() => process.exit(0), 10000);
  }
}, 120);
`,
      'stall-after-output',
    );
    const stallRes = await runCodex({
      cwd: sandbox,
      role: 'spec-challenger',
      prompt: 'test stall after output',
      codexBin: stallAfterOutputBin,
      idleTimeoutMs: 350,
      timeoutMs: 10_000,
      tmpBaseDir: tempRoot,
    });
    assert.equal(stallRes.ok, false);
    assert.equal(stallRes.status, 'timeout');
    assert.equal(stallRes.failureStage, 'timeout');
    assert.match(stallRes.error, /idle timeout/u);
    assert.ok(stallRes.durationMs >= 650, `expected stall idle timeout after active ticks, got ${stallRes.durationMs}ms`);
    assert.ok(stallRes.durationMs < 4000, `stall idle timeout should settle promptly, got ${stallRes.durationMs}ms`);

    // 3. Noisy loop spanning multiple idle windows still hits hard total timeout cap (with bounded fallback exit)
    const chattyLoopBin = await createFakeCodex(
      sandbox,
      `
process.stderr.write('loop start\\n');
const iv = setInterval(() => process.stderr.write('still looping\\n'), 80);
setTimeout(() => { clearInterval(iv); process.exit(0); }, 8000);
`,
      'chatty-loop',
    );
    const totalCapRes = await runCodex({
      cwd: sandbox,
      role: 'spec-challenger',
      prompt: 'test total cap',
      codexBin: chattyLoopBin,
      idleTimeoutMs: 350,
      timeoutMs: 900,
      tmpBaseDir: tempRoot,
    });
    assert.equal(totalCapRes.ok, false);
    assert.equal(totalCapRes.status, 'timeout');
    assert.equal(totalCapRes.failureStage, 'timeout');
    assert.match(totalCapRes.error, /timed out after 900ms/u);
    assert.doesNotMatch(totalCapRes.error, /idle timeout/u);
    assert.ok(totalCapRes.durationMs >= 850, `expected noisy loop to run across idle windows until total cap, got ${totalCapRes.durationMs}ms`);
    assert.ok(totalCapRes.durationMs < 4000, `total timeout cap should settle promptly, got ${totalCapRes.durationMs}ms`);

    // 4. Child error emitted during timeout teardown preserves timeout classification and destroys streams
    let destroyedStdin = false;
    let destroyedStdout = false;
    let destroyedStderr = false;
    let unrefCalled = false;
    const keepLoopAlive = setTimeout(() => {}, 5000);
    let teardownErrRes;
    try {
      teardownErrRes = await runCodex({
        cwd: sandbox,
        role: 'spec-challenger',
        prompt: 'test teardown error race',
        idleTimeoutMs: 60,
        timeoutMs: 5000,
        tmpBaseDir: tempRoot,
        spawnFn: () => {
          const fakeChild = new EventEmitter();
          fakeChild.pid = 0; // avoids invoking real OS kill on non-existent pid while still awaiting terminateProcessTree
          fakeChild.exitCode = null;
          fakeChild.kill = () => {};
          fakeChild.unref = () => {
            unrefCalled = true;
          };
          fakeChild.stdin = Object.assign(new EventEmitter(), {
            end: () => {},
            destroy: () => {
              destroyedStdin = true;
              // Emit child error during teardown before grace timer / close settles
              fakeChild.emit('error', new Error('teardown pipe fault'));
            },
          });
          fakeChild.stdout = Object.assign(new EventEmitter(), {
            destroy: () => {
              destroyedStdout = true;
            },
          });
          fakeChild.stderr = Object.assign(new EventEmitter(), {
            destroy: () => {
              destroyedStderr = true;
            },
          });
          return fakeChild;
        },
      });
    } finally {
      clearTimeout(keepLoopAlive);
    }
    assert.equal(teardownErrRes.ok, false);
    assert.equal(teardownErrRes.status, 'timeout');
    assert.equal(teardownErrRes.failureStage, 'timeout');
    assert.match(teardownErrRes.error, /idle timeout/u);
    assert.match(teardownErrRes.error, /teardown pipe fault/u);
    assert.equal(destroyedStdin, true);
    assert.equal(destroyedStdout, true);
    assert.equal(destroyedStderr, true);
    assert.equal(unrefCalled, true);

    // 5. Invalid CLI --idle-timeout-ms returns structured JSON with exit code 2
    let badExitCode = 0;
    let badStdout = '';
    try {
      await execFileAsync(process.execPath, [scriptEntry, '--idle-timeout-ms', '0']);
    } catch (err) {
      badExitCode = err.code;
      badStdout = err.stdout;
    }
    assert.equal(badExitCode, 2);
    const badJson = JSON.parse(badStdout);
    assert.equal(badJson.ok, false);
    assert.equal(badJson.failureStage, 'input');
    assert.match(badJson.error, /--idle-timeout-ms/u);

    // 6. Invalid programmatic timeoutMs / idleTimeoutMs returns structured input error
    for (const badOpts of [
      { idleTimeoutMs: 0 },
      { idleTimeoutMs: Number.POSITIVE_INFINITY },
      { idleTimeoutMs: 2_147_483_648 },
      { timeoutMs: -5 },
      { timeoutMs: Number.NaN },
      { timeoutMs: 2_147_483_648 },
    ]) {
      const badRes = await runCodex({
        cwd: sandbox,
        role: 'spec-challenger',
        prompt: 'test',
        tmpBaseDir: tempRoot,
        ...badOpts,
      });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.failureStage, 'input');
    }

    const remainingTemp = await readdir(tempRoot);
    assert.deepEqual(remainingTemp, [], 'dual timeout runs must leave no residual temp dirs');
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
