/**
 * The delegate tool owns admission from Pi, where malformed requests can be
 * corrected before the runner spends a slot or creates a worktree.
 * Foreground and detached calls share this boundary so they accept the same brief.
 */
import { MAX_STEERING_MESSAGES } from "../run/session-loop.js";
import { lintDelegateTasks, type DelegationPreflightOptions } from "../core/brief-lint.js";
import { questionJobStatus } from "./questions.js";
import { startDetachedJob } from "../run/detach-job.js";
import { registerJobTool } from "./job-tool.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentName, ExtensionState, RunResult, TaskSpec } from "../core/types.js";
import { planDag } from "../run/dag.js";
import { createOrchestrator } from "../run/orchestrator.js";
import { Type } from "typebox";
import {
	DEFAULT_TIMEOUT_SEC,
	HEAVY_HINTS,
	getMaxDelegations,
	MIN_TASK_CHARS,
	OUTPUT_CHARS,
	QODER_MAX_TOOLS,
	RUNS_DIR,
} from "../core/config.js";
import { planWriteSerialization, preflightHandoffs } from "./brief.js";
import { resolve } from "node:path";
import { weightOf } from "../core/shell.js";
import { loadAgentsConfig } from "../core/agents-config.js";
import { summarize } from "./report.js";
import { renderDelegateReceipts, type ReceiptDetail } from "./receipt-view.js";
import { recordSkippedReceipt } from "../store/receipt.js";
import { pruneWorktrees } from "../bridge/git.js";
import { pruneRuns } from "../store/runs.js";
import { recentRuns } from "../store/recent-runs.js";
import { duplicateRunWarning } from "../core/dispatch-guard.js";
import { resolveDispatchIntent, resolveTaskDispatch, sandboxFor } from "../core/sandbox.js";
import { withPlanFirst } from "../core/chain-plan.js";
export function registerTools(pi: ExtensionAPI, state: ExtensionState) {
	const { runBatch } = createOrchestrator(state.board, state);
	pi.registerTool({
		...delegateDefinition(),
		execute: createDelegateExecutor(pi, state, runBatch),
	});
	registerJobTool(pi, state);
}
/** 把本机已注册的 profile 写进工具 schema：Pi 每轮都能看到「这台机器能叫什么」——
 * 否则它只知道 agents.json 存在，派发时又不敢猜 profile 名，结果只会用默认 codex。
 * 家机没有 qoder profile 时这里如实写「无」，也就不会误派。 */
