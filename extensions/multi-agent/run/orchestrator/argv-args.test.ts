/**
 * 映射的两条硬规矩（都是安全边界，写错会真出事）：
 * 1. **repair 尝试必须只读且不许 fork**——它只重写报告，不该碰工作区，也不该把计划带进原会话历史；
 * 2. sandbox 的降级顺序：read-only > worktree > 预备值，不能反过来（反了就是放宽权限）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { argvArgsFor, type ArgvArgsInput } from "./argv-args.js";

const base = (patch: Partial<ArgvArgsInput> = {}): ArgvArgsInput => ({
	agent: "codex",
	repairing: false,
	mcpConfigPath: undefined,
	roots: undefined,
	runCwd: "/repo",
	sandboxMode: "workspace",
	hasWorktree: false,
	preparedSandboxKey: "ws-1",
	resumeThread: "t1",
	forkFrom: "t0",
	planOnly: true,
	model: "m",
	effort: "high",
	contextWindow: 1000,
	attemptDir: "/runs/1",
	attemptPrompt: "p",
	configDir: "/cfg",
	outputSchema: undefined,
	readSandbox: "read",
	...patch,
});

test("repair：只读 + 不 fork + 不 worktree + 不 planOnly", () => {
	const args = argvArgsFor(base({ repairing: true }));
	assert.equal(args.sandboxKey, "read");
	assert.equal(args.sandboxMode, "read");
	assert.equal(args.forkFrom, undefined, "repair 要在原会话重写报告，不能 fork");
	assert.equal(args.worktree, false);
	assert.equal(args.planOnly, false);
});

test("sandbox 降级顺序：read-only 优先于 worktree，worktree 优先于预备值", () => {
	assert.equal(argvArgsFor(base({ sandboxMode: "read-only", hasWorktree: true })).sandboxKey, "read");
	assert.equal(argvArgsFor(base({ hasWorktree: true })).sandboxKey, "workspace");
	assert.equal(argvArgsFor(base()).sandboxKey, "ws-1");
});

test("configDir 只给 qoder（codex 走自己的 HOME 解析，传进去反而错）", () => {
	assert.equal(argvArgsFor(base({ agent: "qoder" })).configDir, "/cfg");
	assert.equal(argvArgsFor(base({ agent: "codex" })).configDir, undefined);
});
