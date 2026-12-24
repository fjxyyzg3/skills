import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FORBIDDEN_DRIVER_TERMS = /\b(?:AGY|Antigravity|Gemini|Claude)\b/iu;

test('implement skill references packaged plan validator and testing anti-patterns reference', async () => {
  const skill = await readFile(path.join(skillRoot, 'SKILL.md'), 'utf8');
  assert.match(skill, /scripts\/validate-plan\.mjs/u, 'SKILL.md must reference scripts/validate-plan.mjs');
  assert.match(skill, /references\/testing-anti-patterns\.md/u, 'SKILL.md must reference references/testing-anti-patterns.md');
  await access(path.join(skillRoot, 'scripts/validate-plan.mjs'));
  await access(path.join(skillRoot, 'references/testing-anti-patterns.md'));
  await access(path.join(skillRoot, 'evals/evals.json'));
});

test('the handoff retains its owner, Git stages and terminal boundary', async () => {
  const text = await readFile(path.join(skillRoot, 'SKILL.md'), 'utf8');
  const section = text.slice(text.indexOf('## 阶段 4'));
  for (const token of ["finalize", "blocked", "complete"]) {
    const check = (excerpt) => assert.match(excerpt, new RegExp('\\b' + token + '\\b', 'u'), 'restore handoff field ' + token);
    check(section);
    assert.throws(() => check(section.replaceAll(token, 'omitted')), assert.AssertionError);
  }
});

test('implement skill integrates stage-4 codex-pair code-blind-reviewer with verification, 1-round cap, and Driver neutrality', async () => {
  const skill = await readFile(path.join(skillRoot, 'SKILL.md'), 'utf8');
  const stage4 = skill.slice(skill.indexOf('## 阶段 4'));
  assert.match(stage4, /codex-pair/u);
  assert.match(stage4, /code-blind-reviewer/u);
  assert.match(stage4, /Codex 异构审查/u);
  assert.match(stage4, /最多\s*1\s*轮/u);
  assert.match(stage4, /降级/u);
  assert.doesNotMatch(skill, FORBIDDEN_DRIVER_TERMS);
});
