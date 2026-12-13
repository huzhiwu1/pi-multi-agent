import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { continuationPrompt, findResumableRun } from "./resume-run.js";

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "resume-run-"));
	const run = (name: string, meta: object, opts: { receipt?: boolean; interrupted?: boolean; briefing?: boolean } = {}) => {
		const runDir = join(dir, name);
		mkdirSync(runDir, { recursive: true });
		// 契约变更（meta 退役 C1）：会话 id 存 identity（attempt.json），agent/profile 存回执。
		const { threadId, agent, profile } = meta as { threadId?: string; agent?: string; profile?: string };
		writeFileSync(
			join(runDir, "attempt.json"),
			JSON.stringify({ ownerPid: process.pid, attemptId: `${name}@1`, startedAt: Date.now(), status: "running", threadId }),
		);
		if (opts.receipt || agent || profile)
			writeFileSync(
				join(runDir, "receipt.json"),
				JSON.stringify({
					schemaVersion: 2,
					status: opts.receipt ? "done" : "stalled",
					...(agent ? { agent } : {}),
					...(profile ? { profile } : {}),
					evidence: {},
				}),
			);
		writeFileSync(join(runDir, "progress.log"), "[x] 第一步\n");
		if (opts.interrupted) writeFileSync(join(runDir, "interrupted.json"), JSON.stringify({ at: 1 }));
		if (opts.briefing) writeFileSync(join(runDir, "briefing.md"), "# 任务\n");
		return runDir;
	};
	return { dir, run, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("latest 只挑被打断/未结账的 run，不去续一个已完成的任务", () => {
	const f = fixture();
	try {
		f.run("run-done", { agent: "codex", threadId: "t-done" }, { receipt: true });
		f.run("run-hit", { agent: "qoder", threadId: "s-hit" }, { interrupted: true, briefing: true });
		const found = findResumableRun("latest", f.dir);
		assert.equal(found.run?.runId, "run-hit");
		assert.equal(found.run?.agent, "qoder");
		assert.equal(found.run?.resume, "s-hit");
		assert.equal(found.run?.interrupted, true);
	} finally {
		f.done();
	}
});

test("没有被打断的 run 时给明确错误，而不是随便续一个", () => {
	const f = fixture();
	try {
		f.run("run-done", { agent: "codex", threadId: "t" }, { receipt: true });
		assert.match(findResumableRun("latest", f.dir).error ?? "", /没有/);
	} finally {
		f.done();
	}
});

test("没有会话标识的 run 不能续（否则等于从 0 重跑）", () => {
	const f = fixture();
	try {
		f.run("run-noid", { agent: "codex" }, { interrupted: true });
		assert.match(findResumableRun("run-noid", f.dir).error ?? "", /会话标识/);
	} finally {
		f.done();
	}
});

test("续跑提示词明确禁止从 0 开始", () => {
	const f = fixture();
	try {
		f.run("run-x", { agent: "codex", threadId: "t-x" }, { interrupted: true, briefing: true });
		const run = findResumableRun("run-x", f.dir).run!;
		const prompt = continuationPrompt(run);
		assert.match(prompt, /续跑/);
		assert.match(prompt, /不要从 0 开始/);
		assert.match(prompt, /progress\.log/);
		assert.match(prompt, /briefing\.md/);
	} finally {
		f.done();
	}
});
