/**
 * 会话里的「agent 运行卡」：**run 结束后**往对话里存一张诊断快照（`/codex card` 可手动补存）。
 *
 * 为什么需要它（用户 2026-12-13 指出）：底部 widget 与 `/codex board` 都只给"结论式摘要"，
 * 而人真正想要的是 **Pi subagent 那种"诊断"**：能看到它一条条执行了什么命令、读到哪个文件、
 * 卡在哪一步，并且**能 Ctrl+O 展开**看全量。这类信息只有 run 自己的事件流里有
 * （`<runDir>/events.jsonl`：`tool.call` / `tool.result` / `message.delta`）。
 *
 * 实现要点：
 * - 用 Pi 的 `appendEntry` + `registerEntryRenderer`（条目不进模型上下文，纯 TUI）；
 * - 每次 `render()` 都要反映最新事件（运行期间底部 widget 每 400ms 重绘，卡片因此"跟着跑"），
 *   但每帧重读 + 重解析尾部 96KB 在并行会话里是纯浪费：因此组件按事件文件的 `size+mtimeMs` 缓存解析结果，
 *   文件没变就连 read 都不做（见 `createRunCardComponent`）；
 * - 数据源只有一个：`events.jsonl`（+ `attempt.json` 的状态）。不再维护第二份进度。
 *
 * 边界：只读；读不到就显示"（还没有事件）"，不猜。展开与否由 Pi 的 Ctrl+O 决定。
 */
import { readFileSync } from "node:fs";
import { CARD_ACTION_WIDTH } from "../core/config.js";
import { fileVersionOf, readTailLines } from "../core/tail-read.js";
import { normalizeAction } from "../core/action-text.js";
import { join } from "node:path";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { formatAgentTarget } from "../core/agents-config.js";
import type { AgentName } from "../core/types.js";

/** 折叠时显示最近几条、展开时显示多少条。数值取"一屏能读完、又不至于看不出趋势"。 */
export const CARD_COLLAPSED_ITEMS = 8;
export const CARD_EXPANDED_ITEMS = 200;
/**
 * 尾部窗口：只解析最后这么多字符。注意实现是「读整个文件再切」——`readFileSync` 拿不到随机读，
 * 单文件通常在百 KB 量级（有轮转），这个成本可接受；注释不要写成「只读 96KB」去骗下一个人。
 */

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
	// 动作摘要必须压成**一行**：shell 命令里带换行，原样渲会把一张卡从 4 行撑成 10 行，
	// 而卡片的全部价值就是"一屏能扫完它在干什么"。截断在渲染层做（160 字符），这里只归一空白。
	const oneLine = (value: unknown) => text(value).replace(/\s+/gu, " ").trim();
	switch (kind) {
		case "tool.call": {
			// qoder SDK / app-server 都把"做了什么"放在 name + summary：`Read /path`、`Bash npm test`。
			// summary 若是 shell 包装（codex 的 `/bin/zsh -lc '…'` + `set -o pipefail`），先剥掉再压行——
			// 否则底部一行 68 字符里 20 多个是"通过哪个 shell 执行"这种噪声。
			const summary = oneLine(normalizeAction(text(parsed.summary)));
			return { kind: "tool", text: [oneLine(parsed.name), summary].filter(Boolean).join(" ") };
		}
		case "tool.result":
			return { kind: "tool-result", text: oneLine(normalizeAction(text(parsed.summary))) || oneLine(parsed.name) };
		case "command":
			return { kind: "command", text: oneLine(normalizeAction(text(parsed.command))) };
		case "message.delta":
			// 增量只有片段，攒不成句就没意义：压成一行做"它正在说什么"
			return { kind: "message", text: oneLine(parsed.text) };
		case "thinking.delta":
			return undefined; // 思考片段不进卡片（量最大、信息最少）
		case "usage":
			return { kind: "usage", text: "" };
		default:
			return undefined;
	}
}

