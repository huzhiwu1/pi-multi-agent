import assert from "node:assert/strict";
import { test } from "node:test";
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

test("meta 不可读时 fail-closed：不把无法确认当成可以合并", () => {
	const message = mergeRefusal({ declared: "completed", runDir: "/runs/missing" });
	assert.match(message!, /无法读取 .*meta\.json/);
});
