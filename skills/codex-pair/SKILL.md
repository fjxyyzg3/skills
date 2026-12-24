---
name: codex-pair
description: Invoke Codex CLI as a read-only, context-isolated Navigator and Adversarial Reviewer (gpt-6.3-astra / max effort) for spec challenges, bug consultation, implementation blind review, and static reviews. Used internally by engineering workflow skills or when explicitly requested by the user.
---

# codex-pair

把当前主 Agent（Driver）与 Codex CLI（Navigator / Adversarial Reviewer）组织成“单写者执行 + 异构只读审校”结对协作。本 Skill 不预设主 Agent 的具体宿主或模型身份，只约束 Codex 固定以只读、上下文隔离方式提供第二视角。

## 核心铁律

1. **单写者原则**：只有主 Agent 修改仓库文件、运行测试/构建验证并管理 `git-workflow`；Codex 始终在 `-s read-only` 沙箱内运行，禁止修改任何文件或执行 Git 写入操作。
2. **上下文隔离**：传给 Codex 的提示词只包含目标/契约、绝对路径、变更范围或复现信号及已知证据边界，剥离主 Agent 的中间推理辩护、历史猜测与个人记忆（固定附加 `--ephemeral --no-read-memories`），防止趋同误判。
3. **证据裁决与场景授权边界**：主 Agent 必须用代码、文档或测试事实逐条核实 Codex 的 Finding（不盲从，采纳与反驳均留依据）；自动修改权限严格按调用方场景限定——仅 `implement` 收尾盲审可对 `source` 决策边界内确属实的 `P0 / P1` 直接修复、重跑验证并最多复核 1 轮，`scope` 仅直接修正客观事实错误或明显遗漏后重跑校验，`debug` 须先单变量实证并等待用户批准修复方案，`review-spec` / `review-code` 仅输出建议不修改文件。涉及需求/架构取舍或 `implement` 1 轮复核后仍未收敛的 `P0`，汇总双方论据交用户拍板。
4. **Fail-open 显式降级**：`codex` CLI 不可用、未登录、网络失败、超时或返回空输出时，捕获具体失败阶段与原因并在交付/审阅消息中显式披露“未完成 Codex 异构审查/会诊（原因：…）”，严禁静默跳过，也不阻断主流程。

## 统一调用接口

优先调用内置跨平台脚本（零外部依赖，自动经 stdin 传多行中文提示词、将 `-o` 写入系统临时目录并在结束后清理，不污染目标仓库工作区）：

```bash
node <codex-pair-skill>/scripts/run-codex.mjs \
  --cwd <repo-or-worktree-abs-path> \
  --role <spec-challenger|debug-consultant|code-blind-reviewer|static-reviewer|custom> \
  --prompt-file <optional-temp-prompt-file>
```

不提供 `--prompt-file` 时从 stdin 读取提示词。目标目录不是 Git 仓库时追加 `--skip-git-repo-check`。

- **固定底层命令**：
  `codex exec -m gpt-6.3-astra --effort max -s read-only --ephemeral --no-read-memories -C <cwd> -o <tmpOut> -`
  （四个标准工程角色在脚本中锁定 `gpt-6.3-astra` 与 `max`，拒绝不符覆盖；仅 `--role custom` 允许覆盖模型或推理强度。）
- **双超时保护**：默认总超时 `1800000ms`（30 分钟，`--timeout-ms`）+ 无输出空闲超时 `300000ms`（5 分钟，`--idle-timeout-ms`），两者均接受 `(0, 2147483647]` 范围内的有限正毫秒数（`0` 不禁用超时），以先触发者为准。子进程在 `stdout` 或 `stderr` 产生任意新输出时自动重置空闲计时器，既避免大型仓库多轮审查被提前终止，也能快速回收真正卡死的进程。
- **兜底直调**：若环境无法定位 `scripts/run-codex.mjs`，可直接运行上述 `codex exec` 命令（显式保留全部固定参数，并在读取 `<tmpOut>` 后清理临时文件）。
- **宿主沙箱说明**：若宿主终端默认在无网络或受限沙箱中执行，仅对该单条 CLI 调用放开网络与本机 Codex 认证访问；Codex 子进程自身仍由 `-s read-only` 严格限制只读。

## 结构化返回与失败分类

`scripts/run-codex.mjs` 向 stdout 输出单个 JSON 对象：

- `ok`: `true | false`
- `status`: `ok | unavailable | auth_error | timeout | exec_error | empty_output`
- `failureStage`: `null | input | spawn | auth | timeout | exec | output`
- `model` / `effort`: 标准角色固定为 `gpt-6.3-astra` / `max`
- `output`: Codex 最终回复正文
- `error` / `stderr`: 失败时的具体原因与有界错误摘要（成功时 `stderr` 为空），用于显式降级披露
- `cleanupError`: 系统临时目录清理失败时的残留错误说明（正常清理为 `null`）

## 角色协议与提示词模板

调用前按场景选择角色，并读取 [角色提示词参考](references/role-prompts.md) 组装隔离输入：

| 角色 | 典型调用方 | 隔离输入 | 预期输出 |
| --- | --- | --- | --- |
| `spec-challenger` | `scope` | `spec_path`（落 spec）或 `inline_proposal`（不落 spec）二选一、仓库根目录、已确认需求摘要、证据边界 | `P0/P1/P2` Findings（含过度设计与更简替代路径）、证据缺口、需用户拍板的取舍分歧 |
| `debug-consultant` | `debug` | 最小复现信号、精确错误/调用栈、相关文件路径、已排除假设 | 独立根因假设、可证伪预测或反例（不写代码） |
| `code-blind-reviewer` | `implement` | `source`（spec 路径或确认契约）、仓库/worktree 根目录、commits 与本地改动范围、证据边界 | `P0/P1/P2` Findings（含 Spec 完成度/边界 Bug/并发与测试缺口）、证据缺口 |
| `static-reviewer` | `review-spec` / `review-code` | 对应审查 Skill 规定的输入与 `<REVIEWER-SUBAGENT-STOP>` 契约 | 仅返回 Findings、证据缺口与总体建议（`review-code` 严禁运行验证命令） |
