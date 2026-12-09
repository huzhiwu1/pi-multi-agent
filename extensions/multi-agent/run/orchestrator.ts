import { resolveInjection, unsupportedInjection } from "../prompt/injection.js";
import { REPORT_INDEX_INSTRUCTIONS, repairReport, reportRepairBridgeEvents } from "../core/report-repair.js";
import { resolveControlLevel } from "../core/control.js";
import { validateSpawnArgv } from "../core/argv-guard.js";
import { prepareOutputSchema, type DelegationPreflightOptions } from "../core/brief-lint.js";
import type { TransportName } from "../bridge/transport.js";
import { randomUUID } from "node:crypto";
import type { Lease } from "./leases.js";
import type { AgentName, Board, ExtensionState, PrepOk, RunResult, TaskSpec } from "../core/types.js";
import { AdmissionError } from "./scheduler.js";
import { collectFacts } from "../core/facts.js";
import { createSettledRunner } from "./runner-settlement.js";
import { loadThreads, saveThreads, updateMeta } from "../store/runs.js";
import {
	AGENT_DIR,
	BRIEF_INLINE_CHARS,
	CODEX_EFFORT,
	CODEX_MODEL,
	DEFAULT_TIMEOUT_SEC,
	MAX_PARALLEL,
	QODER_EFFORT,
	QODER_MAX_SEC,
	QODER_MAX_TOOLS,
	QODER_MODEL,
	RETRY_TRANSPORT,
	RUNS_DIR,
	SANDBOX,
	STRUCTURED,
} from "../core/config.js";
import { join, resolve } from "node:path";
import { isGitRepo, slug } from "../core/shell.js";
import { RESULT_SCHEMA, parseAgentReport, reportContractViolations } from "../core/report.js";
import { pool, skipResult } from "./report.js";
import { ensureSessionMetadata, readSteeringHistory, recordSkippedReceipt, writeHandoff } from "../store/receipt.js";
import { readLedger } from "../store/ledger.js";
import { buildBriefing, compileBriefing } from "./brief.js";
import { resolveDelegationRole, type LoadedRole } from "../prompt/role-loader.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { checkAgentsConfig, pickProfile, resolveModelSpec } from "../core/agents-config.js";
import { withModelFixHint } from "../core/model-guard.js";
import { readNativeInventory } from "../core/native-inventory.js";
import { homedir } from "node:os";
import { prepareQoderMcp, resolveMountedCodexHome } from "../core/mount.js";
import { buildArgv } from "../core/argv.js";
import {
	accepted,
	captureWorkspace,
	prepareWorkspace,
	type ValidationContext,
	checkRepairWorkspace,
	resetFinalMessage,
	verifyResult,
	writeValidation,
} from "./validation.js";
import { createAttemptBudget, type AttemptKind } from "../bridge/termination.js";
import { planDag, runDag } from "./dag.js";
import { runSelectedAttempt } from "./orchestrator/sdk-attempt.js";
import { finalizeSpawnPhase } from "./orchestrator/finalize.js";
import { recoverTransportAndReport } from "./orchestrator/recovery.js";
import { resolveDispatchIntent, type SandboxKey } from "../core/sandbox.js";
import { findThreadCheckpoint, prepareCheckpointPrompts } from "../store/checkpoint.js";
import { MAX_STEERING_MESSAGES, resolveSessionResume, runTaskSession } from "./session-loop.js";
export function createOrchestrator(
	board: Board,
	services?: Pick<ExtensionState, "scheduler" | "bridgeEvents" | "costs" | "questions" | "memory" | "liveSessions" | "appServerPool"> & {
		runnerHooks?: import("../bridge/runner-hooks.js").RunnerHooks;
	},
) {
	const { scheduler, bridgeEvents, costs, questions, memory, liveSessions } = services ?? {};
	const validationEnabled = process.env.PI_CODEX_VALIDATE === "1";
	const POLICY = { validationEnabled, retryTransport: RETRY_TRANSPORT, schedulerEnabled: !!scheduler };
	const dagEnabled = process.env.PI_CODEX_DAG === "1";
	const { runCodex } = createSettledRunner(board, bridgeEvents, questions, services?.runnerHooks);
	const prepareSpec = (spec: TaskSpec, baseCwd: string): PrepOk | { error: string } => {
		const cwd = resolve(baseCwd, spec.cwd ?? ".");
		/* Reject unsupported permissions before allocating run metadata. */ const dispatchIntent = resolveDispatchIntent(
			spec.sandbox,
			Boolean(spec.planOnly),
		);
		if (!dispatchIntent.ok) return { error: dispatchIntent.error };
		// Active steering needs distinct targets for parallel tasks with the same label.
		const runId =
			(questions && spec.answer?.runId) ||
			`${Date.now().toString(36)}-${slug(spec.name ?? spec.task)}${scheduler || bridgeEvents || validationEnabled || liveSessions || spec.handoff ? `-${randomUUID().slice(0, 8)}` : ""}`;
		const runDir = join(RUNS_DIR, runId);
		const name = spec.name ?? slug(spec.task, 32);
		const session = resolveSessionResume(spec.resume, cwd, Boolean(questions && spec.answer));
		if (session.error !== undefined) return { error: session.error };
		return {
			cwd,
			sandboxKey: dispatchIntent.intent.sandbox,
			planOnly: dispatchIntent.intent.planOnly,
			runId,
			runDir,
			name,
			...session,
		};
	};
	type PreparedSpawnPhaseOk = {
		promptHash?: string;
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
		maxTools: number;
		outputSchema: string | undefined;
	};
	const preparePrompts = (
		spec: TaskSpec,
		p: PrepOk,
		runCwd: string,
		wt: string | undefined,
		agent: AgentName,
		role?: LoadedRole,
	): { prompt: string; continuePrompt: string; promptHash?: string } => {
		/* Explicit context takes priority because historical notes may be stale. */ const eff: TaskSpec =
			spec.handoff || memory || spec.context?.trim() ? spec : { ...spec, context: readLedger(p.cwd) || spec.context };
		/* Keep recall separate so the brief identifies it as historical material. */ const memoryContext =
			memory && !spec.handoff && !spec.context?.trim() ? readLedger(p.cwd, 30, memory, p.runId) : undefined;
		/* An interactive answer already carries the continuation prompt. */ const { brief, promptHash } =
			spec.answer && questions
				? { brief: "" }
				: compileBriefing(
						buildBriefing({ ...eff, agent }, runCwd, p.resumeThread, wt, memoryContext),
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
		try {
			mkdirSync(p.runDir, { recursive: true });
			if (!spec.answer || !questions) writeFileSync(briefPath, brief);
		} catch {
			/* 落盘失败仍可派发：退化为 inline */
		}
		/* Short briefs can travel inline even if their disk copy could not be written. */ const small =
			brief.length <= BRIEF_INLINE_CHARS && spec.inlineBriefing !== false;
		const pointer =
			resolveInjection(spec.inject).prompt !== "full"
				? `Read the delegation brief at ${briefPath} and follow it exactly. (run ${p.runId})`
				: `Read the delegation brief at ${briefPath} and follow it exactly. Only touch paths listed under section 3. Report in the section 7 / 7.1 format at the end. If the brief and the repository disagree, trust the repository and say so. (run ${p.runId})`;
		return {
			promptHash,
			...prepareCheckpointPrompts(
				questions && spec.answer ? spec.answer.prompt : small ? brief : pointer,
				`继续上一次未完成的同一任务：你已有完整上下文，不要重新通读仓库、不要重读 brief。上次被中止是上游传输层卡住，不是你的判断错误；把剩下的部分做完，并按 brief 第 7 / 7.1 节格式给出最终答复。(run ${p.runId})`,
				findThreadCheckpoint(RUNS_DIR, p.runDir, p.resumeThread),
			),
		};
	};
	/** brief 期的原生清单：只用于"去重"，枚举不到就返回 undefined（全量注入）。 */
	const nativeInventoryForBrief = (agent: AgentName, configDir?: string) => {
		const inventory = readNativeInventory(agent, { configDir });
		return inventory.enumerated ? { skills: inventory.skills, enumerated: true } : undefined;
	};

	const resolveRunSpec = (spec: TaskSpec, p: PrepOk, prof: ReturnType<typeof pickProfile>, wt: string | undefined, agent: AgentName) => {
		const chosen = resolveModelSpec(
			agent,
			{ model: spec.model, effort: spec.effort },
			{ model: prof.profile.model, effort: prof.profile.effort },
			agent === "codex" ? { model: CODEX_MODEL, effort: CODEX_EFFORT } : { model: QODER_MODEL, effort: QODER_EFFORT },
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
		const maxTools = spec.maxTools ?? (agent === "qoder" ? QODER_MAX_TOOLS : 0);
		const output = structured ? prepareOutputSchema(join(p.runDir, "result.schema.json"), RESULT_SCHEMA) : { outputSchema: undefined };
		return "error" in output
			? { error: output.error }
			: { model: chosen.model, effort: chosen.effort, contextWindow, configDir, sandboxMode, maxTools, ...output };
	};
	const prepareSpawnPhase = (
		spec: TaskSpec,
		p: PrepOk,
		permissions?: import("../core/permissions.js").PermissionsConfig,
	): { error: string } | PreparedSpawnPhaseOk => {
		let role: LoadedRole | undefined;
		if (spec.role !== undefined) {
			try {
				role = resolveDelegationRole(p.cwd, spec.role, p.sandboxKey as SandboxKey);
				p.sandboxKey = role.defaultSandbox;
			} catch (error) {
				return { error: error instanceof Error ? error.message : String(error) };
			}
		}
		const prof = pickProfile(spec.profile ?? role?.profile ?? spec.agent);
		if (prof.error) return { error: prof.error };
		const agent: AgentName = prof.profile.agent === "qoder" ? "qoder" : "codex";
		const injectionError = unsupportedInjection(spec.inject, agent);
		if (injectionError) return { error: injectionError };
		const ws = prepareWorkspace(role?.defaultSandbox === "read" ? { ...spec, worktree: false } : spec, p, {
			validationEnabled,
			permissions,
			answerWorktree: questions ? spec.answer?.worktree : undefined,
		});
		if (ws.error !== undefined) return { error: ws.error };
		const runSpec = resolveRunSpec(spec, p, prof, ws.wt, agent);
		if (runSpec.error !== undefined) return { error: runSpec.error };
		const prompts = preparePrompts(spec, p, ws.runCwd, ws.wt, agent, role);
		// A receipt can reference the handoff only after its artifact has been written.
		const handoff = spec.handoff && writeHandoff(p.runDir, p.runId, prof.name, spec.handoff);
		if (handoff && "error" in handoff) return handoff;
		return { ...ws, prof, agent, handoffId: handoff?.id, repairReports: spec.structured !== false, ...prompts, ...runSpec };
	};
	const retryAndValidatePhase = async (
		result: RunResult,
		p: PrepOk,
		phase: Exclude<ReturnType<typeof prepareSpawnPhase>, { error: string }>,
		signal: AbortSignal | undefined,
		setPrompt: (value: string) => void,
		runOnce: (
			resumeThread: string | undefined,
			forkFrom?: string,
			kind?: AttemptKind,
			repair?: { prompt: string; attempt: number },
		) => Promise<RunResult>,
		getAttemptCount: () => number,
	): Promise<RunResult> => {
		let latest = result;
		let current = await recoverTransportAndReport(result, {
			signal,
			policy: POLICY,
			agent: phase.agent,
			hasBudget: Boolean(phase.budget),
			runDir: p.runDir,
			attemptCount: () => (scheduler ? getAttemptCount() : 1),
			setPrompt,
			resumeThread: p.resumeThread,
			retry: async (threadId) => (latest = await runOnce(threadId, undefined, "transport")),
			repair: async () => latest,
			updateMeta: (patch) => updateMeta(p.runDir, patch as Parameters<typeof updateMeta>[1]),
		});
		const useV2 = STRUCTURED && phase.repairReports;
		/* A report rewrite cannot restore a shifted comparison baseline or undo a path violation. */ if (
			(useV2 || current.validation?.repairable) &&
			!current.validation?.errors.some(({ code }) => ["escape-repo", "protected-path", "base-drift"].includes(code))
		)
			current = await repairReport(
				current,
				(candidate) => [
					...(useV2 ? reportContractViolations(candidate.lastMessage) : []),
					...(candidate.validation?.repairable ? candidate.validation.errors.map(({ message }) => message) : []),
				],
				(threadId, prompt, attempt) => runOnce(threadId, undefined, "repair", { prompt, attempt }),
				parseAgentReport,
				signal,
				useV2 ? undefined : 1,
			);
		if (phase.validationContext) {
			/* Recovery may replace the initial attempt, so verify the selected result. */ await verifyResult(
				current,
				phase.validationContext,
				signal,
			);
			if (!writeValidation(current, getAttemptCount(), current.reportRepairs ? "repair" : "initial")) scheduler?.stop();
			current.attempts = getAttemptCount();
			if (current.status === "completed" && !accepted(current)) {
				/* Agent completion alone cannot establish that the delegation passed acceptance. */ current.status = "failed";
				current.error =
					current.validation?.errors
						.map((error: { code: string; message: string }) => `${error.code}: ${error.message}`)
						.join("; ") ||
					current.bridgeError ||
					"validation rejected";
			}
			updateMeta(p.runDir, {
				validation: current.validation,
				validationRef: current.validationRef,
				reportRef: current.reportRef,
				attempts: current.attempts,
				status: current.status,
			});
		}
		return current;
	};
	const spawnOne = async (
		spec: TaskSpec,
		baseCwd: string,
		signal?: AbortSignal,
		onProgress?: (t: string) => void,
		onStarted?: () => void,
		batchId?: string,
	) => {
		if (spec.steer && spec.steer.length > MAX_STEERING_MESSAGES)
			return skipResult(spec.name ?? "run", `steer accepts at most ${MAX_STEERING_MESSAGES} messages`);
		if (bridgeEvents && !bridgeEvents.healthy()) return skipResult(spec.name ?? "run", "bridge persistence failed; admission stopped");
		const { config, errors } = checkAgentsConfig();
		if (errors.length) return skipResult(spec.name ?? "run", errors.join("\n"));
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
		const steeringHistory = spec.answer ? readSteeringHistory(p.runDir) : undefined;
		const phase = prepareSpawnPhase(spec, p, config.permissions);
		if (!("agent" in phase)) {
			const skipped = skipResult(p.name, phase.error);
			return spec.role === undefined && spec.inject === undefined && spec.handoff === undefined
				? skipped
				: recordSkippedReceipt(skipped, RUNS_DIR, spec);
		}
		const { wt, runCwd, validationContext, prof, agent, configDir, sandboxMode, maxTools, outputSchema, model, effort, contextWindow } =
			phase;
		let budget = phase.budget;
		let prompt = phase.prompt,
			didStart = false,
			attemptCount = 0;
		const quotaGroup = prof.profile.quotaGroup?.trim() || "default";
		const launchConfigDir = agent === "qoder" ? configDir : resolveMountedCodexHome(configDir);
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
				repair?.prompt ?? (STRUCTURED && phase.repairReports ? `${prompt}\n\n${REPORT_INDEX_INSTRUCTIONS}` : prompt);
			/* Separate repair artifacts preserve the original attempt’s evidence. */ const attemptDir = repair
				? join(p.runDir, `report-repair-${repair.attempt}`)
				: p.runDir;
			const execute = async (lease?: Lease) => {
				if (!repairing && budget && !budget.take(kind)) return skipResult(p.name, "attempt-cap");
				// Pin the MCP artifact after admission so cancelled queue entries leave no mount output.
				const mountedMcp = agent === "qoder" ? prepareQoderMcp(AGENT_DIR, prof.name, attemptDir) : undefined;
				const built = buildArgv(agent, {
					mountedMcpConfig: mountedMcp?.path,
					roots: spec.roots,
					cwd: runCwd,
					sandboxKey: repairing ? "read" : sandboxMode === "read-only" ? "read" : wt ? "workspace" : p.sandboxKey,
					sandboxMode: repairing ? SANDBOX.read : sandboxMode,
					resumeThread,
					/* Repair needs the completed attempt’s conversation to rewrite its report. */ forkFrom: repairing
						? undefined
						: forkFrom,
					/* Codex forks plan-only continuations to keep planning out of the source thread’s history. */ planOnly: repairing
						? false
						: p.planOnly,
					model,
					effort,
					contextWindow,
					runDir: attemptDir,
					prompt: attemptPrompt,
					worktree: repairing ? false : !!wt,
					configDir: agent === "qoder" ? configDir : undefined,
					outputSchema,
				});
				/* A fresh baseline attributes workspace changes specifically to the report rewrite. */ const repairBaseline = repairing
					? captureWorkspace(runCwd)
					: undefined;
				if (validationContext || (questions && spec.answer)) resetFinalMessage(attemptDir);
				attemptCount++;
				if (!didStart) {
					didStart = true;
					onStarted?.();
				}
				const attemptArgs = {
						...(lease ? { lease } : {}),
						...(questions && !repairing
							? {
									questionWorktree: wt,
									questionTask: {
										...spec,
										cwd: runCwd,
										agent,
										profile: prof.name,
										binPath: spec.binPath ?? prof.profile.bin,
									},
								}
							: {}),
						validation: validationContext,
						extraWriteRoots: !repairing && sandboxMode !== "read-only" ? spec.roots : undefined,
						// 模型目录不可见而退回默认模型时留痕：回执里能看到"这次跑的不是 sol"。
						onModelFallback: (reason: string) => {
							modelFallback = reason;
						},
						reportOnly: repairing,
						trackAdmission: !!scheduler,
						batchId,
						argv: built.argv,
						prompt: attemptPrompt,
						promptViaStdin: built.promptViaStdin,
						agent,
						verify: repairing ? undefined : spec.verify,
						binPath: spec.binPath ?? prof.profile.bin,
						configDir: launchConfigDir,
						mountedMcp,
						envExtra: prof.profile.env,
						profileName: prof.name,
						modelSpec: { model, effort, contextWindow },
						jobId: spec.jobId,
						maxTools,
						outputSchema,
						cwd: runCwd,
						runDir: attemptDir,
						timeoutMs:
							(agent === "qoder"
								? Math.min(spec.timeoutSec ?? QODER_MAX_SEC, QODER_MAX_SEC)
								: (spec.timeoutSec ?? DEFAULT_TIMEOUT_SEC)) * 1000,
						// 只放任务名：账户/模型由 target 表达，两处都写会重复占宽
						label: p.name,
						sandboxLabel: repairing ? SANDBOX.read : sandboxMode,
						planOnly: !repairing && p.planOnly,
						signal,
						onProgress,
					};
				const result = await runSelectedAttempt(
					attemptArgs,
					{
						spec: repairing ? { ...spec, answer: undefined } : spec,
						resume: resumeThread,
						forkFrom,
						appServerPool: services?.appServerPool,
						board,
						...steering,
					},
					async (spawn) => {
						/* This callback only launches exec, including after a transport fallback. */ const preflightSpec: TaskSpec &
							DelegationPreflightOptions = { ...spec, transport: "exec" };
						const argvPreflight = await validateSpawnArgv(spawn.argv, spawn.agent, spawn.binPath, preflightSpec);
						if (!argvPreflight.ok) return skipResult(p.name, argvPreflight.errors.join("\n"));
						const runner = repairing
							? createSettledRunner(board, reportRepairBridgeEvents(bridgeEvents, p), undefined, services?.runnerHooks)
									.runCodex
							: runCodex;
						return { ...(await runner(spawn)), argvPreflight };
					},
					{ transport: prof.profile.transport as TransportName | undefined, loginSkipped: prof.profile.loginSkipped },
				);
				// app-server / sdk 路径不经过 exec 的 runner settle：awaiting 判定要在这里补，
				// 否则「agent 停下提问」只有 exec 传输能生效（实测 app-server 里 blocked 直接变 failed）。
				if (!repairing) questions?.finish(result, attemptArgs);
				// A mounted config alone cannot establish which inventory the child loaded.
				result.controlLevel = resolveControlLevel({ agent, configDir: launchConfigDir });
				// 模型被服务端拒绝时把"下一步该敲什么"写进回执（不做自动换模型）
				result.error = withModelFixHint(result.error, prof.name, spec.model);

				result.nativeInventory = nativeInventoryForBrief(agent, configDir) ? "enumerated" : "unknown";
				if (spec.roots?.length && sandboxMode !== "read-only") {
					const auditedRoot = validationContext?.baseline.error ? undefined : validationContext?.baseline.root;
					result.auditedRoots = auditedRoot ? [auditedRoot] : [];
					result.factsDigest = spec.facts?.length
						? collectFacts(runCwd, spec.facts).facts.map(
								(fact) => `${fact.ref.path}:${fact.lines[0]}-${fact.lines[1]}=${fact.sha256.slice(0, 12)}`,
							)
						: undefined;
					result.unauditedRoots = [...new Set([...(auditedRoot ? [] : [runCwd]), ...spec.roots])].filter(
						(root) => root !== auditedRoot,
					);
				}
				if (phase.promptHash) updateMeta(p.runDir, { promptHash: phase.promptHash });
				if (validationContext) result.attemptId ??= randomUUID();
				if (repairBaseline && !repairBaseline.error) checkRepairWorkspace(result, runCwd, repairBaseline);
				if (validationContext && !writeValidation({ ...result, runDir: p.runDir }, attemptCount, kind)) scheduler?.stop();
				scheduler?.observe(quotaGroup, result, result.feedback);
				return result;
			};
			try {
				return scheduler
					? await scheduler.run({ cwd: p.cwd, quotaGroup, threadKey: forkFrom ? undefined : resumeThread, signal }, execute)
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
		// Register the logical run across scheduler waits and transport attempts.
		// The exec path can then accept a queued message without touching child stdin.
		const res = await runTaskSession(spec.steer, {
			run: p,
			signal,
			liveSessions,
			steeringHistory,
			attempt: async ({ turn, prompt: delta, resume, forkFrom, liveSession, confirmDelivery }) => {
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
				return retryAndValidatePhase(
					firstResult,
					turn === 1 ? p : { ...p, resumeThread: resume },
					phase,
					signal,
					// A retry can replace its prompt once a thread is known. Keep the delta
					// attached until a transport has accepted it.
					(value) => (prompt = delta && !promptAccepted ? value + "\n\n" + delta : value),
					// Report repair is a separate text-only attempt. Keep user changes queued
					// for the task's next turn instead of sending them to the repair process.
					(resumeThread, forkSource, kind, repair) =>
						runOnce(resumeThread, forkSource, kind, repair, repair ? undefined : steering),
					() => attemptCount,
				);
			},
		});
		if (res.turns !== undefined) ensureSessionMetadata(res);
		res.injected = injected;
		if (phase.handoffId) res.handoffId = phase.handoffId;
		updateMeta(p.runDir, {
			injected,
			reportRepairs: res.reportRepairs,
			structured: res.structured,
			...(res.turns === undefined ? {} : { turns: res.turns }),
			...(res.status === "awaiting" && res.steering?.length ? { steering: res.steering } : {}),
			integrity: res.integrity,
			reportRef: res.reportRef,
			status: res.status,
			error: res.error,
		});
		if (modelFallback) res.modelFallback ??= modelFallback;
		/* The caller needs the receipt on disk when it receives the final result. */ return finalizeSpawnPhase(
			spec.role === undefined ? spec : { ...spec, sandbox: p.sandboxKey },
			p,
			res,
			wt,
			{ bridgeEvents, costs, questions, memory },
		);
	};
	const runBatch = async (opts: {
		task?: TaskSpec & DelegationPreflightOptions;
		tasks?: (TaskSpec & DelegationPreflightOptions)[];
		chain?: (TaskSpec & DelegationPreflightOptions)[];
		baseCwd: string;
		serialize?: boolean;
		/** 顶层会话名：chain/tasks 的各步另有自己的登记名，这里额外登记别名 */
		name?: string;
		/** detach 的后台任务 id（写进每个 run 的 meta，供 /codex log job 聚合） */
		jobId?: string;
		signal?: AbortSignal;
		onProgress?: (t: string) => void;
		onStarted?: () => void;
	}): Promise<RunResult[]> => {
		const { task, tasks, chain, baseCwd, name, jobId, signal, onProgress, serialize, onStarted } = opts;
		const batchId = bridgeEvents ? randomUUID() : undefined;
		const tagged = (sp: TaskSpec): TaskSpec => (jobId ? { ...sp, jobId } : sp);
		const plan = planDag(tasks ?? [], dagEnabled, !!scheduler && validationEnabled);
		if (plan.error) return plan.tasks.map((sp) => skipResult(sp.name ?? sp.id, plan.error!));
		if ([task, ...(chain ?? [])].some((sp) => sp?.needs !== undefined || sp?.id !== undefined))
			return [skipResult("run", "id/needs are only supported in tasks")];
		if (plan.hasEdges) {
			const results = await runDag(plan, {
				baseCwd,
				batchId,
				signal,
				launch: (sp, id) => spawnOne(tagged(sp), baseCwd, signal, onProgress, onStarted, id),
			});
			questions?.settleDag(results);
			return results;
		}
		if (task) return [await spawnOne(tagged(task), baseCwd, signal, onProgress, onStarted, batchId)];
		if (chain?.length) {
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
				};
				const r = await spawnOne(tagged(spec), baseCwd, signal, onProgress, onStarted, batchId);
				out.push(r);
				prev = r.lastMessage || prev;
				if (r.status !== "completed") break;
			}
			const last = out[out.length - 1];
			if (name && last?.threadId) {
				const registry = loadThreads();
				const runs = registry[name]?.threadId === last.threadId ? registry[name].runs : 0;
				registry[name] = {
					threadId: last.threadId,
					cwd: resolve(baseCwd, chain[0].cwd ?? "."),
					sandbox: chain[0].sandbox ?? "workspace",
					lastActiveAt: Date.now(),
					runs: runs + 1,
				};
				saveThreads(registry);
			}
			return out;
		}
		const list = tasks ?? [];
		const writers = list.filter((t) => (t.sandbox ?? "workspace") !== "read").length;
		const useWorktree = !serialize && writers > 1 && isGitRepo(baseCwd);
		const limit = serialize ? 1 : writers > 1 ? (useWorktree ? MAX_PARALLEL : 1) : MAX_PARALLEL;
		return pool(list, scheduler && limit > 1 ? Math.max(1, list.length) : limit, (spec, i) =>
			spawnOne(
				tagged({
					...spec,
					name: spec.name ?? `task-${i + 1}`,
					worktree: serialize ? false : (spec.worktree ?? (useWorktree && (spec.sandbox ?? "workspace") !== "read")),
				}),
				baseCwd,
				signal,
				onProgress,
				onStarted,
				batchId,
			),
		);
	};
	return { prepareSpec, spawnOne, runBatch };
}
