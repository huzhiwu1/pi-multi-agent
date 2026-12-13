/**
 * 跨天读取的契约：昨天开工、今天结算的 run 必须能被读到。
 *
 * 为什么锁这条：写入按天分目录（保留期靠换根），而读取曾经只打开当天的根。
 * 后果是 intent 事实留在昨天目录里看不到 → 恢复判定失真、seq 链按天重启（重复 seq）。
 * 这个用例用真实文件构造"两天"，而不是 mock 折叠结果。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ARCHIVE_FILE, readArchivedEntries, readEntriesAcrossDays, recentDayRoots } from "./journal-days.js";

/** 极简 storage 假实现：scanEntries 返回预置条目，一次取完。 */
function fakeStorage(items: { kind: string; data: unknown }[]) {
	let served = false;
	return {
		async scanEntries() {
			if (served) return { items: [], next: undefined };
			served = true;
			return { items, next: undefined };
		},
	};
}

test("跨天：父根下的两个日目录都被读到（昨天的 intent 不会丢）", async (context) => {
	const root = mkdtempSync(join(tmpdir(), "journal-days-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const today = join(root, "2026-12-13");
	const yesterday = join(root, "2026-12-12");
	mkdirSync(today, { recursive: true });
	mkdirSync(yesterday, { recursive: true });
	const entries = await readEntriesAcrossDays({
		root: today,
		days: 7,
		conversationId: 1,
		current: async () => fakeStorage([{ kind: "orchestration.dispatch", data: { runId: "r1", phase: "settled" } }]),
		openDay: async (path) =>
			fakeStorage(path === yesterday ? [{ kind: "orchestration.dispatch", data: { runId: "r1", phase: "intent" } }] : []),
		context: undefined,
	});
	assert.deepEqual(
		entries.map((entry) => (entry.data as { phase: string }).phase),
		["settled", "intent"],
		"当前根在前、更早的日目录在后；缺了 intent 就等于丢了这轮的开工事实",
	);
});

test("归档排在最前：被压缩的历史终态仍能被折叠读到", async (context) => {
	const root = mkdtempSync(join(tmpdir(), "journal-archive-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, ARCHIVE_FILE), `${JSON.stringify({ kind: "orchestration.dispatch", data: { runId: "old" } })}\n坏行不该炸\n`);
	assert.equal(readArchivedEntries(root).length, 1, "坏行跳过，好行照读");
});

test("只列最近 N 天，且按日期升序（更早的已归档，不必再开）", (context) => {
	const root = mkdtempSync(join(tmpdir(), "journal-days-list-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	for (const day of ["2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13"]) mkdirSync(join(root, day));
	mkdirSync(join(root, "not-a-day"));
	const days = recentDayRoots(root, 2).map((item) => item.day);
	assert.deepEqual(days, ["2026-12-12", "2026-12-13"]);
});
