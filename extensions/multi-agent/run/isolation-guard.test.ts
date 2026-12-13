/**
 * 「声明隔离却没隔离成」的硬保护（I-084）。
 *
 * 为什么这条必须有：那一批三个写任务的 `worktree: true` 被 schema 静默裁剪，
 * 于是直接写主工作区、宿主提交后判 base-drift——**整条链上没有任何一处报错**。
 * 判据因此只看结果：声明了 worktree 而结果没有 worktree 路径就是事故，不是"降级"。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { isolationViolation } from "./isolation-guard.js";
import type { RunResult, TaskSpec } from "../core/types.js";

const spec = (worktree?: boolean): TaskSpec => ({ task: "改一行", ...(worktree === undefined ? {} : { worktree }) });
const result = (worktree?: string): RunResult => ({ status: "completed", worktree }) as RunResult;

test("声明 worktree 却没拿到副本 → 判违规（必须含可操作的处置）", () => {
	const message = isolationViolation(spec(true), result());
	assert.ok(message, "必须报违规");
	assert.match(message!, /主工作区/, "要说清后果");
	assert.match(message!, /worktree/, "要点出怎么修");
});

test("反向：真拿到 worktree 就放行", () => {
	assert.equal(isolationViolation(spec(true), result("/tmp/wt/run-1")), undefined);
});

test("反向：没声明 worktree 的普通任务照旧放行（它本来就要直接写工作区）", () => {
	assert.equal(isolationViolation(spec(), result()), undefined);
	assert.equal(isolationViolation(spec(false), result()), undefined);
});