/** 把已读出的行解析成可渲染条目（保持时间顺序）。 */
export function toCardEvents(lines: readonly string[]): CardEvent[] {
	const events: CardEvent[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		const event = describeEvent(line);
		if (event && event.text) events.push(event);
	}
	return events;
}

/** 读事件流尾部并解析（只供不需要缓存完整性的调用方，如一次性快照）。 */
export function readCardEvents(path: string): CardEvent[] {
	return toCardEvents(readTailLines(path).lines);
}

/** 视图各自给出宽度，因为折叠卡、面板和跟随视图的可用空间不同。 */
export function truncateAction(text: string, width: number): string {
	return text.length > width ? `${text.slice(0, width)}…` : text;
}

export interface CardHeader {
	runId: string;
	/** 任务名（回执 evidence.name 优先）：比 runId 更像人话，头部第一行用它。 */
	name?: string;
	/** 回执里的状态：`done` 才是成功（`failed/blocked/stalled/cancelled` 都要标出来）。 */
	receiptStatus?: string;
	durationMs?: number;
	agent?: string;
	profile?: string;
	threadId?: string;
	cwd?: string;
	status?: string;
	startedAt?: number;
	usage?: { input?: number; output?: number; cached?: number };
	/** attempt.json 记的实际模型与强度：不写就回落到 CLI 默认值，那是**另一个模型**（实测误导）。 */
	model?: string;
	effort?: string;
	/** 非空 = app-server 回退过服务端默认模型，真实模型未知（显示"未知"，不编造）。 */
	modelFallback?: string;
	credits?: number;
}

/** 从 CLI 配置根反推账户名：末段是账户，末段本身是 `*-profiles` 时取它的前缀。 */
function profileFromConfigDir(configDir: string): string | undefined {
	const segments = configDir.split("/").filter(Boolean);
	const last = segments.at(-1);
	if (!last) return undefined;
	if (!last.endsWith("-profiles")) return last;
	return last.replace(/-profiles$/, "").replace(/^\./, "");
}

