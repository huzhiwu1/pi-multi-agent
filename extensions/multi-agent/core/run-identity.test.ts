import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { discover, newIdentity, readIdentity } from "./run-identity.js";

/**
 * fencing 的四条分支必须都对——错一条就是"要么误拒合法重试，要么放任旧写者并发写"：
 * 无身份放行 / 同 attemptId 放行 / 旧 owner 已死放行 / 旧 owner 活着且不同 attempt → 拒。
 */
function runDirWith(t: { after: (fn: () => void) => void }, identity?: unknown) {
	const dir = mkdtempSync(join(tmpdir(), "ident-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(dir, { recursive: true });
	if (identity) writeFileSync(join(dir, "meta.json"), JSON.stringify(identity));
	return dir;
}

test("无身份 → 首次使用，放行", (t) => {
	assert.equal(discover(runDirWith(t), "a1").reusable, true);
});

test("同 attemptId → 合法重试，即使 pid 是活的也放行（不误拒）", (t) => {
	const dir = runDirWith(t, newIdentity("a1", process.pid));
	assert.equal(discover(dir, "a1").reusable, true);
});

test("旧 owner 已死（pid 不存在）→ 放行，残留交给 stale-worktree 显性化", (t) => {
	const dir = runDirWith(t, { ownerPid: 999999, attemptId: "a0", startedAt: Date.now() });
	const r = discover(dir, "a1");
	assert.equal(r.reusable, true);
	assert.equal(r.ownerAlive, false);
});

test("旧 owner 活着且 attemptId 不同 → 拒绝，并说清是谁占着", (t) => {
	const dir = runDirWith(t, newIdentity("a0", process.pid));
	const r = discover(dir, "a1");
	assert.equal(r.reusable, false);
	assert.match(r.reason ?? "", /仍在运行/);
	assert.match(r.reason ?? "", /a0/);
});

test("PID 复用：记录太久远时判定为不同进程，放行", (t) => {
	const dir = runDirWith(t, { ownerPid: process.pid, attemptId: "a0", startedAt: Date.now() - 8 * 24 * 3600_000 });
	assert.equal(discover(dir, "a1").reusable, true);
});

test("readIdentity 对损坏 meta 返回 undefined（当成首次使用，不抛）", (t) => {
	const dir = runDirWith(t);
	writeFileSync(join(dir, "meta.json"), "{ broken");
	assert.equal(readIdentity(dir), undefined);
});

test("同 runId 的两次派发必须产生不同 attemptId（否则 fencing 永不触发）", async () => {
	// 回归：orchestrator 曾把 runId 直接当 attemptId 传进 fencing，
	// discover 看到 "attemptId 相同" 就永远放行 → 旧写者还活着也不拦（评审 P0）。
	const { prepareAttemptId } = await import("./run-identity.js");
	const a = prepareAttemptId("run-1");
	await new Promise((r) => setTimeout(r, 2));
	const b = prepareAttemptId("run-1");
	assert.notEqual(a, b, "同一 run 的两次派发不能共用 attemptId");
	assert.ok(a.startsWith("run-1@"), "attemptId 要能反查所属 run");
});
