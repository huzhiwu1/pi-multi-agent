import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createBoard } from "./board.js";
import { createExtensionState } from "../app/state.js";
import type { BoardState } from "../core/types.js";

// 面板现在会给账户名上色（不同账户不同色）。断言看"文本骨架"，另用一条用例确认颜色真的存在，
// 这样格式改动不会把语义断言一起改松。
// eslint-disable-next-line no-control-regex -- ANSI 转义必须以控制字符开头，无法回避
const ANSI = /\u001B\[[0-9;]*m/gu;
const stripAnsi = (text: string) => text.replace(ANSI, "");

test("board renders active, silent and completed rows through injected context", () => {
	const calls: any[][] = [];
	let ctx: ExtensionContext | undefined;
	const store: BoardState = { boardRows: new Map() };
	const board = createBoard(() => ctx, store);
	board.boardDraw(); // missing UI is allowed by the smoke stub
	ctx = { ui: { setWidget: (...args: any[]) => calls.push(args) } } as unknown as ExtensionContext;
	board.boardDraw();
	assert.deepEqual(calls.pop(), ["agents", undefined]);
	board.boardAdd("one", "codex", "fix");
	board.boardAction("one", "running\n tests", 3, Date.now() - 46_000);
	board.boardDraw();
	const [key, lines, options] = calls.pop()!;
	assert.equal(key, "agents");
	assert.equal(stripAnsi(lines[0]), "agents 1 个在跑");
	assert.match(stripAnsi(lines[1]), /⚠ codex · fix · \d+s · 3 次工具 · 静默 46s · running tests/);
	assert.deepEqual(options, { placement: "belowEditor" });
	const timer = store.boardTimer;
	board.boardAction("one", "more");
	assert.equal(store.boardTimer, timer, "updates share one 400ms throttle");
	board.boardDone("one", "completed", 2100);
	board.boardDraw();
	assert.equal(stripAnsi(calls.pop()![1][1]), "✓ codex · fix · 2s");
	if (store.boardTimer) clearTimeout(store.boardTimer);
});
test("board limits visible rows and shows failures", () => {
	let lines: string[] = [];
	const store: BoardState = { boardRows: new Map() };
	const board = createBoard(
		() =>
			({
				ui: {
					setWidget: (_key: string, value: string[]) => {
						lines = value;
					},
				},
			}) as unknown as ExtensionContext,
		store,
	);
	for (let i = 0; i < 8; i++) board.boardAdd(String(i), "qoder", `task-${i}`);
	board.boardDone("7", "capped", 5000);
	board.boardDraw();
	assert.equal(lines.length, 6);
	assert.equal(stripAnsi(lines[0]), "agents 7 个在跑 · 1 失败 · 另有 3 个");
	assert.match(stripAnsi(lines.at(-1)!), /^✗ qoder · task-7 · 5s · capped$/);
	if (store.boardTimer) clearTimeout(store.boardTimer);
});
test("state instances isolate jobs and contexts; reset only clears delegation count", () => {
	const a = createExtensionState(),
		b = createExtensionState();
	a.delegations = 4;
	a.jobs.set("job", { id: "job", label: "label", status: "running", startedAt: 0, results: [] });
	a.uiCtx = { cwd: "/repo" } as ExtensionContext;
	a.reset();
	assert.equal(a.delegations, 0);
	assert.equal(a.jobs.size, 1);
	assert.equal(a.uiCtx.cwd, "/repo");
	assert.equal(b.jobs.size, 0);
	assert.equal(b.uiCtx, undefined);
});

test("board 行显示 profile 与档位；没设过就说 CLI 默认，不编模型名", () => {
	let lines: string[] = [];
	const store: BoardState = { boardRows: new Map() };
	const board = createBoard(
		() =>
			({
				ui: {
					setWidget: (_key: string, value: string[]) => {
						lines = value;
					},
				},
			}) as unknown as ExtensionContext,
		store,
	);
	board.boardAdd("with-model", "qoder", "fix", "qoder-be · dmodel · effort high");
	board.boardAdd("bare", "codex", "scan");
	board.boardDraw();
	assert.match(stripAnsi(lines[1]), /^● qoder-be dmodel\/high · fix · \d+s( · .*)?$/);
	// 颜色断言分两支，两支都必须是硬断言：
	//  - 默认：账户名被颜色包住且随后重置（否则整行都会被染色）
	//  - NO_COLOR：一行里不许出现任何转义序列（日志/重定向里混进 ANSI 是真实故障）
	if (process.env.NO_COLOR) assert.ok(!lines[1].includes("\u001B["), "NO_COLOR 下不应出现 ANSI 转义");
	else assert.ok(lines[1].includes("qoder-be\u001B[0m"), "颜色必须包住账户名并在其后重置");
	assert.match(
		stripAnsi(lines[2]),
		/^● codex · scan · \d+s \( · .*\)?$|^● codex · scan · \d+s/,
		"没有档位信息时只显示账户名，不编造模型",
	);
	board.boardDone("with-model", "completed", 1200);
	board.boardDraw();
	assert.match(stripAnsi(lines[1]), /^✓ qoder-be dmodel\/high · fix · 1s$/);
	if (store.boardTimer) clearTimeout(store.boardTimer);
});

test("subscribeBoard 从 started 事件取 profile/model/effort 填进看板行", async () => {
	const { subscribeBoard } = await import("./board.js");
	let lines: string[] = [];
	const store: BoardState = { boardRows: new Map() };
	const board = createBoard(
		() =>
			({
				ui: {
					setWidget: (_key: string, value: string[]) => {
						lines = value;
					},
				},
			}) as unknown as ExtensionContext,
		store,
	);
	const listeners: ((event: any) => unknown)[] = [];
	const events = {
		subscribe: (listener: (event: any) => unknown) => {
			listeners.push(listener);
			return () => {};
		},
	} as any;
	subscribeBoard(board, events);
	const emit = async (payload: any, runId = "r1") => {
		for (const listener of listeners) await listener({ type: "started", runId, payload });
	};
	await emit({ agent: "qoder", label: "fix", profile: "qoder-be", model: "dmodel", effort: "high" });
	board.boardDraw();
	assert.match(stripAnsi(lines[1]), /^● qoder-be dmodel\/high · fix/);
	await emit({ agent: "codex", label: "scan" }, "r2");
	board.boardDraw();
	// 桥没给显式档位时会回落到 CLI 自己配置里的真实模型（config.toml / settings.json）
	assert.match(stripAnsi(lines[2]), /^● (codex|gpt-[^ ]+) .*· scan · \d+s/);
	assert.equal(store.boardRows.get("r1")?.target, "qoder-be · dmodel · effort high");
	if (store.boardTimer) clearTimeout(store.boardTimer);
});

test("formatAgentTarget：显式档位优先，否则回落到 CLI 自己配置", async () => {
	// 默认环境不开 PI_CODEX_BRIDGE_EVENTS，runner 走 boardAdd 直连路径，
	// 档位串由 formatAgentTarget 生成（bridge 与 ui 共用，避免两处各拼一套）。
	const { formatAgentTarget } = await import("../core/agents-config.js");
	const saved = process.env.CODEX_HOME;
	const dir = mkdtempSync(join(tmpdir(), "codex-target-"));
	try {
		writeFileSync(join(dir, "config.toml"), 'model = "gpt-6.1-sol"\nmodel_reasoning_effort = "high"\n');
		process.env.CODEX_HOME = dir;
		assert.equal(
			formatAgentTarget("codex", { profile: "codex", model: "gpt-6-luna", effort: "medium" }),
			"codex · gpt-6-luna · effort medium",
		);
		assert.equal(formatAgentTarget("codex", { profile: "codex" }), "codex · gpt-6.1-sol · effort high");
	} finally {
		if (saved === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = saved;
		rmSync(dir, { recursive: true, force: true });
	}
});
