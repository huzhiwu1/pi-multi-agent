/**
 * 回归（B4 会话只存指针）：名字 → 会话只从编排日志投影，`codex-threads.json` 已删除。
 *
 * 为什么删：那是我们自己维护的第二份会话索引（`name → {threadId,cwd,…}`），而会话自己的事实在
 * CLI 那边（`attempt.json.threadId` / 日志 settled 的 threadId）。两份索引的坏处是实测过的：
 * 两个 Pi 同时写是整体覆盖（last-writer-wins），一个会话的名字映射会把另一个冲掉。
 *
 * 锁住的契约：
 * 1. 日志里有 `name + threadId + cwd` → 按名字能解析出会话，并按 cwd 决定要不要 fork；
 * 2. **反向**：盘上还留着老 `codex-threads.json` 时，解析结果不受它影响（不读不迁）；
 * 3. 未知名 → 可操作的错误（列出可用名字 / 指引用 runId），不许静默当作"新会话"；
 * 4. 没有 threadId 的 run 不参与解析（没建成会话的 run 不能变成"可 resume 的会话"）。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeSettledFact } from "../helpers/journal-fixture.js";

test("名字 → 会话从日志投影：取最近一次带 threadId 的 run，runs 计总轮数", async () => {
	const dir = mkdtempSync(join(tmpdir(), "session-pointer-"));
	process.env.PI_AGENT_DIR = dir;
	try {
		writeSettledFact(dir, { runId: "r1-alpha", name: "alpha", threadId: "thread-old", cwd: "/repo", startedAt: 1_000 });
		writeSettledFact(dir, { runId: "r2-alpha", name: "alpha", threadId: "thread-new", cwd: "/repo", startedAt: 2_000 });
		writeSettledFact(dir, { runId: "r3-beta", name: "beta", threadId: "thread-beta", cwd: "/other", startedAt: 3_000 });
		const { namedSessions, resolveNamedSession } = await import("../../extensions/multi-agent/store/session-index.js");
		const all = namedSessions();
		assert.deepEqual(
			all.map((session) => session.name),
			["beta", "alpha"],
			"按最后活动时间倒序",
		);
		const alpha = resolveNamedSession("alpha");
		assert.equal(alpha?.threadId, "thread-new", "同名多轮要取最近一次的会话指针");
		assert.equal(alpha?.runs, 2, "总轮数不能被覆盖成 1");
		assert.equal(resolveNamedSession("nope"), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("反向：盘上留着老的 codex-threads.json 也不影响解析（不读不迁）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "session-pointer-"));
	process.env.PI_AGENT_DIR = dir;
	try {
		writeSettledFact(dir, { runId: "r1", name: "gamma", threadId: "from-journal", cwd: "/repo", startedAt: 1_000 });
		// 老索引故意写一条**不同**的映射：如果代码还在读它，就会解析出 stale-thread。
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "codex-threads.json"),
			JSON.stringify({ gamma: { threadId: "stale-thread", cwd: "/repo", sandbox: "workspace", lastActiveAt: 9, runs: 9 } }),
		);
		const { resolveNamedSession } = await import("../../extensions/multi-agent/store/session-index.js");
		assert.equal(resolveNamedSession("gamma")?.threadId, "from-journal", "老索引必须被忽略");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("未知名：报错要能指导下一步（列可用名字 + 指引用 runId）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "session-pointer-"));
	process.env.PI_AGENT_DIR = dir;
	try {
		writeSettledFact(dir, { runId: "r1", name: "delta", threadId: "thread-delta", cwd: "/repo", startedAt: 1_000 });
		const { resolveSessionResume } = await import("../../extensions/multi-agent/run/session-loop.js");
		const missed = resolveSessionResume("nope", "/repo", false);
		assert.match(missed.error ?? "", /未找到会话/);
		assert.match(missed.error ?? "", /可用名字.*delta/, "错误里要列可用名字");

		// UUID 形式直接当 threadId（不需要日志）
		assert.equal(
			resolveSessionResume("11111111-1111-4111-8111-111111111111", "/repo", false).resumeThread,
			"11111111-1111-4111-8111-111111111111",
		);
		// 跨 cwd 的会话要 fork，而不是硬 resume（沿用旧语义）
		const forked = resolveSessionResume("delta", "/elsewhere", false);
		assert.equal(forked.forkFrom, "thread-delta");
		// 一个名字都没有时（日志空/未启用）必须指引用 runId 或完整 threadId，而不是只说"没找到"
		rmSync(join(dir, "orchestration"), { recursive: true, force: true });
		assert.match(resolveSessionResume("nope", "/repo", false).error ?? "", /runId/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("反向：没有 threadId 的 run 不参与解析（没建成会话 ≠ 可 resume）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "session-pointer-"));
	process.env.PI_AGENT_DIR = dir;
	try {
		writeSettledFact(dir, { runId: "r1", name: "epsilon", cwd: "/repo", startedAt: 1_000 });
		const { resolveNamedSession } = await import("../../extensions/multi-agent/store/session-index.js");
		assert.equal(resolveNamedSession("epsilon"), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
