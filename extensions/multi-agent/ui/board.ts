import { join } from "node:path";
import type { BridgeEvents } from "../bridge/bridge-events.js";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentName, Board, BoardRow, BoardState, RunResult } from "../core/types.js";
import type { CostVector } from "../store/cost.js";
import { PANEL_ACTION_WIDTH, PANEL_TAIL_LINES, RUNS_DIR, WIDGET_ON, WIDGET_ROWS } from "../core/config.js";
import { toCardEvents, truncateAction } from "./run-card.js";
import { readTailLines } from "../core/tail-read.js";
import { formatAgentTarget } from "../core/agents-config.js";

/**
 * 面板颜色：只给"状态"上色，正文保持默认色——用户扫一眼要知道"谁在跑、卡没卡、成没成"，
 * 而不是看一屏彩色字。NO_COLOR / 非 TTY 时全退化（日志、CI、重定向里不该出现转义序列）。
 * 导出给 follow-view 复用：颜色语义（绿=好、红=坏、暗=次要）只能有一份，否则两个 widget 会各自漂。
 */
const COLOR = !process.env.NO_COLOR && process.stdout?.isTTY !== false;
export function paint(kind: "ok" | "warn" | "fail" | "run" | "dim", text: string): string {
	if (!COLOR) return text;
	const code = { ok: "32", warn: "33", fail: "31", run: "36", dim: "2" }[kind];
	return `\x1b[${code}m${text}\x1b[0m`;
}

/**
 * 账户色：同一账户永远同一色，不同账户尽量不同色——多 agent 并行时"这一行是谁"靠颜色一眼分辨。
 *
 * 为什么不用状态色做区分：状态已经占用了 绿/黄/红/青（完成/卡住/失败/在跑），
 * 再把账户映射到这些颜色会互相冲突。所以账户只从"非状态色"里取（蓝/紫/亮蓝/亮紫/亮青），
 * 且用名字哈希保证稳定（不是随机，重启后同账户还是同色）。
 */
const ACCOUNT_HUES = ["34", "35", "94", "95", "96", "38;5;44"] as const;

/**
 * 按"当前在跑的账户名排序"分配色号，而不是对名字取哈希：
 * 哈希会让 qoder-agent 和 codex 撞成同一个品红（实测撞过），相邻两行同色就失去区分意义。
 * 排序分配保证同屏内的账户两两不同（最多 6 个，超出的回落到哈希）。
 */
export function accountPalette(names: readonly string[]): Map<string, string> {
	const unique = [...new Set(names)].sort();
	const palette = new Map<string, string>();
	unique.forEach((name, index) => {
		if (index < ACCOUNT_HUES.length) palette.set(name, ACCOUNT_HUES[index]);
		else {
			let hash = 0;
			for (let i = 0; i < name.length; i += 1) hash = (hash * 31 + name.charCodeAt(i)) % 100000;
			palette.set(name, ACCOUNT_HUES[hash % ACCOUNT_HUES.length]);
		}
	});
	return palette;
}
function paintAccount(palette: Map<string, string>, name: string, text: string): string {
	if (!COLOR) return text;
	const code = palette.get(name) ?? "34";
	return `\x1b[${code}m${text}\x1b[0m`;
}

/**
 * 终态行的用量串：**只在真的有数时出现**，缺失或全 0 一律不写。
 *
 * 为什么不补 0：传输没回报 usage 时写 `↑0 ↓0` 会被读成"这次没花钱"，而真相是"未知"——
 * 面板宁缺不编（同一事实在回执里由 run/report.ts 的 renderHeader 负责，两处都遵守这条）。
 * credits 是 qoder 的计费单位，codex 侧恒为 0，所以 0 在这里等于"这家不按 credits 计费"，同样不显示。
 */
function usageBits(cost?: CostVector): string[] {
	if (!cost) return [];
	const bits: string[] = [];
	if (cost.tokens.input > 0) bits.push(`↑${compactTokens(cost.tokens.input)}`);
	if (cost.tokens.output > 0) bits.push(`↓${compactTokens(cost.tokens.output)}`);
	if (cost.credits > 0) bits.push(`${cost.credits.toFixed(2)} cr`);
	return bits;
}

