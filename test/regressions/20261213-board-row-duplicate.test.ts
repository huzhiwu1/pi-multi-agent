/**
 * 回归：一个 run 只能占看板一行。
 *
 * 现场（2026-12-13，用户报）：只派了一个任务，面板却两行——一行带「N 次工具」，
 * 另一行永远停在「启动」；页脚因此报 `agents 2 个在跑`。
 *
 * 根因是**行键分裂**：桥的 `started` 事件按 `event.runId` 登记，而
 * `run/orchestrator/sdk-attempt.ts` 直接登记时用了 `protocol:<runId>`。
 * `boardAction` 只认带前缀的那行，另一行自然永远「启动」。
 *
 * 锁住的契约：看板行键 == runId（不带前缀）。任何新登记路径都必须走这个键，
 * 否则同一个 run 会分裂成多行——修一次 UI 文案解决不了。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createBoard, subscribeBoard } from "../../extensions/multi-agent/ui/board.js";
import type { BoardState } from "../../extensions/multi-agent/core/types.js";

const ansi = /\u001B\[[0-9;]*m/gu;

function harness() {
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
	const listeners: ((event: unknown) => unknown)[] = [];
	subscribeBoard(board, {
		subscribe: (listener: (event: unknown) => unknown) => {
			listeners.push(listener);
			return () => {};
		},
	} as never);
	const emit = async (event: Record<string, unknown>) => {
		for (const listener of listeners) await listener(event);
	};
	const draw = () => {
		board.boardDraw();
		return lines.map((line: string) => line.replace(ansi, ""));
	};
	return { board, store, emit, draw };
}

test("桥事件登记的行键就是 runId，不带协议前缀", async () => {
	const { store, emit } = harness();
	await emit({ type: "started", runId: "run-a", payload: { agent: "qoder", label: "并行任务" } });
	assert.ok(store.boardRows.has("run-a"), "必须正好用 runId 当键");
	assert.deepEqual(
		[...store.boardRows.keys()].filter((key) => key !== "run-a"),
		[],
		"不许出现第二个键（历史上是 protocol:<runId>）",
	);
});

test("直连登记与桥事件落在同一行：不重复、进度不丢、页脚只算一个", async () => {
	const { board, store, emit, draw } = harness();
	// 两条路径都登记同一个 run（真实链路：sdk-attempt 直连 + 桥 started 事件）
	await emit({ type: "started", runId: "run-b", payload: { agent: "qoder", label: "plan-meta-retire-3" } });
	board.boardAdd("run-b", "qoder", "plan-meta-retire-3");
	board.boardAction("run-b", "[tool] 读 runs.ts", 13);

	assert.equal(store.boardRows.size, 1, "同一个 run 只能有一行");
	const lines = draw();
	assert.equal(lines[0], "agents 1 个在跑");
	assert.equal(lines.filter((line) => line.includes("plan-meta-retire-3")).length, 1);
	assert.match(lines[1] ?? "", /13 次工具/);
	assert.match(lines[1] ?? "", /\[tool] 读 runs\.ts/);
	// 反向断言：不允许靠"多加一行"来显示进度（旧 bug 的症状就是第二行停在启动）
	assert.ok(!lines.some((line) => line.includes("plan-meta-retire-3") && line.includes("启动")), "不许再有停在「启动」的幽灵行");
});
