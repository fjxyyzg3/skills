# 主 Agent 与 Codex CLI 结对编程 Skills 改造 Implementation Plan

> **For agentic workers:** REQUIRED SKILL: Use implement to execute this plan task-by-task. Respect the handed-off git_state: inherit prepared, otherwise prepare; use git-workflow for checkpoint/finalize. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 `skills/` 下建立 Driver 身份中立的 `codex-pair` 底层只读调度 Skill，并将方案挑刺、疑难会诊、实现后异构盲审与独立审查统一集成到 `scope`、`debug`、`implement`、`review-spec`、`review-code` 五个核心工程 Skill 中。

**Scope Source:** `docs/scope/2026-12-24-codex-pair-skills.md`（已批准 2026-12-24）

**Architecture:** 新增 `skills/codex-pair/` 作为单一执行器与角色协议层，提供零外部依赖的跨平台 ESM 脚本 `scripts/run-codex.mjs`，固定向 `codex exec` 传入 `-m gpt-6.3-astra --effort max -s read-only --ephemeral --no-read-memories -C <cwd> -o <tmpOut> -` 并返回结构化 Fail-open JSON；五个工程 Skill 仅编排各自阶段的触发条件、隔离输入、实证核实与最多 1 轮闭环规则，并保持 `auto-using-skills` 主路由与所有既有单测零回归。

**Tech Stack:** Node.js ESM (`node:test`, `node:child_process`, `node:fs/promises`, `node:os`), Codex CLI (`codex exec`), Markdown Skills, YAML (`agents/openai.yaml`).

**Verification:** `node --test skills/codex-pair/tests/*.test.mjs skills/auto-using-skills/tests/*.test.mjs skills/scope/tests/*.test.mjs skills/debug/tests/*.test.mjs skills/implement/tests/*.test.mjs`、`node skills/wiki/scripts/wiki-tool.mjs validate docs/wiki`、Driver 中立性扫描与 `scripts/run-codex.mjs` 本机只读冒烟检查。

---

### Task 1: 构建共享底层 Skill `codex-pair`（脚本、协议与单测）

**Files:**
- Create: `skills/codex-pair/SKILL.md`
- Create: `skills/codex-pair/agents/openai.yaml`
- Create: `skills/codex-pair/references/role-prompts.md`
- Create: `skills/codex-pair/scripts/run-codex.mjs`
- Create: `skills/codex-pair/tests/run-codex.test.mjs`
- Create: `skills/codex-pair/tests/structure.test.mjs`
- Test/Verify: `node --test skills/codex-pair/tests/*.test.mjs`

**Acceptance:** `run-codex.mjs` 固定构造 `gpt-6.3-astra` + `max` + `-s read-only --ephemeral --no-read-memories` 参数，无损透传多行中文提示词，对五类故障（未安装、认证失败、超时、非零退出、空输出）返回结构化 Fail-open JSON 并彻底清理临时目录；`SKILL.md` 与参考文档保持 Driver 身份中立且配置 `allow_implicit_invocation: false`。

- [x] **Step 1 (RED):** 先编写 `skills/codex-pair/tests/run-codex.test.mjs` 与 `skills/codex-pair/tests/structure.test.mjs`（覆盖固定 CLI 参数、stdin / `--prompt-file` 多行中文传递、五类故障分类、临时目录零残留、Driver 身份中立性及 `allow_implicit_invocation: false`），运行 `node --test skills/codex-pair/tests/*.test.mjs` 确认因模块与文件尚未创建而失败。
- [x] **Step 2 (GREEN):** 实现 `skills/codex-pair/scripts/run-codex.mjs`、`skills/codex-pair/SKILL.md`、`skills/codex-pair/agents/openai.yaml` 与 `skills/codex-pair/references/role-prompts.md`。
- [x] **Step 3 (Verify & Refactor):** 运行 `node --test skills/codex-pair/tests/*.test.mjs` 与 `node --test skills/auto-using-skills/tests/routing-integrity.test.mjs`，确认全部测试通过且无临时目录残留，整理代码细节后复测。
- [x] **Step 4 (Checkpoint):** 通过 `git-workflow` 对 `skills/codex-pair/` 执行 checkpoint 提交，记录 commit hash 与 subject。

---

### Task 2: 改写 `scope`、`debug`、`implement` 接入分级 Codex 协作

**Files:**
- Modify: `skills/scope/SKILL.md`
- Modify: `skills/debug/SKILL.md`
- Modify: `skills/implement/SKILL.md`
- Modify: `skills/scope/tests/structure.test.mjs`
- Modify: `skills/debug/tests/structure.test.mjs`
- Modify: `skills/implement/tests/structure.test.mjs`
- Test/Verify: `node --test skills/scope/tests/*.test.mjs skills/debug/tests/*.test.mjs skills/implement/tests/*.test.mjs`

**Acceptance:** `scope` 在落 spec 校验后、提交审阅前自动触发 `codex-pair`（`spec-challenger`）并定义事实修正/取舍呈交与降级披露（轻量按需）；`debug` 在多轮受阻或疑难根因时按需触发 `debug-consultant` 且坚持假设须实证；`implement` 在阶段 4 本地验证通过后、`finalize` 前自动触发 `code-blind-reviewer`，包含证据核实、边界内 `P0/P1` 最多 1 轮修复复核、超边界或未收敛 `P0` 交用户拍板、Fail-open 披露及完成报告“Codex 异构审查”小节；三份 Skill 均不硬编码特定 Driver 身份且原有校验与结构单测全部通过。

