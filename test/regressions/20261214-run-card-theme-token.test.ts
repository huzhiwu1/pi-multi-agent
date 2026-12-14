/**
 * 回归：「运行卡」只许用 Pi 主题里真实存在的颜色 token（2026-12-14 连崩三次 resume）。
 *
 * 现场：`ui/run-card.ts` 的终态行写成 `theme.fg("fail", status)`，而 Pi 的主题里没有
 * `fail`（语义色是 success / error / warning）。之所以编得过 tsc，是因为 `CardTheme.fg`
 * 的入参是裸 `string`，调用处再 `as never` 抹一次。真机渲染到第一张 failed 卡片时，
 * Pi 的 `tokenAnsi` 抛 `Unknown theme color: fail`，异常从 `render` 抛穿 TUI；
 * 而那张卡已经落进会话 jsonl 的 `agent-run` 条目，于是**每次 resume 重放历史都再崩一次**
 * （crashes.json: 01:34 / 02:01 / 02:02 三条，sessionFile 同一份）。
 *
 * 锁住的契约：卡片渲染用到的每个颜色都是 Pi 的合法 token（允许集合见 Pi 文档
 * `docs/themes.md` 的 "General interface" 行）。断言的是"用坏 token 会炸"这件事本身，
 * 而不是某个具体色名——所以桩**故意严格**：不在名单里的 token 直接抛。
 *
 * 反向断言：这份桩对 `fail` 必须抛错，否则它就是个"什么都收"的假桩，测了等于没测。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRunCard, type CardEvent, type CardHeader } from "../../extensions/multi-agent/ui/run-card.js";

/**
 * Pi 主题的前景 token 白名单（来源：pi-coding-agent `docs/themes.md:108` "General interface"）。
 * 只收语义色，不收 `border*`/`md*` 等分区色：卡片刻意只给"状态"上色，正文保持默认色。
 */
const PI_FG_TOKENS = new Set(["accent", "text", "muted", "dim", "success", "error", "warning"]);

/** 严格桩：模拟 Pi 的 `tokenAnsi`——颜色名不在主题里就抛，和真机行为一致。 */
const strictTheme = {
	bold: (text: string) => text,
	fg: (color: string, text: string) => {
		if (!PI_FG_TOKENS.has(color)) throw new Error(`Unknown theme color: ${color}`);
		return text;
	},
};

const events: CardEvent[] = [
	{ kind: "tool", text: "Read a.ts" },
	{ kind: "message", text: "改完了" },
];

function header(receiptStatus: string): CardHeader {
	return { runId: "mxmreg01-card", agent: "codex", profile: "codex", status: "done", receiptStatus };
}

// 回执里真实出现过的状态（store/receipt.ts 的写法 + run-card 自己认的终态名），
// 不用凭空造的字符串：造出来的值测不到"真机那张卡"。
const RECEIPT_STATUSES = ["done", "completed", "failed", "partial", "blocked", "awaiting", "cancelled", "skipped"];

test("每个终态都能渲出来：卡片不许用 Pi 主题里不存在的颜色", () => {
	for (const status of RECEIPT_STATUSES) {
		for (const expanded of [false, true]) {
			assert.doesNotThrow(() => formatRunCard(header(status), events, expanded, strictTheme), `${status} expanded=${expanded}`);
		}
	}
});

test("非 done 的终态把状态名写进头部（否则人看不出这张卡为什么是 ✗）", () => {
	const head = formatRunCard(header("failed"), events, false, strictTheme)[0];
	assert.match(head, /failed/);
	// done 不额外标状态：✓ 已经说明完了，再写一遍是噪声。
	assert.doesNotMatch(formatRunCard(header("done"), events, false, strictTheme)[0], /done/);
});

test("反向断言：严格桩对不存在的色名必须抛（证明上一条不是假绿灯）", () => {
	assert.throws(() => strictTheme.fg("fail", "failed"), /Unknown theme color: fail/);
});
