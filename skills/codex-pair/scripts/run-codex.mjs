#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MODEL = 'gpt-6.3-astra';
export const DEFAULT_EFFORT = 'max';
export const DEFAULT_TIMEOUT_MS = 1_800_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const MAX_TIMER_MS = 2_147_483_647;
export const MAX_CAPTURE_BYTES = 16 * 1024;
export const MAX_STDERR_SUMMARY_CHARS = 2000;

export const STANDARD_ROLES = new Set([
  'spec-challenger',
  'debug-consultant',
  'code-blind-reviewer',
  'static-reviewer',
]);

export const ALLOWED_ROLES = new Set([...STANDARD_ROLES, 'custom']);

const AUTH_ERROR_RE =
  /(?:not\s+logged\s+in|codex\s+login|unauthoriz(?:ed|ation)|invalid[_\s-]?api[_\s-]?key|authentication\s+failed|token\s+expired|login\s+required|\bhttp\s*401\b|\bstatus(?:\s*code)?[:=\s]+401\b|\b401\s+unauthorized\b)/iu;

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

export function classifyFailure({ stderr = '' }) {
  if (AUTH_ERROR_RE.test(stderr)) {
    return { status: 'auth_error', failureStage: 'auth' };
  }
  return { status: 'exec_error', failureStage: 'exec' };
}

export function summarizeStderr(raw, maxChars = MAX_STDERR_SUMMARY_CHARS) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.length <= maxChars) return trimmed;
  return `...(truncated)\n${trimmed.slice(-maxChars)}`;
}

function createTailBuffer(maxBytes = MAX_CAPTURE_BYTES) {
  const decoder = new StringDecoder('utf8');
  let text = '';
  let sawAuthError = false;
  let overlap = '';
  const checkAuth = (piece) => {
    if (sawAuthError || !piece) return;
    const windowText = overlap + piece;
    if (AUTH_ERROR_RE.test(windowText)) {
      sawAuthError = true;
    }
    overlap = windowText.slice(-256);
  };
  return {
    push(chunk) {
      const piece = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      checkAuth(piece);
      text += piece;
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        // Keep the latest tail without splitting UTF-8 code points.
        const buf = Buffer.from(text, 'utf8');
        const sliced = buf.subarray(Math.max(0, buf.length - maxBytes));
        const dec = new StringDecoder('utf8');
        text = dec.write(sliced) + dec.end();
      }
    },
    end() {
      const tail = decoder.end();
      checkAuth(tail);
      text += tail;
      return { text, sawAuthError };
    },
  };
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

export function quoteForCmd(arg) {
  // Inside cmd.exe /d /s /c, double quotes do not block %VAR% expansion;
  // breaking out of quotes around each literal % with ^% preserves %VAR% literally.
  const escaped = String(arg).replace(/"/gu, '""').replace(/%/gu, '"^%"');
  return `"${escaped}"`;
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
      detached: process.platform !== 'win32',
    },
  };
}

function terminateProcessTree(child) {
  if (!child || child.exitCode !== null || !child.pid) {
    return Promise.resolve({ terminated: true, error: null });
  }

  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      let done = false;
      let killer = null;
      const settle = (value) => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        resolve(value);
      };

      const killTimer = setTimeout(() => {
        try {
          killer?.kill();
          killer?.unref?.();
        } catch {
          // ignore
        }
        try {
          child.kill();
        } catch {
          // ignore
        }
        settle({ terminated: false, error: 'taskkill timed out while terminating process tree' });
      }, 1500);
      killTimer.unref?.();

      try {
        killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.unref?.();
        killer.on('error', (err) => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          settle({ terminated: false, error: `taskkill spawn failed: ${err.message}` });
        });
        killer.on('close', (code) => {
          if (code === 0 || child.exitCode !== null) {
            settle({ terminated: true, error: null });
          } else {
            try {
              child.kill();
            } catch {
              // ignore
            }
            settle({ terminated: false, error: `taskkill exited with code ${code}` });
          }
        });
      } catch (err) {
        try {
          child.kill();
        } catch {
          // ignore
        }
        settle({ terminated: false, error: `taskkill invocation failed: ${err.message}` });
      }
    });
  }

  return new Promise((resolve) => {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    const escalate = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      resolve({ terminated: true, error: null });
    }, 200);
    escalate.unref?.();
  });
}

async function cleanupDir(dirPath, rmFn = rm) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rmFn(dirPath, { recursive: true, force: true });
      return { ok: true, error: null };
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
  return {
    ok: false,
    error: lastError ? lastError.message : `Failed to remove temporary directory "${dirPath}"`,
  };
}

