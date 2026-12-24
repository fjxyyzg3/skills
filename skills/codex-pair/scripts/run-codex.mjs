#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MODEL = 'gpt-6.3-astra';
export const DEFAULT_EFFORT = 'max';
export const DEFAULT_TIMEOUT_MS = 300_000;
export const ALLOWED_ROLES = new Set([
  'spec-challenger',
  'debug-consultant',
  'code-blind-reviewer',
  'static-reviewer',
  'custom',
]);

const AUTH_ERROR_RE =
  /(?:not\s+logged\s+in|codex\s+login|unauthoriz(?:ed|ation)|invalid[_\s-]?api[_\s-]?key|authentication\s+failed|token\s+expired|401\b|login\s+required)/iu;

export function buildCodexArgs({
  cwd,
  outputPath,
  model = DEFAULT_MODEL,
  effort = DEFAULT_EFFORT,
  skipGitRepoCheck = false,
}) {
  const args = [
    'exec',
    '-m',
    model,
    '--effort',
    effort,
    '-s',
    'read-only',
    '--ephemeral',
    '--no-read-memories',
    '-C',
    cwd,
    '-o',
    outputPath,
  ];
  if (skipGitRepoCheck) {
    args.push('--skip-git-repo-check');
  }
  args.push('-');
  return args;
}

export function classifyFailure({ exitCode, stderr = '' }) {
  if (AUTH_ERROR_RE.test(stderr)) {
    return { status: 'auth_error', failureStage: 'auth' };
  }
  return { status: 'exec_error', failureStage: 'exec' };
}

