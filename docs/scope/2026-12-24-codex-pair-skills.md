> 由 scope skill 于 2026-12-24 生成
> 状态：已批准 2026-12-24
> 读者：实施 Agent 与审阅者

# 主 Agent 与 Codex CLI 结对编程 Skills 改造

## 目标

当前 `skills/` 下的工程工作流 Skill（`scope`、`debug`、`implement`、`review-spec`、`review-code`）默认按单 Agent 工作流设计，且 `review-spec` / `review-code` 在非 Codex 宿主下只能回退到同源 subagent，无法发挥异构模型对抗校验的优势。本次改造在保持**主 Agent（Driver）身份中立**的前提下，明确主 Agent 独占文件修改、验证执行与 Git 生命周期，并通过 `codex` CLI 固定接入只读、上下文隔离的 Codex（Navigator / Adversarial Reviewer），将方案挑刺、疑难会诊、实现后盲审与独立审查统一落地到 `skills/` 体系中。

## 决策基线

### 需求决策

- **角色分工与 Driver 身份中立**：
  - 最终 Skill 文案、提示词模板与 Wiki 均**不预设 Driver 的具体宿主或模型身份**（统一表述为“主 Agent”或“Driver”），确保 Skill 可在任意支持终端调用 `codex` CLI 的宿主中通用。
  - 主 Agent 担任 Driver，独占工作区文件修改、测试/构建验证与 `git-workflow` 生命周期。
  - Codex 固定担任 Navigator / Adversarial Reviewer，仅执行只读分析、挑刺、会诊与审查建议，禁止直接修改任何仓库文件或执行 Git 写入操作。
- **覆盖范围与分级接入**：
  - 新增底层共享 Skill `codex-pair`，承载 `codex` CLI 统一调度能力与角色隔离协议；保持 `auto-using-skills` 的 10 条主路由、优先级及手动触发护栏不变。
  - `scope`：落 spec 路径在生成并校验待审 spec 后、交用户审阅前自动调用 Codex 做方案挑刺；不落 spec 的轻量方案按需触发。
  - `debug`：由主 Agent 主导复现与假设验证，仅在多轮假设受阻、复杂并发/底层疑难根因或需独立反例时按需调用 Codex 会诊。
  - `implement`：阶段 4 完成全部本地验证后、`git-workflow finalize` 前自动调用 Codex 对 `source` 与本次实际变更做上下文隔离的异构盲审。
  - `review-spec` 与 `review-code`：保持手动点名触发（`allow_implicit_invocation: false`），在非 Codex 宿主下默认通过 `codex-pair` 调度 Codex 只读 reviewer；保留 Codex 宿主原生 `spawn_agent` 兼容路径。
- **核实、闭环与分歧裁决**：
  - 主 Agent 对 Codex 输出的每条 Finding 必须基于代码、文档或测试事实独立核实，不盲从，采纳与反驳均须留存依据。
  - `implement` 收尾盲审中，确属实且不改变 `source` 决策边界与修复范围的 `P0 / P1`，由主 Agent 直接修复并重跑相关验证，再执行最多 1 轮 Codex 复核；若涉及需求/技术决策变更、扩大范围，或 1 轮复核后仍存在未解决 `P0`，则停止自动收尾并汇总双方论据交用户拍板。
  - `scope` 方案挑刺中，客观事实错误、遗漏的明显边界或文档内部矛盾由主 Agent 直接修正后再提交审阅；涉及产品或架构取舍的分歧保留双方观点一并交用户决策。
- **失败降级（Fail-open）**：当 `codex` CLI 未安装、登录认证失效、网络异常、超时或进程异常退出时，捕获具体失败阶段与原因，在待审 spec 汇报、审查报告或完成报告中显式披露“未完成 Codex 异构审查/会诊（原因：…）”，严禁静默跳过，也不阻断主流程推进。
- **明确不做**：不在最终 Skill 文案中绑定任何特定 Driver 名称或宿主产品名；不引入双写者并发改代码或多模型 worktree 并行开发；不改动 `git-workflow`、`git-check`、`handoff`、`wiki`、`write-doc`、`zoom-out`、`pubwiki-*`、`pubgemini-notebook` 的核心流程；不将 `review-spec`、`review-code` 或 `codex-pair` 设为 `auto-using-skills` 的自动路由目标。

