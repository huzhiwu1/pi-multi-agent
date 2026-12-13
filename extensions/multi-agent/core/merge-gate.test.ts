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

test("没有回执证据时 fail-closed：不把无法确认当成可以合并", () => {
	// 契约变更（meta 退役 C1）：planOnly 的证据来源从 meta.json 换成 receipt.json.evidence。
	// 断言仍然是"读不到就拒绝"，不是"读不到就放行"——这条是 F1 之后唯一防"把计划当实现合并"的闸。
	const message = mergeRefusal({ declared: "completed", runDir: "/runs/missing" });
	assert.match(message!, /没有可用的 planOnly 证据/);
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