async function isAccessibleFile(filePath) {
  try {
    await access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveWindowsBinary(bin) {
  const hasSep = /[\\/]/u.test(bin);
  const ext = path.extname(bin).toLowerCase();
  const candidates = [];

  if (hasSep) {
    if (ext) {
      candidates.push(bin);
    } else {
      candidates.push(bin, `${bin}.exe`, `${bin}.cmd`, `${bin}.bat`, `${bin}.com`);
    }
  } else {
    const pathDirs = (process.env.PATH ?? process.env.Path ?? '')
      .split(path.delimiter)
      .filter(Boolean);
    const exts = ext ? [''] : ['.exe', '.cmd', '.bat', '.com'];
    for (const dir of pathDirs) {
      for (const suffix of exts) {
        candidates.push(path.join(dir, `${bin}${suffix}`));
      }
    }
  }

  for (const candidate of candidates) {
    if (await isAccessibleFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function quoteForCmd(arg) {
  const safe = String(arg).replace(/"/gu, '""');
  return `"${safe}"`;
}

function buildSpawnSpec(resolvedBin, args) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(resolvedBin)) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const commandLine = `"${[resolvedBin, ...args].map(quoteForCmd).join(' ')}"`;
    return {
      command: comspec,
      args: ['/d', '/s', '/c', commandLine],
      options: {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: true,
      },
    };
  }
  return {
    command: resolvedBin,
    args,
    options: {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  };
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
      killer.on('error', () => {
        try {
          child.kill();
        } catch {
          // ignore secondary kill failure
        }
      });
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
}

async function cleanupDir(dirPath) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rm(dirPath, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

export async function runCodex(options = {}) {
  const startMs = Date.now();
  const role = options.role ?? 'custom';
  const model = options.model ?? DEFAULT_MODEL;
  const effort = options.effort ?? DEFAULT_EFFORT;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const codexBin = options.codexBin ?? 'codex';
  const skipGitRepoCheck = Boolean(options.skipGitRepoCheck);
  const tmpBaseDir = options.tmpBaseDir ?? os.tmpdir();

  const makeResult = (patch) => ({
    ok: false,
    status: 'exec_error',
    role,
    model,
    effort,
    exitCode: null,
    failureStage: null,
    error: null,
    output: '',
    stderr: '',
    durationMs: Date.now() - startMs,
    ...patch,
  });

  if (!ALLOWED_ROLES.has(role)) {
    return makeResult({
      status: 'exec_error',
      failureStage: 'input',
      error: `Unsupported role "${role}". Allowed: ${[...ALLOWED_ROLES].join(', ')}`,
    });
  }

  let promptText = options.prompt ?? '';
  if (options.promptFile) {
    try {
      promptText = await readFile(options.promptFile, 'utf8');
    } catch (err) {
      return makeResult({
        status: 'exec_error',
        failureStage: 'input',
        error: `Failed to read prompt file "${options.promptFile}": ${err.message}`,
      });
    }
  }
  if (!promptText || !promptText.trim()) {
    return makeResult({
      status: 'exec_error',
      failureStage: 'input',
      error: 'Prompt is empty; provide instructions via stdin or --prompt-file.',
    });
  }

  let resolvedBin = codexBin;
  if (process.platform === 'win32') {
    resolvedBin = await resolveWindowsBinary(codexBin);
    if (!resolvedBin) {
      return makeResult({
        status: 'unavailable',
        failureStage: 'spawn',
        error: `Executable "${codexBin}" not found on PATH or disk.`,
      });
    }
  }

  const tmpDir = await mkdtemp(path.join(tmpBaseDir, 'codex-pair-'));
  const outputPath = path.join(tmpDir, 'last-message.md');

  try {
    const codexArgs = buildCodexArgs({
      cwd,
      outputPath,
      model,
      effort,
      skipGitRepoCheck,
    });
    const spec = buildSpawnSpec(resolvedBin, codexArgs);

    const execOutcome = await new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;

      let graceTimer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        resolve(value);
      };

      let child;
      try {
        child = spawn(spec.command, spec.args, spec.options);
      } catch (err) {
        finish({ spawnError: err, exitCode: null, stdout, stderr, timedOut });
        return;
      }

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        graceTimer = setTimeout(() => {
          child.unref?.();
          finish({ spawnError: null, exitCode: child.exitCode, stdout, stderr, timedOut: true });
        }, 250);
        graceTimer.unref?.();
      }, timeoutMs);

      child.stdout?.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      child.stdin?.on('error', () => {
        // Ignore EPIPE when child exits before consuming stdin.
      });
      child.on('error', (err) => {
        finish({ spawnError: err, exitCode: null, stdout, stderr, timedOut });
      });
      child.on('close', (code) => {
        finish({ spawnError: null, exitCode: code, stdout, stderr, timedOut });
      });

      child.stdin?.end(promptText, 'utf8');
    });

    const stderrSummary = execOutcome.stderr.trim();

    if (execOutcome.spawnError) {
      const code = execOutcome.spawnError.code;
      const unavailable = code === 'ENOENT' || code === 'EACCES';
      return makeResult({
        status: unavailable ? 'unavailable' : 'exec_error',
        failureStage: 'spawn',
        error: execOutcome.spawnError.message,
        stderr: stderrSummary,
      });
    }

    if (execOutcome.timedOut) {
      return makeResult({
        status: 'timeout',
        failureStage: 'timeout',
        exitCode: execOutcome.exitCode,
        error: `Codex CLI timed out after ${timeoutMs}ms.`,
        stderr: stderrSummary,
      });
    }

    if (execOutcome.exitCode !== 0) {
      const classified = classifyFailure({
        exitCode: execOutcome.exitCode,
        stderr: stderrSummary || execOutcome.stdout,
      });
      return makeResult({
        status: classified.status,
        failureStage: classified.failureStage,
        exitCode: execOutcome.exitCode,
        error: stderrSummary || `Codex CLI exited with code ${execOutcome.exitCode}.`,
        stderr: stderrSummary,
      });
    }

    let message = '';
    try {
      message = await readFile(outputPath, 'utf8');
    } catch {
      message = '';
    }

    if (!message.trim()) {
      return makeResult({
        status: 'empty_output',
        failureStage: 'output',
        exitCode: 0,
        error: 'Codex CLI exited with code 0 but wrote no final message.',
        stderr: stderrSummary,
      });
    }

    return makeResult({
      ok: true,
      status: 'ok',
      exitCode: 0,
      failureStage: null,
      error: null,
      output: message.trim(),
      stderr: stderrSummary,
    });
  } finally {
    await cleanupDir(tmpDir);
  }
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function parseCliArgs(argv) {
  const opts = {
    cwd: process.cwd(),
    role: 'custom',
    model: DEFAULT_MODEL,
    effort: DEFAULT_EFFORT,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    skipGitRepoCheck: false,
    promptFile: null,
    codexBin: 'codex',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === '--cwd' || arg === '-C') {
      opts.cwd = next();
    } else if (arg === '--role') {
      opts.role = next();
    } else if (arg === '--prompt-file') {
      opts.promptFile = next();
    } else if (arg === '--model' || arg === '-m') {
      opts.model = next();
    } else if (arg === '--effort') {
      opts.effort = next();
    } else if (arg === '--timeout-ms') {
      const parsed = Number(next());
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error('--timeout-ms must be a positive number');
      }
      opts.timeoutMs = parsed;
    } else if (arg === '--skip-git-repo-check') {
      opts.skipGitRepoCheck = true;
    } else if (arg === '--codex-bin') {
      opts.codexBin = next();
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  if (opts.help) {
    console.log(
      'Usage: node run-codex.mjs [--cwd <dir>] [--role <role>] [--prompt-file <file>] [--model <id>] [--effort <level>] [--timeout-ms <ms>] [--skip-git-repo-check]',
    );
    process.exit(0);
  }

  const prompt = opts.promptFile ? '' : await readStdin();
  const result = await runCodex({ ...opts, prompt });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
