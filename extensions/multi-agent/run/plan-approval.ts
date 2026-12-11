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
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

/** 计划提交（agent 出完计划）→ awaitingApproval。 */
export function submitPlan(runDir: string, plan: string): PlanRecord {
	return writePlan(runDir, { state: "awaitingApproval", plan, revisions: readPlan(runDir)?.revisions ?? 0 });
}

/**
 * 批准。只有 awaitingApproval / revising 能批——已 cancelled 或还在 planning 都不行
 * （后者说明计划还没交，批了等于空批）。
 */
export function approvePlan(runDir: string): { ok: boolean; error?: string; record?: PlanRecord } {
	const current = readPlan(runDir);
	if (!current) return { ok: false, error: "没有计划可批：plan.json 不存在（这一轮可能不是 plan 阶段）" };
	if (current.state === "approved") return { ok: true, record: current };
	if (current.state !== "awaitingApproval" && current.state !== "revising")
		return { ok: false, error: `计划当前是 ${current.state}，不能批准（只有 awaitingApproval/revising 可批）` };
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
	if (revisions >= REVISE_LIMIT)
		return {
			ok: true,
			cancelled: true,
			record: writePlan(runDir, { ...current, state: "cancelled", revisions, rejection: `${reason}（修订超过 ${REVISE_LIMIT} 轮）` }),
		};
	return { ok: true, record: writePlan(runDir, { ...current, state: "revising", revisions, rejection: reason }) };
}

/** 取消（人叫停 / agent 死亡超时）。 */
export function cancelPlan(runDir: string, reason: string): PlanRecord {
	const current = readPlan(runDir) ?? { state: "cancelled" as PlanState, revisions: 0, updatedAt: 0 };
	return writePlan(runDir, { ...current, state: "cancelled", rejection: reason });
}

/** 是否已经批准过（决定能不能进入实现阶段）。 */
export function isApproved(runDir: string): boolean {
	return readPlan(runDir)?.state === "approved";
}

/** plan.json 是否存在——用于判断"这一轮到底是不是计划阶段"。 */
export function hasPlan(runDir: string): boolean {
	return existsSync(join(runDir, FILE));
}
