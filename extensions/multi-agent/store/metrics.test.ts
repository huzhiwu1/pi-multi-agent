import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomUUID, createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createCostMetrics, formatCostMetrics, rebuildCostMetrics } from "./metrics.js";
import { createExtensionState } from "../app/state.js";
import { registerCommands } from "../ui/commands.js";
import { createOrchestrator } from "../run/orchestrator.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "../../../test/helpers/app-server-fixture.js";
import { makePatch } from "../bridge/git.js";
import { readMergeReceipt, writeMergeReceipt } from "./runs.js";
import { RUNS_DIR } from "../core/config.js";

function temp(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "bridge-metrics-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	// metrics 从 PI_AGENT_DIR/orchestration 扫日志：不隔离会读到真实 ~/.pi/agent 的编排日志
	const previous = process.env.PI_AGENT_DIR;
	process.env.PI_AGENT_DIR = root;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = previous;
	});
	return root;
}
function flags(t: TestContext, cost: string) {
	for (const [key, value] of Object.entries({
		PI_CODEX_COST: cost,
		PI_CODEX_BRIDGE_EVENTS: "0",
		PI_CODEX_SCHEDULER: "0",
		PI_CODEX_MEMORY_V2: "0",
		PI_CODEX_QUESTIONS: "0",
		PI_CODEX_VALIDATE: "0",
	})) {
		const previous = process.env[key];
		process.env[key] = value;
		t.after(() => {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		});
	}
}
function json(dir: string, name: string, data: unknown) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, name), JSON.stringify(data));
}
/** 往编排日志追加一条 settled 事实（与真实 main.jsonl 的 commit 行同构；status 用回执词表）。 */
function journalSettled(base: string, id: string, extra: Record<string, unknown> = {}) {
	const status =
		extra.status === "failed"
			? "failed"
			: extra.status === "blocked"
				? "blocked"
				: extra.status === "stalled"
					? "stalled"
					: extra.status === "cancelled"
						? "cancelled"
						: "done";
	const dayDir = join(base, "orchestration", "owner-1", "2026-12-13");
	mkdirSync(dayDir, { recursive: true });
	appendFileSync(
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
							runId: id,
							kind: "settled",
							seq: 1,
							prevSeq: null,
							at: Date.now(),
							status,
							agent: extra.agent ?? "codex",
							durationMs: extra.durationMs,
							structured: extra.structured,
							name: extra.name ?? id,
						},
					},
				},
			],
		})}\n`,
	);
}
/** run 目录 + 日志 settled 事实（metrics 的 run 集合只认日志；meta.json 不再被读）。 */
function run(root: string, id: string, extra: Record<string, unknown> = {}) {
	const dir = join(root, id);
	json(dir, "meta.json", {
		id,
		status: "completed",
		agent: "codex",
		usage: { input: 100, cached: 40, output: 10 },
		durationMs: 60_000,
		...extra,
	});
	journalSettled(root, id, extra);
	return dir;
}
function merge(dir: string, extra: Record<string, unknown> = {}) {
	json(dir, "merge.json", {
		schemaVersion: 1,
		runId: dir.split("/").pop(),
		patchHash: "a".repeat(64),
		verifyCommand: "pnpm test",
		verifyExitCode: 0,
		mergedAt: "2026-12-06T00:00:00Z",
		baseCommit: "b".repeat(40),
		files: ["one.ts"],
		...extra,
	});
}
function event(runId: string, attemptId: string, input: number, durationMs: number) {
	return {
		schemaVersion: 1,
		runId,
		attemptId,
		type: "attempt-ended",
		payload: { durationMs, cost: { tokens: { input, cached: 5, output: 3 }, credits: 2, attempts: 1 } },
	};
}
function commands(state = createExtensionState()) {
	const registered = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<unknown> }>();
	registerCommands(
		{
			registerCommand(name: string, command: any) {
				registered.set(name, command);
			},
			// 运行卡的渲染器注册（Pi API 的一部分）：测试桩要覆盖被调用到的能力，
			// 少一个就会在 `registerCommands` 里 TypeError（本轮实测 5 条用例因此红）。
			registerEntryRenderer() {},
			registerShortcut() {},
		} as unknown as ExtensionAPI,
		state,
	);
	const notices: string[] = [];
	const ctx = {
		ui: {
			notify(text: string) {
				notices.push(text);
			},
			setStatus() {},
		},
	} as unknown as ExtensionContext;
	return { registered, notices, ctx };
}

test("merged requires a valid disk receipt; completion/patch/verify alone never count", (t) => {
	const root = temp(t);
	const noReceipt = run(root, "no-receipt", { patch: "changes.patch", verify: "true" });
	writeFileSync(join(noReceipt, "verify.log"), "exit 0");
	merge(run(root, "merged"));
	for (const [id, extra] of Object.entries({
		red: { verifyExitCode: 1 },
		missingVerify: { verifyCommand: "" },
		wrongRun: { runId: "other" },
		noHash: { patchHash: "" },
		noBase: { baseCommit: "" },
	}))
		merge(run(root, id), extra);
	// usage 只来自 bridge-events：每个 run 补一条结束事件（与旧 meta.usage 同值），锁住成本数学不变
	for (const id of ["no-receipt", "merged", "red", "missingVerify", "wrongRun", "noHash", "noBase"]) {
		writeFileSync(
			join(root, id, "bridge-events.jsonl"),
			`${JSON.stringify({
				schemaVersion: 1,
				runId: id,
				attemptId: "only",
				type: "attempt-ended",
				payload: { durationMs: 60_000, cost: { tokens: { input: 100, cached: 40, output: 10 }, credits: 0 } },
			})}\n`,
		);
	}
	const snapshot = rebuildCostMetrics(root);
	assert.equal(snapshot.totalDispatches, 7);
	assert.equal(snapshot.merged, 1);
	assert.equal(snapshot.diagnostics.invalidMergeReceipts, 5);
	assert.equal(snapshot.recentMerged[0].runId, "merged");
	assert.equal(snapshot.costPerMergedChange!.tokens, 490); // All runs, including unmerged work.
	assert.equal(snapshot.costPerMergedChange!.minutes, 7);
});

test("rebuild dedupes attempts by ID from JSONL alone, includes overwritten retry costs and is repeatable", (t) => {
	const root = temp(t),
		dir = run(root, "retry", { agent: "qoder", attempts: 2, usage: { input: 9999, cached: 0, output: 9999 } });
	const first = event("retry", "first", 20, 10_000),
		second = event("retry", "second", 30, 20_000);
	// 同一批事实只从 jsonl 读（attempts.json 已退役）：重复行仍然要按 attemptId 去重
	writeFileSync(join(dir, "bridge-events.jsonl"), [first, first, second].map((e) => JSON.stringify(e)).join("\n") + "\n");
	merge(dir);
	const a = createCostMetrics(root).snapshot(),
		b = createCostMetrics(root).snapshot();
	assert.deepEqual(a, b);
	assert.equal(a.attempts, 2);
	assert.deepEqual(a.tokens, { input: 50, cached: 10, newInput: 40, output: 6 });
	assert.equal(a.qoderCredits, 4);
	assert.equal(a.wallTimeMs, 30_000);
	assert.equal(a.cacheHitRate, 0.2);
	assert.equal(a.costPerMergedChange!.tokens, 46);
	assert.equal(a.recentMerged[0].durationMs, 30_000);
	const newer = run(root, "newer");
	merge(newer, { mergedAt: "2026-12-06T01:00:00Z", files: ["a", "b"] });
	const changed = createCostMetrics(root).snapshot(1);
	assert.equal(changed.merged, 2);
	assert.equal(changed.recentMerged.length, 1);
	assert.equal(changed.recentMerged[0].fileCount, 2);
});

test("missing usage, corrupt JSONL and runs without events are visible and never crash", (t) => {
	const root = temp(t);
	run(root, "missing"); // 无 bridge-events：usage/duration 计缺失（不再回读 meta.json）
	const fallback = run(root, "fallback");
	writeFileSync(join(fallback, "bridge-events.jsonl"), `${JSON.stringify(event("fallback", "only", 10, 1000))}\n`);
	const truncated = run(root, "truncated");
	writeFileSync(join(truncated, "bridge-events.jsonl"), "{truncated\n");
	json(join(root, "batch-one"), "dag.json", { schemaVersion: 1 });
	const m = rebuildCostMetrics(root);
	assert.equal(m.totalDispatches, 3);
	assert.equal(m.diagnostics.corruptFiles, 1);
	// 来源从 meta.json 换成日志后，`truncated` 这个 run **既算坏文件也算缺用量**：
	// 旧口径读 meta 拿到 usage，只看 bridge-events 才判"坏"；现在没有可用事件就等于没有用量。
	// 这两个数变了、契约没变：缺数据必须可见（不吞掉、不崩），下面 tokens 仍只统计到有效样本。
	assert.equal(m.diagnostics.missingUsage, 2);
	assert.equal(m.diagnostics.missingDuration, 2);
	assert.equal(m.tokens.input, 10);
	assert.match(formatCostMetrics(m), /样本不足，别据此调并发/);
});

test("status totals come from journal settled facts; structured blocked overrides done", (t) => {
	const root = temp(t);
	for (const status of ["completed", "failed", "blocked", "stalled", "cancelled"]) run(root, status, { status });
	run(root, "report-blocked", { status: "completed", structured: { status: "blocked" } });
	const m = rebuildCostMetrics(root);
	assert.equal(m.totalDispatches, 6);
	assert.equal(m.counts.blocked, 2);
	assert.equal(m.counts.completed, 1);
	for (const s of ["failed", "stalled", "aborted"] as const) assert.equal(m.counts[s], 1);
	assert.equal(m.successRate, 1 / 6);
});

test("empty metrics have no fabricated ratios/prices/concurrency recommendation", (t) => {
	const m = rebuildCostMetrics(temp(t));
	assert.equal(m.totalDispatches, 0);
	assert.equal(m.merged, 0);
	assert.equal(m.costPerMergedChange, null);
	assert.equal(m.cacheHitRate, null);
	assert.equal(m.successRate, null);
	assert.match(formatCostMetrics(m), /样本不足，别据此调并发/);
	assert.match(formatCostMetrics(m), /未确证：本仓库不做价格换算/);
});

test("partial attempt history and absent qoder credits remain incomplete even with known tokens", (t) => {
	const root = temp(t),
		dir = run(root, "partial", { agent: "qoder" });
	const last = event("partial", "last", 20, 1000);
	delete (last.payload.cost as { credits?: number }).credits;
	writeFileSync(join(dir, "bridge-events.jsonl"), `${JSON.stringify(last)}\n`);
	const m = rebuildCostMetrics(root);
	assert.equal(m.attempts, 1);
	assert.equal(m.tokens.input, 20);
	assert.equal(m.diagnostics.missingCredits, 1);
});

test("成本统计恒开（无开关）：cost/budget 始终可用", async (t) => {
	flags(t, "true");
	// 2026-12-13：PI_CODEX_COST 已删除。成本与 bridge-events 都是审计的一部分，不再可关。
	const off = createExtensionState(),
		api = commands(off);
	assert.notEqual(off.metrics, undefined);
	assert.notEqual(off.bridgeEvents, undefined);
	await api.registered.get("codex")!.handler("budget", api.ctx);
	assert.match(api.notices[0], /^本会话已派发 0 次，上限 \d+$/);
	const on = createExtensionState();
	assert.ok(on.metrics);
	assert.ok(on.bridgeEvents); // COST alone retains failed/retried attempts.
	on.metrics = createCostMetrics(temp(t));
	const enabled = commands(on);
	await enabled.registered.get("codex")!.handler("cost --json --limit 2", enabled.ctx);
	assert.deepEqual(JSON.parse(enabled.notices[0]), on.metrics.snapshot(2));
	await enabled.registered.get("codex")!.handler("budget", enabled.ctx);
	assert.equal(enabled.notices[1], api.notices[0]);
	await enabled.registered.get("codex")!.handler("cost --limit 0", enabled.ctx);
	assert.match(enabled.notices[2], /用法/);
});

function git(cwd: string, ...args: string[]) {
	const r = spawnSync("git", args, { cwd, encoding: "utf8" });
	assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
}
// 成本开关已删除（2026-12-13）：原来的 "off" 模式测的就是"关掉后 merge 不记账"，随开关一起退役
for (const mode of ["green", "red", "apply-failed", "no-verify", "write-failed"] as const) {
	test(`codex-merge receipt integration: ${mode}`, async (t) => {
		flags(t, "1");
		const root = temp(t),
			repo = join(root, "repo"),
			wt = join(root, "writer");
		mkdirSync(repo);
		git(repo, "init");
		git(repo, "config", "user.name", "Metrics Test");
		git(repo, "config", "user.email", "metrics@example.invalid");
		writeFileSync(join(repo, "source.txt"), "old\n");
		git(repo, "add", ".");
		git(repo, "commit", "-m", "base");
		const baseCommit = git(repo, "rev-parse", "HEAD");
		git(repo, "worktree", "add", "--detach", wt, "HEAD");
		writeFileSync(join(wt, "source.txt"), "new\n");
		writeFileSync(join(wt, "空 格.txt"), "new file\n");
		const id = `metrics-merge-${randomUUID()}`,
			dir = run(RUNS_DIR, id);
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const patch = makePatch(wt, dir)!;
		// 契约变更（meta 退役 C1）：合并门禁读回执。
		json(dir, "receipt.json", {
			schemaVersion: 2,
			runId: id,
			callId: `c-${id}`,
			status: "done",
			sourceStatus: "completed",
			durationMs: 1,
			reason: "完成",
			agent: "codex",
			commands: [],
			artifacts: [],
			artifactsEmptyReason: "x",
			noArtifactByDesign: false,
			checks: [],
			next: null,
			effectiveApprovalPolicy: "allow-all",
			evidence: { patch: patch.patchPath, worktree: wt, verify: mode === "red" ? "false" : "true", planOnly: false },
		});
		journalSettled(root, id, { agent: "codex" });
		if (mode === "apply-failed") writeFileSync(join(repo, "source.txt"), "conflict\n");
		if (mode === "write-failed") mkdirSync(join(dir, "merge.json"));
		const api = commands();
		api.ctx.cwd = repo;
		await api.registered.get("codex")!.handler(`merge ${id}${mode === "no-verify" ? " --no-verify" : ""}`, api.ctx);
		if (mode === "green") {
			const receipt = readMergeReceipt(dir)!;
			assert.ok(receipt, api.notices.join("\n"));
			assert.equal(receipt.baseCommit, baseCommit);
			assert.equal(receipt.patchHash, createHash("sha256").update(readFileSync(patch.patchPath)).digest("hex"));
			assert.deepEqual(receipt.files, ["source.txt", "空 格.txt"]);
			assert.equal(receipt.verifyExitCode, 0);
			writeMergeReceipt(dir, { ...receipt, mergedAt: "2099-01-01T00:00:00Z" });
			assert.deepEqual(readMergeReceipt(dir), receipt);
			cpSync(dir, join(root, "disk", id), { recursive: true });
			assert.equal(rebuildCostMetrics(join(root, "disk")).merged, 1);
		} else {
			assert.equal(readMergeReceipt(dir), undefined);
			if (mode !== "write-failed") assert.equal(existsSync(join(dir, "merge.json")), false);
			else assert.match(api.notices.join("\n"), /补丁已应用，但 merge.json 写入失败/);
		}
		if (["green", "no-verify", "off", "write-failed"].includes(mode))
			assert.equal(readFileSync(join(repo, "source.txt"), "utf8"), "new\n");
		else assert.ok(existsSync(wt));
	});
}

test("COST alone records retry usage and keeps board delivery without enabling other switches", async (t) => {
	flags(t, "1");
	const root = temp(t),
		bin = join(root, "fake-agent"),
		// marker 必须放在**仓库外**：写在仓库里会让 sandbox:"read" 的验收判 read-only-changed
		marker = join(tmpdir(), `cost-marker-${randomUUID()}`);
	// 验收恒开：baseCwd 必须是真 git 仓库，否则 captureWorkspace 按 diff-unavailable 判失败。
	for (const args of [
		["init", "-q"],
		["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"],
	])
		assert.equal(spawnSync("git", args, { cwd: root }).status, 0);
	writeFileSync(
		bin,
		`#!${process.execPath}\n${APP_SERVER_FIXTURE_PRELUDE}\nconst fs=require('node:fs');const first=!fs.existsSync(${JSON.stringify(marker)});fs.writeFileSync(${JSON.stringify(marker)},'1');const args=process.argv.slice(2);fs.writeFileSync(args[args.indexOf('-o')+1],${JSON.stringify(JSON.stringify({ status: "completed", summary: "done", report: "evidence", changedFiles: [], tests: "", blocker: "", nextStep: "" }))});console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:10,cached_input_tokens:2,output_tokens:3}}));if(first)console.error('ECONNRESET fetch failed');process.exit(first?1:0);\n}\n`,
		{ mode: 0o755 },
	);
	const state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	const [result] = await createOrchestrator(state.board, state).runBatch({
		task: { task: "cost retry", transport: "app-server", sandbox: "read", binPath: bin, structured: false },
		baseCwd: root,
	});
	t.after(() => rmSync(result.runDir, { recursive: true, force: true }));
	assert.equal(result.status, "completed");
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(state.boardRows.get(result.id)?.done?.status, "completed");
	cpSync(result.runDir, join(root, "disk", result.id), { recursive: true });
	journalSettled(root, result.id, { agent: "codex" });
	const snapshot = rebuildCostMetrics(join(root, "disk"));
	assert.equal(snapshot.tokens.input, 20);
	assert.equal(snapshot.tokens.newInput, 16);
	assert.equal(snapshot.tokens.output, 6);
	const reloaded = createExtensionState();
	reloaded.metrics = createCostMetrics(join(root, "disk"));
	assert.deepEqual(snapshot, reloaded.metrics.snapshot());
});