### 技术决策

- **固定模型与推理强度**：通过 `codex` CLI 调度时固定使用模型 `gpt-6.3-astra` 与推理强度 `--effort max`；兼容保留的 Codex 宿主 `spawn_agent` 路径同步更新为 `model: "gpt-6.3-astra"` 与 `reasoning_effort: "max"`。
- **统一底层封装**：新建共享 Skill `skills/codex-pair/`，内置跨平台 Node 执行脚本 `scripts/run-codex.mjs` 及对应自动化单测，作为全部 5 个工程 Skill 的单一调用入口与参数真相源；同时在各调用方 Skill 中保留直调命令兜底说明。
- **单写者与上下文隔离强制参数**：脚本固定调用 `codex exec` 并显式传入 `-m gpt-6.3-astra --effort max -s read-only --ephemeral --no-read-memories -C <repoRoot> -o <tmpOutFile> -`（目标目录非 Git 仓库时附加 `--skip-git-repo-check`），显式覆盖本机 Codex `config.toml` 可能启用的 `danger-full-access` 与 `memories`。不使用 `codex review` 子命令，以保证支持 `-s read-only`、`-C`、`-o` 与 stdin 隔离输入。
- **跨平台安全 I/O 与无污染清理**：提示词经 stdin 传入以避免 Windows PowerShell 多行中文转义失真；最终回复写入系统临时目录文件（`-o`）并在读取后于 `finally` 中无条件清理，不在目标仓库或 worktree 内留下临时文件。
- **沙箱边界**：若宿主终端默认在无网络/受限沙箱中运行，调用 `run-codex.mjs` 时仅对该 CLI 命令本身放开网络与本机认证访问；Codex 子进程自身始终严格受 `-s read-only` 约束。

## 设计视图

### 功能设计

#### 1. 共享协作层 `codex-pair`
- 设为手动/内部协作 Skill（`agents/openai.yaml` 中 `allow_implicit_invocation: false`），不抢占常规任务的自动路由；用户显式点名 `$codex-pair` 或由其他工程 Skill 内部调用时生效。
- 文案保持 Driver 身份中立（使用“主 Agent”或“Driver”），仅约束 Codex 作为只读 Navigator / Adversarial Reviewer。
- 提供四种标准化只读角色协议：
  - `spec-challenger`（供 `scope` 使用）：接收 spec 路径、仓库根路径、已确认需求摘要与证据边界，挑战问题定义、隐藏边界、过度设计、仓库事实冲突与更简替代路径，按 `P0 / P1 / P2` 输出 Findings、证据缺口与分歧点。
  - `debug-consultant`（供 `debug` 使用）：接收最小复现信号、精确错误/调用栈、相关代码路径与已排除假设，给出独立根因假设、可证伪预测或反例，不直接修改代码。
  - `code-blind-reviewer`（供 `implement` 使用）：接收 `source`（spec 路径或已确认对话/修复契约）、仓库/worktree 根路径、本次实现的 commits 与本地改动范围及证据边界，脱离主 Agent 推理辩护独立审查 Spec 完成度、功能正确性、边界/并发隐患与测试缺口，按 `P0 / P1 / P2` 输出。
  - `static-reviewer`（供 `review-spec` / `review-code` 使用）：严格透传两个手动审查 Skill 各自的审查契约与 `<REVIEWER-SUBAGENT-STOP>` 输出边界（`review-code` 场景明确禁止运行任何测试/构建/lint 命令），只返回 Findings、证据缺口与总体建议。

#### 2. 主流程 Skill 的协同行为
- **`scope`**：
  - 阶段 1 探索、逐题澄清与阶段 2 合并确认出口不变。
  - 出口 A（落 spec）：`validate-spec.mjs` 校验通过后、请用户审阅前，自动触发 `codex-pair`（`spec-challenger`）做一轮方案挑刺；主 Agent 基于代码/文档事实逐条核实，直接修正客观事实错误、明显遗漏边界或内部矛盾并重跑 `validate-spec.mjs`；对产品/架构取舍分歧不擅自定夺，整理双方论据随待审 spec 一并交给用户。若 Codex 调用失败，在提交审阅的消息中显式注明降级原因。
  - 出口 B（不落 spec）：默认不强制调用 Codex，仅在高风险/跨模块疑虑或用户要求时按需调用。