function profileHint(): string {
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
const preflightParameters = {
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
	skills: Type.Optional(Type.Array(Type.String())),
	mcp: Type.Optional(Type.Array(Type.String())),
	requiredFlags: Type.Optional(Type.Array(Type.String())),
};
type DelegateDispatchOptions = DelegationPreflightOptions & Pick<TaskSpec, "inject" | "handoff" | "steer">;
function preflightOptions(params: DelegateDispatchOptions): DelegateDispatchOptions {
	return Object.fromEntries(
		Object.keys(preflightParameters).flatMap((key) => {
			const value = params[key as keyof DelegateDispatchOptions];
			return value === undefined ? [] : [[key, value]];
		}),
	);
}
function delegateDefinition() {
	const profiles = profileHint();
	return {
		name: "delegate",
		label: "Delegate to an external agent CLI",
		description: [
			"Delegate a substantial task to a local agent CLI — `codex` (ChatGPT quota) or `qoder` (Qoder subscription credits; default model Qwen3.8-Flash @1M context with reasoning effort high) — both are separate from the Ark Coding Plan pool — then return a compressed report.",
			"Use it when the work would cost MORE than ~3 Pi requests (multi-file change + test loop), needs parallel independent investigations, needs a long autonomous loop, needs an isolated context window, or needs a second reviewer.",
			"Do NOT use it for one-file tweaks, single greps, or questions you can answer from context: it costs 1 Pi request plus a ~17k-token codex prefix and minutes of latency.",
			"Modes: `task` (single), `tasks` (parallel, write tasks auto-serialized), `chain` (sequential, same codex thread, `{previous}` placeholder), `resume` (continue a named thread), `detach` (background job, wakes Pi when done).",
			"Use `detach: true` for anything长于 ~2 分钟或 `chain` 多步：Pi 立刻返回，用户还能继续对话/打听/查日志/取消（/codex-log、/codex-jobs cancel），完成后再唤醒 Pi。",
		].join(" "),
		promptSnippet: "Delegate heavy/parallel/long work to codex and get a compressed report back",
		promptGuidelines: [
			profileHint(),
			"Delegate when the task would otherwise need more than ~3 Pi requests, or when it can run in parallel / needs an isolated context / needs independent review.",
			"Pass the files and what you already found in `files`/`context` so codex does not re-explore the repo (its prefix is expensive).",
			"Reuse `resume: <name>` for follow-ups instead of starting a new codex session; one session keeps codex's prompt cache warm.",
			"After the report, verify it yourself with one batched call (`survey` + `bash` for tests) rather than delegating verification back.",
			"Budget: at most a few delegations per session. If a task is small, do it yourself — the tool will refuse tiny tasks anyway.",
			"creates 必须列出任务里要求新建的每一个文件：brief §3 的「允许新建」直接取自它，漏了会导致 §1 目标与 §3 白名单冲突，外部 agent 会按规矩停工（已发生过两次）。",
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
				Type.String({ description: "显式指定 CLI 路径（不确定在哪时先 bash 探测，再传进来；也可用 /agent-bin 存成默认）" }),
			),
			profile: Type.Optional(Type.String({ description: `用哪个已注册的实例/账户；不填用该 agent 的默认 profile。${profiles}` })),
			sandbox: Type.Optional(Type.String({ description: "read | workspace (default) | full (needs force)" })),
			verify: Type.Optional(
				Type.String({ description: '合并前必须通过的验证命令（如 "npm test"）；/codex-merge 会先在 worktree 里跑它，绿灯才合并' }),
			),
			worktree: Type.Optional(
				Type.Boolean({ description: "在隔离 git worktree 里跑（≥2 个写任务默认开启），产出 changes.patch 供 /codex-merge" }),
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
const refuse = (text: string) => ({
	content: [{ type: "text" as const, text }],
	details: { skipped: true },
});
function createDelegateExecutor(pi: ExtensionAPI, state: ExtensionState, runBatch: ReturnType<typeof createOrchestrator>["runBatch"]) {
	const execute: Parameters<ExtensionAPI["registerTool"]>[0]["execute"] = async (_toolCallId, params, signal, onUpdate, ctx) => {
		state.lastCtx = ctx;
		state.uiCtx = ctx;
		const baseCwd = resolve(ctx.cwd ?? process.cwd(), ".");
		// The three dispatch shapes share controls, but each needs its own effective task list.
		const p = params as any;
		const hasTask = !!p.task?.trim();
		const hasTasks = Array.isArray(p.tasks) && p.tasks.length > 0;
		const hasChain = Array.isArray(p.chain) && p.chain.length > 0;
		if ([hasTask, hasTasks, hasChain].filter(Boolean).length !== 1) {
			return {
				content: [{ type: "text", text: "参数错误：task / tasks / chain 必须且只能给一个。" }],
				details: {},
				isError: true,
			};
		}
		const topIntent = resolveDispatchIntent(p.sandbox, Boolean(p.plan));
		if (!topIntent.ok) return { ...refuse(topIntent.error), isError: true };
		const base = delegateTaskDefaults({ ...p, sandbox: topIntent.intent.sandbox, plan: topIntent.intent.planOnly });
		const taskSpec = hasTask
			? {
					...base,
					task: p.task,
					name: p.name,
					resume: p.resume,
					sandbox: topIntent.intent.sandbox,
					planOnly: topIntent.intent.planOnly,
				}
			: undefined;
		const tasks = hasTasks
			? (p.tasks as TaskSpec[]).map((task) =>
					resolveTaskDispatch(
						{ ...preflightOptions(p), ...task, ...(p.role === undefined ? {} : { role: p.role }) },
						p.sandbox,
						Boolean(p.plan),
					),
				)
			: undefined;
		// Reject an invalid dispatch intent before collecting filesystem diagnostics.
		const invalidTask = tasks?.find((result) => !result.ok);
		if (invalidTask && !invalidTask.ok) return { ...refuse(invalidTask.error), isError: true };
		const normalizedTasks = tasks?.map((result: any) => result.spec);
		const chain = hasChain
			? withPlanFirst(p.chain, { name: p.name, planFirst: Boolean(p.planFirst) }).map((step: TaskSpec & { plan?: boolean }) =>
					resolveTaskDispatch(
						{ ...preflightOptions(p), ...step, ...(p.role === undefined ? {} : { role: p.role }) },
						p.sandbox,
						Boolean(p.plan),
					),
				)
			: undefined;
		const invalidChainStep = chain?.find((result) => !result.ok);
		if (invalidChainStep && !invalidChainStep.ok) return { ...refuse(invalidChainStep.error), isError: true };
		const normalizedChain = chain?.map((result: any) => result.spec);
		const graph = planDag(
			normalizedTasks ?? [],
			process.env.PI_CODEX_DAG === "1",
			!!state.scheduler && process.env.PI_CODEX_VALIDATE === "1",
		);
		if (graph.error) return { ...refuse(graph.error), isError: true };
		// Chain defaults determine the effective cwd for relative evidence pointers.
		// Validate the entire batch now so one invalid handoff cannot start partial work.
		const handoffError = preflightHandoffs(
			taskSpec ? [taskSpec] : (normalizedTasks ?? normalizedChain ?? []),
			baseCwd,
			normalizedChain?.[0]?.cwd,
		);
		if (handoffError) return { ...refuse(handoffError), isError: true };
		// Give a malformed handoff its field diagnostic before applying session budget guards.
		const refusal = checkDelegationGuards(p, state, hasTask);
		if (refusal) return refusal;
		const { errors, warnings } = lintDelegateTasks(
			taskSpec ? [taskSpec] : (normalizedTasks ?? normalizedChain ?? []),
			baseCwd,
			normalizedChain?.[0]?.cwd,
		);
		if (errors.length) return { ...refuse(errors.join("\n")), isError: true };
		const withWarnings = <Result extends { content: readonly { type: string }[] }>(result: Result) =>
			warnings.length
				? { ...result, content: [...result.content, { type: "text" as const, text: warnings.join("\n") }] as Result["content"] }
				: result;
		const { serialize, guardNote } = planWriteSerialization(p, hasTasks);
		// With a scheduler, queueing alone has not yet spent a delegation.
		if (!state.scheduler) state.delegations++;
		const startedAt = Date.now();
		let counted = false;
		const opts = {
			onStarted: () => {
				if (state.scheduler && !counted) {
					counted = true;
					state.delegations++;
				}
			},
			task: taskSpec,
			tasks: normalizedTasks,
			chain: normalizedChain,
			name: p.name,
			baseCwd,
			serialize,
			signal,
			onProgress: onUpdate
				? (t: string) =>
						onUpdate({
							content: [{ type: "text", text: `${p.agent === "qoder" ? "qoder" : "codex"}: ${t.slice(0, 300)}` }],
							details: {},
						})
				: undefined,
		};
		// A detached job keeps the same normalized specs and preflight warnings as a foreground run.
		if (p.detach) {
			return withWarnings(
				await startDetachedJob({
					pi,
					state,
					opts: p,
					agent: (p.agent === "qoder" ? "qoder" : "codex") as AgentName,
					startedAt,
					hasTask,
					hasTasks,
					runBatch,
					runOptions: opts,
					summarize,
					questionJobStatus,
				}),
			);
		}
		const detail = p.detail ?? (p.maxOutputChars === undefined ? "brief" : "full");
		const results = (await runBatch(opts)).map((result) => (detail === "full" ? result : recordSkippedReceipt(result, RUNS_DIR)));
		pruneRuns(pruneWorktrees);
		return withWarnings(delegateResult(results, state, { detail, maxOutputChars: p.maxOutputChars }, guardNote, serialize));
	};
	return execute;
}
function checkDelegationGuards(p: any, state: ExtensionState, hasTask: boolean) {
	// The permission override and the value guard both require explicit caller intent.
	if (p.sandbox === "full" && !p.force) {
		return refuse("sandbox=full（danger-full-access）需要 force:true 显式确认；默认请用 workspace。");
	}
	const taskText = String(p.task ?? "");
	const heavy = HEAVY_HINTS.some((k) => taskText.toLowerCase().includes(k.toLowerCase()));
	// A handoff can justify a short task because its supporting detail lives in the artifact.
	const tiny =
		hasTask &&
		weightOf(taskText.trim()) < MIN_TASK_CHARS &&
		!heavy &&
		!p.files?.length &&
		!p.context &&
		!p.handoff &&
		!p.acceptance?.length &&
		!p.resume;
	if (tiny && !p.force) {
		return refuse(
			`这个任务太小，不值得委派（codex 每次内部调用要重发 ≈17k token 前缀，还要 1 次 Pi 请求）。自己做，预计 ≤3 次请求就够；确实要派就传 force:true，或补上 files/context/acceptance 让它变成值得派的活。`,
		);
	}
	if (p.planFirst && !(Array.isArray(p.chain) && p.chain.length > 0)) {
		return refuse(
			"planFirst 只对 chain 生效：请改用 chain:[{task:...}] + planFirst:true；单个 task 想先出计划就直接传 plan:true，拿到计划后再用 resume 实现。",
		);
	}
	const label = String(p.name ?? "").trim();
	if (label && !p.resume && !p.force) {
		const duplicate = duplicateRunWarning(label, recentRuns(30 * 60_000));
		if (duplicate) return refuse(duplicate);
	}
	const maxDelegations = getMaxDelegations();
	if (state.delegations >= maxDelegations && !p.force) {
		return refuse(`本会话已派发 ${state.delegations} 次（上限 ${maxDelegations}）。剩下的自己做，或用 /codex-budget <n> 放开上限。`);
	}
}
function delegateTaskDefaults(p: any) {
	return {
		...preflightOptions(p),
		acceptance: p.acceptance,
		constraints: p.constraints,
		files: p.files,
		creates: p.creates,
		roots: p.roots,
		context: p.context,
		cwd: p.cwd,
		sandbox: sandboxFor(p.sandbox, Boolean(p.plan)),
		planOnly: Boolean(p.plan),
		model: p.model,
		effort: p.effort,
		timeoutSec: p.timeoutSec,
		inlineBriefing: p.inlineBriefing,
		worktree: p.worktree,
		structured: p.structured,
		maxTools: p.maxTools,
		agent: (p.agent === "qoder" ? "qoder" : "codex") as AgentName,
		verify: p.verify,
		binPath: p.binPath,
		profile: p.profile,
		role: p.role,
	};
}
function delegateResult(
	results: RunResult[],
	state: ExtensionState,
	p: { detail?: ReceiptDetail; maxOutputChars?: number },
	guardNote: string,
	serialize: boolean,
) {
	const rendered = renderDelegateReceipts(results, {
		detail: p.detail,
		maxOutputChars: p.maxOutputChars,
		guardNote,
		questions: state.questions,
		footer: `
派发 #${state.delegations}/${getMaxDelegations()} · 产物 ${results.find((result) => result.runDir)?.runDir ?? RUNS_DIR}`,
	});
	return {
		content: [{ type: "text" as const, text: rendered.text }],
		details: {
			delegations: state.delegations,
			serialized: serialize,
			results: results.map((r, index) => ({
				integrity: rendered.envelopes[index],
				// Omit the field entirely for legacy clients comparing tool results by shape.
				...(r.handoffId ? { handoffId: r.handoffId } : {}),
				...(r.questionId ? { questionId: r.questionId, questionRevision: r.questionRevision } : {}),
				...(state.scheduler ? { admissionCode: r.admissionCode, retryable: r.retryable } : {}),
				...(r.validation || r.blockedBy || r.dagManifestRef
					? {
							validation: r.validation,
							validationRef: r.validationRef,
							reportRef: r.reportRef,
							taskId: r.taskId,
							blockedBy: r.blockedBy,
							dagManifestRef: r.dagManifestRef,
						}
					: {}),
				...(state.bridgeEvents ? { cost: r.cost, bridgeError: r.bridgeError } : {}),
				...("argvPreflight" in r ? { argvPreflight: r.argvPreflight } : {}),
				name: r.name,
				status: r.status,
				threadId: r.threadId,
				structured: r.structured,
				attempts: r.attempts,
				runDir: r.runDir,
				durationMs: r.durationMs,
				usage: r.usage,
				commands: r.commands.length,
				worktree: r.worktree,
				patchPath: r.patchPath,
			})),
		},
		isError: state.questions ? questionJobStatus(results) === "failed" : results.every((r) => r.status !== "completed"),
	};
}
