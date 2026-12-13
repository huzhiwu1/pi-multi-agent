/**
 * 会话里的「agent 运行卡」：`/codex watch <run|latest>` 往对话里插一张卡，实时显示某个 run 在干什么。
 *
 * 为什么需要它（用户 2026-12-13 指出）：底部 widget 与 `/codex board` 都只给"结论式摘要"，
 * 而人真正想要的是 **Pi subagent 那种"诊断"**：能看到它一条条执行了什么命令、读到哪个文件、
 * 卡在哪一步，并且**能 Ctrl+O 展开**看全量。这类信息只有 run 自己的事件流里有
 * （`<runDir>/events.jsonl`：`tool.call` / `tool.result` / `message.delta`）。
 *
 * 实现要点：
 * - 用 Pi 的 `appendEntry` + `registerEntryRenderer`（条目不进模型上下文，纯 TUI）；
 * - 条目是**静态**的，所以组件不缓存：每次 `render()` 重新读事件流尾部。运行期间底部 widget
 *   每 400ms 触发一次重绘，卡片因此是"跟着跑"的（实测这就是 subagent 那种观感）；
 * - 数据源只有一个：`events.jsonl`（+ `attempt.json` 的状态）。不再维护第二份进度。
 *
 * 边界：只读；读不到就显示"（还没有事件）"，不猜。展开与否由 Pi 的 Ctrl+O 决定。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { formatAgentTarget } from "../core/agents-config.js";
import type { AgentName } from "../core/types.js";

/** 折叠时显示最近几条、展开时显示多少条。数值取"一屏能读完、又不至于看不出趋势"。 */
export const CARD_COLLAPSED_ITEMS = 8;
export const CARD_EXPANDED_ITEMS = 200;
/** 事件文件可能到 MB 级（有轮转），只读尾部这么多字节；卡片不需要全量。 */
const TAIL_BYTES = 96 * 1024;

export interface CardEvent {
	kind: string;
	text: string;
}

/** 从一行事件里抽出"人要看的那句话"（命令 / 工具名+参数 / 助手文本片段）。 */
export function describeEvent(line: string): CardEvent | undefined {
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(line) as Record<string, unknown>;
	} catch {
		return undefined;
	}
	const kind = String(parsed.kind ?? "");
	const text = (value: unknown) => (typeof value === "string" ? value : "");
	switch (kind) {
		case "tool.call":
			// qoder SDK / app-server 都把"做了什么"放在 name + summary：`Read /path`、`Bash npm test`
			return { kind: "tool", text: [text(parsed.name), text(parsed.summary)].filter(Boolean).join(" ") };
		case "tool.result":
			return { kind: "tool-result", text: text(parsed.summary) || text(parsed.name) };
		case "command":
			return { kind: "command", text: text(parsed.command) };
		case "message.delta":
			// 增量只有片段，攒不成句就没意义：取最后一行非空内容做"它正在说什么"
			return { kind: "message", text: text(parsed.text).replace(/\s+/gu, " ").trim() };
		case "thinking.delta":
			return undefined; // 思考片段不进卡片（量最大、信息最少）
		case "usage":
			return { kind: "usage", text: "" };
		default:
			return undefined;
	}
}

/** 读事件流尾部并解析成可渲染条目（新的在前面的数据里，返回保持时间顺序）。 */
export function readCardEvents(path: string): CardEvent[] {
	try {
		if (!existsSync(path)) return [];
		const size = statSync(path).size;
		const start = Math.max(0, size - TAIL_BYTES);
		// 只读尾部：从中间切进来的第一行必然是半行，丢掉它
		const raw = readFileSync(path, "utf8").slice(start);
		const lines = start > 0 ? raw.slice(raw.indexOf("\n") + 1).split("\n") : raw.split("\n");
		const events: CardEvent[] = [];
		for (const line of lines) {
			if (!line.trim()) continue;
			const event = describeEvent(line);
			if (event && event.text) events.push(event);
		}
		return events;
	} catch {
		return [];
	}
}

export interface CardHeader {
	runId: string;
	agent?: string;
	profile?: string;
	threadId?: string;
	cwd?: string;
	status?: string;
	startedAt?: number;
	usage?: { input?: number; output?: number; cached?: number };
	credits?: number;
}

function readJson(path: string): Record<string, unknown> | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

/** 从 run 目录取卡片头信息：attempt.json 是唯一真源（C2 之后没有 meta.json）。 */
export function readCardHeader(runDir: string, runId: string): CardHeader {
	const attempt = readJson(join(runDir, "attempt.json")) ?? {};
	const receipt = readJson(join(runDir, "receipt.json")) ?? {};
	const evidence = (receipt.evidence ?? {}) as Record<string, unknown>;
	return {
		runId,
		agent: (attempt.agent as string) ?? (evidence.agent as string) ?? undefined,
		profile: (attempt.profile as string) ?? (evidence.profile as string) ?? undefined,
		threadId: (attempt.threadId as string) ?? undefined,
		cwd: (attempt.cwd as string) ?? undefined,
		status: (receipt.status as string) ?? (attempt.status as string) ?? "running",
		startedAt: typeof attempt.startedAt === "number" ? attempt.startedAt : undefined,
		usage: (evidence.usage as CardHeader["usage"]) ?? undefined,
		credits:
			typeof (evidence.cost as { credits?: number })?.credits === "number"
				? (evidence.cost as { credits: number }).credits
				: undefined,
	};
}

