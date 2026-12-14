/**
 * 计划审批流——ARCHITECTURE-V4 §3.6（对标 Claude Code agent teams 的"先计划、lead 批准再实现"）。
 *
 * 为什么不是"plan:true 就够了"：V3 的两阶段派发（plan → resume 实现）是**人**在中间拍板；
 * 一旦主 agent 无人监督地连续派发，就没有任何环节说"这个计划不行，重来"。
 * 本模块把状态机落到磁盘（plan.json），让审批成为一个**可恢复、可审计**的事实，
 * 而不是一句提示词。
 *
 * 状态机：planning → awaitingApproval → approved | revising | cancelled
 *         revising → awaitingApproval（最多 REVISE_LIMIT 轮）
 *
 * 边界：本模块只管状态与产物（读写 plan.json），不改派发决策——谁来批准是调用方的事
 * （当前是 Pi 主 agent，将来可以是人）。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicWriteJson } from "../core/atomic-write.js";

export type PlanState = "planning" | "awaitingApproval" | "revising" | "approved" | "cancelled";
export const REVISE_LIMIT = 3;

export interface PlanRecord {
	state: PlanState;
	/** 计划正文（agent 提交的步骤清单） */
	plan?: string;
	/** 已修订轮次 */
	revisions: number;
	/** 退回理由 */
	rejection?: string;
	updatedAt: number;
}

const FILE = "plan.json";

export function readPlan(runDir: string): PlanRecord | undefined {
	try {
		const raw = JSON.parse(readFileSync(join(runDir, FILE), "utf8")) as Partial<PlanRecord>;
		if (typeof raw.state !== "string") return undefined;
		return {
			state: raw.state as PlanState,
			plan: raw.plan,
			revisions: raw.revisions ?? 0,
			rejection: raw.rejection,
			updatedAt: raw.updatedAt ?? 0,
		};
	} catch {
		return undefined;
	}
}

export function writePlan(runDir: string, record: Omit<PlanRecord, "updatedAt">): PlanRecord {
	const full: PlanRecord = { ...record, updatedAt: Date.now() };
	atomicWriteJson(join(runDir, FILE), full);
	return full;
}

/**
 * 计划提交（agent 出完计划）→ awaitingApproval。
 *
 * 非法迁移防护（评审 P1）：已 approved 的计划再提交会**撤销批准**、已 cancelled 的会被**复活**。
 * 只有"无记录 / planning / revising"三个状态可以提交。
 */
export function submitPlan(runDir: string, plan: string): PlanRecord {
	const current = readPlan(runDir);
	if (current && current.state !== "planning" && current.state !== "revising")
		throw new Error(`计划当前是 ${current.state}，不能再提交（只有 planning/revising 可提交）`);
	return writePlan(runDir, { state: "awaitingApproval", plan, revisions: current?.revisions ?? 0 });
}

/**
 * 批准。只有 awaitingApproval / revising 能批——已 cancelled 或还在 planning 都不行
 * （后者说明计划还没交，批了等于空批）。
 */
export function approvePlan(runDir: string): { ok: boolean; error?: string; record?: PlanRecord } {
	const current = readPlan(runDir);
	if (!current) return { ok: false, error: "没有计划可批：plan.json 不存在（这一轮可能不是 plan 阶段）" };
	if (current.state === "approved") return { ok: true, record: current };
	// 只有 awaitingApproval 可批：允许 revising 等于"退回后不修订直接放行"，正是审批要防的（评审 P1）。
	if (current.state !== "awaitingApproval")
		return { ok: false, error: `计划当前是 ${current.state}，不能批准（只有 awaitingApproval 可批；退回后必须重新提交修订）` };
	return { ok: true, record: writePlan(runDir, { ...current, state: "approved", rejection: undefined }) };
}

/**
 * 退回修订。超过 REVISE_LIMIT 轮自动转 cancelled——无限修订是"agent 与审批者互相消耗"的死循环，
 * 必须在结构上封顶（对标 §3.6「修订超过 3 轮 → cancelled」）。
 */
export function rejectPlan(runDir: string, reason: string): { ok: boolean; error?: string; record?: PlanRecord; cancelled?: boolean } {
	const current = readPlan(runDir);
	if (!current) return { ok: false, error: "没有计划可退回：plan.json 不存在" };
	if (current.state !== "awaitingApproval" && current.state !== "revising")
		return { ok: false, error: `计划当前是 ${current.state}，不能退回` };
	const revisions = current.revisions + 1;
	if (revisions > REVISE_LIMIT)
		return {
			ok: true,
			cancelled: true,
			record: writePlan(runDir, { ...current, state: "cancelled", revisions, rejection: `${reason}（修订超过 ${REVISE_LIMIT} 轮）` }),
		};
	return { ok: true, record: writePlan(runDir, { ...current, state: "revising", revisions, rejection: reason }) };
}

