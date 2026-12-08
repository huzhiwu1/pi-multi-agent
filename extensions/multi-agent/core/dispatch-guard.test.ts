import assert from "node:assert/strict";
import { test } from "node:test";
import { duplicateRunWarning } from "./dispatch-guard.js";

test("同名任务 30 分钟内重复派发被拦下并给出续跑方式", () => {
	const now = Date.now();
	const warning = duplicateRunWarning("sidebar-preopen-speed", [
		{ name: "sidebar-preopen-speed", runDir: "/runs/mxcs80qa", startedAt: now - 6 * 60_000, status: "completed" },
	]);
	assert.ok(warning);
	assert.match(warning!, /6 分钟前已派发/);
	assert.match(warning!, /\/runs\/mxcs80qa/);
	assert.match(warning!, /resume:"sidebar-preopen-speed"/);
	assert.match(warning!, /force:true/);
});

test("不同名或没有标签时不拦", () => {
	const now = Date.now();
	const runs = [{ name: "other-task", runDir: "/runs/x", startedAt: now - 60_000 }];
	assert.equal(duplicateRunWarning("sidebar-preopen-speed", runs), undefined);
	assert.equal(duplicateRunWarning("", runs), undefined);
});

test("台账为空时放行", () => {
	assert.equal(duplicateRunWarning("any-task", []), undefined);
});
