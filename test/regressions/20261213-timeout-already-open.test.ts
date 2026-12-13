/**
 * 回归：上游上限之后续跑撞 `already open`，不许整轮报废（I-077）。
 *
 * 现场（2026-12-13，run `mxlm1jxw-meta-retire-ab`）：第一次 attempt 跑满 780s 上限，
 * 交付物与一半改动都在工作区；续跑仍带同一个 threadId，而 daemon 侧那条会话还开着
 * （上限到时没有 abort，`cancelSession` 从未触发，只关了输入队列）→
 * 续跑在 **10ms** 内以 `session … is already open (state=open)` 失败，
 * 这是最后一次续跑机会，于是整轮判废。
 *
 * 锁住的契约：续跑拿到 `already open` 时必须**换新会话再试一次**（新会话要被告知重读 brief，
 * 否则没有上文）。反向断言：正常失败不许因此多跑一轮。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RunResult } from "../../extensions/multi-agent/core/types.js";
import { continueAfterCeiling, freshSessionPrompt } from "../../extensions/multi-agent/run/orchestrator/continuation.js";
import { buildReceipt } from "../../extensions/multi-agent/store/receipt.js";

function result(runDir: string, patch: Partial<RunResult> = {}): RunResult {
	return {
		id: "run-1",
		name: "demo",
		agent: "qoder",
		status: "timeout",
		runDir,
		lastMessage: "",
		exitCode: null,
		durationMs: 1,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [],
		messages: [],
		truncated: false,
		...patch,
	} as RunResult;
}

// Node 22 下继续/收工判据依赖 unref'd 定时器，await 时需要自己撑住事件循环（见 continuation.test.ts）。
function holdEventLoop(): () => void {
	const timer = setInterval(() => {}, 100);
	return () => clearInterval(timer);
}

test("续跑撞 already open → 丢掉 resume 换新会话再试一次，产物不当废品", async (context) => {
	context.after(holdEventLoop());
	const runDir = mkdtempSync(join(tmpdir(), "already-open-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	const threads: (string | undefined)[] = [];
	const prompts: string[] = [];
	const outcome = await continueAfterCeiling(result(runDir, { threadId: "th-1" }), {
		runDir,
		submittedReport: () => false,
		setPrompt: (prompt) => prompts.push(prompt),
		continueAttempt: async (threadId) => {
			threads.push(threadId);
			// 第一次带 threadId 续跑：daemon 说会话还开着（现场原话）
			if (threadId !== undefined)
				return result(runDir, { status: "failed", threadId: "th-1", error: "session f319089c is already open (state=open)" });
			// 换新会话后完成，并带回这次真正干活的证据
			return result(runDir, { status: "completed", commands: [{ command: "pnpm test", exitCode: 0 }] });
		},
	});

	assert.deepEqual(threads, ["th-1", undefined], "必须先带 resume，撞墙后换新会话");
	assert.equal(outcome.result.status, "completed", "换会话后完成就是完成，不许整轮判废");
	assert.equal(outcome.continuations, 2, "换新会话也算一次续跑（额度必须可数）");
	// 契约变更（C2 / meta 退役）：会话失效不再写 meta.json（已无写者），改记在结果上并进回执证据。
	assert.equal(outcome.result.sessionRecovered, "already-open", "会话失效要留在结果上，事后能查");
	assert.equal(
		buildReceipt(outcome.result.id, outcome.result)?.evidence?.sessionRecovered,
		"already-open",
		"回执是唯一真相：换会话这件事必须能从磁盘回答",
	);
	// 新会话没有上文：prompt 必须指向 brief，否则它只能凭空猜
	assert.ok(prompts.at(-1)?.includes(join(runDir, "briefing.md")), "换会话时必须给出 brief 路径");
	assert.equal(prompts.at(-1), freshSessionPrompt(join(runDir, "briefing.md")));
});

test("反向断言：普通失败（非 already open）不触发换会话，也不多烧一次", async (context) => {
	context.after(holdEventLoop());
	const runDir = mkdtempSync(join(tmpdir(), "already-open-neg-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	const threads: (string | undefined)[] = [];
	const outcome = await continueAfterCeiling(result(runDir, { threadId: "th-1" }), {
		runDir,
		submittedReport: () => false,
		setPrompt: () => {},
		continueAttempt: async (threadId) => {
			threads.push(threadId);
			return result(runDir, { status: "failed", error: "模型拒绝了这次请求" });
		},
	});
	assert.deepEqual(threads, ["th-1"], "别的失败不许被当成会话占用再跑一次");
	assert.equal(outcome.result.status, "failed");
	assert.equal(outcome.continuations, 1);
});

test("自定义答复契约（respondWith）不再套通用 AgentReport 校验：讨论立场不被判 failed", async () => {
	// 现场：讨论参与方按 respondWith 交了一份立场 JSON，却被通用契约校验成
	// invalid-field(report/blocker) → 判 failed → 去"修报告" → 撞 thread closing → 整场降级。
	// 锁住：respondWith 任务只做安全边界校验（越界/只读），不校验答复形状。
	const { validateReport, captureWorkspace } = await import("../../extensions/multi-agent/run/validation.js");
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { spawnSync } = await import("node:child_process");
	const cwd = mkdtempSync(join(tmpdir(), "respond-with-"));
	// 基线快照要求真仓库：非 git 目录会得到 diff-unavailable，那是另一条判据（fail-closed）。
	spawnSync("git", ["init", "-q"], { cwd });
	// 空仓库没有 HEAD：基线快照会判 diff-unavailable，所以先落一个提交。
	spawnSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base"], { cwd });
	try {
		const envelope = JSON.stringify({
			status: "completed",
			summary: "建议采纳 A",
			report: { claim: "A 现状收口", evidence: ["e1"], risks: [], verdict: "agree", confidence: 0.8, answered: [] },
		});
		const position = validateReport(envelope, {
			spec: { task: "给个立场", sandbox: "read", respondWith: "只输出立场 JSON", profile: "codex" } as never,
			cwd,
			baseline: captureWorkspace(cwd),
		});
		assert.deepEqual(position.validation.errors, [], "立场形状由 respondWith 定义，通用契约不该判它");
		assert.equal(position.report?.status, "completed", "解析出的 report 仍保留（调用方要读它）");

		// 反向断言：没有 respondWith 时通用契约照旧生效（否则等于把契约校验整体关掉）
		const plain = validateReport(envelope, {
			spec: { task: "实现", sandbox: "read", profile: "codex" } as never,
			cwd,
			baseline: captureWorkspace(cwd),
		});
		assert.ok(plain.validation.errors.length > 0, "无 respondWith 时仍要按通用契约判错");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
