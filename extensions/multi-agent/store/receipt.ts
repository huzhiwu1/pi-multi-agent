import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { AgentReport, RunAudit, RunResult, Status, SteerEffectSummary, TaskSpec } from "../core/types.js";
import type { Handoff, HandoffInput } from "../core/handoff.js";
import { compactSteeringReceipt, type SteeringReceiptEntry } from "../core/steering.js";
import { classifySteerEffect, type SteerObservation } from "../core/steer-effect.js";
import { agentDir } from "../core/config.js";
import { ensureIdentity } from "../core/run-identity.js";
import { foldJournal } from "../orchestration/journal.js";
import { readAllJournalRootsSync } from "../orchestration/journal-days.js";

/**
 * 调用契约（SPEC-001）：每次派发都必须落到一条回执。
 *
 * 与 tool_call ↔ tool_result 同构：**失败也有回执**。
 * 回执是唯一真相，`meta.json` / `report.md` / `validation.json` 都只是它的附件。
 */
export type ReceiptStatus = "done" | "blocked" | "failed" | "stalled" | "cancelled";

export interface ReceiptArtifact {
	path: string;
	bytes?: number;
	sha256?: string;
	description?: string;
	kind?: "file" | "json" | "report" | "patch";
}

export interface ReceiptCommand {
	command: string;
	exitCode: number | null;
	timedOut?: boolean;
	signal?: string | null;
}

/**
 * 回执里的"执行证据"块。
 *
 * 为什么单独一块而不是平铺：这些是**为恢复与展示而存的历史事实**（用量、最后一条消息、
 * worktree 路径…），和回执本身的结果结论（status/artifacts/checks）不是一个生命周期——
 * 历史 run 的回执可能早就缺这些字段，调用方必须能分辨"空了"与"没记"。
 */
export interface ReceiptEvidence {
	name?: string;
	error?: string;
	usage?: { input: number; cached: number; output: number; reasoning: number };
	credits?: number;
	turns?: number;
	truncated?: boolean;
	/** 截断到 4000 字符：展示与 resume 提示够用，不让回执随报告体积膨胀。 */
	lastMessage?: string;
	threadId?: string;
	configDir?: string;
	planOnly?: boolean;
	/** 这次任务一共跑了几个 attempt（含传输重试）：看板/页脚回答「它重做了多少」。 */
	attempts?: number;
	/** 续跑撞 `already open` 后换了新会话：事后能回答「上下文为什么丢了」。 */
	sessionRecovered?: "already-open";
	/** worktree 运行：补丁文件与隔离目录，合并门禁要看它们。 */
	patch?: string;
	worktree?: string;
	/** 合并门禁在 worktree 里跑的命令。 */
	verify?: string;
	/** 报告完整性（重放本轮的"证据链"要用它，恢复时不能丢）。 */
	integrity?: RunResult["integrity"];
}

