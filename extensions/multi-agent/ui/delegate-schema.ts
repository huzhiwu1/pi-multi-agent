/**
 * `delegate` 工具的参数 schema 与 profile 提示。
 *
 * 单独成文件：schema 是**给人看的说明书**（每个参数的语义、边界、反例），
 * 与"怎么执行"无关。混在 tools.ts 里会让执行逻辑被一百多行文案挤到看不见，
 * 也会让那个文件超出规模上限。
 */
import { Type } from "typebox";
import { loadAgentsConfig } from "../core/agents-config.js";
import { MAX_STEERING_MESSAGES } from "../run/session-loop.js";
import { DEFAULT_TIMEOUT_SEC, OUTPUT_CHARS, QODER_MAX_TOOLS } from "../core/config.js";
import type { DelegationPreflightOptions } from "../core/brief-lint.js";
import type { TaskSpec } from "../core/types.js";

/** 把本机已注册的 profile 写进工具 schema：Pi 每轮都能看到「这台机器能叫什么」——
 * 否则它只知道 agents.json 存在，派发时又不敢猜 profile 名，结果只会用默认 codex。
 * 家机没有 qoder profile 时这里如实写「无」，也就不会误派。 */
export function profileHint(): string {
	try {
		const cfg = loadAgentsConfig();
		const rows = Object.entries(cfg.profiles ?? {}).map(([name, p]) => {
			const bits = [p.agent, p.model, p.effort ? `effort ${p.effort}` : ""].filter(Boolean).join(" · ");
			return `${name}${bits ? `（${bits}）` : ""}`;
		});
		const defaults = Object.entries(cfg.defaults ?? {})
			.map(([agent, name]) => `${agent}→${name}`)
			.join("、");
		return `本机已注册：${rows.join("、") || "无"}${defaults ? `；默认 ${defaults}` : ""}。`;
	} catch {
		return "";
	}
}
// Shared options let a batch set a default handoff and individual tasks override it.
export const preflightParameters = {
	steer: Type.Optional(
		Type.Array(Type.String(), { maxItems: MAX_STEERING_MESSAGES, description: "Text delivered after the initial turn settles" }),
	),
	handoff: Type.Optional(
		Type.Object(
			{
				from: Type.String(),
				kind: Type.Union([Type.Literal("bug"), Type.Literal("contract"), Type.Literal("decision"), Type.Literal("repro")]),
				claim: Type.String(),
				impact: Type.Array(Type.String()),
				evidence: Type.Array(
					Type.Object({
						path: Type.String(),
						summary: Type.String(),
						sha256: Type.Optional(Type.String()),
						lines: Type.Optional(Type.Tuple([Type.Integer(), Type.Integer()])),
					}),
				),
				repro: Type.Optional(Type.Array(Type.String())),
				ask: Type.Array(Type.String()),
				doNot: Type.Array(Type.String()),
				confidence: Type.Union([Type.Literal("verified"), Type.Literal("suspected")]),
			},
			{ description: "Upstream claim and evidence pointers, replacing context. The destination run assigns id and to." },
		),
	),
	inject: Type.Optional(
		Type.Union([
			Type.Literal("auto"),
			Type.Literal("minimal"),
			Type.Literal("review"),
			Type.Literal("code"),
			Type.Object(
				{
					prompt: Type.Optional(Type.Union([Type.Literal("full"), Type.Literal("task"), Type.Literal("review")])),
					system: Type.Optional(Type.Boolean()),
					skills: Type.Optional(Type.Boolean()),
					mcp: Type.Optional(Type.Boolean()),
				},
				{ additionalProperties: false },
			),
		]),
	),
	allowNonGit: Type.Optional(Type.Boolean()),
	transport: Type.Optional(Type.Union([Type.Literal("exec"), Type.Literal("app-server")])),
	// 续跑：用上次那个 run 的会话标识重新派发（不要从 0 开始）。
	// 与 task/tasks/chain 互斥，由 ui/tools.ts 统一校验。
	resumeRun: Type.Optional(Type.String()),
	skills: Type.Optional(Type.Array(Type.String())),
	mcp: Type.Optional(Type.Array(Type.String())),
	requiredFlags: Type.Optional(Type.Array(Type.String())),
};
export type DelegateDispatchOptions = DelegationPreflightOptions & Pick<TaskSpec, "inject" | "handoff" | "steer">;
export function preflightOptions(params: DelegateDispatchOptions): DelegateDispatchOptions {
	return Object.fromEntries(
		Object.keys(preflightParameters).flatMap((key) => {
			const value = params[key as keyof DelegateDispatchOptions];
			return value === undefined ? [] : [[key, value]];
		}),
	);
}
export function delegateDefinition() {
	const profiles = profileHint();
	return {
		name: "delegate",
		label: "Delegate to an external agent CLI",
		description: [
			"Delegate a substantial task to a local agent CLI — `codex` (ChatGPT quota) or `qoder` (Qoder subscription credits) — then return a compressed report.",
			"Use it when the work would cost MORE than ~3 Pi requests (multi-file change + test loop), needs parallel independent investigations, needs a long autonomous loop, needs an isolated context window, or needs a second reviewer.",
			"Do NOT use it for one-file tweaks, single greps, or questions you can answer from context: it costs 1 Pi request plus a ~17k-token codex prefix and minutes of latency.",
			"Modes: `task` (single), `tasks` (parallel, write tasks auto-serialized), `chain` (sequential, same codex thread, `{previous}` placeholder), `resume` (continue a named thread), `detach` (background job, wakes Pi when done).",
			"Use `detach: true` for anything长于 ~2 分钟或 `chain` 多步：Pi 立刻返回，用户还能继续对话/打听/查日志/取消（/codex log、/codex jobs cancel），完成后再唤醒 Pi。",
		].join(" "),
		promptSnippet: "Delegate heavy/parallel/long work to codex and get a compressed report back",
		promptGuidelines: [
			// Pi 把 promptGuidelines 平铺进 <rules>，不分组；每条必须点名工具，
			// 否则模型分不清 “Delegate when…” 指的是哪个工具。
			"Use delegate when the task would otherwise need more than ~3 Pi requests, or when it can run in parallel / needs an isolated context / needs independent review.",
			"When calling delegate, pass the files and what you already found in `files`/`context` so codex does not re-explore the repo (its prefix is expensive).",
			"Use delegate with `resume: <name>` for follow-ups instead of starting a new codex session; one session keeps codex's prompt cache warm.",
			"After a delegate report, verify it yourself with one batched call (`survey` + `bash` for tests) rather than delegating verification back.",
			"Use delegate at most a few times per session. If a task is small, do it yourself — the tool will refuse tiny tasks anyway.",
			"delegate 的 `creates` 必须列出任务里要求新建的每一个文件：brief §3 的「允许新建」直接取自它，漏了会导致 §1 目标与 §3 白名单冲突，外部 agent 会按规矩停工（已发生过两次）。",
		],
		parameters: Type.Object({
			...preflightParameters,
			role: Type.Optional(Type.String({ description: "Named delegation role" })),
			detail: Type.Optional(
				Type.Union([Type.Literal("brief"), Type.Literal("full")], { description: "Receipt detail (default brief)" }),
			),
			task: Type.Optional(Type.String({ description: "Single task to delegate (the goal, not the method)" })),
			acceptance: Type.Optional(
				Type.Array(Type.String(), { description: "How the result will be verified (commands / expected diff)" }),
			),
			constraints: Type.Optional(Type.Array(Type.String(), { description: "Extra rules for codex (e.g. do not touch migrations)" })),
			context: Type.Optional(Type.String({ description: "What you already discovered (saves codex an exploration pass)" })),
			files: Type.Optional(
				Type.Array(Type.String(), { description: "Paths to excerpt into the brief, optionally with ranges like src/a.ts:120-180" }),
			),
			creates: Type.Optional(
				Type.Array(Type.String(), {
					description: "要新建的文件（进 brief §3 白名单）。§1 要求新建 X 而不传这个，外部 agent 会因 §1/§3 冲突直接停下",
				}),
			),
			tasks: Type.Optional(
				Type.Array(
					Type.Object({
						...preflightParameters,
						id: Type.Optional(Type.String()),
						needs: Type.Optional(Type.Array(Type.String())),
						name: Type.Optional(Type.String()),
						task: Type.String(),
						sandbox: Type.Optional(Type.String()),
						planOnly: Type.Optional(Type.Boolean()),
						files: Type.Optional(Type.Array(Type.String())),
						roots: Type.Optional(
							Type.Array(Type.String(), {
								description:
									"额外的合法写入根（绝对路径）。多端/多包开发时，agent 自己的仓库或 worktree 与主 agent 不同，需在此声明；不声明则仓库根之外一律判逃逸",
							}),
						),
						creates: Type.Optional(Type.Array(Type.String())),
						verify: Type.Optional(Type.String()),
					}),
					{
						description:
							"Parallel tasks; optional id/needs require PI_CODEX_DAG=1, shared scheduler and validation. P0 dependencies require all tasks sandbox=read.",
					},
				),
			),
			chain: Type.Optional(
				Type.Array(
					Type.Object({
						...preflightParameters,
						name: Type.Optional(Type.String()),
						task: Type.String(),
						sandbox: Type.Optional(Type.String()),
						planOnly: Type.Optional(Type.Boolean()),
						plan: Type.Optional(Type.Boolean({ description: "这一步只出计划、不改文件（sandbox 自动降为 read）" })),
					}),
					{
						description: "Sequential steps on ONE codex thread; use {previous} to inject the prior report",
					},
				),
			),
			planFirst: Type.Optional(
				Type.Boolean({
					description:
						"chain 专用：自动在前面插一步只读计划，并把计划注入第一步实现（缺 {previous} 时自动补）。先计划后实现，比一次派实现省钱",
				}),
			),
			name: Type.Optional(Type.String({ description: "Thread name for the registry (enables later `resume`)" })),
			resume: Type.Optional(Type.String({ description: "Thread name or thread_id to continue" })),
			cwd: Type.Optional(Type.String({ description: "Working directory (defaults to the session cwd)" })),
			agent: Type.Optional(Type.String({ description: "codex (default) | qoder — 用哪个外部 agent CLI 干活" })),
			binPath: Type.Optional(
				Type.String({ description: "显式指定 CLI 路径（不确定在哪时先 bash 探测，再传进来；也可用 /agent bin 存成默认）" }),
			),
			profile: Type.Optional(Type.String({ description: `用哪个已注册的实例/账户；不填用该 agent 的默认 profile。${profiles}` })),
			sandbox: Type.Optional(Type.String({ description: "read | workspace (default) | full (needs force)" })),
			verify: Type.Optional(
				Type.String({ description: '合并前必须通过的验证命令（如 "npm test"）；/codex merge 会先在 worktree 里跑它，绿灯才合并' }),
			),
			worktree: Type.Optional(
				Type.Boolean({ description: "在隔离 git worktree 里跑（≥2 个写任务默认开启），产出 changes.patch 供 /codex merge" }),
			),
			model: Type.Optional(Type.String({ description: "codex model override (default: ~/.codex/config.toml)" })),
			effort: Type.Optional(Type.String({ description: "reasoning effort override (default high)" })),
			timeoutSec: Type.Optional(Type.Number({ description: `per-task timeout in seconds (default ${DEFAULT_TIMEOUT_SEC})` })),
			detach: Type.Optional(
				Type.Boolean({ description: "Run in the background; Pi is woken with the report when it finishes (+1 request)" }),
			),
			wakeOn: Type.Optional(
				Type.String({
					description:
						"detach 完成后何时唤醒 Pi：fail（默认，只在失败时唤醒；成功只留档，0 额外请求）| done（总是唤醒，+1 请求）| never",
				}),
			),
			structured: Type.Optional(
				Type.Boolean({ description: "要求结构化最终答复（默认 true：codex 用 --output-schema 强约束，回传走 JSON 契约）" }),
			),
			plan: Type.Optional(
				Type.Boolean({
					description:
						"只出可执行计划、不改文件（sandbox 自动降为 read）。两阶段：先 plan 拿文件级步骤与风险，再用 resume:<name> 让它照着实现——省掉“没证据就改代码”的返工",
				}),
			),
			maxTools: Type.Optional(
				Type.Number({ description: `工具调用上限，超过即中止并回收半成品（默认 qoder ${QODER_MAX_TOOLS}、codex 不限）` }),
			),
			force: Type.Optional(Type.Boolean({ description: "Bypass the small-task guard and the per-session delegation cap" })),
			inlineBriefing: Type.Optional(
				Type.Boolean({ description: "Send the brief inline instead of a file path (default: inline when tiny)" }),
			),
			maxOutputChars: Type.Optional(
				Type.Number({
					description: `Full report budget in characters (default ${OUTPUT_CHARS}); implies full when detail is omitted`,
				}),
			),
		}),
	};
}
