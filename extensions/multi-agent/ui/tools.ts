/**
 * The delegate tool owns admission from Pi, where malformed requests can be
 * corrected before the runner spends a slot or creates a worktree.
 * Foreground and detached calls share this boundary so they accept the same brief.
 */
import { lintDelegateTasks } from "../core/brief-lint.js";
import { modelCatalogRefusal } from "../core/model-guard.js";
import { parallelBudget } from "../core/memory-guard.js";
import { markModelUnavailable } from "../core/model-catalog.js";
import { availableProfiles, coolingUntil, markQuotaExhausted, parseResetAt } from "../core/quota-cooldown.js";
import { isExhausted, probeCodexQuotaCached } from "../bridge/quota-probe.js";
import { loadAgentsConfig, pickProfile } from "../core/agents-config.js";
import { PROVIDERS } from "../core/providers.js";
import { questionJobStatus } from "./questions.js";
import { startDetachedJob } from "../run/detach-job.js";
import { registerJobTool } from "./job-tool.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState, RunResult, TaskSpec } from "../core/types.js";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";

import { planDag } from "../run/dag.js";
import { createOrchestrator } from "../run/orchestrator.js";
import { HEAVY_HINTS, getMaxDelegations, MIN_TASK_CHARS, RUNS_DIR } from "../core/config.js";
import { planWriteSerialization, preflightHandoffs } from "./brief.js";
import { delegateDefinition, preflightOptions } from "./delegate-schema.js";
import { resolve } from "node:path";
import { weightOf } from "../core/shell.js";
import { summarize } from "./report.js";
import { continuationPrompt, findResumableRun } from "../core/resume-run.js";
import { renderDelegateReceipts, type ReceiptDetail } from "./receipt-view.js";
import { recordSkippedReceipt } from "../store/receipt.js";
import { pruneWorktrees } from "../bridge/git.js";
import { pruneRuns } from "../store/runs.js";
import { profileUsage, recentRuns } from "../store/recent-runs.js";
import { duplicateRunWarning } from "../core/dispatch-guard.js";
import { resolveDispatchIntent, resolveTaskDispatch, sandboxFor } from "../core/sandbox.js";
import { withPlanFirst } from "../core/chain-plan.js";
import { mergeDispatchStep } from "../core/dispatch-defaults.js";
import { agentOverride, nextProfile, preferMismatchNote, preferRescue, resolveAgent } from "../core/routing.js";
import { registerAskUserTool } from "./questions.js";
import { registerAnswerTool } from "./answer-tool.js";
import { registerAnswerShortcut } from "./answer-ui.js";
import { createAnswerLauncher } from "./answer-launcher.js";
import { registerDiscussTools } from "./discuss-decide.js";
export function registerTools(pi: ExtensionAPI, state: ExtensionState) {
	const { runBatch, spawnOne } = createOrchestrator(state.board, state);
	pi.registerTool({
		...delegateDefinition(),
		execute: createDelegateExecutor(pi, state, runBatch),
		renderCall(args, theme, _context) {
			return delegateRenderCall(args, theme as any);
		},
		renderResult(result, renderOpts, theme, _context) {
			return delegateRenderResult(result, renderOpts, theme as any);
		},
	});
	registerJobTool(pi, state);
	registerDiscussTools(pi, state, runBatch);
	// awaiting 的回答通道：**也走后台**（续跑可能几分钟，不能把主 agent 锁住）。
	const answerLaunch = createAnswerLauncher({
		pi,
		state,
		spawnOne: (spec, cwd) => spawnOne(spec, cwd, undefined, undefined, () => state.delegations++),
	});
	registerAnswerTool(pi, state, answerLaunch);
	// 答不了的问题要能直接问人：没有它，主 agent 只能把问题贴进回复里干等。
	registerAskUserTool(pi, state);
	// ctrl+q：codex 用 shift+< 回问题，这里给一个不会被 shell 吃掉的字母快捷键。
	registerAnswerShortcut(pi, state, answerLaunch);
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
		// cast 的理由：delegate 的入参是 TypeBox 生成的联合（task/tasks/chain/resumeRun 四种
		// 派发形态共享同一批控制字段），TypeBox 只能推出宽类型；这里的字段访问在
		// `lintDelegateTasks` 与各分支里各自再校验一次，属于 schema 边界内的取值，不是绕过类型。
		const p = params as any;
		// 用户配置的选路策略（agents.json 的 routing）：不配置时 resolveAgent 仍返回 codex，
		// 与历史行为一致；配置了就按配置执行，不靠提示词碰运气。见 core/routing.ts。
		const cfg = loadAgentsConfig();
		const routing = cfg.routing;
		// force:true 是逃生舱：用户/调用方显式要求"这轮就是要用某个 agent"时不被配置改写。
		const effectiveRouting = p.force ? { ...routing, enforce: false } : routing;
		let agent = resolveAgent(p.agent, effectiveRouting);
		// I-034：冷却期把"写死 codex"的派发救回 prefer（判定逻辑在 core/routing.ts，可单测）。
		const rescue = preferRescue({
			agent,
			...(routing ? { routing } : {}),
			...(p.force ? { force: true } : {}),
			coolingUntil: coolingUntil(pickProfile(agent, cfg).name),
		});
		const preferRescueNote = rescue.note;
		agent = rescue.agent;
		const overridden = p.force ? undefined : agentOverride(p.agent, routing);
		// 轮转只在本 agent 名下进行：配置里写的是 qoder 账户时，不能因为默认 agent 是 codex
		// 就把 codex 派发挂到 qoder profile 上（那会直接报 profile 不存在或跑错账户）。
		// 先看有没有"已知额度耗尽"的账户：有就把它从前排挪走（用缓存，不额外起进程）。
		const rotateAll = (routing?.rotate ?? []).filter((name) => cfg.profiles?.[name]?.agent === agent);
		// 额度冷却中的账户先跳过；全在冷却就照原列表选（不能让"全部冷却"变成"派不出去"）。
		const warmed = availableProfiles(rotateAll);
		const rotateCandidates = warmed.length ? warmed : rotateAll;
		let hasTask = !!p.task?.trim();
		const hasTasks = Array.isArray(p.tasks) && p.tasks.length > 0;
		const hasChain = Array.isArray(p.chain) && p.chain.length > 0;
		// 续跑：用户说"继续上面的任务、别从 0 开始"时，用上次 run 的会话标识 + 续跑提示词重新派发。
		// 它和 task/tasks/chain 互斥：能续就跑一个，混着来语义不清。
		if (p.resumeRun?.trim()) {
			const found = findResumableRun(String(p.resumeRun));
			if (found.error || !found.run) {
				return { content: [{ type: "text", text: `续跑失败：${found.error ?? "找不到可续的 run"}` }], details: {}, isError: true };
			}
			const resumed = found.run;
			// 带新问题时用新问题：三端闭环要「向已完成的后端 run 追问」，此时 task 是问题本身，
			// 不能覆盖成原任务的续跑提示（否则它会去把原任务再跑一遍）。
			const asked = typeof p.task === "string" && p.task.trim() ? p.task : undefined;
			p.task = asked ?? continuationPrompt(resumed);
			p.agent = resumed.agent;
			p.resume = resumed.resume;
			if (resumed.profile && !p.profile) p.profile = resumed.profile;
			// 续跑刚把 task 填上：必须重算，否则后面按"没有 task"处理 → 一次空派发（实测：作业 1ms 完成、0 个 run）
			hasTask = true;
		}
		const hasResume = !!p.resumeRun?.trim();
		// resumeRun 自己会派生 task，二者不算两个参数；只有 tasks/chain 与它真正互斥。
		const exclusive = hasResume ? Number(hasTasks) + Number(hasChain) : Number(hasTask) + Number(hasTasks) + Number(hasChain);
		if (hasResume ? exclusive > 0 : exclusive !== 1) {
			return {
				content: [{ type: "text", text: "参数错误：task / tasks / chain / resumeRun 必须且只能给一个。" }],
				details: {},
				isError: true,
			};
		}
		const topIntent = resolveDispatchIntent(p.sandbox, Boolean(p.plan));
		if (!topIntent.ok) return { ...refuse(topIntent.error), isError: true };
		const base = delegateTaskDefaults({ ...p, sandbox: topIntent.intent.sandbox, plan: topIntent.intent.planOnly }, agent);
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
		// 批量/多步形态的顶层默认值（cwd、files、creates、acceptance、context、verify…）必须落到
		// 每一步：丢掉 cwd 时预检会退回 session cwd 解析 files，整批被判「文件不存在」。
		const tasks = hasTasks
			? (p.tasks as TaskSpec[]).map(
					(task) =>
						resolveTaskDispatch(
							mergeDispatchStep(p, task as unknown as Record<string, unknown>, p.role),
							p.sandbox,
							Boolean(p.plan),
						) as ReturnType<typeof resolveTaskDispatch>,
				)
			: undefined;
		// Reject an invalid dispatch intent before collecting filesystem diagnostics.
		const invalidTask = tasks?.find((result) => !result.ok);
		if (invalidTask && !invalidTask.ok) return { ...refuse(invalidTask.error), isError: true };
		const normalizedTasks = tasks?.map((result: any) => result.spec);
		const chain = hasChain
			? withPlanFirst(p.chain, { name: p.name, planFirst: Boolean(p.planFirst) }).map(
					(step: TaskSpec & { plan?: boolean }) =>
						resolveTaskDispatch(
							mergeDispatchStep(p, step as unknown as Record<string, unknown>, p.role),
							p.sandbox,
							Boolean(p.plan),
						) as ReturnType<typeof resolveTaskDispatch>,
				)
			: undefined;
		const invalidChainStep = chain?.find((result) => !result.ok);
		if (invalidChainStep && !invalidChainStep.ok) return { ...refuse(invalidChainStep.error), isError: true };
		const normalizedChain = chain?.map((result: any) => result.spec);
		// 未指定 agent 的步骤跟随用户配置；未指定 profile 且配了 rotate 时，按"最近用得最少"分摊。
		// 分摊在同一批内也生效：否则一次并行 3 个任务会全给同一个账户。
		const assigned: Record<string, number> = rotateCandidates.length ? profileUsage() : {};
		const takeProfile = (): string | undefined => {
			if (!rotateCandidates.length) return undefined;
			const picked = nextProfile(rotateCandidates, assigned);
			if (picked) assigned[picked] = (assigned[picked] ?? 0) + 1;
			return picked;
		};
		for (const spec of [taskSpec, ...(normalizedTasks ?? []), ...(normalizedChain ?? [])]) {
			const target = spec as { agent?: string; profile?: string } | undefined;
			if (!target) continue;
			if (target.agent === undefined) target.agent = agent;
			if (!target.profile) target.profile = takeProfile() ?? target.profile;
		}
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
		// 配置改写必须在结果里说出来：否则用户会以为是自己选错了 agent。
		if (overridden)
			warnings.push(`本机配置 routing.enforce=true 把 agent ${String(p.agent)} 改成 ${overridden}（要强制原选择请传 force:true）`);
		// 没按用户配置走时补一句提示：工具结果每轮新鲜，能绕过"schema 冻结 + 历史惯性"。
		const mismatch = p.force ? undefined : preferMismatchNote(agent, routing);
		if (mismatch) warnings.push(mismatch);
		if (preferRescueNote) warnings.push(preferRescueNote);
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
							content: [{ type: "text", text: `${agent}: ${t.slice(0, 300)}` }],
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
					agent,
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
		// codex 的额度可以直接查（app-server 的 account/rateLimits/read，与 /status 同源）：
		// 已用尽就先拒派——省掉整轮 0 token 失败，也不再产生"重试 3 次"的噪音。
		// 判据是**结构化数据**（窗口 usedPercent / credits），不是措辞猜测。
		if (agent === "codex") {
			const profileName = (p.profile as string | undefined) ?? pickProfile("codex", cfg).name;
			const profile = cfg.profiles?.[profileName];
			const snapshot = profile
				? await probeCodexQuotaCached({
						bin: profile.bin ?? "codex",
						...(profile.configDir ? { configDir: profile.configDir } : {}),
					})
				: undefined;
			const verdict = isExhausted(snapshot);
			if (verdict?.exhausted) {
				markQuotaExhausted(profileName, {
					reason: verdict.reason,
					// 用 provider 的恢复时间；没有就退回默认 30 分钟。
					...(verdict.resetsAt ? { retryAfterMs: Math.max(0, verdict.resetsAt - Date.now()) } : {}),
				});
				return {
					content: [
						{
							type: "text" as const,
							text: `没有派发：${profileName} 的额度已用尽。\n${verdict.reason}\n换账户（profile）或换 agent（qoder），或等它恢复。`,
						},
					],
					details: { skipped: "quota-exhausted", profile: profileName, reason: verdict.reason },
				};
			}
		}

		// 长任务不该占住前台：用户实测"多 agent 一跑就没法和主 agent 交流"。
		// 派发**一律后台**（2026-12-10 用户决策，见 docs/ISSUES.md 同日条目）：
		// 前台会把主 agent 锁住几分钟，"多 agent"于是退化成"单 agent 加长版"。
		// 前台唯一的价值是"立刻要结果"，而那种小任务本来就该主 agent 自己 bash/read 做完——
		// 派一个 agent 的固定成本（brief + ~17k 前缀）远高于直接做。
		// `PI_ALLOW_FOREGROUND=1` 只给自动化测试留同步拿结果的通道；模型侧看不到这条路，schema 里也没有。
		if (p.detach !== false || process.env.PI_ALLOW_FOREGROUND !== "1") {
			// 并行/内存预算要在**派发前**判：WSL2 上同时起 4 个 agent 会把系统压进 swap，终端会被一起带走。
			const parallel = parallelBudget(Math.max(1, normalizedTasks?.length ?? 1));
			if (normalizedTasks && normalizedTasks.length > 1 && parallel.allowed < normalizedTasks.length) {
				const hasDeps = normalizedTasks.some((task) => Boolean((task as { needs?: unknown[] })?.needs?.length));
				// 后台作业内部仍按预算调度；这里只需要拦住"有依赖却要拆批"这种真的跑不了的组合。
				if (hasDeps)
					return {
						...refuse(`${parallel.note ?? ""}\n这批任务之间有依赖，不能自动拆批；请先 /agent parallel 降并发再派。`),
						isError: true,
					};
				warnings.push(parallel.note ?? "");
			}
			return withWarnings(
				await startDetachedJob({
					pi,
					state,
					// 后台完成就**主动唤醒**（而不是躺在 nextTurn 里等用户下次说话）：
					// 空等几分钟 vs 多 1 次请求唤醒——后者永远更划算。
					opts: { ...p, detach: true, wakeOn: p.wakeOn ?? "done" },
					agent,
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
		// ↓ 仅测试路径（PI_ALLOW_FOREGROUND=1 且显式 detach:false）：同步拿结果的旧行为。
		const results = (await runBatch(opts)).map((result) => (detail === "full" ? result : recordSkippedReceipt(result, RUNS_DIR)));
		rememberRejectedModels(results);
		rememberQuota(results);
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
	// 模型/档位在派发边界校验一次（值来自厂商 CLI 的清单，见 core/model-catalog.ts）
	const catalogIssue = modelEffortGuard(p);
	if (catalogIssue) return refuse(catalogIssue);
	const maxDelegations = getMaxDelegations();
	if (state.delegations >= maxDelegations && !p.force) {
		return refuse(`本会话已派发 ${state.delegations} 次（上限 ${maxDelegations}）。剩下的自己做，或用 /codex budget <n> 放开上限。`);
	}
}
/** 只在调用方显式给了 model/effort 时校验：profile 级配置是用户自己设的，改由选择框（有探测）把关 */
function modelEffortGuard(p: any): string | undefined {
	if (!p.model && !p.effort) return undefined;
	const picked = pickProfile(p.profile ?? resolveAgent(p.agent, p.force ? { enforce: false } : loadAgentsConfig().routing));
	if (picked.error) return undefined; // 路径错误交给后面的既有检查报
	const provider = PROVIDERS.find((entry) => entry.agent === (picked.profile.agent ?? "codex"));
	if (!provider) return undefined;
	const options = { bin: picked.profile.bin ?? provider.bin, configDir: picked.profile.configDir, env: process.env };
	// codex 没有 capabilities()（它不探测，直接读 models_cache.json），所以要分别取：
	// 只依赖 capabilities 会让 codex 的模型校验静默失效（曾经就是这样）。
	const catalog = provider.capabilities?.(options) ?? {
		models: provider.discoverModels(options),
		efforts: provider.effortsFor?.(options, p.model) ?? [],
	};
	return modelCatalogRefusal({ profileName: picked.name, model: p.model, effort: p.effort, catalog, force: Boolean(p.force) });
}
/**
 * 把"服务器拒了这个模型"记进本地能力缓存：账号套餐导致的拒绝只会在运行时暴露，
 * CLI 的模型列表里它照样在。记下来，下次 /agent model 的候选就不再摆它。
 */
function rememberQuota(results: RunResult[]): void {
	for (const result of results) {
		if (!result.feedback?.quotaExhausted) continue;
		const profile = result.profile ?? pickProfile(result.agent ?? "codex").name;
		if (!profile) continue;
		// 冷却期优先用 provider 给的 retryAfterMs（有就说明它知道什么时候恢复），否则用默认 30 分钟。
		const text = `${result.error ?? ""} ${result.lastMessage ?? ""}`;
		// 恢复时间优先用 provider 原文（`try again at ...`），其次才是 header 的 retryAfterMs，最后默认 30 分钟。
		const resetAt = parseResetAt(text);
		const retryAfterMs = resetAt ? resetAt - Date.now() : result.feedback.retryAfterMs;
		markQuotaExhausted(profile, { ...(retryAfterMs ? { retryAfterMs } : {}), reason: text.trim().slice(0, 200) });
	}
}

function rememberRejectedModels(results: RunResult[]): void {
	for (const result of results) {
		const text = `${result.lastMessage ?? ""} ${(result.messages ?? []).join(" ") ?? ""}`;
		if (!/model_not_in_accessible_catalog|Model metadata for .* not found/i.test(text)) continue;
		// 模型名只能从错误文本里取（RunResult 不记录"请求的模型"）；取不到就不写，别瞎记
		const model =
			text.match(/['"`]([\w.-]+)['"`] model is not supported/i)?.[1] ?? text.match(/model metadata for `?([\w.-]+)`?/i)?.[1];
		if (!model) continue;
		const agent = result.agent === "qoder" ? "qoder" : "codex";
		const picked = pickProfile(agent);
		markModelUnavailable(agent, picked.profile.configDir, model, text.slice(0, 160));
	}
}

function delegateTaskDefaults(p: any, agent: ReturnType<typeof resolveAgent>) {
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
		agent,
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

/**
 * 工具调用阶段的即时渲染：展示派什么 agent、用什么模型/传输、做什么。
 *
 * 与 Pi subagent 的 renderCall 对齐：用组件树（不是手拼字符串），
 * 每次工具调用时框架会自动调它。当前只做单任务的简单展示，
 * tasks/chain 多步骤的展示在 renderResult 里展开。
 */
function delegateRenderCall(args: Record<string, unknown>, theme: { fg: (c: string, t: string) => string; bold: (t: string) => string; dim: (t: string) => string }): Text {
	const agentName = (args.agent as string) || (args.profile as string) || "codex";
	const transport = (args.transport as string) || "auto";
	const chainLen = (args.chain as unknown[])?.length;
	const tasksLen = (args.tasks as unknown[])?.length;
	const taskPreview = chainLen ? `chain (${chainLen} steps)` : tasksLen ? `parallel (${tasksLen} tasks)` : (args.task as string) || "...";
	const preview = taskPreview.length > 60 ? `${taskPreview.slice(0, 60)}...` : taskPreview;

	let text = theme.fg("toolTitle", theme.bold("delegate ")) + theme.fg("accent", agentName);
	if (args.model) text += theme.fg("muted", ` · ${args.model}`);
	if (args.effort) text += theme.fg("muted", ` · ${args.effort}`);
	text += theme.fg("muted", ` · ${transport}`);
	if (args.detach) text += theme.fg("warning", " · 后台");
	if (args.sandbox && args.sandbox !== "workspace") text += theme.fg("muted", ` · ${args.sandbox}`);
	text += `\n  ${theme.fg("dim", preview)}`;
	return new Text(text, 0, 0);
}

/**
 * 结果阶段的渲染：折叠时显示摘要 + 用量，展开时显示完整输出（对齐 Pi subagent）。
 *
 * 每个 run 的状态从 result.details 里取（单来源、不依赖外部状态），
 * 每次 onUpdate 回调重建组件（不存在"上一帧残留"）。
 */
function delegateRenderResult(
	result: { content: { type: string; text?: string }[]; details?: unknown },
	{ expanded }: { expanded: boolean },
	theme: { fg: (c: string, t: string) => string; bold: (t: string) => string; dim: (t: string) => string },
): Text | Container {
	const detail = result.details as { results?: { name?: string; status?: string; agent?: string; durationMs?: number; usage?: { input: number; output: number; cached?: number; turns?: number }; model?: string; lastMessage?: string; commands?: unknown[]; error?: string }[] } | undefined;
	const runs = detail?.results ?? [];
	if (!runs.length) {
		const txt = result.content[0];
		return new Text(txt?.type === "text" ? (txt.text ?? "(no output)") : "(no output)", 0, 0);
	}

	if (!expanded) {
		// 折叠态：每行显示 图标 + agent名 + 状态 + 摘要一行 + 用量
		let text = "";
		for (const r of runs) {
			const icon = r.status === "completed" ? theme.fg("success", "✓") : r.status === "awaiting" ? theme.fg("warning", "❓") : r.status === "running" ? theme.fg("warning", "⏳") : theme.fg("error", "✗");
			const name = r.name || r.agent || "?";
			const status = r.status || "?";
			const summary = (r.lastMessage || r.error || "").split("\n")[0].slice(0, 60);
			const dur = r.durationMs ? `${Math.round(r.durationMs / 1000)}s` : "";
			const tok = r.usage ? `↑${formatRenderShort(r.usage.input)}↓${formatRenderShort(r.usage.output)}` : "";
			text += `${icon} ${theme.fg("accent", name)} ${theme.fg("muted", `[${status}]`)}`;
			if (dur) text += ` ${theme.fg("dim", dur)}`;
			if (summary) text += `\n  ${theme.fg("dim", summary)}`;
			if (tok) text += ` ${theme.fg("dim", tok)}`;
			text += "\n";
		}
		text += theme.fg("muted", "Ctrl+O 展开完整输出");
		return new Text(text, 0, 0);
	}

	// 展开态：完整 Container 组件树
	const container = new Container();
	for (const r of runs) {
		const icon = r.status === "completed" ? "✓" : r.status === "awaiting" ? "❓" : r.status === "running" ? "⏳" : "✗";
		container.addChild(new Text(`${icon} ${theme.fg("accent", theme.bold(r.name || r.agent || "?"))} ${theme.fg("muted", `[${r.status || "?"}]`)}`, 0, 0));

		if (r.durationMs) container.addChild(new Text(theme.fg("dim", `耗时 ${Math.round(r.durationMs / 1000)}s`), 0, 0));

		if (r.lastMessage) {
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── 输出 ───"), 0, 0));
			container.addChild(new Markdown(r.lastMessage.slice(0, 4000), 0, 0, {} as never));
		}

		if (r.error) {
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("error", `错误: ${r.error.slice(0, 200)}`), 0, 0));
		}

		if (r.usage) {
			container.addChild(new Spacer(1));
			const u = r.usage;
			container.addChild(new Text(theme.fg("dim", `↑${formatRenderShort(u.input)} ↓${formatRenderShort(u.output)} R${formatRenderShort(u.cached ?? 0)}${r.model ? ` · ${r.model}` : ""}${u.turns ? ` · ${u.turns} turns` : ""}`), 0, 0));
		}

		if (r.commands?.length) container.addChild(new Text(theme.fg("muted", `${r.commands.length} 条命令`), 0, 0));

		container.addChild(new Spacer(1));
	}
	return container;
}

function formatRenderShort(n: number): string {
	if (n < 1000) return String(n);
	if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 1000000) return `${Math.round(n / 1000)}k`;
	return `${(n / 1000000).toFixed(1)}M`;
}
