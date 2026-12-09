import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Job } from "../core/types.js";
import { createRunRecovery } from "./runs.js";

/**
 * 接管范围必须按工作目录限定：
 * board 是实时进度流，两个 Pi 窗口各自接管对方目录的任务会重复通知，
 * 甚至让 A 窗口看到 B 窗口的任务在等回答。跨目录任务留给它自己的窗口。
 */
function runWith(root: string, name: string, meta: Record<string, unknown>) {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "meta.json"), JSON.stringify({ name, status: "completed", ...meta }));
}

test("recovery adopts runs of the current cwd, skips other directories, keeps legacy without cwd", () => {
	const root = mkdtempSync(join(tmpdir(), "recovery-cwd-"));
	try {
		runWith(root, "run-here", { jobId: "job-here", cwd: "/repo/here" });
		runWith(root, "run-other", { jobId: "job-other", cwd: "/repo/other" });
		runWith(root, "run-legacy", { jobId: "job-legacy" }); // 老记录没有 cwd

		const jobs = new Map<string, Job>();
		createRunRecovery(root, join(root, "jobs"), undefined, "/repo/here").refresh(jobs);

		assert.ok(jobs.has("job-here"), "同 cwd 的任务应被接管");
		assert.equal(jobs.get("job-here")!.cwd, "/repo/here", "接管时应带上 cwd，供 footer 分层显示");
		assert.equal(jobs.has("job-other"), false, "别的目录的任务不应被接管（避免跨窗口重复推流）");
		assert.ok(jobs.has("job-legacy"), "没有 cwd 的历史记录仍应接管，避免变成孤儿");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