/**
 * 取消（人叫停 / agent 死亡超时）。
 *
 * 不伪造记录（评审 P2）：对不存在的计划不写文件——否则 hasPlan 会变成 true，
 * 把"从没进过计划阶段"伪造成"已取消的计划"，还掩盖了错误的 runDir。
 */
export function cancelPlan(runDir: string, reason: string): { ok: boolean; record?: PlanRecord; error?: string } {
	const current = readPlan(runDir);
	if (!current) return { ok: false, error: "没有计划可取消：plan.json 不存在（这一轮可能不是计划阶段）" };
	return { ok: true, record: writePlan(runDir, { ...current, state: "cancelled", rejection: reason }) };
}

/** 是否已经批准过（决定能不能进入实现阶段）。 */
export function isApproved(runDir: string): boolean {
	return readPlan(runDir)?.state === "approved";
}

/** plan.json 是否存在——用于判断"这一轮到底是不是计划阶段"。 */
/**
 * 派发前的审批闸门：`resume` 指向的那个 run 如果计划还没批准，**不许**直接实现。
 *
 * 为什么需要（2026-12-14 实测）：本模块头写着"谁来批准是调用方的事"，但调用方从来没读它——
 * `isApproved` 的唯一消费者是 `control-service.inspectPlan`（只读查看），`hasPlan` 零消费者。
 * 于是 `delegate({resumeRun, task:"直接实现"})` 会让一个 `revising` 的计划直接开工，
 * 两阶段派发退化成"一句提示词"。
 *
 * 返回 undefined = 放行（没有计划 / 已批准 / 已取消 / 本次只要计划）。
 */
export function planGateError(resumeRef: string | undefined, runsDir: string, planOnly: boolean): string | undefined {
	if (!resumeRef || planOnly) return undefined;
	const dir = findPlanRunDir(resumeRef, runsDir);
	if (!dir) return undefined;
	const plan = readPlan(dir);
	if (!plan || plan.state === "approved" || plan.state === "cancelled") return undefined;
	const next =
		plan.state === "awaitingApproval"
			? `先批准或退回：codex_plan({run:"${resumeRef}", action:"approve"|"reject", reason:"…"})`
			: `先把计划改到能批准为止：delegate({resumeRun:"${resumeRef}", planOnly:true, task:"<修改意见>"})`;
	return `上一个 run 的计划还没批准（plan.json = ${plan.state}${plan.rejection ? `，退回理由：${plan.rejection}` : ""}）。${next}`;
}

/**
 * 跨 run 的修订计数：`resumeRun` 会新建 runDir，`submitPlan` 从 0 开始 → `REVISE_LIMIT` 封顶被绕过，
 * 旧 run 的 plan.json 永远停在 revising（I-092 第二条）。
 *
 * 做法：新 run 开跑时把上一轮已用的修订次数**播种**进来（state=planning），
 * `submitPlan` 会沿用 `current.revisions`。不覆盖本轮已有记录——只在新 run 还没写过计划时播种。
 */
export function carryPlanRevisions(runDir: string, resumeRef: string | undefined, runsDir: string): void {
	if (!resumeRef) return;
	const previous = findPlanRunDir(resumeRef, runsDir);
	if (!previous || resolve(previous) === resolve(runDir)) return;
	const prior = readPlan(previous);
	if (!prior?.revisions) return;
	if (readPlan(runDir)) return;
	writePlan(runDir, { state: "planning", revisions: prior.revisions });
}

/** 与 `/codex merge` 同口径的前缀匹配：resume 既可能是完整 runId，也可能是一段可识别前缀。 */
function findPlanRunDir(ref: string, runsDir: string): string | undefined {
	// 调用方可能直接给目录（`resumedFromDir`）：优先级最高，避免再按名字猜。
	if (existsSync(join(ref, FILE))) return ref;
	const direct = join(runsDir, ref);
	if (existsSync(join(direct, FILE))) return direct;
	try {
		const hit = readdirSync(runsDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && entry.name.includes(ref))
			.map((entry) => entry.name)
			.sort()
			.reverse()[0];
		return hit ? join(runsDir, hit) : undefined;
	} catch {
		return undefined;
	}
}

export function hasPlan(runDir: string): boolean {
	return existsSync(join(runDir, FILE));
}
