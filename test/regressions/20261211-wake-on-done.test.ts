/**
 * 回归：`wakeOn` 不再提供 "fail"（2026-12-10 真机事故）。
 *
 * 现场：模型传了 `wakeOn:"fail"` → 成功时不唤醒 → 它以为必须自己等 → 真写了 `bash sleep 280`，
 * 被命令超时打断，白烧 3m50s + 49 credits。等待成本应该由"事件唤醒"承担，不该由模型睡觉承担。
 *
 * 契约：`wakeOn` 只有 `done`（默认）与 `never`；传 `fail` 也按 `done` 处理（失败也要叫醒，
 * 否则用户永远不知道任务挂了）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createExtensionState } from "../../extensions/multi-agent/app/state.js";

test("显式传 wakeOn=fail 也被当成 done（失败/成功都唤醒）", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pma-wake-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "repo");
	const bin = join(root, "fake");
	writeFileSync(bin, '#!/usr/bin/env bash\necho \'{"status":"completed","summary":"ok"}\'\n', { mode: 0o755 });
	const { mkdirSync } = await import("node:fs");
	mkdirSync(cwd);
	const { registerTools } = await import("../../extensions/multi-agent/ui/tools.js");
	const state = createExtensionState(undefined, { runsDir: join(root, "runs") });
	let tool: { execute: (...a: unknown[]) => Promise<{ details: Record<string, unknown> }> } | undefined;
	registerTools(
		{
			registerTool: (e: { name: string }) => {
				if (e.name === "delegate") tool = e as never;
			},
			appendEntry: () => {},
			registerShortcut: () => {},
			registerCommand: () => {},
			sendMessage: () => {},
			on: () => {},
		} as never,
		state,
	);
	const returned = await tool!.execute(
		"w",
		{
			task: "这是一段足够长的任务描述，用来绕过最短任务长度守卫；只验证唤醒语义，不关心内容",
			agent: "qoder",
			binPath: bin,
			sandbox: "read",
			allowNonGit: true,
			wakeOn: "fail",
		},
		undefined,
		undefined,
		{ cwd, isIdle: () => true, ui: { notify() {}, setStatus() {}, setWidget() {} } },
	);
	assert.equal((returned.details as { wakeOn?: string }).wakeOn, "done", "fail 必须被当成 done");
	// 等后台作业收尾，避免"测试结束后仍有异步活动"
	const jobs = join(process.env.PI_AGENT_DIR ?? root, "codex-jobs");
	for (let i = 0; i < 20; i++) {
		try {
			if (!readdirSync(jobs).some((f) => /"status":"running"/.test(readFileSync(join(jobs, f), "utf8")))) break;
		} catch {
			/* 还没写 */
		}
		await new Promise((r) => setTimeout(r, 50));
	}
});
