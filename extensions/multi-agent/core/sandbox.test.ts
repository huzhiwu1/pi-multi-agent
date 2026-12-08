import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveDispatchIntent, resolveTaskDispatch, SANDBOX_KEYS } from "./sandbox.js";
import type { TaskSpec } from "./types.js";

test("dispatch intent preserves all supported sandbox levels", () => {
	assert.deepEqual(SANDBOX_KEYS, ["read", "workspace", "full"]);
	for (const sandbox of SANDBOX_KEYS) {
		assert.deepEqual(resolveDispatchIntent(sandbox, false), {
			ok: true,
			intent: { sandbox, planOnly: false },
		});
	}
});

test("dispatch intent rejects an unsupported sandbox with an actionable error", () => {
	const result = resolveDispatchIntent("readonly", false);
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.match(result.error, /read \| workspace \| full/);
		assert.match(result.error, /readonly/);
	}
});

test("plan intent tightens workspace access to read and explains the change", () => {
	assert.deepEqual(resolveDispatchIntent("workspace", true), {
		ok: true,
		intent: { sandbox: "read", planOnly: true, note: "计划模式将 sandbox=workspace 收紧为 read。" },
	});
});

test("plan intent stays read-only when the task requests a worktree", () => {
	const task: TaskSpec = { task: "先规划实现步骤", worktree: true };
	const resolved = resolveTaskDispatch(task, "workspace", true);
	assert.equal(resolved.ok, true);
	if (resolved.ok) {
		assert.equal(resolved.spec.sandbox, "read");
		assert.equal(resolved.spec.planOnly, true);
		assert.equal(resolved.spec.worktree, true);
	}
});

test("a task sandbox cannot override an inherited plan", () => {
	const task: TaskSpec = { task: "只检查并给计划", sandbox: "workspace" };
	const resolved = resolveTaskDispatch(task, "workspace", true);
	assert.equal(resolved.ok, true);
	if (resolved.ok) {
		assert.equal(resolved.spec.sandbox, "read");
		assert.equal(resolved.spec.planOnly, true);
	}
});
