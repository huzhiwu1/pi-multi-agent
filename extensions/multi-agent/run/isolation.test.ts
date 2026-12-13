/**
 * G13 跨进程并发协商的纯函数判据。
 *
 * 用例全部按**原始输入**构造（`sandbox`/`worktree`/外来写者数/git 与否），因为它判的正是
 * "外部世界长什么样 → 我们要不要隔离"，不是"某个布尔之后做什么"。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { decideIsolation } from "./isolation.js";

const write = { sandbox: "workspace" as const };
const read = { sandbox: "read" as const };
const base = { gitRepo: true, serialize: false, maxParallel: 3 };

test("跨进程：本批 1 个写者 + 外面有人在写 → 开 worktree（G13 验收场景）", () => {
	const decision = decideIsolation({ ...base, specs: [write], foreignWriters: 1 });
	assert.equal(decision.contended, true);
	assert.equal(decision.useWorktree, true);
	assert.equal(decision.limit, 3, "有 worktree 才能真并行");
});

test("反向：没人竞争时单写任务不开 worktree（隔离有成本：复制工作树 + 合并）", () => {
	const decision = decideIsolation({ ...base, specs: [write], foreignWriters: 0 });
	assert.equal(decision.contended, false);
	assert.equal(decision.useWorktree, false);
	assert.equal(decision.limit, 3);
});

test("反向：只读任务即使有外来写者也不算竞争（它写不了盘）", () => {
	const decision = decideIsolation({ ...base, specs: [read], foreignWriters: 5 });
	assert.equal(decision.contended, false);
	assert.equal(decision.useWorktree, false);
});

test("本批多写者：开 worktree 并放开并行", () => {
	const decision = decideIsolation({ ...base, specs: [write, write], foreignWriters: 0 });
	assert.equal(decision.useWorktree, true);
	assert.equal(decision.limit, 3);
});

test("非 git 仓库无处隔离 → 退化为串行（limit=1）而不是硬派", () => {
	const decision = decideIsolation({ ...base, gitRepo: false, specs: [write, write], foreignWriters: 0 });
	assert.equal(decision.useWorktree, false);
	assert.equal(decision.limit, 1);
});

test("显式串行优先：serialize 时既不开 worktree 也不放开并行", () => {
	const decision = decideIsolation({ ...base, serialize: true, specs: [write, write], foreignWriters: 2 });
	assert.equal(decision.useWorktree, false);
	assert.equal(decision.limit, 1);
});
