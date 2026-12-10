/**
 * 回归：外部 agent 派发一律后台（ISSUES 2026-12-10「派发总占前台」）。
 *
 * 现场：只有"多任务/多步链/planFirst/timeoutSec>180"才自动转后台，单个普通任务仍走前台 →
 * 主 agent 被锁住几分钟，用户没法边等边聊，也没法并行派第二件事；"多 agent"退化成"单 agent 加长版"。
 *
 * 用户决策：砍掉前台。小任务本来就该主 agent 自己 bash/read 做完——派一个 agent 的固定成本
 * （brief + ~17k token 前缀）远高于直接做。
 *
 * 契约：① 不带 `detach` 的调用必须返回 job（不是内联报告）；
 * ② 显式 `detach:false` 也不再前台（只有测试环境变量才保留旧通道）；
 * ③ 对账：发起 1 次 ⇒ 磁盘上恰好 1 条 job 快照。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createExtensionState } from "../../extensions/multi-agent/app/state.js";

async function delegateTool(t: { after: (fn: () => void) => void }) {
	const root = mkdtempSync(join(tmpdir(), "pma-bg-"));
	const cwd = join(root, "repo");
	const bin = join(root, "fake-cli");
	mkdirSync(cwd);
	writeFileSync(bin, '#!/usr/bin/env bash\nsleep 0.2\necho \'{"status":"completed","summary":"ok"}\'\n', { mode: 0o755 });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const tools = await import("../../extensions/multi-agent/ui/tools.js");
	const state = createExtensionState(undefined, { runsDir: join(root, "runs") });
	let tool: { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, unknown> }> } | undefined;
	const pi = {
		registerTool: (entry: { name: string }) => {
			if (entry.name === "delegate") tool = entry as never;
		},
		appendEntry: () => {},
		registerShortcut: () => {},
		registerCommand: () => {},
		sendMessage: () => {},
		on: () => {},
	} as never;
	tools.registerTools(pi, state);
	return { tool: tool!, ctx: { cwd, isIdle: () => true, ui: { notify() {}, setStatus() {}, setWidget() {} } }, root, bin };
}

test("不带 detach 的派发也是后台：返回 job 而不是内联报告", async (t) => {
	delete process.env.PI_ALLOW_FOREGROUND;
	const f = await delegateTool(t);
	const returned = await f.tool.execute(
		"bg-1",
		{
			task: "实现一些需要外部 agent 的工作，包含足够长的描述以满足最短任务长度限制",
			force: true,
			name: "bg",
			agent: "qoder",
			binPath: f.bin,
			sandbox: "read",
			allowNonGit: true,
		},
		undefined,
		undefined,
		f.ctx,
	);
	const details = returned.details as { jobId?: string; detached?: boolean };
	assert.ok(details.jobId, `必须返回 job id，实际输出：${returned.content[0].text.slice(0, 300)}`);
	assert.equal(details.detached, true);
	assert.match(returned.content[0].text, /后台/);
});

test("显式 detach:false 不再前台（只有 PI_ALLOW_FOREGROUND=1 才保留旧通道）", async (t) => {
	delete process.env.PI_ALLOW_FOREGROUND;
	const f = await delegateTool(t);
	const returned = await f.tool.execute(
		"bg-2",
		{
			task: "还是要有足够长的任务描述才不会被最短长度守卫拦下来，这里补一段文字",
			force: true,
			name: "bg2",
			agent: "qoder",
			binPath: f.bin,
			sandbox: "read",
			allowNonGit: true,
			detach: false,
		},
		undefined,
		undefined,
		f.ctx,
	);
	const details = returned.details as { jobId?: string };
	assert.ok(details.jobId, "detach:false 也必须走后台（前台已砍掉）");
});