function readJson(path: string, readText = (file: string) => readFileSync(file, "utf8")): Record<string, unknown> | undefined {
	try {
		return JSON.parse(readText(path)) as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

/** 从 run 目录取卡片头信息：attempt.json 是唯一真源（C2 之后没有 meta.json）。 */
export function readCardHeader(runDir: string, runId: string): CardHeader {
	return formatCardHeader(runId, readJson(join(runDir, "attempt.json")), readJson(join(runDir, "receipt.json")));
}

function formatCardHeader(runId: string, attempt: Record<string, unknown> = {}, receipt: Record<string, unknown> = {}): CardHeader {
	const evidence = (receipt.evidence ?? {}) as Record<string, unknown>;
	return {
		runId,
		name: (evidence.name as string) ?? undefined,
		receiptStatus: receipt.status as string | undefined,
		durationMs: typeof receipt.durationMs === "number" ? receipt.durationMs : undefined,
		agent: (attempt.agent as string) ?? (evidence.agent as string) ?? (receipt.agent as string) ?? undefined,
		// attempt.json 可能只记 configDir（`~/.qoder-cn-profiles/be`），账户名就是它的末段——
		// 不这么反推，卡片头只能显示 "agent <runId>"，等于没说它到底是谁在跑。
		profile:
			(attempt.profile as string) ??
			(evidence.profile as string) ??
			(receipt.profile as string) ??
			// `~/.qoder-cn-profiles/be` → `be`；只有 `~/.qoder-cn-profiles` 时退回去掉 `-profiles` 的名字。
			(typeof attempt.configDir === "string" ? profileFromConfigDir(attempt.configDir) : undefined),
		threadId: (attempt.threadId as string) ?? undefined,
		// 实际用的模型只能从 attempt.json 读（CLI 配置的默认值与本次 profile 选的常不同）。
		model: (attempt.model as string) ?? (evidence.model as string) ?? undefined,
		effort: (attempt.effort as string) ?? (evidence.effort as string) ?? undefined,
		modelFallback: (attempt.modelFallback as string) ?? (typeof receipt.modelFallback === "string" ? receipt.modelFallback : undefined),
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

/**
 * 把一条"消息"变成人话：整段是 JSON 信封时取 summary / report 的第一句，纯标点碎片直接丢掉。
 *
 * 为什么需要：codex 的最后一条消息往往是结构化报告本体（`{"status":"completed","summary":…}`），
 * 折叠视图回落显示"最近两条消息"时，看到的就是 `]` / `}` 这种尾部碎片。
 */
function readableMessage(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return "";
	if (/^[[\]{},:"\s]+$/u.test(trimmed)) return "";
	// 只在"看起来是 JSON 容器"时才解析，避免把普通文本里的引号当结构
	if (/^[[{]/u.test(trimmed)) {
		try {
			const parsed = JSON.parse(trimmed) as { summary?: unknown; report?: unknown };
			if (typeof parsed.summary === "string" && parsed.summary.trim()) return parsed.summary.trim();
			if (typeof parsed.report === "string" && parsed.report.trim()) {
				const firstLine = parsed.report
					.trim()
					.split("\n")
					.find((line) => line.trim());
				if (firstLine) return firstLine.trim();
			}
		} catch {
			/* 不是合法 JSON：按原文处理 */
		}
	}
	return trimmed;
}

/**
 * 一次派发最多自动插几张卡。
 *
 * 从 8 收到 3：上限 8 是按"6 路并行也全都插"定的，实测一张卡折叠后仍有 4~6 行，
 * 6 路并排插进来等于把对话刷满屏，人反而找不到自己的提问。留 3 张够看清主线的并行度，
 * 其余用 alt+w / `/codex card` 手动补——需要看的卡会自己去看，不需要的别塞给别人。
 */
export const AUTO_CARDS_PER_BATCH = 3;

/** 派发预算：调用方每次派发传一个，跨 run 计数（同一批共享）。 */
export interface CardBudget {
	count: number;
}

/**
 * 往会话里插一张运行卡（archive 语义：**run 结束后**插，运行中不插——实时看底部面板）。
 *
 * 为什么不在运行中插（2026-12-13 用户裁决 A）：卡片是 custom entry，属于消息流，新消息会把它顶上去；
 * 人正在看的"它现在在干嘛"必须待在底部 widget。运行中插 = 制造一个会跑掉的东西。
 *
 * 开关与上限都只在这里判一次：调用点（工具 / 斜杠）只管把 run 传进来。
 * 两处各写一份判据必然漂——实测已经出现过"tools.ts 判开关、run-card 又判一次"的双真源。
 * 失败一律吞掉：非 TUI 模式没有自定义条目，插不进去不该影响派发。
 */
export function appendRunCard(
	pi: { appendEntry?: (customType: string, data?: unknown) => void } | undefined,
	budget: CardBudget,
	run: { runId: string; runDir: string },
	/**
	 * 手动存档（`/codex card`）：人明确要的那一张不受"每批 3 张"限制，
	 * 但仍受 `PI_CODEX_CARDS=0` 管——否则"关掉卡片"的机器上还能手动插进一条，说法就不成立了。
	 */
	options: { force?: boolean } = {},
): boolean {
	// 占位结果（`skipResult`：id="n/a"、runDir 为空）不是一次真实派发，插进去只会渲染成空条目，
	// 还会吃掉一张预算把真正跑起来的 run 挤掉。判据放在这里，调用点保持无知。
	if (!run.runDir || !run.runId || run.runId === "n/a") return false;
	// `PI_CODEX_CARDS=0` 关掉自动插卡（默认开）：非 TUI / 纯脚本场景不想要这些条目。
	// 每次调用现读 env，不缓存成模块常量——用户可能在同一进程里先试再关，快照会让人以为开关失灵。
	if (process.env.PI_CODEX_CARDS === "0" || !pi?.appendEntry) return false;
	if (!options.force && budget.count >= AUTO_CARDS_PER_BATCH) return false;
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
	/**
	 * 颜色参数必须是 Pi 主题里的**真 token**（`ThemeColor` 联合），不是任意字符串。
	 *
	 * 现场（2026-12-14）：这里曾是裸 `string`，调用处再 `as never` 抹掉 Pi 的类型，
	 * 于是 `theme.fg("fail", …)` 一路编过 tsc；真机渲到第一张 failed 卡片时 Pi 的
	 * `tokenAnsi` 抛 `Unknown theme color: fail`，异常从 render 抛穿 TUI。
	 * 更糟的是它被写进了会话 jsonl 的 `agent-run` 条目：每次 resume 重放这段历史都再崩一次。
	 * 所以类型必须收窄到联合——这是唯一能在编译期拦住"写了个不存在的色名"的地方。
	 */
	fg(color: ThemeColor, text: string): string;
}

/**
 * 每条派发入口建一个 inserter：它持有**本次派发**的预算，同一批 tasks/chain 共享同一份计数。
 *
 * 为什么要有这一层：预算必须“按批”算而不是“按 run”算，但调用方（工具/斜杠）不应该知道上限具体是多少。
 * 两条入口各写一份预算与上限，结果就是“有时有卡有时没有”，而这只能等用户抱怨才发现。
 */
export function createCardInserter(pi: { appendEntry?: (customType: string, data?: unknown) => void } | undefined) {
	const budget: CardBudget = { count: 0 };
	return (run: { runId: string; runDir: string }) => appendRunCard(pi, budget, run);
}

/**
 * 纯渲染（可单测）：头部 + 条目 + 尾部统计。
 *
 * 折叠视图刻意与 Pi subagent 一致：`… N earlier items` 在前、最近几条在后、末行提示 Ctrl+O——
 * 因为人看卡片的第一诉求是"它现在在干嘛"，不是"从头读一遍"。
 */
export function formatRunCard(header: CardHeader, events: CardEvent[], expanded: boolean, theme: CardTheme): string[] {
	// 终态用回执的 status（`done` 才算成功）；运行中才用 attempt.status。
	const final = header.receiptStatus;
	const glyph = final ? (final === "done" ? "✓" : final === "blocked" || final === "awaiting" ? "◐" : "✗") : "⏳";
	const state = final ? (final === "done" ? "" : ` ${theme.fg("error", final)}`) : "";
	// 账户 + 模型 + 强度：模型是"这次花了什么代价"的直接依据，与底部 widget 同源（都走 formatAgentTarget），
	// 读不到 CLI 配置时就只写账户，不编造模型名。
	// 回退过服务端默认模型时真实模型未知：显示"未知（已回退）"，而不是去读 CLI 默认值当成本次模型。
	// 三种情况分开说（2026-12-14 用户实测："卡片写 gpt-6.3-astra，可这次用的是 gpt-6.2-sol"）：
	// ① 有 modelFallback → 服务端默认，未知；② 有落盘 model → 用它；③ 都没落盘 → 写"模型未记录"。
	// 绝不回落到 CLI 默认配置：那是"如果现在派发会用哪个"，不是"这次用了哪个"。
	const target = !header.agent
		? undefined
		: header.modelFallback
			? [header.profile || header.agent, "模型未知（已回退服务端默认）"].join(" · ")
			: !header.model
				? [header.profile || header.agent, "模型未记录"].join(" · ")
				: formatAgentTarget(header.agent as AgentName, {
						profile: header.profile as never,
						// 把落盘的实际值传进去，否则 formatAgentTarget 会去读 CLI 默认配置——
						// 那和本次 profile 选的模型可以不是同一个（实测显示 gpt-6.3-astra，实际 gpt-6.2-sol）。
						...(header.model ? { model: header.model } : {}),
						...(header.effort ? { effort: header.effort } : {}),
					});
	// 去重：`agent` 与 `profile` 常常同名（qoder 的账户就叫 agent），写两遍等于噪声。
	const who = target ?? ([...new Set([header.profile, header.agent].filter(Boolean))].join(" · ") || "agent");
	const lines: string[] = [];
	lines.push(
		`${theme.fg("muted", glyph)} ${theme.bold(header.name ?? header.runId)} · ${who}${state}\n  ${theme.fg("dim", header.runId)}` +
			(header.cwd
				? `
  ${theme.fg("dim", header.cwd)}`
				: ""),
	);
	// 折叠视图只留**动作**（`→ Read x`、`→ Bash y`）：结果行常常是整段文件内容，
	// 混进来会把"它在干嘛"淹掉（实测折叠 8 行里 6 行是代码片段）。展开时才显示结果与文本。
	let visible = expanded ? events : events.filter((event) => event.kind === "tool" || event.kind === "command");
	// 折叠兜底：事件流里只有 `message.delta` 时（codex 早期版本、或纯回答类任务压根没有工具调用），
	// 上面的动作过滤会得到空表，于是卡上只剩「（还没有事件）」——那是**骗人**的，它明明在说话。
	// 取最后 2 条 message 当"它正在说什么"；强行限制 2 条是因为兜底是补充信息，不是第二份全量视图。
	if (!expanded && !visible.length) {
		// 纯标点碎片（`]`、`}`、`,`）不给人看：codex 的最终正文是一整段 JSON 信封，
		// 尾部两行就是这些符号——2026-12-14 用户实测"卡片上只有 ] 和 }"。
		const meaningful = events
			.filter((event) => event.kind === "message")
			.map((event) => ({ ...event, text: readableMessage(event.text) }))
			.filter((event) => event.text.length > 0);
		visible = meaningful.slice(-2);
	}
	const limit = expanded ? CARD_EXPANDED_ITEMS : CARD_COLLAPSED_ITEMS;
	const shown = visible.slice(-limit);
	// 省略行只能数"本该显示但被切开"的条数（按 visible 算）——用 events.length 会把 300 条
	// message.delta 也数进去，于是卡上写着"… 233 earlier items"而这种条目根本不会显示。
	const skipped = visible.length - shown.length;
	if (skipped > 0) lines.push(theme.fg("muted", `… ${skipped} earlier items`));
	for (const event of shown) {
		const text = truncateAction(event.text, CARD_ACTION_WIDTH);
		if (event.kind === "tool" || event.kind === "command") lines.push(`${theme.fg("muted", "→ ")}${text}`);
		else if (event.kind === "tool-result") lines.push(theme.fg("dim", `  ${text}`));
		else lines.push(theme.fg("dim", `  ${text}`));
	}
	// 走到这里仍为空，只有两种可能：确实一条事件都没抽出来，或事件流里只有 tool-result
	// （尾部 96KB 的窗口把对应的 call 行切掉了）。两种情况都"没有可看的"，一律走空态，
	// 而不是让卡片 body 空着——空 body 会让人以为渲染坏了。
	if (!shown.length) lines.push(theme.fg("muted", "（还没有事件）"));
	const stats: string[] = [];
	// 终态用回执记录的时长；运行中才算"已经跑了多久"。用 attempt.startedAt 算终态会出现
	// 12 万秒这种数（那是上一次 attempt 的残留），一眼假。
	const elapsedMs = header.durationMs ?? (header.startedAt ? Date.now() - header.startedAt : undefined);
	if (elapsedMs !== undefined) stats.push(`${Math.round(elapsedMs / 1000)}s`);
	const tokens = (header.usage?.input ?? 0) + (header.usage?.output ?? 0);
	if (tokens > 0) stats.push(`↑${header.usage?.input ?? 0} ↓${header.usage?.output ?? 0}`);
	if (header.credits) stats.push(`${header.credits} cr`);
	if (header.threadId) stats.push(`thread ${header.threadId.slice(0, 8)}`);
	if (stats.length) lines.push(theme.fg("dim", stats.join(" · ")));
	// 提示与省略行同口径（visible）：只有"还藏着能展开的东西"时才提示。
	if (!expanded && visible.length > shown.length) lines.push(theme.fg("muted", "(Ctrl+O to expand)"));
	return lines;
}

/**
 * 卡片组件：三个版本槽（events / attempt / receipt）各自缓存。
 *
 * 为什么要缓存：`render()` 原本每帧重读尾部 96KB 并逐行 `JSON.parse`。运行期间底部 widget 每 400ms
 * 重绘一次，6 路并行 = 每 400ms 6×96KB 读 + 解析，而绝大多数帧这些文件根本没动过。
 * 命中缓存时**连 read 都不做**，代价是每帧三次 `statSync`（版本键含 ino+size+mtimeNs，见 tail-read.ts）。
 *
 * 只缓存**完整**的读取（评审 R1）：短读/读失败时把版本一起写进缓存，会让文件恢复可读后永远显示旧数据。
 * 反直觉处：`invalidate()` 故意空着——新鲜度由文件版本判定，清缓存只会让下一帧白读。
 */
export function createRunCardComponent(
	runDir: string,
	runId: string,
	expanded: boolean,
	theme: CardTheme,
	readText?: (path: string) => string,
	/** 测试注入点：验证"不完整快照不许推进版本"（评审 R1）。生产调用不传。 */
	readTail: typeof readTailLines = readTailLines,
	/** 测试注入点：版本预检。与 readTail 分开注入，才能断言"命中时一次都没读"。 */
	versionOf: (path: string) => string = fileVersionOf,
) {
	const eventsPath = join(runDir, "events.jsonl");
	let cachedVersion = "";
	let cachedEvents: CardEvent[] = [];
	// 回执独立于 attempt 出现和替换，分别失效才能保住另一份文件的缓存命中。
	const cacheHeaderFile = (name: string) => {
		const path = join(runDir, name);
		let cachedVersion = "";
		let parsed: ReturnType<typeof readJson>;
		return () => {
			const version = fileVersionOf(path);
			if (version !== cachedVersion) {
				parsed = version ? readJson(path, readText) : undefined;
				// 读取失败可能是替换竞争，只有成功解析的同版本文件才能命中。
				cachedVersion = parsed ? version : "";
			}
			return parsed;
		};
	};
	const attempt = cacheHeaderFile("attempt.json");
	const receipt = cacheHeaderFile("receipt.json");
	return {
		render(_width: number): string[] {
			// 乐观锁：先花一次 statSync 判断"要不要读"，命中就不读（评审：预检用路径版本，写键用快照版本）。
			// 预检命中后恰好轮转 → 本帧可能旧一帧，下一帧版本不同自然重读；这样不会把内容记在错误的版本下。
			const statVersion = versionOf(eventsPath);
			if (statVersion !== cachedVersion) {
				const snapshot = readTail(eventsPath);
				// 写键必须用**快照自带**版本（打开的描述符上的版本），而不是预检版本：
				// 两者之间发生替换时，预检版本描述的是另一份文件。
				if (snapshot.complete) {
					cachedEvents = toCardEvents(snapshot.lines);
					cachedVersion = snapshot.version;
				}
				// 不完整时保留上一帧内容且不推进版本（评审 R1）。
			}
			// 命中分支同样要重算头部：回执迟到/耗时秒数都靠这里刷新，短路掉会让卡片冻住。
			return formatRunCard(formatCardHeader(runId, attempt(), receipt()), cachedEvents, expanded, theme);
		},
		invalidate(): void {
			/* 见上：缓存由文件版本自行失效，这里刻意什么都不做 */
		},
	};
}
