import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  buildCodexArgs,
  classifyFailure,
  runCodex,
} from '../scripts/run-codex.mjs';

async function createFakeCodex(tempDir, behaviorJs) {
  const scriptPath = path.join(tempDir, 'fake-codex.mjs');
  await writeFile(scriptPath, behaviorJs, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = path.join(tempDir, 'fake-codex.cmd');
    await writeFile(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }
  const shPath = path.join(tempDir, 'fake-codex.sh');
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

test('runCodex passes multiline Chinese prompt via stdin, enforces read-only flags, and cleans up temp output dir', async () => {
  const sandbox = await mkdtemp(path.join(os.tmpdir(), 'codex-pair-test-'));
  const targetDir = path.join(sandbox, 'repo with spaces');
  const tempRoot = path.join(sandbox, 'tmp-root');
  const { mkdir } = await import('node:fs/promises');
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
    assert.match(result.output, /### F1 \[P1\] 示例发现/u);
    assert.ok(typeof result.durationMs === 'number' && result.durationMs >= 0);

    const captured = JSON.parse(await readFile(captureFile, 'utf8'));
    assert.equal(captured.stdinText, prompt);
    assert.equal(captured.args[0], 'exec');
    assert.ok(captured.args.includes('-s'));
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

test('runCodex reads multiline prompt from --prompt-file cleanly', async () => {
  const sandbox = await mkdtemp(path.join(os.tmpdir(), 'codex-pair-file-'));
  const promptFile = path.join(sandbox, 'prompt.md');
  const prompt = '只读挑刺任务\n- 核查边界条件\n- 不修改任何文件';
  await writeFile(promptFile, prompt, 'utf8');

  const fakeBin = await createFakeCodex(
    sandbox,
    `
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const outPath = args[args.indexOf('-o') + 1];
const stdinText = readFileSync(0, 'utf8');
writeFileSync(outPath, 'ECHO:' + stdinText, 'utf8');
`,
  );

  try {
    const result = await runCodex({
      cwd: sandbox,
      role: 'spec-challenger',
      promptFile,
      codexBin: fakeBin,
    });
    assert.equal(result.ok, true);
    assert.equal(result.output, `ECHO:${prompt}`);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('runCodex classifies all five Fail-open failure modes and leaves no temp dir behind', async () => {
  const sandbox = await mkdtemp(path.join(os.tmpdir(), 'codex-pair-fail-'));
  const tempRoot = path.join(sandbox, 'tmp-root');
  const { mkdir } = await import('node:fs/promises');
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

    // 2. auth_error
    const authBin = await createFakeCodex(
      sandbox,
      `console.error('Error: Not logged in. Please run codex login (401 Unauthorized)'); process.exit(1);`,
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

    // 3. exec_error
    const execErrBin = await createFakeCodex(
      sandbox,
      `console.error('network socket hang up'); process.exit(2);`,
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

    // 4. empty_output
    const emptyBin = await createFakeCodex(
      sandbox,
      `process.exit(0);`,
    );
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
    const slowBin = await createFakeCodex(
      sandbox,
      `setTimeout(() => {}, 5000);`,
    );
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
    assert.ok(timeoutRes.durationMs < 2500, `timeout should settle promptly, got ${timeoutRes.durationMs}ms`);

    const remainingTemp = await readdir(tempRoot);
    assert.deepEqual(remainingTemp, [], 'all failed runs must clean up temporary output directories');
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('classifyFailure recognizes auth and generic exec failures consistently', () => {
  assert.deepEqual(
    classifyFailure({ exitCode: 1, stderr: 'Authentication failed: token expired' }),
    { status: 'auth_error', failureStage: 'auth' },
  );
  assert.deepEqual(
    classifyFailure({ exitCode: 1, stderr: 'unexpected EOF' }),
    { status: 'exec_error', failureStage: 'exec' },
  );
});
