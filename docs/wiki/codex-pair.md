> 摘要：沉淀主 Agent（Driver）与 Codex CLI（只读 Navigator / Adversarial Reviewer）结对协作架构、角色边界、固定 CLI 参数与 Fail-open 降级约定。

# 主 Agent 与 Codex CLI 结对协作架构

## 角色边界与核心原则

本仓库的工程研发 Skill 采用**单写者执行 + 异构只读审校**的结对架构，且所有 Skill 文案与模板均保持 **Driver 身份中立**（不预设具体宿主或主 Agent 模型身份）：

- **主 Agent（Driver）**：独占工作区文件修改、测试/构建验证以及 `git-workflow` 生命周期管理。
- **Codex CLI（Navigator / Adversarial Reviewer）**：固定作为只读、上下文隔离的第二视角，负责方案挑刺、疑难会诊、实现后盲审与独立静态审查，严禁直接修改文件或执行 Git 写入操作。

三条执行约束：
1. **上下文隔离**：向 Codex 仅传契约/Spec、绝对路径、变更范围或复现信号与证据边界，不传递主 Agent 的中间推理辩护与个人记忆。
2. **证据裁决与收敛上限**：主 Agent 必须基于代码、文档或测试事实逐条核实 Finding；边界内确属实的 `P0 / P1` 修复重验后最多复核 1 轮；涉及需求/架构取舍或 1 轮后仍未收敛的 `P0` 交由用户拍板。
3. **Fail-open 显式降级**：`codex` CLI 不可用、认证失败、网络异常、超时或空输出时，必须如实披露失败阶段与原因，严禁静默跳过，也不阻断主流程。

## 统一底层执行层（`codex-pair`）

共享 Skill [codex-pair](../../skills/codex-pair/SKILL.md) 配置为手动/内部协作 Skill（`allow_implicit_invocation: false`），不改动 `auto-using-skills` 的 10 条主路由。

统一执行脚本 [run-codex.mjs](../../skills/codex-pair/scripts/run-codex.mjs) 固定向 `codex exec` 传入以下参数，显式覆盖本机可能开启的写权限或记忆配置：

```text
codex exec -m gpt-6.3-astra --effort max -s read-only --ephemeral --no-read-memories -C <cwd> -o <tmpOut> -
```

- 提示词经 stdin 或 `--prompt-file` 传入，避免跨平台命令行转义失真。
- 最终消息写入系统临时目录（`-o`），读取后于 `finally` 清理，不向目标仓库或 worktree 写入未跟踪临时文件。
- 采用双超时保护：默认总超时上限 `30` 分钟（`--timeout-ms`，`1800000ms`）叠加无输出空闲超时 `5` 分钟（`--idle-timeout-ms`，`300000ms`），两者均接受 `(0, 2147483647]` 范围内的有限正毫秒数（`0` 不禁用超时）并以先触发者为准；子进程在 `stdout`/`stderr` 持续产生非空输出时自动重置空闲计时器，超时后尽力终止进程树（若结果返回前捕获终止错误，则在 `error` 中附加诊断信息；不保证完整回收）。
- stdout 输出统一 JSON（含 `ok`、`status`、`failureStage`、`error`、`output`、`stderr`、`durationMs`），支持 `unavailable`、`auth_error`、`timeout`、`exec_error`、`empty_output` 五类故障分类。

## 工程 Skill 分级接入总览

| Skill | 角色标识 | 触发时机 | 闭环规则 |
| --- | --- | --- | --- |
| [scope](../../skills/scope/SKILL.md) | `spec-challenger` | 落 spec 校验后、提交审阅前自动触发；不落 spec 按需 | 主 Agent 核实并直接修正客观错误/遗漏边界后重跑 `validate-spec.mjs`；取舍分歧随待审 spec 呈交用户 |
| [debug](../../skills/debug/SKILL.md) | `debug-consultant` | 连续 2 轮核心假设未命中、复杂并发/底层疑难或需反例时按需 | Codex 假设须经主 Agent 单变量实证后才可写入诊断结论 |
| [implement](../../skills/implement/SKILL.md) | `code-blind-reviewer` | 阶段 4 本地验证通过后、`git-workflow finalize` 前自动触发 | 核实每条 Finding；边界内实质 `P0/P1` 修复重验并最多复核 1 轮；超边界或未收敛 `P0` 交用户拍板；完成报告新增“Codex 异构审查”小节 |
| [review-spec](../../skills/review-spec/SKILL.md) | `static-reviewer` | 手动点名触发；非 Codex 宿主默认经 `codex-pair` | 执行方式记 `Codex CLI（gpt-6.3-astra / max）`；Codex 宿主兼容 `spawn_agent`（`gpt-6.3-astra` / `max`） |
| [review-code](../../skills/review-code/SKILL.md) | `static-reviewer` | 手动点名触发；非 Codex 宿主默认经 `codex-pair` | 严守静态审查契约（禁止运行验证命令）；执行方式同上 |

## 来源

- 设计规格：[2026-12-24-codex-pair-skills.md](../scope/2026-12-24-codex-pair-skills.md)
- 实现入口：[skills/codex-pair/SKILL.md](../../skills/codex-pair/SKILL.md)、[skills/codex-pair/references/role-prompts.md](../../skills/codex-pair/references/role-prompts.md)