/** 面板一屏只够看两行，所以用量压成 12.3k/45k/1.2M（与 Pi 的 formatTokens 同口径）。 */
function compactTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

/**
 * 把看板的行渲染成文本（**单一渲染源**：`boardDraw` 的 widget 与 `/codex board` 的手动快照都用它）。
 *
 * 为什么抽出来：两处各写一份"一行长什么样"，迟早会漂（账户色、pending 符号、awaiting 语义
 * 各改一处忘一处）。这里只做纯渲染，不读盘、不碰 ctx。
 */
export function boardLines(allRows: readonly BoardRow[], now = Date.now(), visible = WIDGET_ROWS): string[] {
	// 一行一个任务，前缀只用**账户名**（qoder-be / codex），不再先写 "qoder [qoder-be · 模型 · effort]"：
	// agent 名是冗余的（账户已经唯一决定它是哪家），模型/强度在回执里，widget 只回答"谁在干什么、多久、有没有动静"。
	// target 形如 "qoder-be · Qwen3.8-Flash · effort max"：账户 + 模型 + 强度都在里面，
	// 所以面板不必再单开字段，直接拆出来用；模型是选型/计费的直接依据，必须可见。
	const parts = (r: { target?: string; agent: string }) => {
		const [profile, model, effort] = (r.target ?? "").split(" · ");
		return {
			who: profile || r.agent,
			model: model ?? "",
			effort: effort ? effort.replace(/^effort\s+/, "") : "",
		};
	};
	// 计数用全部行、渲染只取最后 visible 行：5 行装不下时头部必须说清「另有 N 个」，
	// 否则会让人以为只有这几行在跑（真 bug，2026-12-10）。
	const rows = allRows.slice(-visible);
	// 账户色按**可见行**分配（每屏内两两不同）；用全部行分配会让截断后的两行撞色。
	const palette = accountPalette(rows.map((r) => (r.target ?? r.agent).split(" · ")[0] || r.agent));
	const lines = rows.map((r) => {
		const { who, model, effort } = parts(r);
		// 顺序：账户 → 模型/强度 → 任务 → 时长 → 工具数 → 动作。
		// 模型与强度是"这次花了什么代价"的直接依据，用户明确要求可见；账户在前是因为它才决定钱从哪出。
		// 账户名上账户色，其余保持默认色：一行里只有"谁"是彩色的，读起来不吵
		const modeled = [model, effort].filter(Boolean).join("/");
		// 常驻/一次性要一眼看见：它决定"这一轮能不能插话"，也和页脚的能力标签同源。
		// 面板空间有限，只写两个字，细节（是否可插话/热启动）留给回执。
		// 能力用符号：常驻 ⌁ / 可插话 ⇄ / 热启动 ⚡ / 一次性 ○。
		// 为什么不用汉字：一行里已经有账户、模型、任务、时长、工具数，再写"常驻 · 可插话 · 热启动"
		// 会把任务名挤出可视区（用户实测：一屏只够看两行）。符号 + 底部图例更省地方。
		// 能插话的只有 app-server 与 qoder daemon：其他传输写 ⇄ 就是骗人。
		const resident = r.transport === "app-server" || r.transport === "sdk-qoder";
		const capability = [
			r.transport ? (resident ? paint("ok", "⌁") : paint("dim", "○")) : "",
			resident ? paint("ok", "⇄") : "",
			r.warm ? paint("ok", "⚡") : "",
		]
			.filter(Boolean)
			.join("");
		const tag = [paintAccount(palette, who, who), modeled, capability, r.waiting ? paint("warn", "❓等回答") : ""]
			.filter(Boolean)
			.join(" ");
		if (r.done) {
			const ok = r.done.status === "completed";
			// awaiting 是"停下来等人回答"，不是失败：◐ 符号借自 Pi，但这里语义是"等回答"，
			// 不是 Pi 那边的"部分失败"。拼红色 ✗ + 失败原因会让人误判任务已挂（真 bug，2026-12-13）。
			if (r.done.status === "awaiting") {
				const spent = usageBits(r.done.cost)
					.map((bit) => paint("dim", bit))
					.join(" ");
				const cost = spent ? ` · ${spent}` : "";
				return `${paint("warn", "◐")} ${tag} · ${r.label} · ${paint("dim", `${(r.done.ms / 1000).toFixed(0)}s`)}${cost} · ${paint("warn", "等回答")}`;
			}
			// 非 completed 的终态要写出原因（capped/timeout/aborted）——只有一个红叉等于没说清为什么失败
			const why = ok ? "" : ` · ${paint("fail", r.done.status)}`;
			// 顺序：耗时 → 用量 → 失败原因。用量放最后是因为它最常被截断，而"成没成"不能丢。
			const spent = usageBits(r.done.cost)
				.map((bit) => paint("dim", bit))
				.join(" ");
			const cost = spent ? ` · ${spent}` : "";
			return `${paint(ok ? "ok" : "fail", ok ? "✓" : "✗")} ${tag} · ${r.label} · ${paint("dim", `${(r.done.ms / 1000).toFixed(0)}s`)}${cost}${why}`;
		}
		const secs = ((now - r.startedAt) / 1000).toFixed(0);
		const silent = Math.round((now - r.lastOutputAt) / 1000);
		// "无输出"≠"卡死"：模型思考、批量工具调用之间都可能几十秒没有增量（实测 qoder 137s 后照常完成）。
		// 所以前 45s 什么都不标；45~300s 只是提示；超过 300s 才用 ⚠（那时多半真卡了）。
		const stalled = silent > 300;
		const glyph = stalled ? paint("warn", "⚠") : paint("run", "●");
		const bits = [`${glyph} ${tag} · ${r.label} · ${paint("dim", `${secs}s`)}`];
		if (r.tools) bits.push(paint("dim", `${r.tools} 次工具`));
		if (silent > 45) bits.push(paint(stalled ? "warn" : "dim", `${stalled ? "疑似卡死" : "无输出"} ${silent}s`));
		// 动作文本可能来自工具返回（大段原文），面板只要一句人话：去掉标记、压空白、截断
		const action = r.lastAction
			.replace(/^\[tool 返回\]\s*/u, "")
			.replace(/\s+/gu, " ")
			.trim()
			.slice(0, 48);
		if (action) bits.push(action);
		return bits.join(" · ");
	});

	// 头部只报"现在还有几个在跑"，完成/失败用颜色区分、不堆数字；awaiting 单独成桶——
	// "等人回答"不是失败，混进红色计数会让人误判（2026-12-13 真 bug）。
	const running = allRows.filter((row) => !row.done).length;
	const awaiting = allRows.filter((row) => row.done?.status === "awaiting").length;
	const failed = allRows.filter((row) => row.done && row.done.status !== "completed" && row.done.status !== "awaiting").length;
	const done = allRows.length - running - failed - awaiting;
	const head = [
		paint(running ? "run" : "dim", `agents ${running} 个在跑`),
		done ? paint("ok", `${done} 完成`) : "",
		awaiting ? paint("warn", `${awaiting} 等回答`) : "",
		failed ? paint("fail", `${failed} 失败`) : "",
		// 行数被截断时要说清楚还剩几个：静默截断会让人以为只有这几行在跑（真 bug，2026-12-10）。
		allRows.length > rows.length ? paint("dim", `另有 ${allRows.length - rows.length} 个`) : "",
	]
		.filter(Boolean)
		.join(paint("dim", " · "));
	return [head, ...lines];
}