export interface Receipt extends RunAudit, Pick<RunResult, "warm" | "handshakeMs"> {
	schemaVersion: 1 | 2;
	reportRepairs?: RunResult["reportRepairs"];
	injected?: RunResult["injected"];
	reportIndex?: Pick<AgentReport, "changedFiles" | "firstError" | "evidence" | "commands"> & {
		/** agent 自报的终态与 blocker：合并门禁要看它（不是我们判的 status）。 */
		status?: string;
		blocker?: string;
		/**
		 * `status` 的来源（B4 去硬 schema）：`structured` = 它自己按契约声明；`prose` = 我们从散文合成的。
		 * 合并门禁对 `prose` 的 completed **fail-closed**：散文里说"我被卡住了"会被合成成 completed，
		 * 直接放行等于把 blocked 当成功合入主干（评审指出，这是去 schema 后最危险的路径）。
		 */
		statusSource?: "structured" | "prose";
	};
	callId: string;
	runId: string;
	handoffId?: string;
	confidence?: Handoff["confidence"];
	status: ReceiptStatus;
	startedAt?: string;
	endedAt: string;
	durationMs: number;
	agent?: string;
	profile?: string;
	sandbox?: string;
	model?: string;
	effort?: string;
	resumedFrom?: string;
	/** 派发瞬间的 HEAD：回答"这批改动相对哪个基线" */
	baselineCommit?: string;
	/** 子进程退出码：回执是唯一真相，重建 envelope 时也靠它判断"完整" */
	exitCode?: number | null;
	transport?: string;
	transportFallback?: string;
	loginSkipped?: boolean;
	cancelReason?: string;
	/**
	 * 终态事实是否已进编排日志。缺省 = 没尝试（编排未启用 / 只读实例），不是成功。
	 * failed 时 reason 是原文——审计要能回答"日志里为什么查不到这一轮"。
	 */
	journal?: { settled: "ok" | "failed"; reason?: string };
	steering?: { turn: number; status: "applied" | "dropped"; reason?: string }[];
	/**
	 * **这次到底用的什么**（G15）：一项一块，不再散在三个平级字段里。
	 * 缺哪项就不写哪项——不许用请求值冒充实际值（那正是 I-012/016 的静默回退）。
	 */
	actual?: {
		readonly binVersion?: string;
		readonly model?: string;
		readonly effort?: string;
		/** 实际值与请求值不一致时的原因（例如模型目录拉取失败回落）。 */
		readonly fallbackReason?: string;
	};
	/** 可见效果粗判：applied 只表示插话后工具数增加，不是服从性判定。 */
	steerEffect?: SteerEffectSummary;
	artifacts: ReceiptArtifact[];
	artifactsEmptyReason: string | null;
	noArtifactByDesign: boolean;
	checks: { name: string; command: string; exitCode: number | null }[];
	commands: ReceiptCommand[];
	reason: string;
	next: string | null;
	sourceStatus: Status;
	/** 到上游上限后的「续跑同一 thread」次数（与传输重试 automaticRetries 分开，语义不同）。 */
	continuations?: number;
	/** 非正常收尾的原因标签（如 upstream-ceiling：上游上限到了但拿不到 threadId）。 */
	endReason?: RunResult["endReason"];
	/** 本次派发采用无权限控制口径；恒为 allow-all，不能省略审计归属。 */
	effectiveApprovalPolicy?: "allow-all";
	/** 审批请求留痕（≤20 条）：文件工具无审批往返，不伪造条目。 */
	approvalDecisions?: import("../core/approval-policy.js").ApprovalDecisionEntry[];
	/**
	 * 执行证据（meta.json 退役 C1）：这些字段原本只有 run 目录里的 meta.json 有。
	 * **缺字段 = 当年没记，读者不许补零、不许猜**（宁可 UI 不显示）。
	 */
	evidence?: ReceiptEvidence;
}

/** 内部状态 → 契约里的五种终态；非终态返回 undefined（不写回执） */
export function receiptStatusOf(status: Status): ReceiptStatus | undefined {
	switch (status) {
		case "completed":
			return "done";
		case "failed":
		case "capped":
		case "orphaned":
			return "failed";
		case "timeout":
		case "stalled":
			return "stalled";
		case "aborted":
			return "cancelled";
		case "skipped":
			return "blocked";
		default:
			return undefined;
	}
}

const REASON_BY_STATUS: Record<ReceiptStatus, string> = {
	done: "完成",
	blocked: "前置条件不满足（未启动或提前停止）",
	failed: "失败",
	stalled: "停滞/超时（可续）",
	cancelled: "被取消",
};

const NEXT_BY_STATUS: Record<ReceiptStatus, string | null> = {
	done: null,
	blocked: "检查 brief / sandbox / 能力探测结果后重派",
	failed: "看 /codex log <run> 的 report 与 commands，定位后重派",
	stalled: "确认进程已结束；resume 同一 thread 或带 handoff 摘要重派",
	cancelled: "如需继续：resume 同一 thread，或新派发并附上已完成部分",
};

