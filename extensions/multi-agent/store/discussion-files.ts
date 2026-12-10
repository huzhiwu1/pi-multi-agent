/**
 * 讨论的磁盘格式：manifest（原子写）+ 每轮一个 jsonl（只追加）+ decision（原子写）。
 *
 * 为什么单独成模块：SPEC-DISCUSS §6 的恢复语义全靠这里的三个不变量——
 * ① manifest 与 decision 的读者永远看不到半截文件；② jsonl 一行一个立场，幂等键是 `(round, agentId)`；
 * ③ 失败方也占一行，裁决才知道缺了谁。编排层（run/discussion.ts）只决定"何时写"，
 * 这里不做任何业务判断；目录由调用方传入，所以用例可以指向临时目录而不碰真实的 runs 目录。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Decision, DiscussAgenda, EvidenceRef, Participant, Position } from "../core/discussion.js";

export const DISCUSSION_SCHEMA_VERSION = 1;

/**
 * 讨论状态（SPEC §4）。只收录**会落盘**的状态：
 * `judging` 与 `degraded` 是一次转移里的瞬态，它们的结论写在 decision 的 `decisionSource` 里；
 * `awaiting`（缺关键事实要问人）目前没有触发条件，写一个永远不出现的状态只会误导读者。
 */
export type DiscussionState = "prepared" | "round1" | "round2" | "round3" | "awaiting-decision" | "decided" | "blocked";

export interface DiscussionManifest {
	schemaVersion: typeof DISCUSSION_SCHEMA_VERSION;
	runId: string;
	agenda: DiscussAgenda;
	/** 事实包的摘要（证据清单）：议程与证据对所有参与者是同一份字节。 */
	factPack: { evidence: EvidenceRef[] };
	participants: Participant[];
	limits: { maxRounds: number; decideDeadlineSec: number };
	/** 进行中的轮次（从 1 起）。恢复时读这一轮的 jsonl，已有的 `(round, agentId)` 不再派发。 */
	round: number;
	state: DiscussionState;
	createdAt: number;
	updatedAt: number;
	/** 有结果的派发次数（成功与失败都算），必须等于各轮 jsonl 的行数（SPEC §4.1 对账）；进决策卡的 budget。 */
	dispatches: number;
	/** 进入 awaiting-decision 的时刻（ms）：裁决时限从这里起算；不在该状态时没有这个字段。 */
	awaitingSince?: number;
	blockedReason?: string;
}

export function discussionDir(runsDir: string, runId: string): string {
	return join(runsDir, runId, "discussion");
}

/** 同一轮里同一个参与者的立场只算一条——这是 jsonl 的幂等键。 */
export function positionKey(round: number, agentId: string): string {
	return `${round}+${agentId}`;
}

function readJsonl(path: string): Position[] {
	const positions: Position[] = [];
	// 逐行解析而不是整体解析：进程可能在一次 append 写到一半时被杀，留下半截的最后一行。
	// 半截行不是任何参与者的完整立场，跳过它等于"这条没到货"，恢复时会重新派发——正是想要的语义。
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			positions.push(JSON.parse(line) as Position);
		} catch {
			/* 半截行：见上 */
		}
	}
	return positions;
}

export function readRoundPositions(dir: string, round: number): Position[] {
	const path = join(dir, `r${round}.jsonl`);
	return existsSync(path) ? readJsonl(path) : [];
}

/** 一条立场到货就追加；同一 `(round, agentId)` 已有则不写（T6）。返回是否真的写入。 */
export function appendPosition(dir: string, round: number, position: Position): boolean {
	const existing = readRoundPositions(dir, round);
	if (existing.some((entry) => positionKey(round, entry.agentId) === positionKey(round, position.agentId))) return false;
	mkdirSync(dir, { recursive: true });
	// 同步追加 + 单线程：查重与追加之间不会被另一个参与者的写入插队，所以幂等判定不需要加锁。
	appendFileSync(join(dir, `r${round}.jsonl`), `${JSON.stringify(position)}\n`);
	return true;
}

function writeAtomic(path: string, text: string): void {
	mkdirSync(join(path, ".."), { recursive: true });
	// 先写临时文件再 rename：读者要么看到旧的一整份，要么看到新的一整份，不会读到半截 JSON。
	writeFileSync(`${path}.tmp`, text);
	renameSync(`${path}.tmp`, path);
}

export function writeDiscussionManifest(dir: string, manifest: DiscussionManifest): void {
	writeAtomic(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
}

/** 只在"还没有这场讨论"时返回 undefined；文件损坏会抛错——那是需要人看见的异常，不是"不存在"。 */
export function readDiscussionManifest(dir: string): DiscussionManifest | undefined {
	const path = join(dir, "manifest.json");
	if (!existsSync(path)) return undefined;
	// 磁盘输入按 manifest 读取：格式由本模块的写入方保证，跨版本兼容由 schemaVersion 标识。
	return JSON.parse(readFileSync(path, "utf8")) as DiscussionManifest;
}

export function writeDecision(dir: string, decision: Decision): void {
	writeAtomic(join(dir, "decision.json"), JSON.stringify(decision, null, 2));
}

export function readDecision(dir: string): Decision | undefined {
	const path = join(dir, "decision.json");
	if (!existsSync(path)) return undefined;
	// 磁盘输入按决策卡读取：字段是否齐全由 core/discussion.ts 的判据负责，这里只负责读。
	return JSON.parse(readFileSync(path, "utf8")) as Decision;
}