- **`debug`**：
  - 保持“先复现 → 追根因 → 给方案 → 等确认 → 交 `implement`”硬性闸门与修复契约校验不变。
  - 在第 3–4 步（追根因与验证假设）中，若连续 2 轮核心假设未命中、涉及复杂并发/状态机/底层语义或需反例交叉检验，可按需调用 `codex-pair`（`debug-consultant`）获取第二意见；Codex 给出的假设必须经主 Agent 实证验证通过后才可计入诊断结论，严禁将 Codex 推断直接写成已证实根因。调用失败时显式记录降级原因并由主 Agent 继续调查。
- **`implement`**：
  - 阶段 1–3 与测试先行验证契约由主 Agent 独占执行，单写者原则不变。
  - 阶段 4 在完成全部 `source` 验收与本地验证后、`git-workflow finalize` 前，自动调用 `codex-pair`（`code-blind-reviewer`）执行异构盲审。
  - 主 Agent 对每条 Finding 进行代码/测试实证核实：
    - 确属实且在 `source` 决策边界内的 `P0 / P1` → 主 Agent 直接修复、重跑相关验证与回归，再触发最多 1 轮 Codex 复核（聚焦已改代码与未结 Finding）。
    - 涉及改变需求/技术决策、扩大范围或 1 轮复核后仍未收敛的 `P0` → 不以 `complete` finalize，汇总双方论据与证据交用户决策（按真实状态停下或 `awaiting_review` / `blocked` 处理）。
    - 经证据证伪的误报或非阻塞 `P2` → 记录反驳或后续建议，正常推进 `finalize`。
    - CLI 调用失败 → 显式降级不阻断，在完成报告中标注失败阶段与具体原因。
  - 阶段 4 完成报告新增“Codex 异构审查”小节，汇报执行状态（通过/降级及原因）、Finding 核实与处理清单及复核结果。
- **`review-spec` 与 `review-code`**：
  - 保留手动点名触发约束、审查契约、报告模板与主 Agent / reviewer 输出边界。
  - 在非 Codex 宿主下，默认经 `codex-pair` 调度 `codex` CLI 只读 reviewer，并将执行方式记为 `Codex CLI（gpt-6.3-astra / max）`；在 Codex 宿主下继续使用 `spawn_agent` 并更新为 `model: "gpt-6.3-astra"`、`reasoning_effort: "max"`。
  - 委派或 CLI 执行失败时降级由当前 Agent 审查，并明确写清实际失败阶段与原因。

### 技术设计

#### 整体方案

系统采用“单一底层执行器 + 多 Skill 角色协议”分层架构：

- **执行层（`skills/codex-pair/scripts/run-codex.mjs`）**：无外部 npm 依赖，纯 Node.js ESM 模块，导出可单测的纯函数（参数构造、错误分类、执行器）与 CLI 入口。负责组装固定只读参数、以子进程启动 `codex exec`、通过 stdin 写入隔离 prompt、强制超时终止、回收 `-o` 输出文件并清理临时目录、向 stdout 打印统一 JSON 结果。
- **协议层（`skills/codex-pair/SKILL.md` 与角色参考模板）**：定义 Driver 身份中立的职责边界、输入裁剪清单（禁止传入主 Agent 推理辩护与无关会话流水）、统一 `P0 / P1 / P2` Finding 输出格式、核实与最多 1 轮收敛规则以及 Fail-open 降级披露格式。
- **编排层（5 个工程 Skill 的 `SKILL.md` 及相关 `evals` / `tests`）**：各 Skill 只保留自身阶段的触发时机、输入组装边界、核实与闭环动作，不重复维护底层 CLI 细节，不硬编码特定 Driver 身份，同时确保所有既有结构单测与 `auto-using-skills` 路由完整性单测继续通过。

#### 关键结构