export function createBoard(
	getCtx: () => ExtensionContext | undefined,
	store: BoardState,
	isolateErrors = false,
	/** 测试注入点：验证"不完整快照不许沿用上一个焦点的动作"。生产调用不传。 */
	readTail: typeof readTailLines = readTailLines,
): Board {
	/**
	 * 当前焦点 run 的事件尾部（底部面板的第二段）。
	 *
	 * 为什么放这里：对话里的运行卡是条目，新消息会把它们顶上去——人真正想看“它现在在干嘛”时
	 * 不该往上翻。能就地重绘的表面只有底部 widget，所以面板除了“谁在跑”还要给一截动作流。
	 *
	 * 只保留 1 个缓存位：面板只有一个焦点，而模块级无界缓存是禁止的（AGENTS.md）。
	 */
	let tailCache: { key: string; lines: string[] } = { key: "", lines: [] };
	function focusTail(rows: readonly BoardRow[]): string[] {
		const running = rows.filter((row) => !row.done);
		// 焦点 = 最新启动的那个：默认盯“刚派出去的”，而不是随机一个。
		const focus = running.length ? running.reduce((left, right) => (right.startedAt >= left.startedAt ? right : left)) : undefined;
		if (!focus) return [];
		// 目录必须与 follow-view 同源（state.runsDir）：board 自己读模块常量时，
		// 走覆盖根的调用方（测试/嵌入）会看到"跟随说有 run、面板却空着"。
		const eventsPath = join(store.runsDir ?? RUNS_DIR, focus.id, "events.jsonl");
		const snapshot = readTail(eventsPath);
		// 焦点切换后第一次读可能就是"文件还没建"（派发后几百毫秒）：这时**不许**沿用上一个 run 的动作
		// （评审实测的串台）。判断依据是缓存键属于这条路径，而不是"有没有缓存"。
		const belongsToPath = tailCache.key.startsWith(`${eventsPath}|`);
		if (!snapshot.complete) {
			// 不完整：宁可空着，也不把别的 run（或上一帧的半截）贴到这个焦点下面。
			if (!belongsToPath) tailCache = { key: `${eventsPath}|missing`, lines: [] };
			return tailCache.lines;
		}
		const key = `${eventsPath}|${snapshot.version}`;
		if (key !== tailCache.key) {
			const actions = toCardEvents(snapshot.lines)
				.filter((event) => event.kind === "tool" || event.kind === "command")
				.slice(-PANEL_TAIL_LINES);
			tailCache = { key, lines: actions.map((event) => paint("dim", `   → ${truncateAction(event.text, PANEL_ACTION_WIDTH)}`)) };
		}
		return tailCache.lines;
	}

	function boardDraw(): void {
		// setWidget 只在 TUI 里存在：非 TUI 模式（json/print）或注入层没带 ui 时这一帧不画。
		const ui = getCtx()?.ui;
		if (!WIDGET_ON || !ui || typeof ui.setWidget !== "function") return;
		// 跟随（/codex watch、alt+w）正在用同一块 widget 时，面板让位：
		// 两边都往 `agents` 里写会互相覆盖，表现就是"底部信息在跳"（2026-12-13 用户反馈）。
		if (store.following) return;
		// 讨论也可能在没有"在跑任务"时存在（如已进入待裁决），所以不能只看 boardRows。
		if (!store.boardRows.size && !store.discussions?.size) {
			ui.setWidget("agents", undefined);
			return;
		}
		const now = Date.now();
		// 截断与计数都在 boardLines 里做一次（单一源）：这里只把全部行交出去。
		const lines = boardLines([...store.boardRows.values()], now);
		// 第二段：当前焦点 run 的动作流（底部就地更新，不跟着对话滚动）。
		const tail = focusTail([...store.boardRows.values()]);
		// 讨论块：缩进两级与"执行"区分；只在有活跃/刚裁决的讨论时出现。
		const discussionLines = [...(store.discussions?.values() ?? [])].flatMap((progress) => {
			if (progress.state === "decided" && progress.headline) return [paint("ok", `⚖ ${progress.headline}`)];
			const title =
				progress.state === "awaiting-decision"
					? paint("warn", `⚖ 待裁决 R${progress.round}/${progress.maxRounds}`)
					: paint("run", `⚖ 讨论 R${progress.round}/${progress.maxRounds}`);
			const rows = progress.lines.slice(0, 3).map((line) => paint("dim", `   ${line}`));
			const undecided = progress.undecided ? [paint("warn", `   ! ${progress.undecided}`)] : [];
			return [`${title} · 一致 ${progress.agree}/${progress.total}`, ...rows, ...undecided];
		});
		// 不再单独渲染图例：一行符号已经够挤，用户明确说"显示太拥挤"。
		ui.setWidget("agents", [...lines, ...tail, ...discussionLines], { placement: "belowEditor" });
	}

	function boardFlush(): void {
		// Stream events arrive in bursts. Keep the first 400 ms deadline so sustained output cannot starve redraws.
		if (store.boardTimer) return;
		store.boardTimer = setTimeout(() => {
			store.boardTimer = undefined;
			/**
			 * 绘制异常**永远**不许掀翻进程：这条定时器在 session teardown 之后仍可能触发，
			 * 那时 ctx 已失效（Pi 抛 "ctx is stale after session replacement or reload"）。
			 * 实测（2026-12-11 同事机器）：`pi -p` 无头派发时进程被这一行带崩，
			 * 正在跑的 run 全成假失败（qoder 卡 running、codex 判 "app-server closed"）。
			 * isolateErrors 默认关，所以这里不能依赖它——UI 绘制失败与执行成功与否无关。
			 */
			let stale = false;
			try {
				boardDraw();
			} catch (error) {
				// 会话已经换了：停止跳秒。ctx 由 app 层持有，这里只是不再重画（不改别人的状态）。
				if (/stale/i.test(String((error as Error)?.message ?? error))) stale = true;
			}
			if (stale) return;
			// 有未完成行就继续跳秒：app-server 路径不产生 progress 事件，
			// 只靠事件驱动会让面板永远停在「启动 0s」，看起来像卡死。
			if ([...store.boardRows.values()].some((row) => !row.done)) boardFlush();
		}, 400);
		// A pending redraw should never keep an otherwise finished session alive.
		store.boardTimer.unref?.();
	}

	function boardAdd(id: string, agent: AgentName, label: string, target?: string, transport?: RunResult["transport"]): void {
		const existing = store.boardRows.get(id);
		if (existing && transport) existing.transport = transport;
		store.boardRows.set(id, {
			id,
			agent,
			label,
			target,
			transport: existing?.transport ?? transport,
			// 二次登记不能把计时归零：用户看到的时长应是这次 run 的真实耗时。
			startedAt: existing?.startedAt ?? Date.now(),
			lastAction: "启动",
			lastOutputAt: Date.now(),
			tools: 0,
		});
		boardFlush();
	}

	function boardAction(id: string, text: string, tools?: number, lastOutputAt?: number): void {
		const r = store.boardRows.get(id);
		if (!r) return;
		if (text) r.lastAction = text.replace(/\s+/g, " ").trim();
		if (lastOutputAt) r.lastOutputAt = lastOutputAt;
		else r.lastOutputAt = Date.now();
		if (tools !== undefined) r.tools = tools;
		boardFlush();
	}

	function boardDone(id: string, status: string, ms: number, cost?: CostVector): void {
		const r = store.boardRows.get(id);
		if (!r) return;
		// 同一行会被结算两次：runner 直连的 boardDone（只有状态与耗时）与 bridge 的 attempt-ended（带用量）。
		// 谁带了 cost 就留着，否则后到的那次会把已知用量抹回"未知"（面板上就再也不显示）。
		const settled = cost ?? r.done?.cost;
		r.done = settled ? { status, ms, cost: settled } : { status, ms };
		boardFlush();
		const t = setTimeout(() => {
			// A retry can replace this row before the completed attempt's timer expires.
			if (store.boardRows.get(id) !== r) return;
			store.boardRows.delete(id);
			if (!isolateErrors) boardDraw();
			else {
				try {
					boardDraw();
				} catch {
					/* UI failures do not affect execution. */
				}
			}
		}, 90_000);
		t.unref?.();
	}

	return { boardDraw, boardFlush, boardAdd, boardAction, boardDone };
}

/** 看板里的档位串：桥显式传了档位就用它，否则回落到 CLI 自己配置里的真实模型。 */
function describeStartedTarget(
	agent: AgentName | undefined,
	profile: string | undefined,
	model: string | undefined,
	effort: string | undefined,
): string | undefined {
	if (!agent) return undefined;
	return formatAgentTarget(agent, { profile, model, effort });
}

export function subscribeBoard(board: Board, events: BridgeEvents): () => void {
	return events.subscribe((event) => {
		const p = event.payload;
		if (event.type === "started")
			board.boardAdd(
				event.runId,
				p.agent ?? "codex",
				p.label ?? event.runId,
				describeStartedTarget(p.agent, p.profile, p.model, p.effort),
				p.transport,
			);
		else if (event.type === "progress") board.boardAction(event.runId, p.text ?? "", p.tools);
		else board.boardDone(event.runId, p.status ?? "failed", p.durationMs ?? 0, p.cost);
	});
}
