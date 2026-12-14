import { resolveInjection, unsupportedInjection } from "../prompt/injection.js";
import { resolveControlLevel } from "../core/control.js";
import { cachedCliVersion } from "../core/model-catalog.js";
import { mirrorIntent } from "../orchestration/mirror.js";
import { attemptDirFor, captureRepairBaseline, enforceRepairWorkspace } from "./orchestrator/repair-guard.js";
import { prepareOutputSchema, type DelegationPreflightOptions } from "../core/brief-lint.js";
import type { TransportName } from "../bridge/transport.js";
import { randomUUID } from "node:crypto";
import type { Lease } from "./leases.js";
import { announceWriter, foreignWriters as countForeignWriters, retireWriter } from "./presence.js";
import type { AgentName, Board, ExtensionState, PrepOk, RunResult, TaskSpec } from "../core/types.js";
import { AdmissionError } from "./scheduler.js";
import {
	applyResultPostProcess,
	attemptContext,
	persistProtocolReportArtifacts,
	settleAwaiting,
	writeSettledMeta,
} from "./orchestrator/result-post.js";
import {
	AGENT_DIR,
	BRIEF_INLINE_CHARS,
	CODEX_EFFORT,
	CODEX_MODEL,
	DEFAULT_TIMEOUT_SEC,
	MAX_PARALLEL,
	QODER_EFFORT,
	QODER_MAX_SEC,
	QODER_MODEL,
	RUNS_DIR,
	SANDBOX,
	STRUCTURED,
	readAgentMaxTurns,
} from "../core/config.js";
import { join, resolve } from "node:path";
import { isGitRepo } from "../core/shell.js";
import { decideIsolation } from "./isolation.js";
import { isolationViolation } from "./isolation-guard.js";
import { RESULT_SCHEMA } from "../core/report.js";
import { pool, skipResult } from "./report.js";
import { readSteeringHistory, recordSkippedReceipt, writeHandoff } from "../store/receipt.js";
import { readLedger } from "../store/ledger.js";
import { compileBriefing } from "./brief.js";
import { resolveDelegationRole, type LoadedRole } from "../prompt/role-loader.js";
import { cliRoleModel } from "../prompt/role.js";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { checkAgentsConfig, pickProfile, resolveModelSpec, loadAgentsConfig } from "../core/agents-config.js";
import { updateIdentity } from "../core/run-identity.js";
import { spawnHook } from "../core/boundary-evidence.js";
import { withModelFixHint } from "../core/model-guard.js";
import { readNativeInventory } from "../core/native-inventory.js";
import { homedir } from "node:os";
import { checkMcpRequest, prepareQoderMcp, resolveCodexLaunchHome } from "../core/mount.js";
import { prepareWorkspace, type ValidationContext, resetFinalMessage, writeValidation } from "./validation.js";
import { createAttemptBudget, type AttemptKind } from "../bridge/termination.js";
import { planDag, runDag } from "./dag.js";
import { runSelectedAttempt } from "./orchestrator/sdk-attempt.js";
import { finalizeSpawnPhase } from "./orchestrator/finalize.js";
import { traceMcpMount } from "./orchestrator/mcp-trace.js";
import { resolveDispatchRole } from "./orchestrator/roles.js";
import { markConnect, markReport, prepareRunDir, spawnFailure } from "./orchestrator/boundary-step.js";
import { retryAndValidatePhase } from "./orchestrator/retry-phase.js";
import { readSubmittedReport } from "../core/report-tool.js";

import { buildBriefingWithContext } from "./orchestrator/brief-context.js";
import { resolveDispatchIntent } from "../core/sandbox.js";
import { MAX_STEERING_MESSAGES, runTaskSession } from "./session-loop.js";
import { prepareSpec as prepareSpecFor } from "./orchestrator/prepare.js";
/** runBatch 的入参：三种派发形态 + 共用的信号/进度回调。 */
type BatchOptions = {
	task?: TaskSpec & DelegationPreflightOptions;
	tasks?: (TaskSpec & DelegationPreflightOptions)[];
	chain?: (TaskSpec & DelegationPreflightOptions)[];
	baseCwd: string;
	serialize?: boolean;
	name?: string;
	jobId?: string;
	signal?: AbortSignal;
	onProgress?: (t: string) => void;
	/** 第一次真正起进程时触发：带 runId/runDir，调用方据此在会话里插一张运行卡。 */
	onStarted?: (run: { runId: string; runDir: string }) => void;
	onResult?: (result: RunResult) => void;
	/** 后台作业（detach）：排队不设墙钟上限，见 scheduler 的 queueTimeoutMs=0 语义。 */
	detached?: boolean;
};

