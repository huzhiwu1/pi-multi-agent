import assert from "node:assert/strict";
import { test } from "node:test";
import { createExtensionState } from "../app/state.js";
import { registerCancelTool } from "./cancel-tool.js";

/**
 * 取消原本只挂在 `/codex jobs cancel`（人敲）。模型没有入口 → 跑飞的作业只能干等。
 * 四条语义必须都在：能停、别的目录要显式 id、已结束不重复停、从磁盘恢复的作业说清"停不了"。
 */
function tool(jobs: Map<string, unknown>) {
	const state = createExtensionState(undefined, {});
	state.jobs = jobs as never;
	let registered:
		| { execute: (id: string, params: { job: string }) => Promise<{ content: { text: string }[]; details: { status: string } }> }
		| undefined;
	registerCancelTool(
		{
			registerTool: (entry: { name: string }) => {
				if (entry.name === "codex_cancel") registered = entry as never;
			},
		} as never,
		state,
	);
	return registered!;
}

function job(overrides: Record<string, unknown>) {
	return { id: "job-1", label: "x", status: "running", startedAt: Date.now(), cwd: process.cwd(), abort: () => {}, ...overrides };
}

test("取消运行中的作业：abort 被调用、状态转 failed、指向 resume", async () => {
	let aborted = false;
	const jobs = new Map([["job-1", job({ abort: () => (aborted = true) })]]);
	const out = await tool(jobs).execute("1", { job: "latest" });
	assert.equal(aborted, true);
	assert.equal((jobs.get("job-1") as { status: string }).status, "failed");
	assert.match(out.content[0].text, /已取消 job-1/);
	assert.match(out.content[0].text, /resumeRun/, "要告诉人怎么接着做");
});

test("latest 落在别的目录时，要求显式 id（不误杀）", async () => {
	let aborted = false;
	const jobs = new Map([["job-2", job({ id: "job-2", cwd: "/other/repo", abort: () => (aborted = true) })]]);
	const out = await tool(jobs).execute("1", { job: "latest" });
	assert.equal(aborted, false, "跨目录不允许隐式取消");
	assert.equal(out.details.status, "needs-explicit-id");
	assert.match(out.content[0].text, /显式传 job: "job-2"/);
});

test("已结束的作业不重复取消", async () => {
	const jobs = new Map([["job-3", job({ id: "job-3", status: "done" })]]);
	const out = await tool(jobs).execute("1", { job: "job-3" });
	assert.equal(out.details.status, "done");
	assert.match(out.content[0].text, /已是 done/);
});

test("从磁盘恢复的作业没有控制句柄 → 说清停不了，而不是假装成功", async () => {
	const jobs = new Map([["job-4", job({ id: "job-4", abort: undefined })]]);
	const out = await tool(jobs).execute("1", { job: "job-4" });
	assert.equal(out.details.status, "unrecoverable");
	assert.match(out.content[0].text, /原 Pi 会话/);
});