/** 索引项要有“要不要读全文”的决策信息：大小 + 指纹 + 一行描述。超过 4MB 不哈希（IO 不划算）。 */
const HASH_MAX_BYTES = 4 * 1024 * 1024;
const MAX_CHANGED_FILES = 20;
/** 回执里存多少报告正文：够 UI 展示与 resume 提示，又不让每个回执都塞满报告全文。 */
const MAX_EVIDENCE_TEXT = 4000;

type WireSteerEvent = { type?: unknown; eventId?: unknown; payload?: { tools?: unknown } };

/** wire 边界：只接受 steer 事件的最小契约；坏行跳过，缺 tools 的有效事件交给分类器判 unknown。 */
function readSteerObservations(runDir: string): SteerObservation[] {
	try {
		return readFileSync(join(runDir, "bridge-events.jsonl"), "utf8")
			.split("\n")
			.flatMap((line): SteerObservation[] => {
				if (!line) return [];
				try {
					const event: WireSteerEvent | null = JSON.parse(line);
					if (
						!event ||
						typeof event !== "object" ||
						event.type !== "steer" ||
						typeof event.eventId !== "string" ||
						!event.eventId ||
						!event.payload ||
						typeof event.payload !== "object"
					)
						return [];
					const tools = event.payload.tools;
					return [
						{
							eventId: event.eventId,
							payload: { tools: typeof tools === "number" && Number.isSafeInteger(tools) && tools >= 0 ? tools : undefined },
						},
					];
				} catch {
					return [];
				}
			});
	} catch {
		return [];
	}
}

function describeArtifact(path: string, kind: ReceiptArtifact["kind"], baseDir: string): ReceiptArtifact {
	const abs = isAbsolute(path) ? path : resolve(baseDir, path);
	try {
		const st = statSync(abs);
		if (!st.isFile()) return { path, kind, description: `${kind ?? "artifact"}（非文件）` };
		const bytes = st.size;
		const sha256 = bytes <= HASH_MAX_BYTES ? createHash("sha256").update(readFileSync(abs)).digest("hex") : undefined;
		const label = kind === "patch" ? "diff 补丁" : kind === "report" ? "最终报告" : "改动文件";
		return { path, kind, bytes, sha256, description: `${label}·${bytes}B${sha256 ? "" : "（太大未哈希）"}` };
	} catch {
		return { path, kind, description: `${kind ?? "artifact"}（文件不存在）` };
	}
}

/** 由一次 attempt 的结果构造回执；非终态返回 undefined */
/**
 * 把"实际用的东西"收成一个块。
 * 三项都可能缺（探测不到就宁可缺，不编造）；全缺且无回落原因时连 actual 都不出现，
 * 这样回执字节不会因为空对象而变化。
 */
function actualOf(result: Parameters<typeof buildReceipt>[1]): { actual?: NonNullable<Receipt["actual"]> } {
	const actual = {
		...(result.agentVersion && { binVersion: result.agentVersion }),
		...(result.modelResolved && { model: result.modelResolved }),
		...(result.effortResolved && { effort: result.effortResolved }),
		...(result.modelFallback && { fallbackReason: result.modelFallback }),
	};
	return Object.keys(actual).length ? { actual } : {};
}

