import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, utimesSync, existsSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { loadJobSnapshots, persistJobSnapshot, archiveStaleJobs, readJobSnapshotStatus } from "./job-snapshots.js";
import { findRunsByJobId, matchSnapshot, orderAndLimitJobSnapshots } from "./job-query.js";
import type { Job } from "../core/types.js";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "job-snapshots-"));
	return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}
const job = (overrides: Partial<Job> = {}): Job => ({
	id: "job-a",
	label: "sample",
	status: "running",
	startedAt: 100,
	results: [],
	...overrides,
});

test("job snapshot persists and loads minimal data", () => {
	const f = fixture();
	try {
		persistJobSnapshot(f.root, job(), ["run-abc"]);
		const loaded = loadJobSnapshots(f.root);
		assert.equal(loaded.jobs[0].id, "job-a");
		assert.deepEqual(loaded.jobs[0].runDirs, ["run-abc"]);
	} finally {
		f.done();
	}
});
test("invalid snapshot is skipped and counted", () => {
	const f = fixture();
	try {
		writeFileSync(join(f.root, "bad.json"), "{");
		const loaded = loadJobSnapshots(f.root);
		assert.equal(loaded.jobs.length, 0);
		assert.equal(loaded.skipped, 1);
	} finally {
		f.done();
	}
});
test("snapshot matching prefers exact job id", () => {
	const found = matchSnapshot([job({ runDirs: ["run-abc"] })], "job-a");
	assert.equal(found?.matchedBy, "id");
});
test("snapshot matches run directory names and prefixes", () => {
	const snapshots = [job({ runDirs: ["run-abcdef"] })];
	assert.equal(matchSnapshot(snapshots, "run-abcdef")?.matchedBy, "run");
	assert.equal(matchSnapshot(snapshots, "run-abc")?.matchedBy, "run");
});
test("ambiguous prefixes are reported and short prefixes do not match", () => {
	const snapshots = [job({ id: "job-a", runDirs: ["run-abcdef"] }), job({ id: "job-b", runDirs: ["run-abcxyz"] })];
	assert.equal(matchSnapshot(snapshots, "run-abc")?.matchedBy, "ambiguous");
	assert.equal(matchSnapshot(snapshots, "5"), undefined);
});
test("run metadata locates a running job before snapshot runDirs are written", () => {
	const f = fixture();
	const original = process.env.PI_AGENT_DIR;
	process.env.PI_AGENT_DIR = f.root;
	try {
		mkdirSync(join(f.root, "run-live"));
		// 日志形态（与真实 main.jsonl 的 commit 行同构）：meta.json 读端已归零，job 列表从 settled 事实重建
		const dayDir = join(f.root, "orchestration", "owner-1", "2026-12-13");
		mkdirSync(dayDir, { recursive: true });
		writeFileSync(
			join(dayDir, "main.jsonl"),
			`${JSON.stringify({
				format: 1,
				type: "commit",
				seq: 1,
				writes: [
					{
						type: "entry",
						value: {
							kind: "orchestration.dispatch",
							id: 1,
							conversationId: 2,
							data: {
								runId: "run-live",
								kind: "settled",
								seq: 1,
								prevSeq: null,
								at: Date.now(),
								status: "done",
								jobId: "job-a",
							},
						},
					},
				],
			})}\n`,
		);
		assert.deepEqual(findRunsByJobId(f.root, "job-a").dirs, ["run-live"]);
	} finally {
		if (original === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = original;
		f.done();
	}
});
test("snapshot persistence removes only files older than the configured retention", () => {
	const f = fixture();
	const original = process.env.PI_CODEX_JOB_KEEP_DAYS;
	process.env.PI_CODEX_JOB_KEEP_DAYS = "14";
	try {
		const stale = join(f.root, "stale.json");
		writeFileSync(stale, "{}");
		const old = new Date(Date.now() - 20 * 86400_000);
		utimesSync(stale, old, old);
		persistJobSnapshot(f.root, job());
		assert.equal(existsSync(stale), false);
		assert.equal(existsSync(join(f.root, "job-a.json")), true);
	} finally {
		if (original === undefined) delete process.env.PI_CODEX_JOB_KEEP_DAYS;
		else process.env.PI_CODEX_JOB_KEEP_DAYS = original;
		f.done();
	}
});
test("invalid snapshot status is skipped", () => {
	const f = fixture();
	try {
		writeFileSync(
			join(f.root, "bad-status.json"),
			JSON.stringify({ schemaVersion: 1, id: "bad", label: "bad", startedAt: 1, status: "surprise" }),
		);
		assert.equal(loadJobSnapshots(f.root).skipped, 1);
	} finally {
		f.done();
	}
});
test("job snapshot listing sorts newest first and enforces its limit", () => {
	const limited = orderAndLimitJobSnapshots(
		[job({ id: "old", startedAt: 1 }), job({ id: "new", startedAt: 3 }), job({ id: "middle", startedAt: 2 })],
		2,
	);
	assert.deepEqual(
		limited.jobs.map((entry) => entry.id),
		["new", "middle"],
	);
	assert.equal(limited.remaining, 1);
});
test("memory and disk jobs merge by id with memory preferred", () => {
	const f = fixture();
	try {
		persistJobSnapshot(f.root, job({ label: "disk" }));
		const memory = job({ label: "memory" });
		const merged = new Map(loadJobSnapshots(f.root).jobs.map((j) => [j.id, j]));
		merged.set(memory.id, memory);
		assert.equal(merged.size, 1);
		assert.equal(merged.get("job-a")?.label, "memory");
	} finally {
		f.done();
	}
});
test("running snapshot remains queryable", () => {
	const f = fixture();
	try {
		persistJobSnapshot(f.root, job());
		const loaded = loadJobSnapshots(f.root);
		assert.equal(matchSnapshot(loaded.jobs, "job-a")?.job?.status, "running");
	} finally {
		f.done();
	}
});
test("dead owner is marked orphaned but remains matchable", () => {
	const f = fixture();
	try {
		mkdirSync(f.root, { recursive: true });
		writeFileSync(
			join(f.root, "job-a.json"),
			JSON.stringify({ schemaVersion: 1, ...job(), ownerPid: 99999999, ownerStart: "dead", hostname: hostname(), runDirs: [] }),
		);
		const loaded = loadJobSnapshots(f.root);
		assert.equal(loaded.jobs[0].status, "orphaned");
		assert.equal(matchSnapshot(loaded.jobs, "job-a")?.job?.id, "job-a");
	} finally {
		f.done();
	}
});

test("archiveStaleJobs 只归档 24h 前的终态任务，运行中的绝不动", () => {
	const root = mkdtempSync(join(tmpdir(), "pma-jobs-archive-"));
	try {
		const now = 1_800_000_000_000;
		const write = (id: string, status: string, startedAt: number) =>
			writeFileSync(join(root, `${id}.json`), JSON.stringify({ schemaVersion: 1, id, status, startedAt, label: id }));
		write("old-done", "done", now - 48 * 3600_000);
		write("old-running", "running", now - 48 * 3600_000);
		write("fresh-done", "done", now - 3600_000);
		const moved = archiveStaleJobs(root, 24 * 3600_000, now);
		assert.equal(moved, 1);
		assert.ok(existsSync(join(root, "archive", "old-done.json")));
		assert.ok(existsSync(join(root, "fresh-done.json")));
		assert.ok(existsSync(join(root, "old-running.json")), "运行中的任务不能归档");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("孤立作业也带一条合成结果（调用与回复必须成对）", () => {
	const f = fixture();
	try {
		// ownerPid 指向一个必然不存在的 pid，且 processStart 故意给错值 → 判定为孤立
		writeFileSync(
			join(f.root, "job-orphan.json"),
			JSON.stringify({
				schemaVersion: 1,
				id: "job-orphan",
				label: "example",
				status: "running",
				startedAt: 100,
				ownerPid: 999_999_999,
				ownerStart: "999999999:0",
				hostname: hostname(),
				runDirs: [],
			}),
		);
		const loaded = loadJobSnapshots(f.root);
		const orphan = loaded.jobs.find((j) => j.id === "job-orphan");
		assert.equal(orphan?.status, "orphaned");
		assert.equal(orphan?.results.length, 1, "孤立作业必须补一条结果，否则 UI 只有空状态");
		assert.equal(orphan?.results[0].status, "failed");
		assert.match(orphan?.results[0].error ?? "", /owner Pi/);
		// 回写后磁盘上也应是终态，避免下次启动再判一遍
		const persisted = JSON.parse(readFileSync(join(f.root, "job-orphan.json"), "utf8"));
		assert.equal(persisted.status, "orphaned");
	} finally {
		f.done();
	}
});

test("readJobSnapshotStatus 让 footer 相信磁盘而不是内存", () => {
	const f = fixture();
	try {
		persistJobSnapshot(f.root, job({ status: "done", finishedAt: 200 }));
		assert.equal(readJobSnapshotStatus(f.root, "job-a"), "done");
		// 不存在的作业：返回 undefined（调用方按"没有证据"处理，不要因此把正在跑的藏起来）
		assert.equal(readJobSnapshotStatus(f.root, "job-missing"), undefined);
	} finally {
		f.done();
	}
});

test("从磁盘恢复的作业保留 cwd 与 owner，否则列表会显示目录未知", () => {
	const f = fixture();
	try {
		persistJobSnapshot(f.root, job({ status: "running", cwd: "/repo/a" }));
		const loaded = loadJobSnapshots(f.root);
		assert.equal(loaded.jobs[0].cwd, "/repo/a");
		assert.equal(loaded.jobs[0].ownerPid, process.pid);
	} finally {
		f.done();
	}
});

/**
 * 回归：owner Pi 中途死掉时，**已完成的部分必须还在**。
 *
 * 现场（I-024 / I-028，三次复现，最后一次是 3 个并行任务全部零产出）：作业结果原先只在
 * 终态写盘，进程被强杀就等于一条都没有；用户只能看到「无终态结果」，也无法判断到底谁做完了。
 * 现在每个任务一结算就写一条摘要，恢复时要还原它们。
 */
test("orphan 作业还原已完成的条目，而不是只合成一条失败", () => {
	const f = fixture();
	try {
		mkdirSync(f.root, { recursive: true });
		writeFileSync(
			join(f.root, "job-a.json"),
			JSON.stringify({
				schemaVersion: 1,
				...job(),
				ownerPid: 99999999,
				ownerStart: "dead",
				hostname: hostname(),
				runDirs: ["run-1"],
				results: [{ id: "run-1", name: "dm-be-impl", status: "completed", runDir: "/runs/run-1" }],
			}),
		);
		const loaded = loadJobSnapshots(f.root);
		const results = loaded.jobs[0].results;
		assert.equal(loaded.jobs[0].status, "orphaned");
		assert.equal(results[0].status, "completed", "已完成的条目要还原");
		assert.equal(results[0].runDir, "/runs/run-1", "产物指针要保留");
		assert.equal(results.length, 2, "已完成 + 一条说明中断的结果");
		assert.match(String((results[1] as { error?: string }).error ?? ""), /已完成 1 个任务/);
	} finally {
		f.done();
	}
});

test("persistJobSnapshot 会把 job.results 摘要写进快照（供 orphan 还原）", () => {
	const f = fixture();
	try {
		persistJobSnapshot(
			f.root,
			job({
				results: [
					{ id: "run-1", name: "a", status: "completed", runDir: "/runs/run-1", durationMs: 1200 },
					{ id: "run-2", name: "b", status: "failed" },
				] as Job["results"],
			}),
		);
		const raw = JSON.parse(readFileSync(join(f.root, "job-a.json"), "utf8"));
		assert.deepEqual(
			raw.results.map((r: { id: string; status: string }) => [r.id, r.status]),
			[
				["run-1", "completed"],
				["run-2", "failed"],
			],
		);
	} finally {
		f.done();
	}
});

test("会话重载后的僵尸 running：本进程写的快照但内存里没有它 → 判孤立", () => {
	const f = fixture();
	try {
		// 模拟 /reload 之后的状态：快照是**本进程**写的（ownerPid 活着），但内存里已经没这个作业。
		// 不修的话它会永远显示 "running"（实测有 12~15 小时前的僵尸作业挂在那里）。
		writeFileSync(
			join(f.root, "job-zombie.json"),
			JSON.stringify({
				schemaVersion: 1,
				id: "job-zombie",
				label: "zombie",
				status: "running",
				startedAt: 100,
				ownerPid: process.pid,
				ownerStart: "",
				hostname: hostname(),
				runDirs: [],
			}),
		);
		const revived = loadJobSnapshots(f.root, { liveIds: new Set<string>() });
		assert.equal(revived.jobs.find((j) => j.id === "job-zombie")?.status, "orphaned", "内存无它 = 不可能还在跑");

		// 反向：内存里确实有这个作业时，不许误判成孤立。
		// 注意第一次调用已把快照回写成 orphaned（设计如此），所以这里要重新写一份 running。
		writeFileSync(
			join(f.root, "job-zombie.json"),
			JSON.stringify({
				schemaVersion: 1,
				id: "job-zombie",
				label: "zombie",
				status: "running",
				startedAt: 100,
				ownerPid: process.pid,
				ownerStart: "",
				hostname: hostname(),
				runDirs: [],
			}),
		);
		const alive = loadJobSnapshots(f.root, { liveIds: new Set(["job-zombie"]) });
		assert.equal(alive.jobs.find((j) => j.id === "job-zombie")?.status, "running");
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});
