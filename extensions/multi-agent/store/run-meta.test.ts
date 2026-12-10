import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { leaseMeta, updateMeta, writeRunningMeta } from "./run-meta.js";

/**
 * meta.json 是**恢复/续跑/看板的唯一事实来源**：写坏了不会有异常，只会让下次启动读不到 run
 * （表现为"历史记录莫名消失"）。所以这里锁三件事：必填字段齐、长 argv 截断、updateMeta 只合并不覆盖。
 */
function runDir(t: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(join(tmpdir(), "run-meta-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}
const args = (overrides: Record<string, unknown> = {}) =>
	({
		label: "dm-fe-impl",
		agent: "codex",
		profileName: "codex",
		jobId: "job-1",
		planOnly: false,
		configDir: "/cfg",
		cwd: "/repo",
		argv: ["codex", "exec", "x".repeat(500)],
		runDir: "/tmp/unused",
		...overrides,
	}) as never;

test("writeRunningMeta 写出 id/name/agent/profile/status=running 并截断超长 argv", (t) => {
	const dir = runDir(t);
	writeRunningMeta(args({ runDir: dir }), "run-1", false);
	const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
	assert.equal(meta.id, "run-1");
	assert.equal(meta.name, "dm-fe-impl");
	assert.equal(meta.status, "running");
	assert.equal(meta.profile, "codex");
	assert.ok(meta.argv[2].length <= 201, "超长 argv 必须截断，否则 meta 会被一条命令撑爆");
	assert.ok(!("ownerPid" in meta), "没开问答就不要写 ownerPid");
});

test("开了问答时写 ownerPid（恢复时靠它判断归属）", (t) => {
	const dir = runDir(t);
	writeRunningMeta(args({ runDir: dir, questionTask: { resume: "thread-9" } }), "run-2", true);
	const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
	assert.equal(meta.ownerPid, process.pid);
	assert.equal(meta.threadId, "thread-9");
});

test("updateMeta 只合并新字段，不覆盖已有字段；文件不存在时不抛", (t) => {
	const dir = runDir(t);
	writeFileSync(join(dir, "meta.json"), JSON.stringify({ id: "run-3", status: "running", argv: ["a"] }));
	updateMeta(dir, { status: "completed", baseline: "abc123" });
	const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
	assert.equal(meta.status, "completed", "新值覆盖旧值");
	assert.equal(meta.id, "run-3", "未提到的字段必须保留");
	assert.deepEqual(meta.argv, ["a"]);
	assert.equal(meta.baseline, "abc123");
	updateMeta(join(dir, "missing"), { status: "completed" }); // 不该抛
});

test("leaseMeta：有租约才写 owner/hostname/leaseId", () => {
	assert.deepEqual(leaseMeta(undefined, 1), {});
	const meta = leaseMeta({ id: "L1", hostname: "h", owner: { pid: 7, processStart: "s" } } as never, 123);
	assert.deepEqual(meta, { ownerPid: 7, ownerStart: "s", hostname: "h", leaseId: "L1", startedAt: 123 });
});