export function buildReceipt(
	runId: string,
	result: RunResult,
	spec?: TaskSpec,
	extra?: Pick<Receipt, "transport" | "transportFallback">,
): Receipt | undefined {
	const status = receiptStatusOf(result.status);
	if (!status) return undefined;
	// Rebuilt receipts need the same attempt metadata as finalization. Preflight
	// rejections and legacy results can lack a transport observation altogether.
	const transport = extra?.transport ?? result.transport;
	const transportFallback = extra?.transportFallback ?? result.transportFallback;
	const baseDir = result.runDir;
	const artifacts: ReceiptArtifact[] = [];
	if (result.patchPath) artifacts.push(describeArtifact(result.patchPath, "patch", baseDir));
	if (result.reportRef) artifacts.push(describeArtifact(result.reportRef, "report", baseDir));
	// L1 索引：改动的实际文件（最多 20 个），让模型自己判断要不要读某个文件
	for (const f of (result.validation?.actualFiles ?? []).slice(0, MAX_CHANGED_FILES))
		artifacts.push(describeArtifact(f, "file", baseDir));
	const emptyReason =
		artifacts.length === 0
			? status === "done"
				? "该任务按设计不需要产出文件"
				: result.error || result.bridgeError || result.lastMessage?.slice(0, 200) || `终态 ${result.status} 无产物`
			: null;
	const steerObservations = readSteerObservations(baseDir);
	const steerEffect = steerObservations.length ? classifySteerEffect(steerObservations, result.commands.length) : undefined;
	return {
		schemaVersion: 2,
		// Omit absent metadata to preserve the serialized shape of older receipts.
		...(status === "cancelled" && result.cancelReason !== undefined ? { cancelReason: result.cancelReason } : {}),
		...(result.handoffId ? { handoffId: result.handoffId, confidence: spec?.handoff?.confidence } : {}),
		...(result.steering?.length ? { steering: compactSteeringReceipt(result.steering) } : {}),
		...(steerEffect ? { steerEffect } : {}),
		reportRepairs: result.reportRepairs,
		injected: result.injected,
		reportIndex: result.structured && {
			statusSource: result.structured.provenance === "prose" ? "prose" : "structured",
			changedFiles:
				result.structured.changedFiles?.map((file) => ({
					path: file.path,
					summary: file.summary,
					...(file.lines ? { lines: file.lines } : {}),
				})) ?? [],
			firstError: result.structured.firstError ?? null,
			evidence: result.structured.evidence ?? [],
			commands: result.structured.commands ?? [],
		},
		callId: `c-${runId}`,
		runId,
		status,
		endedAt: new Date().toISOString(),
		durationMs: result.durationMs,
		agent: result.agent,
		resumedFrom: spec?.resume,
		// 只在有值时写：老 run 没有这个字段，回执形状保持不变。
		...(result.baselineCommit ? { baselineCommit: result.baselineCommit } : {}),
		...(transport === undefined ? {} : { transport }),
		...(result.loginSkipped === true ? { loginSkipped: true } : {}),
		// Older runs carry no audit metadata and retain their existing receipt shape.
		...(result.validation?.permissionExceptions && { permissionExceptions: result.validation.permissionExceptions }),
		...(result.permissionExceptions && { permissionExceptions: result.permissionExceptions }),
		...(result.auditedRoots && { auditedRoots: result.auditedRoots }),
		...(result.unauditedRoots && { unauditedRoots: result.unauditedRoots }),
		...(result.controlLevel && { controlLevel: result.controlLevel }),
		...(result.factsDigest?.length && { factsDigest: result.factsDigest }),
		...(result.modelCatalog && { modelCatalog: result.modelCatalog }),
		// 暖启动证据：复用命中（warm）与首次握手成本（handshakeMs）
		...(result.warm !== undefined && { warm: result.warm }),
		...(result.handshakeMs !== undefined && { handshakeMs: result.handshakeMs }),
		...(result.nativeInventory && { nativeInventory: result.nativeInventory }),
		...(result.capability && { capability: result.capability }),
		...(transportFallback === undefined ? {} : { transportFallback }),
		sandbox: spec?.sandbox,
		model: spec?.model,
		effort: spec?.effort,
		// 请求值 vs 实际值分开记：用户要的是"实际哪一版/哪个模型跑的"，只有请求值回答不了
		...actualOf(result),
		...(result.journalRecorded
			? { journal: { settled: "ok" as const } }
			: result.journalFailure
				? { journal: { settled: "failed" as const, reason: result.journalFailure } }
				: {}),
		artifacts,
		artifactsEmptyReason: emptyReason,
		noArtifactByDesign: status === "done" && artifacts.length === 0,
		checks: result.validation?.verify
			? [
					{
						name: "verify",
						command: result.validation.verify.command ?? "verify",
						exitCode: result.validation.verify.exitCode ?? null,
					},
				]
			: [],
		commands: (result.commands ?? []).map((c) => ({ command: c.command, exitCode: c.exitCode })),
		reason: result.error || result.bridgeError || REASON_BY_STATUS[status],
		next: NEXT_BY_STATUS[status],
		sourceStatus: result.status,
		// 只在发生过续跑/带原因标签时写：老 run 没有这两个字段，回执形状保持不变。
		...(result.continuations !== undefined ? { continuations: result.continuations } : {}),
		...(result.endReason !== undefined ? { endReason: result.endReason } : {}),
		// 权限控制已删除，但回执始终回答「本次是什么口径」；有实际审批请求时才附逐条数组。
		effectiveApprovalPolicy: "allow-all",
		// 执行证据：meta.json 退役后，这些字段只能靠回执回答（缺就不写，读者不许补零）。
		evidence: {
			...(result.name ? { name: result.name } : {}),
			...(result.error ? { error: result.error } : {}),
			...(result.usage ? { usage: result.usage } : {}),
			...(result.credits !== undefined ? { credits: result.credits } : {}),
			...(result.turns !== undefined ? { turns: result.turns } : {}),
			...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
			...(result.lastMessage ? { lastMessage: result.lastMessage.slice(0, MAX_EVIDENCE_TEXT) } : {}),
			...(result.threadId ? { threadId: result.threadId } : {}),
			...(result.attempts !== undefined && result.attempts > 1 ? { attempts: result.attempts } : {}),
			...(result.sessionRecovered ? { sessionRecovered: result.sessionRecovered } : {}),
			...(spec?.planOnly ? { planOnly: true } : {}),
			...(result.patchPath ? { patch: result.patchPath } : {}),
			...(result.worktree ? { worktree: result.worktree } : {}),
			...(spec?.verify ? { verify: spec.verify } : {}),
			...(result.integrity ? { integrity: result.integrity } : {}),
		},
		...(result.approvalDecisions?.length ? { approvalDecisions: result.approvalDecisions } : {}),
	};
}

