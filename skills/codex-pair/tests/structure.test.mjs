import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FORBIDDEN_DRIVER_TERMS = /\b(?:AGY|Antigravity|Gemini|Claude)\b/iu;

test('codex-pair packages script, role prompts, manual-only policy, and fixed read-only flags', async () => {
  const [skill, yaml, prompts] = await Promise.all([
    readFile(path.join(skillRoot, 'SKILL.md'), 'utf8'),
    readFile(path.join(skillRoot, 'agents/openai.yaml'), 'utf8'),
    readFile(path.join(skillRoot, 'references/role-prompts.md'), 'utf8'),
  ]);

  await access(path.join(skillRoot, 'scripts/run-codex.mjs'));
  assert.match(yaml, /allow_implicit_invocation:\s*false/u, 'codex-pair must disable implicit auto-invocation');
  assert.match(skill, /scripts\/run-codex\.mjs/u);
  assert.match(skill, /references\/role-prompts\.md/u);
  assert.match(skill, /gpt-6\.3-astra/u);
  assert.match(skill, /--effort max/u);
  assert.match(skill, /-s read-only/u);
  assert.match(skill, /--ephemeral/u);
  assert.match(skill, /--no-read-memories/u);

  for (const role of ['spec-challenger', 'debug-consultant', 'code-blind-reviewer', 'static-reviewer']) {
    assert.match(skill, new RegExp(`\\b${role}\\b`, 'u'), `SKILL.md must document role ${role}`);
    assert.match(prompts, new RegExp(`\\b${role}\\b`, 'u'), `role-prompts.md must include template for ${role}`);
  }
});

test('codex-pair prose and project wiki remain Driver-identity neutral and cover inline_proposal fallback', async () => {
  const prompts = await readFile(path.join(skillRoot, 'references/role-prompts.md'), 'utf8');
  assert.match(prompts, /inline_proposal/u, 'spec-challenger must support inline_proposal for non-spec scope flow');
  assert.match(prompts, /过度设计/u);

  const repoRoot = path.resolve(skillRoot, '../..');
  for (const absPath of [
    path.join(skillRoot, 'SKILL.md'),
    path.join(skillRoot, 'agents/openai.yaml'),
    path.join(skillRoot, 'references/role-prompts.md'),
    path.join(repoRoot, 'docs/wiki/codex-pair.md'),
    path.join(repoRoot, 'docs/wiki/wiki.md'),
  ]) {
    const content = await readFile(absPath, 'utf8');
    assert.doesNotMatch(
      content,
      FORBIDDEN_DRIVER_TERMS,
      `${absPath} must not hardcode a specific Driver identity or host product name`,
    );
  }
});