`scripts/run-codex.mjs` CLI 接口与输出结构：

- **输入参数**：
  - `--cwd <path>`：目标仓库或 worktree 绝对路径（默认当前工作目录）。
  - `--role <spec-challenger|debug-consultant|code-blind-reviewer|static-reviewer|custom>`：本次调用角色标识（用于元数据记录与校验）。
  - `--prompt-file <path>`：可选提示词文件路径；未提供时从 stdin 读取 UTF-8 提示词。
  - `--model <id>`：默认 `gpt-6.3-astra`。
  - `--effort <level>`：默认 `max`。
  - `--timeout-ms <ms>`：默认 `300000`（5 分钟），超时后终止子进程并返回 `status: "timeout"`。
  - `--skip-git-repo-check`：可选，目标目录非 Git 仓库时透传。
  - `--codex-bin <cmd>`：可选，默认 `codex`（便于单测注入 mock 可执行文件）。
- **固定强制传给 `codex exec` 的参数**：
  `['exec', '-m', model, '--effort', effort, '-s', 'read-only', '--ephemeral', '--no-read-memories', '-C', cwd, '-o', tmpOutPath, '-']`（按需追加 `--skip-git-repo-check`）。
- **结构化 JSON 输出（stdout）**：
  ```json
  {
    "ok": true,
    "status": "ok | unavailable | auth_error | timeout | exec_error | empty_output",
    "role": "code-blind-reviewer",
    "model": "gpt-6.3-astra",
    "effort": "max",
    "exitCode": 0,
    "failureStage": null,
    "error": null,
    "output": "<Codex 最终消息正文>",
    "stderr": "<必要错误摘要>",
    "durationMs": 12345
  }
  ```
- **错误分类规则**：
  - 子进程 `ENOENT` / 找不到命令 → `status: "unavailable"`, `failureStage: "spawn"`。
  - 超时终止 → `status: "timeout"`, `failureStage: "timeout"`。
  - 非零退出且 stderr 命中认证/登录错误特征 → `status: "auth_error"`, `failureStage: "auth"`；其余非零退出 → `status: "exec_error"`, `failureStage: "exec"`。
  - 退出码为 0 但 `-o` 文件缺失或为空 → `status: "empty_output"`, `failureStage: "output"`。

#### 实现流程

1. **隔离输入组装（主 Agent 侧）**：调用方 Skill 按对应角色清单组装精简 prompt（只含目标/契约、绝对路径、变更范围或复现信号与证据边界，剥离主 Agent 推理辩护与会话历史），避免把历史猜测喂给 Codex。
2. **只读执行（`run-codex.mjs`）**：
   - 在 `os.tmpdir()` 下创建唯一临时目录并设定 `-o <tmpDir>/last-message.md`。
   - 启动 `codex exec ... -` 并将 prompt 写入 stdin 后关闭 stdin。
   - 在超时阈值内等待进程退出；超时则终止进程树。
   - 读取 `last-message.md`（存在且非空则作为 `output`），并在 `finally` 中递归删除临时目录。
   - 输出单段结构化 JSON；无论成功或失败均提供明确 `status`、`failureStage` 与 `error`（成功返回码 0，失败返回非零码并仍输出完整 JSON 供调用方解析降级原因）。
3. **核实与收敛（主 Agent 侧）**：
   - 若 `ok === false`：记录 `status / failureStage / error`，按 Fail-open 规则在报告或待审消息中显式披露，不静默忽略。
   - 若 `ok === true`：主 Agent 逐条对照代码、文档或测试事实核实 Findings。
     - `scope`：修正事实错误与遗漏边界 → 重跑 `validate-spec.mjs` → 附带未决取舍分歧交用户审阅。
     - `debug`：把 Codex 建议转化为可证伪假设，按原规则单变量实证。
     - `implement`：修复决策边界内确属实的 `P0 / P1` → 重跑验证与回归 → 最多追加 1 轮复核 → 无未结 `P0` 后进入 `git-workflow finalize`；若触及决策边界或 1 轮后仍存在未解决 `P0`，暂停并呈交双方证据由用户拍板。
     - `review-spec` / `review-code`：主 Agent 将 reviewer 返回的 Findings、证据缺口和总体建议包装为完整报告并标注 `执行方式：Codex CLI（gpt-6.3-astra / max）`。