/** 原子写：先写 .tmp 再 rename，避免崩溃留下半个回执 */
export function writeReceipt(runDir: string, receipt: Receipt): string {
	const target = join(runDir, "receipt.json");
	const tmp = `${target}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`);
	renameSync(tmp, target);
	return target;
}

export function readReceipt(runDir: string): Receipt | undefined {
	try {
		return JSON.parse(readFileSync(join(runDir, "receipt.json"), "utf8")) as Receipt;
	} catch {
		return undefined;
	}
}

/** 不变量检查：返回错误列表（空 = 合法）。用于测试与 reconciler。 */
export function validateReceipt(r: Receipt): string[] {
	const errors: string[] = [];
	if (r.callId !== `c-${r.runId}`) errors.push("callId 与 runId 不匹配");
	if (!["done", "blocked", "failed", "stalled", "cancelled"].includes(r.status)) errors.push(`非法终态 ${r.status}`);
	// 坏字段只记一条错、**不许自己抛**：校验器的价值在于把已收集的诊断全部交出去，
	// 若在这里读 `undefined.length` 抛 TypeError，caller 拿到的是异常而不是清单（评审 set3/set6 medium）。
	const artifacts = Array.isArray(r.artifacts) ? r.artifacts : [];
	if (!Array.isArray(r.artifacts)) errors.push("artifacts 必须是数组（可以为空）");
	if (r.status === "done" && artifacts.length === 0 && !r.noArtifactByDesign) errors.push("done 但没有产物，且未声明 noArtifactByDesign");
	if (artifacts.length === 0 && !r.artifactsEmptyReason) errors.push("产物为空但没写 artifactsEmptyReason");
	for (const c of Array.isArray(r.commands) ? r.commands : []) if (c.exitCode === undefined) errors.push(`命令缺少结局：${c.command}`);
	if (!r.reason) errors.push("缺少 reason");
	return errors;
}
/** Persist a terminal outcome that was rejected before the runner could write its artifacts. */
export function recordSkippedReceipt(result: RunResult, runsDirectory: string, spec?: TaskSpec): RunResult {
	if (result.status !== "skipped" || result.runDir) return result;
	const runId = `${Date.now().toString(36)}-skipped-${randomUUID()}`;
	const runDir = join(runsDirectory, runId);
	const persisted = { ...result, id: runId, runDir };
	try {
		mkdirSync(runDir, { recursive: true });
		// 提前结算的 run 也要有身份文件：判活（attempt.running/done）与 `/codex resume` 都读它。
		// 原先这里写 meta.json，meta 退役后由 attempt.json 的单写者承担。
		// 身份写不进去就**不写回执**：回执承诺"这条 run 可追溯"，而没有身份的结论既续不上也判不了活。
		// （没有 threadId 时 ensureIdentity 本来就无事可做，返回 false 不算失败。）
		if (result.threadId !== undefined && !ensureIdentity(runDir, { threadId: result.threadId })) return result;
		writeReceipt(runDir, buildReceipt(runId, persisted, spec)!);
		return persisted;
	} catch {
		return result;
	}
}

