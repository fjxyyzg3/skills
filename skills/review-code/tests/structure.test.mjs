import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FORBIDDEN_DRIVER_TERMS = /\b(?:AGY|Antigravity|Gemini)\b|\bClaude\b(?!\.md)/iu;

test('review-code uses codex-pair CLI by default on non-Codex hosts, enforces static-only, and pins gpt-6.3-astra / max', async () => {
  const [skill, yaml, evals] = await Promise.all([
    readFile(path.join(skillRoot, 'SKILL.md'), 'utf8'),
    readFile(path.join(skillRoot, 'agents/openai.yaml'), 'utf8'),
    readFile(path.join(skillRoot, 'evals/evals.json'), 'utf8'),
  ]);

  assert.match(yaml, /allow_implicit_invocation:\s*false/u);
  assert.match(skill, /codex-pair/u);
  assert.match(skill, /static-reviewer/u);
  assert.match(skill, /gpt-6\.3-astra/u);
  assert.match(skill, /reasoning_effort:\s*"max"/u);
  assert.match(skill, /Codex CLI（gpt-6\.3-astra \/ max）/u);
  assert.match(skill, /只做静态审查/u);
  assert.match(skill, /当前 agent 降级审查/u);
  assert.doesNotMatch(skill, /gpt-6-astra/u, 'old model gpt-6-astra must be upgraded to gpt-6.3-astra');
  assert.doesNotMatch(skill, FORBIDDEN_DRIVER_TERMS);
  assert.doesNotMatch(evals, FORBIDDEN_DRIVER_TERMS);
});
