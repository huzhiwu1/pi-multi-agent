import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeRefusal } from "./merge-gate.js";

test("自报 partial 的 run 默认不许合并，并给出 --force 与报告路径", () => {
	const message = mergeRefusal({ declared: "partial", runDir: "/runs/x", ref: "", planOnly: false });
	assert.ok(message);
	assert.match(message!, /status=partial/);
	assert.match(message!, /\/runs\/x\/report\.md/);
	assert.match(message!, /--force/);
});

test("completed 放行，force 放行，blocker 原样带出", () => {
	assert.equal(mergeRefusal({ declared: "completed", runDir: "/runs/x", planOnly: false }), undefined);
	assert.equal(mergeRefusal({ declared: "partial", runDir: "/runs/x", force: true, planOnly: false }), undefined);
	const blocked = mergeRefusal({ declared: "blocked", runDir: "/runs/y", blocker: "需要人决定协议变更", planOnly: false });
	assert.match(blocked!, /blocker：需要人决定协议变更/);
});

test("状态未知也按红处理（fail-closed）", () => {
	const message = mergeRefusal({ declared: "", runDir: "/runs/z", planOnly: false });
	assert.match(message!, /未知/);
});

test("读不到回执时 fail-closed：不把无法确认当成可以合并", () => {
	// 契约变更（2026-12-13）：C2 之后"有回执但没有 planOnly 字段"= 实现任务（见下一条用例），
	// 所以这条只剩下真正的"读不到回执"。防"把计划当实现合并"的闸由两条组成：
	// ① 读不到回执 → 拒绝；② 回执说 planOnly=true → 拒绝。
	const message = mergeRefusal({ declared: "completed", runDir: "/runs/missing" });
	assert.match(message!, /没有回执|无法读取/, `要明确拒绝并说清原因：${message}`);
});

test("回执说这是 planOnly 时，force 也不许合并", () => {
	const dir = mkdtempSync(join(tmpdir(), "merge-gate-"));
	try {
		writeFileSync(join(dir, "receipt.json"), JSON.stringify({ schemaVersion: 2, evidence: { planOnly: true } }));
		assert.match(mergeRefusal({ declared: "completed", runDir: dir, force: true })!, /这是计划/);
		writeFileSync(join(dir, "receipt.json"), JSON.stringify({ schemaVersion: 2, evidence: { planOnly: false } }));
		assert.equal(mergeRefusal({ declared: "completed", runDir: dir, force: true }), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("回归（2026-12-13）：回执里没有 planOnly 字段 = 实现任务（C2 后新回执都这样），不许当成'证据缺失'拒绝", async (t) => {
	const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "merge-gate-c2-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// 真实形态：C2 之后的回执只有证据层里必要的字段，planOnly 只在计划任务里出现
	writeFileSync(join(dir, "receipt.json"), JSON.stringify({ callId: "c-r1", runId: "r1", status: "done", evidence: { name: "x" } }));
	assert.equal(
		mergeRefusal({ declared: "completed", runDir: dir }),
		undefined,
		"缺 planOnly = 实现任务，应当允许合并（否则所有 worktree run 都合不进来）",
	);
});