/** Awaiting questions have no receipt yet, but their settled steering belongs to the same run. */
export function readSteeringHistory(runDir: string): { turns: number; steering: SteeringReceiptEntry[] } | undefined {
	// 从日志读（B3 收口）：meta.json 是即将删除的派生文件，turns/steering 已随 settled 事实进日志。
	// 找不到该 run（日志没开/没记/已归档）时按"没有历史"处理——旧实现读不到 meta 也是 undefined。
	const fold = foldJournal(readAllJournalRootsSync(join(agentDir(), "orchestration")));
	if (fold.status === "log-incomplete") return undefined;
	const run = fold.runs.find((item) => item.runId === basename(runDir));
	if (!run || !Number.isSafeInteger(run.turns) || !Array.isArray(run.steering)) return undefined;
	return {
		turns: run.turns as number,
		steering: (run.steering as SteeringReceiptEntry[]).filter(
			(entry) => Number.isSafeInteger(entry?.turn) && (entry.status === "applied" || entry.status === "dropped"),
		),
	};
}

/**
 * 结算时补登记会话身份（meta 退役 C2）。
 *
 * 为什么不写 results/status：那些事实在回执与编排日志里，写第二份就是平行字段表（原则 4）。
 * 唯一必须落在 run 目录的是 threadId——被取消/未获准的 run 没有回执，续跑只能靠它。
 */
export function ensureSessionMetadata(result: RunResult): void {
	if (!result.threadId) return;
	ensureIdentity(result.runDir, { threadId: result.threadId });
}

/** Keep the pointer valid across retries and question continuation of the same run. */
export function writeHandoff(runDir: string, runId: string, to: string, input: HandoffInput): { id: string } | { error: string } {
	const handoff: Handoff = { ...input, id: `h-${runId}-1`, to };
	const directory = join(runDir, "handoff");
	const target = join(directory, `${handoff.id}.json`);
	const stagingPath = `${target}.${randomUUID()}.tmp`;
	try {
		mkdirSync(directory, { recursive: true });
		writeFileSync(stagingPath, `${JSON.stringify(handoff, null, 2)}\n`);
		renameSync(stagingPath, target);
		return { id: handoff.id };
	} catch (error) {
		return { error: `handoff 落盘失败：${String(error)}` };
	}
}
