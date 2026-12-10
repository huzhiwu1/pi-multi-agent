/**
 * 回归：`routing.prefer` 已配置、但派发仍写着 codex 时，不要在额度冷却期再撞一次（I-034）。
 *
 * 现场：本机 `routing.prefer=qoder`，第一次派发（未显式传 agent）报
 * 「没有派发：codex 的额度已用尽」——白等一次往返。根因是模型/旧会话把 agent 写成 codex
 * （schema 文案在会话开始时冻结），而代码只认"显式请求优先"。
 *
 * 兜底规则必须**窄**：① 用户配了 prefer；② 目标 agent 默认账户已知在冷却；③ 非 force。
 * 任一条不满足就照原选择走——不能替模型做所有选路决定。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

// 配置路径在 import 时定型（core/config 读环境变量），所以这里必须在任何 import 之前设定。
const agentDir = mkdtempSync(join(tmpdir(), "pma-prefer-agent-"));
process.env.PI_AGENT_DIR = agentDir;
process.env.PI_CODEX_RUNS_DIR = join(agentDir, "runs");
delete process.env.PI_ALLOW_FOREGROUND;

async function fixture(t: { after: (fn: () => void) => void }, opts: { preferQoder: boolean; profile: string }) {
	const root = mkdtempSync(join(tmpdir(), "pma-prefer-"));
	mkdirSync(agentDir, { recursive: true });
	const bin = join(root, "fake");
	writeFileSync(bin, '#!/usr/bin/env bash\necho \'{"status":"completed","summary":"ok"}\'\n', { mode: 0o755 });
	writeFileSync(
		join(agentDir, "agents.json"),
		JSON.stringify({
			profiles: { "codex-main": { agent: "codex", bin }, "qoder-be": { agent: "qoder", bin } },
			defaults: { codex: "codex-main", qoder: "qoder-be" },
			...(opts.preferQoder ? { routing: { prefer: "qoder" } } : {}),
		}),
	);
	// codex 默认账户处于额度冷却
	writeFileSync(join(agentDir, "quota-cooldown.json"), JSON.stringify({ "codex-main": { until: Date.now() + 3_600_000 } }));
	const cwd = join(root, "repo");
	mkdirSync(cwd);
	// 后台作业是真实子进程：测试结束前等它收尾，否则"测试结束后仍有异步活动"会让整个文件判失败
	// （踩过：文件级 failed，但每条用例都是绿的，很容易误读成随机抖动）。
	t.after(async () => {
		const jobsDir = join(agentDir, "codex-jobs");
		for (let i = 0; i < 20; i++) {
			try {
				const running = readdirSync(jobsDir).some((f) => /"status":"running"/.test(readFileSync(join(jobsDir, f), "utf8")));
				if (!running) break;
			} catch {
				/* 还没写快照 */
			}
			await new Promise((r) => setTimeout(r, 50));
		}
		rmSync(root, { recursive: true, force: true });
	});
	const { registerTools } = await import("../../extensions/multi-agent/ui/tools.js");
	const { createExtensionState } = await import("../../extensions/multi-agent/app/state.js");
	const state = createExtensionState(undefined, { runsDir: join(root, "runs") });
	let tool: { execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, unknown> }> } | undefined;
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
	return { tool: tool!, ctx: { cwd, isIdle: () => true, ui: { notify() {}, setStatus() {}, setWidget() {} } }, agentDir };
}

const call = (f: Awaited<ReturnType<typeof fixture>>, extra: Record<string, unknown> = {}) =>
	f.tool.execute(
		"t",
		{
			task: "这是一段足够长的任务描述，用来绕过最短任务长度守卫；内容无所谓，只为触发派发路径",
			agent: "codex",
			binPath: join(f.ctx.cwd, "..", "fake"),
			sandbox: "read",
			allowNonGit: true,
			...extra,
		},
		undefined,
		undefined,
		f.ctx,
	);

test("codex 默认账户在冷却 + 配了 prefer=qoder → 改走 qoder 并说明原因", async (t) => {
	const f = await fixture(t, { preferQoder: true, profile: "codex-main" });
	const returned = await call(f);
	// 警告是追加的第二个 content 条目，必须拼起来看
	const text = returned.content.map((c) => c.text).join("\n");
	assert.match(text, /routing\.prefer/, `应说明按配置改走：${text.slice(0, 200)}`);
	const details = returned.details as { jobId?: string };
	assert.ok(details.jobId, "应当正常派发（后台）");
});

test("没配 prefer 时不做任何改写（不能替模型选路）", async (t) => {
	const f = await fixture(t, { preferQoder: false, profile: "codex-main" });
	const returned = await call(f);
	assert.doesNotMatch(returned.content.map((c) => c.text).join("\n"), /routing\.prefer 改走/);
});