/** 一次派发最多自动插几张卡：6 路并行全插会把对话刷满，其余的用 `/codex watch <runId>` 手动补。 */
export const AUTO_CARDS_PER_BATCH = 8;

/** 派发预算：调用方每次派发传一个，跨 run 计数（同一批共享）。 */
export interface CardBudget {
	count: number;
}

/**
 * 派发时自动在会话里插一张运行卡（用户 2026-12-13：不许让人自己敲 `/codex watch`）。
 *
 * 为什么放在这里而不是各调用点：工具派发与斜杠派发是两条入口，各写一份必然漂
 * （一条改了上限另一条没改，用户就会遇到"有时有卡有时没有"）。
 * 失败一律吞掉：非 TUI 模式没有自定义条目，插不进去不该影响派发。
 */
export function appendRunCard(
	pi: { appendEntry?: (customType: string, data?: unknown) => void } | undefined,
	budget: CardBudget,
	run: { runId: string; runDir: string },
): boolean {
	if (!pi?.appendEntry || budget.count >= AUTO_CARDS_PER_BATCH) return false;
	budget.count += 1;
	try {
		pi.appendEntry("agent-run", { runId: run.runId, runDir: run.runDir });
		return true;
	} catch {
		return false;
	}
}

export interface CardTheme {
	bold(text: string): string;
	fg(color: string, text: string): string;
}

/**
 * 纯渲染（可单测）：头部 + 条目 + 尾部统计。
 *
 * 折叠视图刻意与 Pi subagent 一致：`… N earlier items` 在前、最近几条在后、末行提示 Ctrl+O——
 * 因为人看卡片的第一诉求是"它现在在干嘛"，不是"从头读一遍"。
 */
export function formatRunCard(header: CardHeader, events: CardEvent[], expanded: boolean, theme: CardTheme): string[] {
	const glyph = header.status === "running" ? "⏳" : header.status === "done" ? "✓" : "⚠";
	// 账户 + 模型 + 强度：模型是"这次花了什么代价"的直接依据，与底部 widget 同源（都走 formatAgentTarget），
	// 读不到 CLI 配置时就只写账户，不编造模型名。
	const target = !header.agent ? undefined : formatAgentTarget(header.agent as AgentName, { profile: header.profile as never });
	const who = target ?? [header.agent ?? "agent", header.profile].filter(Boolean).join(" · ");
	const lines: string[] = [];
	lines.push(
		`${theme.fg("muted", glyph)} ${theme.bold(who)} ${theme.fg("dim", header.runId)}` +
			(header.cwd ? `\n  ${theme.fg("dim", header.cwd)}` : ""),
	);
	const limit = expanded ? CARD_EXPANDED_ITEMS : CARD_COLLAPSED_ITEMS;
	const shown = events.slice(-limit);
	const skipped = events.length - shown.length;
	if (skipped > 0) lines.push(theme.fg("muted", `… ${skipped} earlier items`));
	for (const event of shown) {
		const text = event.text.length > 160 ? `${event.text.slice(0, 160)}…` : event.text;
		if (event.kind === "tool" || event.kind === "command") lines.push(`${theme.fg("muted", "→ ")}${text}`);
		else if (event.kind === "tool-result") lines.push(theme.fg("dim", `  ${text}`));
		else lines.push(theme.fg("dim", `  ${text}`));
	}
	if (!shown.length) lines.push(theme.fg("muted", "（还没有事件）"));
	const stats: string[] = [];
	if (header.startedAt) stats.push(`${Math.round((Date.now() - header.startedAt) / 1000)}s`);
	if (header.usage) stats.push(`↑${header.usage.input ?? 0} ↓${header.usage.output ?? 0}`);
	if (header.credits) stats.push(`${header.credits} cr`);
	if (header.threadId) stats.push(`thread ${header.threadId.slice(0, 8)}`);
	if (stats.length) lines.push(theme.fg("dim", stats.join(" · ")));
	if (!expanded && events.length > shown.length) lines.push(theme.fg("muted", "(Ctrl+O to expand)"));
	return lines;
}

/** 卡片组件：不缓存，每次 render 重读事件流（运行期间随 widget 重绘自动"跟着跑"）。 */
export function createRunCardComponent(runDir: string, runId: string, expanded: boolean, theme: CardTheme) {
	return {
		render(_width: number): string[] {
			const header = readCardHeader(runDir, runId);
			return formatRunCard(header, readCardEvents(join(runDir, "events.jsonl")), expanded, theme);
		},
		invalidate(): void {
			/* 本组件不缓存：每次 render 都重读，因此无需失效缓存 */
		},
	};
}