export async function runCodex(options = {}) {
  const startMs = Date.now();
  const role = options.role ?? 'custom';
  const model = options.model ?? DEFAULT_MODEL;
  const effort = options.effort ?? DEFAULT_EFFORT;
  const timeoutMs =
    options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Number(options.timeoutMs);
  const idleTimeoutMs =
    options.idleTimeoutMs === undefined ? DEFAULT_IDLE_TIMEOUT_MS : Number(options.idleTimeoutMs);
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const codexBin = options.codexBin ?? 'codex';
  const skipGitRepoCheck = Boolean(options.skipGitRepoCheck);
  const tmpBaseDir = options.tmpBaseDir ?? os.tmpdir();
  const spawnFn = options.spawnFn ?? spawn;
  const rmFn = options.rmFn ?? rm;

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
    cleanupError: null,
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

  if (STANDARD_ROLES.has(role) && (model !== DEFAULT_MODEL || effort !== DEFAULT_EFFORT)) {
    return makeResult({
      status: 'exec_error',
      failureStage: 'input',
      error: `Standard role "${role}" pins model="${DEFAULT_MODEL}" and effort="${DEFAULT_EFFORT}"; use --role custom to override.`,
    });
  }

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS) {
    return makeResult({
      status: 'exec_error',
      failureStage: 'input',
      error: `timeoutMs must be a positive number <= ${MAX_TIMER_MS}.`,
    });
  }

  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0 || idleTimeoutMs > MAX_TIMER_MS) {
    return makeResult({
      status: 'exec_error',
      failureStage: 'input',
      error: `idleTimeoutMs must be a positive number <= ${MAX_TIMER_MS}.`,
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
  if (process.platform === 'win32' && !options.spawnFn) {
    resolvedBin = await resolveWindowsBinary(codexBin);
    if (!resolvedBin) {
      return makeResult({
        status: 'unavailable',
        failureStage: 'spawn',
        error: `Executable "${codexBin}" not found on PATH or disk.`,
      });
    }
  }

  let tmpDir;
  try {
    tmpDir = await mkdtemp(path.join(tmpBaseDir, 'codex-pair-'));
  } catch (err) {
    return makeResult({
      status: 'exec_error',
      failureStage: 'tempdir',
      error: `Failed to create temporary directory under "${tmpBaseDir}": ${err.message}`,
    });
  }

  const outputPath = path.join(tmpDir, 'last-message.md');
  let result = null;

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
      const stderrBuf = createTailBuffer();
      let timedOut = false;
      let timeoutKind = null;
      let killWarning = null;
      let settled = false;
      let totalTimer = null;
      let idleTimer = null;
      let graceTimer = null;

      const clearAllTimers = () => {
        if (totalTimer) {
          clearTimeout(totalTimer);
          totalTimer = null;
        }
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (graceTimer) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
      };

      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearAllTimers();
        const drained = stderrBuf.end();
        resolve({
          ...value,
          stderr: drained.text,
          sawAuthError: drained.sawAuthError,
          killWarning,
        });
      };

      let child;
      try {
        child = spawnFn(spec.command, spec.args, spec.options);
      } catch (err) {
        finish({ spawnError: err, exitCode: null, timedOut: false, timeoutKind: null });
        return;
      }

      const triggerTimeout = async (kind) => {
        if (timedOut || settled) return;
        timedOut = true;
        timeoutKind = kind;
        if (totalTimer) {
          clearTimeout(totalTimer);
          totalTimer = null;
        }
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        const termResult = await terminateProcessTree(child);
        if (!termResult.terminated && termResult.error) {
          killWarning = killWarning ? `${killWarning}; ${termResult.error}` : termResult.error;
        }
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (settled) {
          child.unref?.();
          return;
        }
        graceTimer = setTimeout(() => {
          child.unref?.();
          finish({ spawnError: null, exitCode: child.exitCode, timedOut: true, timeoutKind });
        }, 150);
        graceTimer.unref?.();
      };

      const resetIdleTimer = () => {
        if (timedOut || settled) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          void triggerTimeout('idle');
        }, idleTimeoutMs);
      };

      totalTimer = setTimeout(() => {
        void triggerTimeout('total');
      }, timeoutMs);
      resetIdleTimer();

      // Drain stdout so child never blocks on a full pipe without accumulating unbounded memory,
      // and treat any non-empty stdout/stderr output as liveness signal for idle timeout.
      child.stdout?.on('data', (chunk) => {
        if (chunk && chunk.length > 0) {
          resetIdleTimer();
        }
      });
      child.stderr?.on('data', (chunk) => {
        if (chunk && chunk.length > 0) {
          resetIdleTimer();
        }
        stderrBuf.push(chunk);
      });
      child.stdin?.on('error', () => {
        // Ignore EPIPE when child exits before consuming stdin.
      });
      child.on('error', (err) => {
        if (timedOut) {
          killWarning = killWarning ? `${killWarning}; ${err.message}` : err.message;
          return;
        }
        finish({ spawnError: err, exitCode: null, timedOut: false, timeoutKind: null });
      });
      child.on('close', (code) => {
        finish({ spawnError: null, exitCode: code, timedOut, timeoutKind });
      });

      child.stdin?.end(promptText, 'utf8');
    });

    const stderrSummary = summarizeStderr(execOutcome.stderr);

    if (execOutcome.spawnError) {
      const code = execOutcome.spawnError.code;
      const unavailable = code === 'ENOENT' || code === 'EACCES';
      result = makeResult({
        status: unavailable ? 'unavailable' : 'exec_error',
        failureStage: 'spawn',
        error: execOutcome.spawnError.message,
        stderr: stderrSummary,
      });
    } else if (execOutcome.timedOut) {
      const suffix = execOutcome.killWarning ? ` (${execOutcome.killWarning})` : '';
      const errorMsg =
        execOutcome.timeoutKind === 'idle'
          ? `Codex CLI produced no output for ${idleTimeoutMs}ms (idle timeout)${suffix}.`
          : `Codex CLI timed out after ${timeoutMs}ms${suffix}.`;
      result = makeResult({
        status: 'timeout',
        failureStage: 'timeout',
        exitCode: execOutcome.exitCode,
        error: errorMsg,
        stderr: stderrSummary,
      });
    } else if (execOutcome.exitCode !== 0) {
      const classified = execOutcome.sawAuthError
        ? { status: 'auth_error', failureStage: 'auth' }
        : classifyFailure({ stderr: stderrSummary });
      result = makeResult({
        status: classified.status,
        failureStage: classified.failureStage,
        exitCode: execOutcome.exitCode,
        error: stderrSummary || `Codex CLI exited with code ${execOutcome.exitCode}.`,
        stderr: stderrSummary,
      });
    } else {
      let message = '';
      try {
        message = await readFile(outputPath, 'utf8');
      } catch {
        message = '';
      }

      if (!message.trim()) {
        result = makeResult({
          status: 'empty_output',
          failureStage: 'output',
          exitCode: 0,
          error: 'Codex CLI exited with code 0 but wrote no final message.',
          stderr: stderrSummary,
        });
      } else {
        result = makeResult({
          ok: true,
          status: 'ok',
          exitCode: 0,
          failureStage: null,
          error: null,
          output: message.trim(),
          stderr: '',
        });
      }
    }
  } finally {
    const cleaned = await cleanupDir(tmpDir, rmFn);
    if (!cleaned.ok && result) {
      result.cleanupError = cleaned.error;
    }
  }

  return result;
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
    idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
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
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_TIMER_MS) {
        throw new Error(`--timeout-ms must be a positive number <= ${MAX_TIMER_MS}`);
      }
      opts.timeoutMs = parsed;
    } else if (arg === '--idle-timeout-ms') {
      const parsed = Number(next());
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_TIMER_MS) {
        throw new Error(`--idle-timeout-ms must be a positive number <= ${MAX_TIMER_MS}`);
      }
      opts.idleTimeoutMs = parsed;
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
  const emit = (payload, exitCode) => {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exitCode = exitCode;
  };

  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    emit(
      {
        ok: false,
        status: 'exec_error',
        role: 'custom',
        model: DEFAULT_MODEL,
        effort: DEFAULT_EFFORT,
        exitCode: null,
        failureStage: 'input',
        error: err.message,
        output: '',
        stderr: '',
        cleanupError: null,
        durationMs: 0,
      },
      2,
    );
    return;
  }

  if (opts.help) {
    process.stdout.write(
      'Usage: node run-codex.mjs [--cwd <dir>] [--role <role>] [--prompt-file <file>] [--model <id>] [--effort <level>] [--timeout-ms <ms>] [--idle-timeout-ms <ms>] [--skip-git-repo-check]\n',
    );
    process.exitCode = 0;
    return;
  }

  try {
    const prompt = opts.promptFile ? '' : await readStdin();
    const result = await runCodex({ ...opts, prompt });
    emit(result, result.ok ? 0 : 1);
  } catch (err) {
    emit(
      {
        ok: false,
        status: 'exec_error',
        role: opts.role,
        model: opts.model,
        effort: opts.effort,
        exitCode: null,
        failureStage: 'exec',
        error: err?.message ?? String(err),
        output: '',
        stderr: '',
        cleanupError: null,
        durationMs: 0,
      },
      1,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