- [x] **Step 1 (Baseline & RED):** 运行现有 `node --test skills/scope/tests/*.test.mjs skills/debug/tests/*.test.mjs skills/implement/tests/*.test.mjs` 确认基线，在三个 `structure.test.mjs` 中补充针对 `codex-pair` 协作协议与 Driver 身份中立性的断言，运行测试确认因 Skill 尚未改写而失败。
- [x] **Step 2 (GREEN):** 按 Spec 更新 `skills/scope/SKILL.md`、`skills/debug/SKILL.md` 与 `skills/implement/SKILL.md`，保持原有硬性关口、校验脚本引用、修复契约字段与 Git 生命周期边界不变。
- [x] **Step 3 (Verify):** 运行 `node --test skills/scope/tests/*.test.mjs skills/debug/tests/*.test.mjs skills/implement/tests/*.test.mjs skills/auto-using-skills/tests/*.test.mjs`，确认全部通过。
- [x] **Step 4 (Checkpoint):** 通过 `git-workflow` 对本任务改动的三个 Skill 与单测执行 checkpoint 提交，记录 commit hash 与 subject。

---

### Task 3: 升级 `review-spec` 与 `review-code` 的 Codex CLI 只读调度

**Files:**
- Modify: `skills/review-spec/SKILL.md`
- Modify: `skills/review-spec/evals/evals.json`
- Modify: `skills/review-code/SKILL.md`
- Modify: `skills/review-code/evals/evals.json`
- Create: `skills/review-spec/tests/structure.test.mjs`
- Create: `skills/review-code/tests/structure.test.mjs`
- Test/Verify: `node --test skills/review-spec/tests/*.test.mjs skills/review-code/tests/*.test.mjs skills/auto-using-skills/tests/*.test.mjs`

**Acceptance:** `review-spec` 与 `review-code` 保持手动触发（`allow_implicit_invocation: false`）、审查契约与报告模板；非 Codex 宿主默认经 `codex-pair` 调用 `codex` CLI 只读 reviewer 并将执行方式记为 `Codex CLI（gpt-6.3-astra / max）`；Codex 宿主 `spawn_agent` 路径同步更新为 `gpt-6.3-astra` 与 `max`；失败时显式降级并标注具体失败阶段与原因；文案保持 Driver 身份中立。

- [ ] **Step 1 (RED):** 编写 `skills/review-spec/tests/structure.test.mjs` 与 `skills/review-code/tests/structure.test.mjs`，验证 `codex-pair` 调度路径、`gpt-6.3-astra` / `max` 参数、`Codex CLI（gpt-6.3-astra / max）` 执行方式、显式降级要求、手动触发策略及 Driver 身份中立性，运行测试确认尚未改写前失败。
- [ ] **Step 2 (GREEN):** 更新 `skills/review-spec/SKILL.md`、`skills/review-spec/evals/evals.json`、`skills/review-code/SKILL.md` 与 `skills/review-code/evals/evals.json`。
- [ ] **Step 3 (Verify):** 运行 `node --test skills/review-spec/tests/*.test.mjs skills/review-code/tests/*.test.mjs skills/auto-using-skills/tests/*.test.mjs`，确认全部通过。
- [ ] **Step 4 (Checkpoint):** 通过 `git-workflow` 对 `review-spec` 与 `review-code` 的改动执行 checkpoint 提交，记录 commit hash 与 subject。

---

### Task 4: 全量回归验证、本机只读冒烟与项目 Wiki 同步

**Files:**
- Create: `docs/wiki/codex-pair.md`
- Modify: `docs/wiki/wiki.md`
- Test/Verify: `node skills/wiki/scripts/wiki-tool.mjs validate docs/wiki`
- Test/Verify: `node --test skills/codex-pair/tests/*.test.mjs skills/auto-using-skills/tests/*.test.mjs skills/scope/tests/*.test.mjs skills/debug/tests/*.test.mjs skills/implement/tests/*.test.mjs skills/review-spec/tests/*.test.mjs skills/review-code/tests/*.test.mjs`
- Test/Verify: `node skills/codex-pair/scripts/run-codex.mjs --role code-blind-reviewer --cwd .`

**Acceptance:** `docs/wiki/codex-pair.md` 准确沉淀主 Agent + Codex CLI 结对架构并保持 Driver 身份中立，`docs/wiki/wiki.md` 顶层目录同步指向该页并通过 `wiki-tool.mjs validate`；全部受影响 Skill 单测与关键词中立性扫描通过；本机执行一次真实只读 `run-codex.mjs` 冒烟/盲审调用并验证工作区无未跟踪临时文件残留。

- [ ] **Step 1 (Wiki):** 按 `wiki` skill 规范创建 `docs/wiki/codex-pair.md`（首行摘要 + H1 + 架构/角色/参数/降级约束 + 真实来源路径）并更新 `docs/wiki/wiki.md` 顶层目录，运行 `node skills/wiki/scripts/wiki-tool.mjs validate docs/wiki` 确认通过。
- [ ] **Step 2 (Full Regression & Neutrality Check):** 运行全部受影响 Skill 的 `node --test` 套件，并对全部新增/修改的 Skill 与 Wiki 文件执行 Driver 身份词（`AGY`、`Antigravity`、`Gemini`、`Claude`）扫描确认零违规。
- [ ] **Step 3 (Live Read-only Smoke & Blind Review):** 调用 `node skills/codex-pair/scripts/run-codex.mjs` 对本次实现执行真实只读冒烟/异构盲审，检查结构化 JSON 输出与 `git status -sb` 确认目标工作区零临时文件污染；若 Codex 提出实质 `P0/P1`，按 Spec 核实、修复、重跑验证并最多复核 1 轮。
- [ ] **Step 4 (Checkpoint & Finalize):** 通过 `git-workflow` 提交 Wiki 及任何复核修复变更的 checkpoint，随后按偏好执行 `git-workflow finalize`（同步、push、合入干净 `main`、push `main` 并清理 worktree 与分支）。
