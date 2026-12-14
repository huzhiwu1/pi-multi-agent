import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createBoard } from "./board.js";
import { readTailLines } from "../core/tail-read.js";
import { formatAgentTarget } from "../core/agents-config.js";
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
	// 契约变化（2026-12-10）："静默"改叫"无输出"，且 45~300s 只是提示级（模型思考/工具间隙很正常）；
	// 超过 300s 才升级为 ⚠ 疑似卡死——只在 46s 就标 ⚠ 会天天误报。
	assert.match(stripAnsi(lines[1]), /codex · fix · \d+s · 3 次工具 · 无输出 46s · running tests/);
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

test("awaiting 是等回答不是失败：行用 warn 色 ◐ 且无 ✗，head 单独计数不进失败桶", () => {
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
	board.boardAdd("ask", "codex", "迁移方案");
	board.boardDone("ask", "awaiting", 3000);
	board.boardAdd("bad", "qoder", "重构");
	board.boardDone("bad", "capped", 5000);
	board.boardDraw();
	// head：awaiting 单独一桶（warn），failed 桶只剩真失败；完成桶不受影响
	assert.equal(stripAnsi(lines[0]), "agents 0 个在跑 · 1 等回答 · 1 失败");
	const awaitingRow = stripAnsi(lines.find((line) => line.includes("迁移方案"))!);
	assert.match(awaitingRow, /^◐ codex · 迁移方案 · 3s · 等回答$/);
	assert.ok(!awaitingRow.includes("✗"), "等回答不是失败，不许出现红叉");
	// 反向断言：真失败仍然走红 ✗ + 原因，不会被 awaiting 特判吞掉
	assert.match(stripAnsi(lines.find((line) => line.includes("重构"))!), /^✗ qoder · 重构 · 5s · capped$/);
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

/**
 * 面板承担"谁在跑 + 什么能力"，页脚不再重复。
 *
 * 现场（用户反馈）：同一件事在两处出现——顶部 `agents 1 个在跑`，
 * 底部 `▶ 1 个任务在跑 · qoder-agent · 常驻 · 可插话 · 热启动`。
 * 定下的分工是：**能力/传输归面板，页脚只回答"要不要你出手"**。
 * 符号化是为了不把任务名挤出可视区（一行里已经有账户、模型、任务、时长、工具数）。
 */
test("面板行用符号表示能力：⌁常驻 ⇄可插话 ⚡热启动", () => {
	const calls: any[][] = [];
	let ctx: ExtensionContext | undefined;
	const store: BoardState = { boardRows: new Map() };
	const board = createBoard(() => ctx, store);
	ctx = { ui: { setWidget: (...args: any[]) => calls.push(args) } } as unknown as ExtensionContext;
	board.boardAdd("a", "qoder", "实现", "qoder-agent · GLM-5.4 · effort max", "app-server");
	store.boardRows.get("a")!.warm = true;
	board.boardDraw();
	const lines = calls.pop()![1].map(stripAnsi);
	const row = lines.find((line: string) => line.includes("实现"))!;
	assert.match(row, /⌁/u, "常驻要有符号");
	assert.match(row, /⇄/u, "可插话要有符号");
	assert.match(row, /⚡/u, "热启动命中要有符号");
	// 图例行已按用户反馈删掉（"显示太拥挤"）：符号本身够了，图例不进面板
	assert.ok(!lines.some((line: string) => line.includes("⌁常驻")), "不要再渲染图例行");
	// 两条保留传输都必须显示常驻与可插话。
	board.boardAdd("b", "codex", "第二个协议任务", "codex · gpt-6.2-sol", "app-server");
	board.boardDraw();
	const protocolRow = calls
		.pop()![1]
		.map(stripAnsi)
		.find((line: string) => line.includes("第二个协议任务"))!;
	assert.match(protocolRow, /⌁/u);
	assert.match(protocolRow, /⇄/u);
});

test("讨论块进同一面板：待裁决用 ⚖ + 未决行，裁决后收成一行", () => {
	const calls: any[][] = [];
	let ctx: ExtensionContext | undefined;
	const store: BoardState = { boardRows: new Map(), discussions: new Map() };
	const board = createBoard(() => ctx, store);
	ctx = { ui: { setWidget: (...args: any[]) => calls.push(args) } } as unknown as ExtensionContext;
	store.discussions!.set("run-1", {
		runId: "run-1",
		round: 2,
		maxRounds: 2,
		state: "awaiting-decision",
		agree: 2,
		total: 3,
		lines: ["codex-be 实现 同意 ▸ #12", "qoder-fe 评审 反对 ▸ #3"],
		undecided: "迁移期是否允许双写（需人定）",
	});
	board.boardDraw();
	const lines = calls.pop()![1].map(stripAnsi);
	assert.match(lines.join("\n"), /⚖ 待裁决 R2\/2 · 一致 2\/3/);
	assert.match(lines.join("\n"), /! 迁移期是否允许双写/, "未决岔路必须出现在面板里");
	assert.match(lines.join("\n"), /codex-be 实现 同意/, "每方一行");

	store.discussions!.set("run-1", {
		runId: "run-1",
		round: 2,
		maxRounds: 2,
		state: "decided",
		agree: 2,
		total: 3,
		lines: [],
		headline: "已裁决 → 引入状态机（主 agent · 2:1）",
	});
	board.boardDraw();
	assert.match(calls.pop()![1].map(stripAnsi).join("\n"), /⚖ 已裁决 → 引入状态机/);
});

test("没有 profile 也读不到 CLI 配置时，看板行仍要写出是哪个 agent", () => {
	// 实测事故：CI 机器上没有 ~/.codex/config.toml，target 只剩「档位未配置」，
	// 看板变成「● 档位未配置 · scan」——本机因为有配置所以一直绿（CI 红了两天）。
	// 用空的 CODEX_HOME 把"没有配置的机器"在本机复现出来，否则这条用例自己也会变成环境依赖。
	const before = process.env.CODEX_HOME;
	const dir = mkdtempSync(join(tmpdir(), "no-cli-config-"));
	process.env.CODEX_HOME = dir;
	try {
		const target = formatAgentTarget("codex", {});
		assert.equal(target, "codex · 档位未配置", "第一段是 agent 名；读不到配置就别编模型名");
	} finally {
		if (before === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = before;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("底部面板带焦点 run 的动作尾部：实时流在底部就地更新，不用往上翻", () => {
	const calls: any[][] = [];
	let ctx: ExtensionContext | undefined;
	const runsRoot = mkdtempSync(join(tmpdir(), "board-tail-"));
	const store: BoardState = { boardRows: new Map(), runsDir: runsRoot };
	const board = createBoard(() => ctx, store);
	ctx = { ui: { setWidget: (...args: any[]) => calls.push(args) } } as unknown as ExtensionContext;
	const id = `focus-${Date.now()}`;
	const dir = join(runsRoot, id);
	mkdirSync(dir, { recursive: true });
	try {
		writeFileSync(
			join(dir, "events.jsonl"),
			[
				{ kind: "tool.call", id: "c1", name: "Bash", summary: "rg --files" },
				{ kind: "tool.result", id: "c1", ok: false, summary: "一整段文件内容" },
				{ kind: "message.delta", text: "助手正文" },
				{ kind: "thinking.delta" },
				{ kind: "tool.call", id: "c2", name: "Read", summary: "README.md " + "长".repeat(200) },
			]
				.map((event) => JSON.stringify(event))
				.join("\n"),
		);
		board.boardAdd(id, "codex", "扫目录");
		board.boardDraw();
		const [key, lines] = calls.pop()!;
		assert.equal(key, "agents");
		const body = lines.map(stripAnsi);
		assert.ok(
			body.some((line: string) => line.includes("→ Bash rg --files")),
			body.join("\n"),
		);
		assert.ok(
			body.some((line: string) => line.includes("→ Read README.md")),
			body.join("\n"),
		);
		assert.deepEqual(
			body.filter((line: string) => line.includes("→ ")),
			["   → Bash rg --files", "   → Read README.md " + "长".repeat(53) + "…"],
		);
		// 结果行不进底部（大段原文会把面板淹掉）——与卡片的折叠口径一致
		assert.ok(!body.some((line: string) => line.includes("一整段文件内容")));
	} finally {
		rmSync(runsRoot, { recursive: true, force: true });
	}
});

test("焦点切到文件还没建的 run 时不许沿用上一个 run 的动作（串台）", () => {
	const runsRoot = mkdtempSync(join(tmpdir(), "board-swap-"));
	const calls: any[][] = [];
	let ctx: ExtensionContext | undefined = { ui: { setWidget: (...args: any[]) => calls.push(args) } } as unknown as ExtensionContext;
	const store: BoardState = { boardRows: new Map(), runsDir: runsRoot };
	const board = createBoard(() => ctx, store);
	const oldId = `old-${Date.now()}`;
	const newId = `new-${Date.now()}`;
	mkdirSync(join(runsRoot, oldId), { recursive: true });
	writeFileSync(join(runsRoot, oldId, "events.jsonl"), JSON.stringify({ kind: "tool.call", name: "Bash", summary: "old cmd" }) + "\n");
	board.boardAdd(oldId, "codex", "旧任务");
	board.boardDraw();
	// 新任务启动（事件流还没建）：焦点切到它，旧动作必须消失
	board.boardAdd(newId, "codex", "新任务");
	board.boardDraw();
	const body = (calls.pop()![1] as string[]).map(stripAnsi);
	assert.ok(!body.some((line) => line.includes("old cmd")), `不许串台：\n${body.join("\n")}`);
	rmSync(runsRoot, { recursive: true, force: true });
	ctx = undefined;
});

test("切焦点遇到不完整读：不许把上一个 run 的动作贴到新焦点下面，恢复后要显示 B", () => {
	const runsRoot = mkdtempSync(join(tmpdir(), "board-short-"));
	const calls: any[][] = [];
	const ctx = { ui: { setWidget: (...args: any[]) => calls.push(args) } } as unknown as ExtensionContext;
	const store: BoardState = { boardRows: new Map(), runsDir: runsRoot };
	let shortFor: string | undefined;
	const board = createBoard(() => ctx, store, false, ((path: string) => {
		if (shortFor && path.includes(shortFor)) return { lines: [], readBytes: 0, version: "", complete: false };
		return readTailLines(path);
	}) as typeof readTailLines);
	const oldId = `old-${Date.now()}`;
	const newId = `new-${Date.now()}`;
	mkdirSync(join(runsRoot, oldId), { recursive: true });
	mkdirSync(join(runsRoot, newId), { recursive: true });
	writeFileSync(join(runsRoot, oldId, "events.jsonl"), JSON.stringify({ kind: "tool.call", name: "Bash", summary: "old cmd" }) + "\n");
	writeFileSync(join(runsRoot, newId, "events.jsonl"), JSON.stringify({ kind: "tool.call", name: "Bash", summary: "new cmd" }) + "\n");
	board.boardAdd(oldId, "codex", "旧任务");
	board.boardDraw(); // 焦点在 old（最新）
	assert.ok((calls.pop()![1] as string[]).some((line: string) => stripAnsi(line).includes("old cmd")));

	// 新任务成为最新焦点，但这一帧它的读不完整
	shortFor = newId;
	board.boardAdd(newId, "codex", "新任务");
	board.boardDraw();
	const body = (calls.pop()![1] as string[]).map(stripAnsi);
	assert.ok(!body.some((line: string) => line.includes("old cmd")), `串台：\n${body.join("\n")}`);

	// 恢复可读：必须显示 B 自己的动作
	shortFor = undefined;
	board.boardDraw();
	const recovered = (calls.pop()![1] as string[]).map(stripAnsi);
	assert.ok(
		recovered.some((line: string) => line.includes("new cmd")),
		`没恢复：\n${recovered.join("\n")}`,
	);
	rmSync(runsRoot, { recursive: true, force: true });
});