export function createOrchestrator(
	board: Board,
	services?: Pick<
		ExtensionState,
		| "scheduler"
		| "bridgeEvents"
		| "costs"
		| "questions"
		| "runsDir"
		| "memory"
		| "liveSessions"
		| "appServerPool"
		| "refreshAgentStatus"
		| "lastCtx"
		| "lifecycle"
	>,
) {
	const { scheduler, bridgeEvents, questions, memory, liveSessions, refreshAgentStatus, lastCtx } = services ?? {};
	const runsDir = services?.runsDir ?? RUNS_DIR; // 装配根注入优先；老测试退回模块常量
	const prepareSpec = (spec: TaskSpec, baseCwd: string): PrepOk | { error: string } =>
		prepareSpecFor(spec, baseCwd, {
			runsDir,
			uniqueId: Boolean(scheduler || bridgeEvents || liveSessions || spec.handoff),
			answeredRunId: questions ? spec.answer?.runId : undefined,
			resuming: Boolean(questions && spec.answer),
		});
	type PreparedSpawnPhaseOk = {
		handoffId?: string;
		repairReports: boolean;
		wt: string | undefined;
		runCwd: string;
		validationContext: ValidationContext | undefined;
		budget: ReturnType<typeof createAttemptBudget> | undefined;
		prof: ReturnType<typeof pickProfile>;
		agent: AgentName;
		prompt: string;
		continuePrompt: string;
		model: string | undefined;
		effort: string | undefined;
		contextWindow: number | undefined;
		configDir: string | undefined;
		sandboxMode: string;
		outputSchema: string | undefined;
	};
	const preparePrompts = (
		spec: TaskSpec,
		p: PrepOk,
		runCwd: string,
		wt: string | undefined,
		agent: AgentName,
		role?: LoadedRole,
	): { prompt: string; continuePrompt: string } => {
		/* Explicit context takes priority because historical notes may be stale. */ const eff: TaskSpec =
			spec.handoff || memory || spec.context?.trim() ? spec : { ...spec, context: readLedger(p.cwd) || spec.context };
		/* Keep recall separate so the brief identifies it as historical material. */ const memoryContext =
			memory && !spec.handoff && !spec.context?.trim() ? readLedger(p.cwd, 30, memory, p.runId) : undefined;
		// promptHash 不再保留：它当年只写进 meta.json 的 `promptHash`，而那个字段从没有读者
		// （meta 退役 C2 一并删除）。brief 正文本身就在 run 目录的 briefing.md 里。
		/* An interactive answer already carries the continuation prompt. */ const { brief } =
			spec.answer && questions
				? { brief: "" }
				: compileBriefing(
						buildBriefingWithContext({ ...eff, agent }, runCwd, p.resumeThread, wt, memoryContext),
						role,
						resolveInjection(spec.inject),
						// 只有**真的枚举到**才去重：否则重复列一遍，好过把唯一可用的索引删掉
						nativeInventoryForBrief(
							agent,
							role?.profile && pickProfile(role.profile).profile.configDir
								? resolve(homedir(), pickProfile(role.profile).profile.configDir!.replace(/^~(?=\/|$)/, homedir()))
								: undefined,
						),
					);
		const briefPath = join(p.runDir, "briefing.md");
		let briefOnDisk = false;
		try {
			mkdirSync(p.runDir, { recursive: true });
			if (!spec.answer || !questions) {
				writeFileSync(briefPath, brief);
				briefOnDisk = statSync(briefPath).size > 0;
			}
		} catch {
			/* 落盘失败仍可派发：退化为 inline */
		}
		// qoder（Claude Code 系）对 **cwd 之外**的 Read 需要人工审批，非交互派发没有审批界面 →
		// 连我们自己写的 `codex-runs/<run>/briefing.md` 都读不到（实测两轮空转）。
		// 所以 qoder 一律内联；codex 仍按体积决定（大 brief 走指针，省 argv 与 token）。
		const canReadOutsideCwd = agent !== "qoder";
		// 写盘后发现 0 字节（磁盘满/权限）也退回 inline：没有可读的 brief 时指针等于死路。
		const small = spec.inlineBriefing !== false && (brief.length <= BRIEF_INLINE_CHARS || !canReadOutsideCwd || !briefOnDisk);
		const pointer =
			resolveInjection(spec.inject).prompt !== "full"
				? `Read the delegation brief at ${briefPath} and follow it exactly. (run ${p.runId})`
				: // 不再写"只碰第 3 节列出的路径"：第 3 节现在是**拒绝表**（仓库内任意可改），
					// 旧措辞会让 agent 把"未列出"当成"不许改"而停工（实测同一晚两次）。
					`Read the delegation brief at ${briefPath} and follow it exactly. Section 3 lists only forbidden paths, not the allowed ones: you may modify any file inside the repository except those. Report in the section 7 / 7.1 format at the end. If the brief and the repository disagree, trust the repository and say so. (run ${p.runId})`;
		return {
			// 续跑不再注入「上次已完成」摘要（B3 删派生快照，路线 B）：摘要来自派生文件，
			// 删除后接受「续跑 agent 可能重做已完成的工具工作」；resumeThread 的传递保持不变。
			prompt: questions && spec.answer ? spec.answer.prompt : small ? brief : pointer,
			continuePrompt: `继续上一次未完成的同一任务：你已有完整上下文，不要重新通读仓库、不要重读 brief。上次被中止是上游传输层卡住，不是你的判断错误；把剩下的部分做完，并按 brief 第 7 / 7.1 节格式给出最终答复。(run ${p.runId})`,
		};
	};
	/** brief 期的原生清单：只用于"去重"，枚举不到就返回 undefined（全量注入）。 */
	const nativeInventoryForBrief = (agent: AgentName, configDir?: string) => {
		const inventory = readNativeInventory(agent, { configDir });
		return inventory.enumerated ? { skills: inventory.skills, enumerated: true } : undefined;
	};

	const resolveRunSpec = (
		spec: TaskSpec,
		p: PrepOk,
		prof: ReturnType<typeof pickProfile>,
		wt: string | undefined,
		agent: AgentName,
		role?: LoadedRole,
	) => {
		const chosen = resolveModelSpec(
			agent,
			{ model: spec.model, effort: spec.effort },
			{ model: prof.profile.model, effort: prof.profile.effort },
			agent === "codex" ? { model: CODEX_MODEL, effort: CODEX_EFFORT } : { model: QODER_MODEL, effort: QODER_EFFORT },
			loadAgentsConfig(),
			// 角色声明的档位排在 task 之后、profile 之前：任务显式指定永远赢，角色是"这活适合什么模型"的自述。
			// `cliRoleModel` 会丢掉 Pi 风格的 `provider/model`（上游 `.pi/agents/*.md` 常见），否则 CLI 会因未知模型失败。
			{ model: cliRoleModel(role), effort: role?.defaultEffort },
		);
		const configDir = prof.profile.configDir ? resolve(homedir(), prof.profile.configDir.replace(/^~(?=\/|$)/, homedir())) : undefined;
		// 上下文窗口只对 qoder 有意义（codex 写在 config.toml 的 model_context_window）
		const contextWindow = agent === "qoder" ? prof.profile.contextWindow : undefined;
		const sandboxMode =
			p.planOnly || (spec.role !== undefined && p.sandboxKey === "read")
				? "read-only"
				: wt
					? "workspace-write"
					: SANDBOX[p.sandboxKey];
		const structured = spec.structured === false ? false : STRUCTURED && agent === "codex";
		const output = structured ? prepareOutputSchema(join(p.runDir, "result.schema.json"), RESULT_SCHEMA) : { outputSchema: undefined };
		return "error" in output
			? { error: output.error }
			: { model: chosen.model, effort: chosen.effort, contextWindow, configDir, sandboxMode, ...output };
	};
	const prepareSpawnPhase = (
		spec: TaskSpec,
		p: PrepOk,
		permissions?: import("../core/permissions.js").PermissionsConfig,
	): { error: string } | PreparedSpawnPhaseOk => {
		const resolved = resolveDispatchRole(spec, p, resolveDelegationRole);
		if (resolved.error !== undefined) return { error: resolved.error };
		const role: LoadedRole | undefined = resolved.role;
		const prof = pickProfile(spec.profile ?? role?.profile ?? spec.agent);
		if (prof.error) return { error: prof.error };
		const agent: AgentName = prof.profile.agent === "qoder" ? "qoder" : "codex";
		const injectionError = unsupportedInjection(spec.inject, agent);
		if (injectionError) return { error: injectionError };
		const ws = prepareWorkspace(role?.defaultSandbox === "read" ? { ...spec, worktree: false } : spec, p, {
			permissions,
			answerWorktree: questions ? spec.answer?.worktree : undefined,
		});
		if (ws.error !== undefined) return { error: spawnFailure(ws.error, agent, prof.name, spec.sandbox) };
		const fenceError = prepareRunDir(spec, p.runDir, p.runId, ws.wt, p.planOriginDir); // ③ fencing + 续跑注记 + spawn 钩子
		if (fenceError) return { error: fenceError };
		// 双写 intent：过了 fencing、进程即将拉起。恢复靠它区分"跑过但没结算"与"从没派过"。
		void mirrorIntent((services ?? {}) as ExtensionState, { runId: p.runId, agent, briefRef: "briefing.md" });
		const runSpec = resolveRunSpec(spec, p, prof, ws.wt, agent, role);
		if (runSpec.error !== undefined) return { error: runSpec.error };
		const prompts = preparePrompts(spec, p, ws.runCwd, ws.wt, agent, role);
		// A receipt can reference the handoff only after its artifact has been written.
		const handoff = spec.handoff && writeHandoff(p.runDir, p.runId, prof.name, spec.handoff);
		if (handoff && "error" in handoff) return handoff;
		return { ...ws, prof, agent, handoffId: handoff?.id, repairReports: spec.structured !== false, ...prompts, ...runSpec };
	};
	const spawnOne = async (
		spec: TaskSpec,
		baseCwd: string,
		signal?: AbortSignal,
		onProgress?: (t: string) => void,
		onStarted?: (run: { runId: string; runDir: string }) => void,
		batchId?: string,
		detached?: boolean,
	) => {
		if (spec.steer && spec.steer.length > MAX_STEERING_MESSAGES)
			return skipResult(spec.name ?? "run", `steer accepts at most ${MAX_STEERING_MESSAGES} messages`);
		if (bridgeEvents && !bridgeEvents.healthy()) return skipResult(spec.name ?? "run", "bridge persistence failed; admission stopped");
		const { config, errors } = checkAgentsConfig();
		if (errors.length) return skipResult(spec.name ?? "run", errors.join("\n"));
		// withMcp 未知名字在派发边界报错：静默丢弃会让调用方以为能力已授予（回执 capability.granted 会撒谎）。
		const mcpRequestError = spec.withMcp?.length ? checkMcpRequest(AGENT_DIR, spec.withMcp) : undefined;
		if (mcpRequestError) return skipResult(spec.name ?? "run", mcpRequestError);
		const injected = resolveInjection(spec.inject),
			requested: TaskSpec & DelegationPreflightOptions = spec;
		spec = {
			...requested,
			roots: [...new Set([...(config.permissions?.roots ?? []), ...(spec.roots ?? [])])],
			...(!injected.skills && { skills: undefined }),
			...(!injected.mcp && { mcp: undefined }),
		} as TaskSpec;
		const p = prepareSpec(spec, baseCwd);
		if ("error" in p) return skipResult(spec.name ?? "run", p.error);
		// 在场标记：让**别的 Pi 会话**知道"这个仓库有人在写"，从而自动开 worktree 而不是互踩。
		// 只读任务不登记（它不改盘，登记会让并发只读任务把对方误判成写冲突）。
		const presence = (spec.sandbox ?? "workspace") === "read" ? undefined : announceWriter(baseCwd, p.runId);
		const touchPresence = () => presence?.touch();
		const steeringHistory = spec.answer ? readSteeringHistory(p.runDir) : undefined;
		const phase = prepareSpawnPhase(spec, p, config.permissions);
		// 空 brief 等于让 agent 在黑暗里跑：宁可当场失败，也不留一个 0 字节的目录骗人
		// （实测那种 run 会一直显示 running，事后只能靠 ps 才看得出它早就没了）。
		if ("agent" in phase && !phase.prompt.trim() && !(questions && spec.answer)) {
			const skipped = skipResult(p.name, "brief 为空：拒绝派发（检查 task / acceptance / files 是否都为空）");
			return recordSkippedReceipt(skipped, runsDir, spec);
		}
		if (!("agent" in phase)) {
			const skipped = skipResult(p.name, phase.error);
			return spec.role === undefined && spec.inject === undefined && spec.handoff === undefined
				? skipped
				: recordSkippedReceipt(skipped, runsDir, spec);
		}
		const { wt, runCwd, validationContext, prof, agent, configDir, sandboxMode, outputSchema, model, effort, contextWindow } = phase;
		// 把"这次到底谁在跑、用什么模型"写进身份文件：运行卡/排障都只能从它读（meta.json 已退役）。
		// 写失败不拦派发，但必须留痕——否则卡片会安静地回落到 CLI 默认模型去显示一个没用的模型名
		// （2026-12-13 实测：显示 gpt-6.3-astra、实际 gpt-6.2-sol），这正是这次要消除的那类谎言。
		if (!updateIdentity(p.runDir, { agent, profile: prof.name, ...(model ? { model } : {}), ...(effort ? { effort } : {}) })) {
			spawnHook(p.runDir, `identity-model-write-failed: agent=${agent} profile=${prof.name}`, null, 0);
		}
		let budget = phase.budget;
		let prompt = phase.prompt,
			didStart = false,
			attemptCount = 0;
		const maxTurns = readAgentMaxTurns();
		let holdThread = false;
		const quotaGroup = prof.profile.quotaGroup?.trim() || "default";
		// codex 直通 configDir 的前置校验：没有 auth.json（从没登录过）就退回默认 home，绝不"挂载后再用"。
		const launchConfigDir = agent === "qoder" ? configDir : resolveCodexLaunchHome(configDir);
		// app-server 退回默认模型时的原因（本 attempt 内有效）
		let modelFallback: string | undefined;
		const runOnce = async (
			resumeThread: string | undefined,
			forkFrom?: string,
			kind: AttemptKind = "initial",
			repair?: { prompt: string; attempt: number },
			steering?: { liveSession?: import("../bridge/live-sessions.js").LiveSession; onPromptAccepted?: () => void },
		) => {
			const repairing = !!repair;
			const attemptPrompt =
				// 不再往 prompt 里追加"报告索引"格式要求：报告形状不再是门槛（B4 去硬 schema），
				// 结构化报告的说明在 brief 第 7 / 7.1 节里，按"建议"口径给。
				repair?.prompt ?? prompt;
			/* Separate repair artifacts preserve the original attempt’s evidence. */
			const attemptDir = attemptDirFor(p.runDir, repair);
			const execute = async (lease?: Lease) => {
				if (!repairing && budget && !budget.take(kind)) return skipResult(p.name, "attempt-cap");
				// Pin the MCP artifact after admission so cancelled queue entries leave no mount output.
				// codex 没有 --mcp-config：withMcp 对它只审计不投递（capability.granted 在 result-post 记）。
				const mountedMcp = agent === "qoder" ? prepareQoderMcp(AGENT_DIR, attemptDir, spec.withMcp ?? []) : undefined;
				if (agent === "qoder") {
					traceMcpMount(p.runDir, mountedMcp);
					// 边界取证：connect 阶段——预期挂载 vs 实际装配（agent 侧 mcp_list 对账留待结算时补）
					markConnect(p.runDir, Object.keys(mountedMcp?.servers ?? {}));
				}
				const _spawnStarted = Date.now();
				// 边界取证第三点：report 阶段——记录 report.json 是否真的到了（对账依据）
				/* A fresh baseline attributes workspace changes specifically to the report rewrite. */
				const repairBaseline = captureRepairBaseline(repairing, runCwd);
				if (validationContext || (questions && spec.answer)) resetFinalMessage(attemptDir);
				attemptCount++;
				if (!didStart) {
					didStart = true;
					onStarted?.({ runId: p.runId, runDir: p.runDir });
				}
				const attemptArgs = {
					// prettier-ignore
					...attemptContext({
						lease, questions: !!questions, repairing, worktree: wt, spec, runCwd, agent,
						profileName: prof.name, binPath: prof.profile.bin, validation: validationContext,
						reportOnly: repairing,
						onModelFallback: (reason: string) => { modelFallback = reason; },
					}),
					trackAdmission: !!scheduler,
					batchId,
					prompt: attemptPrompt,
					agent,
					verify: repairing ? undefined : spec.verify,
					binPath: spec.binPath ?? prof.profile.bin,
					configDir: launchConfigDir,
					mountedMcp,
					envExtra: prof.profile.env,
					profileName: prof.name,
					modelSpec: { model, effort, contextWindow },
					jobId: spec.jobId,
					outputSchema,
					cwd: runCwd,
					runDir: attemptDir,
					timeoutMs:
						(agent === "qoder"
							? Math.min(spec.timeoutSec ?? QODER_MAX_SEC, QODER_MAX_SEC)
							: (spec.timeoutSec ?? DEFAULT_TIMEOUT_SEC)) * 1000,
					label: p.name,
					sandboxLabel: repairing ? SANDBOX.read : sandboxMode,
					planOnly: !repairing && p.planOnly,
					signal,
					// 进度即心跳：不刷就会在第 10 分钟过期，别的会话便以为没人写
					onProgress: (t: string) => {
						touchPresence();
						onProgress?.(t);
					},
				};
				const bridgeAttempt = bridgeEvents?.start({
					runId: p.runId,
					runDir: p.runDir,
					batchId,
					agent,
					label: p.name,
					transport: agent === "codex" ? "app-server" : "sdk-qoder",
					modelSpec: { model, effort, contextWindow },
					profileName: prof.name,
				});
				const result = await runSelectedAttempt(
					attemptArgs,
					{
						spec: repairing ? { ...spec, answer: undefined } : spec,
						resume: resumeThread,
						forkFrom,
						appServerPool: services?.appServerPool,
						board,
						holdThread,
						...steering,
					},
					{ transport: prof.profile.transport as TransportName | "sdk" | undefined },
				);
				if (bridgeAttempt) result.attemptId ??= bridgeAttempt.attemptId;
				// app-server/sdk 的 awaiting 判定必须在这里补（blocked 不会直接变 failed）。
				if (!repairing) await settleAwaiting(result, () => questions?.finish(result, attemptArgs), refreshAgentStatus, lastCtx);
				result.controlLevel = resolveControlLevel({ agent, configDir: launchConfigDir });
				// 模型被服务端拒绝时把"下一步该敲什么"写进回执（不做自动换模型）
				result.error = withModelFixHint(result.error, prof.name, spec.model);

				const nativeInventory = nativeInventoryForBrief(agent, configDir) ? "enumerated" : "unknown";
				applyResultPostProcess({
					result,
					spec,
					sandboxMode,
					runCwd,
					validation: validationContext,
					nativeInventory,
				});
				if (result.runDir) result.integrity = persistProtocolReportArtifacts(result);
				enforceRepairWorkspace({
					baseline: repairBaseline,
					result,
					runCwd,
					readOnly: (spec.sandbox ?? "workspace") === "read",
				});
				if (validationContext && !writeValidation({ ...result, runDir: p.runDir }, attemptCount, kind)) scheduler?.stop();
				scheduler?.observe(quotaGroup, result, result.feedback);
				markReport(attemptDir, result.status === "completed" ? undefined : (result.error ?? result.status)); // 边界取证第三点
				bridgeAttempt?.end(result);
				return result;
			};
			try {
				return scheduler
					? await scheduler.run(
							{
								cwd: p.cwd,
								quotaGroup,
								threadKey: forkFrom ? undefined : resumeThread,
								signal,
								queueTimeoutMs: detached ? 0 : undefined,
							},
							execute,
						)
					: await execute();
			} catch (error) {
				if (!(error instanceof AdmissionError)) throw error;
				return {
					...skipResult(p.name, error.code),
					admissionCode: error.code,
					retryable: error.code === "queue-full" || error.code === "queue-timeout",
				};
			}
		};
		// 逻辑 run 要在准入等待与传输重试之间登记一次：exec 路径才能在不碰子进程 stdin 的情况下接收排队消息。
		const res = await runTaskSession(spec.steer, {
			run: p,
			signal,
			liveSessions,
			steeringHistory,
			submittedReport: () => readSubmittedReport(p.runDir) !== undefined,
			maxTurns,
			attempt: async ({ turn, prompt: delta, resume, forkFrom, liveSession, confirmDelivery }) => {
				holdThread = turn < maxTurns;
				if (delta !== undefined) {
					prompt = delta;
					// Existing retry budgets count attempts within a turn, so a continuation needs its own.
					if (budget) budget = createAttemptBudget();
				}
				let promptAccepted = false;
				const steering = {
					liveSession,
					onPromptAccepted:
						confirmDelivery &&
						(() => {
							promptAccepted = true;
							confirmDelivery();
						}),
				};
				const firstResult = await runOnce(resume, forkFrom, "initial", undefined, steering);
				return retryAndValidatePhase({
					result: firstResult,
					p: turn === 1 ? p : { ...p, resumeThread: resume },
					phase,
					signal,
					// Retry/continuation 需要自己的 prompt；delta 等到传输确认送达后才可移除。
					setPrompt: (value) => (prompt = delta && !promptAccepted ? value + "\n\n" + delta : value),
					// 报告修复是独立文本 attempt，用户增量留到任务的下一 turn。
					runOnce: (resumeThread, forkSource, kind, repair) =>
						runOnce(resumeThread, forkSource, kind, repair, repair ? undefined : steering),
					getAttemptCount: () => attemptCount,
					policy: { schedulerEnabled: !!scheduler, onSchedulerStop: () => scheduler?.stop() },
				});
			},
		});
		if (p.baseline) res.baselineCommit ??= p.baseline;
		// 结果对象也带上账户名：额度冷却要按"真正用过的账户"记，回执之外的消费方也读得到。
		res.profile ??= prof.name;
		// G15：只记真正传入运行器的 model/effort；优先级为 task > profile > agents.json > env。
		res.modelResolved ??= model;
		res.effortResolved ??= effort;
		// app-server 退回服务端默认模型时真实模型未知，只留 modelFallback。
		if (res.modelFallback) {
			res.modelResolved = undefined;
			res.effortResolved = undefined;
			// 身份文件里的 model/effort 是"请求值"，这一刻已经不代表实际——必须删掉并标记，
			// 否则运行卡会继续把请求模型当实际模型显示（回执这边已经按"未知"处理了，两边口径要一致）。
			updateIdentity(p.runDir, { model: undefined, effort: undefined, modelFallback: res.modelFallback });
		}
		if (res.agentVersion === undefined) {
			// 只读缓存，不为了一个字段多起一个进程（版本在能力探测时就记下了）
			const bin = spec.binPath ?? prof.profile.bin;
			if (bin) res.agentVersion = cachedCliVersion(bin);
		}
		writeSettledMeta(p.runDir, res, injected, phase.handoffId, p.baseline);
		if (modelFallback) res.modelFallback ??= modelFallback;
		/* The caller needs the receipt on disk when it receives the final result. */ return finalizeSpawnPhase(
			spec.role === undefined ? spec : { ...spec, sandbox: p.sandboxKey },
			p,
			res,
			wt,
			{ ...services, lifecycle: services?.lifecycle },
		);
	};
	const runBatch = async (opts: BatchOptions): Promise<RunResult[]> => {
		// `name` 只用于旧的 threads.json 命名会话索引（B4 已删）；会话名字改由日志 settled 事实承载。
		const { task, tasks, chain, baseCwd, jobId, signal, onProgress, serialize, onStarted, onResult, detached } = opts;
		const batchId = bridgeEvents ? randomUUID() : undefined;
		const tagged = (sp: TaskSpec): TaskSpec => (jobId ? { ...sp, jobId } : sp);
		// 四条派发路径共用这一出口：结算即上报（detach 靠它逐个落盘）。
		const runOne = async (sp: TaskSpec, id?: string): Promise<RunResult> => {
			const result = await spawnOne(tagged(sp), baseCwd, signal, onProgress, onStarted, id, detached);
			// 声明了隔离却没隔离成 → 当场失败（I-084：参数被静默裁剪时谁都不会吭声）
			const violation = isolationViolation(sp, result);
			if (violation) {
				result.status = result.status === "completed" ? "failed" : result.status;
				result.error = result.error ? `${violation}；原错误：${result.error}` : violation;
			}
			// 收工立刻撤掉在场标记：留着会让别的会话在 10 分钟内白开一棵 worktree
			retireWriter(result.id);
			try {
				onResult?.(result);
			} catch {
				/* 上报失败不影响派发 */
			}
			return result;
		};
		/**
		 * 跨进程并发协商（G13）：决定这一批（或这一个/这一串）要不要开 worktree。
		 *
		 * `writers` 只数本批任务，两个 Pi 各派 1 个写任务时双方都算出 1，于是都不开 worktree，
		 * 最终同 cwd 互写且谁也看不见谁。把"别的进程正在同仓库写"（在场标记）也算进来之后，
		 * 第二个实例会自动升级成 worktree；非 git 仓库无处隔离 → 退化为串行（本批内），
		 * 跨进程串行做不到就照旧放开并让验证器兜底（changed-files-mismatch / base-drift）。
		 */
		const isolation = (specs: TaskSpec[], serializeBatch = false) =>
			decideIsolation({
				specs,
				foreignWriters: countForeignWriters(baseCwd),
				gitRepo: isGitRepo(baseCwd),
				serialize: serializeBatch,
				maxParallel: MAX_PARALLEL,
			});
		const plan = planDag(tasks ?? [], !!scheduler);
		if (plan.error) return plan.tasks.map((sp) => skipResult(sp.name ?? sp.id, plan.error!));
		if ([task, ...(chain ?? [])].some((sp) => sp?.needs !== undefined || sp?.id !== undefined))
			return [skipResult("run", "id/needs are only supported in tasks")];
		if (plan.hasEdges) {
			const results = await runDag(plan, { baseCwd, batchId, signal, launch: (sp, id) => runOne(sp, id) });
			questions?.settleDag(results);
			return results;
		}
		if (task) {
			// 单任务是最常见形态（`delegate` 一个任务），必须和批量一样参与跨进程协商：
			// 否则"另一个 Pi 正在同仓库写"这件事只对 `tasks: [...]` 生效，验收里的 G13 场景照样互踩。
			const { useWorktree } = isolation([task]);
			const write = (task.sandbox ?? "workspace") !== "read";
			return [await runOne({ ...task, worktree: task.worktree ?? (useWorktree && write) }, batchId)];
		}
		if (chain?.length) {
			// 链是顺序执行的，本批内没有并发；但**跨进程**仍可能与另一个 Pi 同仓库互写 → 同样升级 worktree。
			const { useWorktree } = isolation(chain);
			const out: RunResult[] = [];
			let prev = "";
			for (const [i, step] of chain.entries()) {
				const dispatchIntent = resolveDispatchIntent(step.sandbox ?? chain[0].sandbox, Boolean(step.planOnly));
				if (!dispatchIntent.ok) {
					out.push(skipResult(step.name ?? `chain-${i + 1}`, dispatchIntent.error));
					break;
				}
				const spec: TaskSpec = {
					...step,
					name: step.name ?? `chain-${i + 1}`,
					task: step.task.replace(/\{previous\}/g, prev),
					resume: i === 0 ? step.resume : out[i - 1]?.threadId,
					cwd: step.cwd ?? chain[0].cwd,
					sandbox: dispatchIntent.intent.sandbox,
					planOnly: dispatchIntent.intent.planOnly,
					worktree: step.worktree ?? (useWorktree && dispatchIntent.intent.sandbox !== "read"),
				};
				const r = await runOne(spec, batchId);
				out.push(r);
				prev = r.lastMessage || prev;
				if (r.status !== "completed") break;
			}
			// 不再写 `codex-threads.json`（B4：会话只存指针）：名字→会话由编排日志的 settled 事实投影
			// （`store/session-index.ts`），两个 Pi 不再互相覆盖对方的映射。
			return out;
		}
		const list = tasks ?? [];
		const writers = list.filter((t) => (t.sandbox ?? "workspace") !== "read").length;
		// 跨进程协商（G13）：`writers` 只数本批任务，两个 Pi 各派 1 个写任务时双方都算出 1，
		// 于是都不开 worktree，最终同 cwd 互写（谁也看不见谁）。把"别的进程正在同仓库写"也算进来，
		// 第二个实例就会自动升级成 worktree（非 git 仓库则退化为串行）。
		// 在场标记（run/presence.ts）而不是共享租约：租约是准入闸门，启用就会把 qoder 挡住
		// （bridge/transport.ts 明确要求 qoder 未绑定租约），拿它探测跨会话写冲突代价太大。
		const foreignWriters = countForeignWriters(baseCwd);
		const contended = writers > 1 || (writers > 0 && foreignWriters > 0);
		const useWorktree = !serialize && contended && isGitRepo(baseCwd);
		const limit = serialize ? 1 : contended ? (useWorktree ? MAX_PARALLEL : 1) : MAX_PARALLEL;
		return pool(list, scheduler && limit > 1 ? Math.max(1, list.length) : limit, (spec, i) =>
			runOne(
				{
					...spec,
					name: spec.name ?? `task-${i + 1}`,
					worktree: serialize ? false : (spec.worktree ?? (useWorktree && (spec.sandbox ?? "workspace") !== "read")),
				},
				batchId,
			),
		);
	};
	return { prepareSpec, spawnOne, runBatch };
}