### 预估改动面

- **新增模块**：`skills/codex-pair/`（含 `SKILL.md`、`agents/openai.yaml`、角色提示词参考、`scripts/run-codex.mjs` 与 `tests/` 自动化单测）。
- **工程 Skill 改写**：`skills/scope/`、`skills/debug/`、`skills/implement/`、`skills/review-spec/`、`skills/review-code/` 下的 `SKILL.md` 及受影响的 `evals/`、`tests/`。
- **兼容性核查**：保持 `skills/auto-using-skills/` 及其路由单测无回归，运行仓库内全部受影响 Skill 的 Node 测试套件。
- **Wiki 同步目标**：新建 `docs/wiki/codex-pair.md` 沉淀主 Agent + Codex CLI 结对分工架构与调用契约，并更新 `docs/wiki/wiki.md` 顶层目录索引（于 `implement` 阶段 4 实施验证完成后按实际结果同步）。

## 验收

- Driver 身份中立性 → 新增及改写的全部 Skill 文案、参考模板与 Wiki 中均不硬编码特定 Driver 名称或宿主产品名（如 `AGY`、`Antigravity`、`Gemini`、`Claude`），仅约束主 Agent（Driver）与 Codex（Navigator / Adversarial Reviewer）的分工边界；以全文关键词扫描与 `codex-pair` 结构单测断言为证据。
- `codex-pair` 参数与沙箱强约束 → `run-codex.mjs` 构造的 `codex exec` 命令始终显式包含 `-m gpt-6.3-astra`、`--effort max`、`-s read-only`、`--ephemeral`、`--no-read-memories`、`-C <cwd>`、`-o <tmpOut>` 与 `-`，且进程结束后不残留临时文件；以 `skills/codex-pair/tests/` 自动化单测全部通过为证据。
- `codex-pair` 跨平台 I/O 与 Fail-open 失败分类 → 多行中文提示词可经 stdin 或 `--prompt-file` 无损传递，且在命令不存在、认证失败、超时、非零退出、空输出五类故障下均返回结构化 JSON（含明确 `status`、`failureStage` 与 `error`）并完成临时目录清理；以 `skills/codex-pair/tests/` 故障注入单测全部通过为证据。
- 5 个核心工程 Skill 协作协议完整落地 → `scope`（落 spec 自动挑刺、轻量按需、事实修正与取舍呈交）、`debug`（受阻按需会诊且假设须实证）、`implement`（阶段 4 收尾前上下文隔离盲审、证据核实、边界内 `P0/P1` 最多 1 轮修复复核、超边界或未收敛 `P0` 交用户、完成报告含审查小节）、`review-spec` 与 `review-code`（非 Codex 宿主默认走 `codex-pair` 并记 `Codex CLI（gpt-6.3-astra / max）`，Codex 宿主同步为 `gpt-6.3-astra / max`，失败显式降级）均已准确写入各自 `SKILL.md`；以文档核查与对应 Skill 结构单测通过为证据。
- 既有 Skill 护栏与路由完整性零回归 → `auto-using-skills` 的 10 条主路由、`codex-pair` / `review-spec` / `review-code` 的手动触发限制，以及 `scope` / `debug` / `implement` 既有契约与校验脚本均未破坏；以运行 `auto-using-skills`、`scope`、`debug`、`implement` 及 `codex-pair` 全部 `node --test` 套件通过为证据。
- 本机端到端只读冒烟验证 → 使用 `scripts/run-codex.mjs` 对仓库执行一次真实只读 `codex exec` 冒烟调用（或在本机不可达时验证真实降级 JSON 输出与仓库工作区零污染），确认 `git status` 无新增未跟踪临时文件；以实际命令输出与 `git status -sb` 结果为证据。
- 项目 Wiki 同步 → `docs/wiki/codex-pair.md` 创建且符合首行摘要规范，`docs/wiki/wiki.md` 顶层目录同步指向该页；以 `wiki` 校验与文件内容核查为证据。
