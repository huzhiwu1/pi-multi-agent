/**
 * `/codex follow` 的常驻 widget：实时回答「这个 run 现在在干什么」。
 *
 * 为什么单独成模块：`/codex log` 是一次性快照（渲染完就结束），follow 是**定时器 + 增量读盘**，
 * 生命周期完全不同；把 offset、渲染、定时器放在一起才能被单测覆盖（用例只需要一个临时目录）。
 *
 * 边界：只读 events.jsonl / progress.log / heartbeat.json / attempt.json，不碰传输、不写派发产物。
 * 与 ui/board.ts 的分工：board 画「内存里所有在跑的任务」，follow 画「一个 run 的磁盘事件流」——
 * detach 出去的 run 在 board 上没有行，但 follow 仍然能跟。
 * 与 ui/log-view.ts 的分工：log-view 每次全量读 events.jsonl（一次性命令付得起），
 * follow 每 250ms 一帧，必须只读新增字节，否则一个 512KB 的 events.jsonl 会把主 turn 拖住。
 */
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { IDLE_STALL_SEC, RUNS_DIR } from "../core/config.js";
import { readHeartbeat } from "../store/heartbeat.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExtensionState, Job } from "../core/types.js";
import { paint } from "./board.js";
import type { CommandRegistrar } from "./command-router.js";

/** 帧间隔：再快也只是重画同一帧（事件落盘本身是批量的），再慢就看不出「它卡住了」。 */
export const FOLLOW_REFRESH_MS = 250;
/** 连续这么久没有新数据就停定时器：widget 停在最后一帧，不再空转。 */
export const FOLLOW_IDLE_STOP_MS = 30_000;
/** 中间区最多几条事件：加上顶部两行与底部思考行，总数才压得进 FOLLOW_MAX_LINES。 */
export const FOLLOW_EVENT_ROWS = 8;
export const FOLLOW_MAX_LINES = 12;
/** 单行截断长度：widget 一行放不下更多，长了只会把有用的头部挤出去。 */
export const FOLLOW_ROW_CHARS = 96;
export const FOLLOW_THINKING_CHARS = 60;
/**
 * 一个逻辑任务的 attempt 上限（初次 + 传输重试 + 报告返工，合计 3）。
 * 判据来自 bridge/termination.ts 的 createAttemptBudget；续跑不占这个额度，
 * 它由 PI_AGENT_MAX_CONTINUATIONS 单独管，所以显示成两个独立计数而不是一个总数。
 */
export const ATTEMPT_CEILING = 3;
/**
 * 跟随内容挂到**面板同一个 widget**（`agents`）里，而不是自己再开一块。
 *
 * 为什么（2026-12-13 用户反馈"信息刷得太快、希望固定在底部"）：两个 widget 会互相挤位置，
 * 而且各自重绘节奏不同，看起来就是"信息在跳"。合并成一块之后：上几行是各 agent 的固定行（按启动顺序，
 * 不因完成而重排），下面接被聚焦 run 的最近事件——位置稳定、只更新内容。
 */
export const FOLLOW_WIDGET_KEY = "agents";

/** attempt.json / 日志里的这些状态不会再产生新事件：跟它们等于跟一具尸体，定时器必须停。 */
const TERMINAL_STATUSES = new Set(["completed", "failed", "timeout", "aborted", "capped", "stalled", "blocked", "orphaned"]);

/** SDK 传输的 thinking.delta 不带正文（见 bridge/transport.ts），与其空着不如说清为什么没有。 */
const NO_THINKING_TEXT = "（这条传输不投递思考正文，只有心跳相位）";

export interface IncrementalLineReader {
	/** 只读上次之后的新增字节，按行返回；末尾的半行留到下一帧（不当成坏行丢掉）。 */
	takeNewLines(): string[];
	/** 已消费到的文件偏移：文件变小（轮转/重建）时它会归零。 */
	readonly consumedBytes: number;
	/** 真正从磁盘读走的字节总数：用例据此断言「追加一行只读新增」，offset 只能证明有没有重置。 */
	readonly readBytes: number;
}

/**
 * 追加型日志的增量读端。
 *
 * 为什么用 offset 而不是 fs.watch：watch 在各平台/WSL2 上漏事件是常态，而这里已经有固定 250ms 的帧，
 * 每帧 statSync + 读新增字节既确定又便宜。文件变小（bridge/event-log.ts 到 512KB 就轮转成
 * events.N.jsonl 再重建）时旧 offset 指向的字节已不存在，必须从头读，否则永远读不到新行。
 */
export function createIncrementalLineReader(path: string): IncrementalLineReader {
	let offset = 0;
	let readBytes = 0;
	let carry = "";
	return {
		get consumedBytes() {
			return offset;
		},
		get readBytes() {
			return readBytes;
		},
		takeNewLines(): string[] {
			let size: number;
			try {
				size = statSync(path).size;
			} catch {
				return []; // 文件还没建出来（run 刚创建目录）：这一帧没东西可读，不是错误
			}
			if (size < offset) {
				offset = 0;
				carry = "";
			}
			if (size === offset) return [];
			const chunk = Buffer.alloc(size - offset);
			const fd = openSync(path, "r");
			let read = 0;
			try {
				read = readSync(fd, chunk, 0, chunk.length, offset);
			} finally {
				closeSync(fd);
			}
			// 只推进真正读到的字节：短读时剩下的下一帧再取，否则那一段就永远丢了
			readBytes += read;
			offset += read;
			const parts = (carry + chunk.subarray(0, read).toString("utf8")).split("\n");
			carry = parts.pop() ?? "";
			return parts;
		},
	};
}

export interface ProgressCounts {
	/** 第几次 attempt（1 = 没重试过）：来自 progress.log 的 `[automatic retry N]`。 */
	attempts: number;
	/** 续跑次数：来自 `[continuation N]`。 */
	continuations: number;
}

/** progress.log 的两个计数：store/logs.ts 是唯一的写端，那两个 tag 就是它的契约。 */
export function summarizeProgressLines(lines: readonly string[]): ProgressCounts {
	let retries = 0;
	let continuations = 0;
	for (const line of lines) {
		const retry = line.match(/\[automatic retry (\d+)\]/);
		if (retry) retries = Math.max(retries, Number(retry[1]));
		const continuation = line.match(/\[continuation (\d+)\]/);
		if (continuation) continuations = Math.max(continuations, Number(continuation[1]));
	}
	return { attempts: retries + 1, continuations };
}

/** events.jsonl 的两种形状（SDK 写 kind，exec 写 codex 原始 type）：与 log-view/heartbeat 同口径。 */
interface RawEvent {
	kind?: string;
	type?: string;
	id?: string;
	name?: string;
	summary?: string;
	ok?: boolean;
	text?: string;
	ts?: number;
	item?: { type?: string; command?: string; exit_code?: number; text?: unknown; summary?: unknown };
}

function oneLine(text: string, limit: number): string {
	return text.replace(/\s+/gu, " ").trim().slice(0, limit);
}

/** codex 的 reasoning item 把正文放在 `text` 或 `summary` 里，值是字符串或 `[{text}]` 数组。 */
function segmentText(value: unknown): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	let joined = "";
	for (const part of value) {
		if (part && typeof part === "object" && "text" in part) joined += String((part as { text: unknown }).text);
	}
	return joined;
}

function reasoningText(item: NonNullable<RawEvent["item"]>): string {
	return segmentText(item.text) || segmentText(item.summary);
}

export interface FollowFrame {
	phase: string;
	idleSec: number;
	attempts: number;
	continuations: number;
	idleRemainingSec: number;
	/** 最近的事件行（已截断），最多 FOLLOW_EVENT_ROWS 条。上色留到渲染时做：先上色再截断会把转义序列砍成半截，剩下整屏都是红的。 */
	toolRows: { text: string; failed: boolean }[];
	thinking: string;
	stalled: boolean;
	terminated: boolean;
}

/** 渲染一帧。纯函数（不读盘），所以「≤12 行」「告警行在第二行」这两条能直接断言。 */
export function renderFollowLines(frame: FollowFrame): string[] {
	const bits = [`阶段 ${frame.phase}`, `空闲 ${frame.idleSec}s`];
	bits.push(`attempt ${frame.attempts}/${ATTEMPT_CEILING}`, `距空闲上限 ${frame.idleRemainingSec}s`);
	const warnings: string[] = [];
	if (frame.continuations) warnings.push(`⚠ 上游上限已续跑 ${frame.continuations} 次`);
	if (frame.attempts > 1) warnings.push(`⚠ 传输自动重试 ${frame.attempts - 1} 次`);
	if (frame.stalled) warnings.push(`⚠ 空闲已超过 ${IDLE_STALL_SEC}s 上限（可能卡死）`);
	if (frame.terminated) warnings.push("已结束（定时器已停）");
	const lines = [bits.join(" · ")];
	// 告警固定在第二行：它回答「这次跑得正不正常」，比事件明细更该先被看到。
	if (warnings.length) lines.push(paint("fail", oneLine(warnings.join(" · "), FOLLOW_ROW_CHARS)));
	for (const row of frame.toolRows.slice(-FOLLOW_EVENT_ROWS)) lines.push(row.failed ? paint("fail", row.text) : row.text);
	if (frame.thinking) lines.push(paint("dim", `思考 ${frame.thinking}`));
	return lines.slice(0, FOLLOW_MAX_LINES);
}

export interface FollowSnapshot extends FollowFrame {
	lines: string[];
	/** 本帧是否读到新数据（新事件 / progress 变长 / 心跳前移）：控制器据此判「空闲」。 */
	changed: boolean;
}

export interface FollowTracker {
	snapshot(now?: number): FollowSnapshot;
}

/**
 * 一个 run 的跟随状态：跨帧累积事件，每帧只读新增字节。
 *
 * heartbeat.json / attempt.json 每帧全量读：它们是**被整体覆写的单个小 JSON**（不是追加日志），
 * 增量读没有意义；只有 events.jsonl / progress.log 这两个追加型文件需要 offset。
 */
export function createFollowTracker(runDir: string): FollowTracker {
	const events = createIncrementalLineReader(join(runDir, "events.jsonl"));
	const progress = createIncrementalLineReader(join(runDir, "progress.log"));
	const toolRows: { id: string; text: string; failed: boolean }[] = [];
	let thinking = "";
	let thinkingWithoutText = false;
	let retries = 0;
	let continuations = 0;
	let lastEventAt = 0;
	let lastHeartbeatAt = 0;

	function pushRow(id: string, text: string, failed = false): void {
		const existing = id ? toolRows.find((row) => row.id === id) : undefined;
		if (existing) {
			existing.text = oneLine(`${existing.text} ${text}`, FOLLOW_ROW_CHARS);
			existing.failed = existing.failed || failed;
		} else toolRows.push({ id, text: oneLine(text, FOLLOW_ROW_CHARS), failed });
		// 只留最近 N 条：widget 只显示 8 条，多留只是让 upsert 的查找变慢
		while (toolRows.length > FOLLOW_EVENT_ROWS) toolRows.shift();
	}

	/** exec 的 started/completed 是**同一行的两个阶段**：整行替换，追加会让命令重复出现两次。 */
	function replaceRow(id: string, text: string, failed: boolean): void {
		const index = toolRows.findIndex((row) => row.id === id);
		const row = { id, text: oneLine(text, FOLLOW_ROW_CHARS), failed };
		if (index >= 0) toolRows[index] = row;
		else toolRows.push(row);
		while (toolRows.length > FOLLOW_EVENT_ROWS) toolRows.shift();
	}

	function commandRow(event: RawEvent): void {
		const command = event.item?.command ?? "";
		const code = event.item?.exit_code;
		const completed = event.type === "item.completed";
		const failed = completed && typeof code === "number" && code !== 0;
		const verdict = completed ? (failed ? ` → 失败(${code})` : " → ok") : "";
		replaceRow(`bash:${command}`, `Bash ${command}${verdict}`, failed);
	}

	function ingestEvent(line: string): void {
		if (!line.trim()) return;
		let event: RawEvent;
		try {
			event = JSON.parse(line) as RawEvent;
		} catch {
			return; // 崩溃/轮转会留下半截行：跳过一行，不许让坏数据毁掉整个 widget
		}
		if (typeof event.ts === "number" && Number.isFinite(event.ts)) lastEventAt = Math.max(lastEventAt, event.ts);
		if (event.kind === "tool.call") return pushRow(event.id ?? "", `${event.name ?? "?"} ${event.summary ?? ""}`);
		if (event.kind === "tool.result") {
			const failed = event.ok === false;
			return pushRow(event.id ?? "", `${failed ? "→ 失败" : "→ ok"} ${event.summary ?? ""}`, failed);
		}
		// thinking.delta 不带正文：历史 exec events.jsonl 的 reasoning item 与当前协议事件都只提供相位。
		// 当前路径用 message.delta 的最近增量展示，没有正文就如实留空。
		if (event.kind === "thinking.delta") {
			thinkingWithoutText = true;
			return;
		}
		if (event.kind === "message.delta" && event.text && !thinking) thinking = event.text;
		if (event.item?.type === "reasoning") {
			const text = reasoningText(event.item);
			if (text) thinking = text;
			return;
		}
		if (event.item?.type === "command_execution") commandRow(event);
	}

	/**
	 * 终态从 `attempt.json` 读（meta.json 已于 C2 退役，没有读端也没有写端）。
	 *
	 * 为什么 attempt.json 够用：它由 `core/run-identity.ts` 单写者维护（fencing 也依赖它），
	 * 有 status 与 startedAt；这正是"这个 run 还活着没有"的唯一运行时事实。
	 * 读不到就返回空串 = 未终结：刚起步时文件还没落盘，跟旧的"meta 还没写"同口径。
	 */
	function readStatus(): string {
		try {
			const attempt = JSON.parse(readFileSync(join(runDir, "attempt.json"), "utf8")) as { status?: string };
			return attempt.status === "done" ? "completed" : (attempt.status ?? "");
		} catch {
			return "";
		}
	}

	return {
		snapshot(now = Date.now()): FollowSnapshot {
			const newEvents = events.takeNewLines();
			for (const line of newEvents) ingestEvent(line);
			const progressLines = progress.takeNewLines();
			if (progressLines.length) {
				const counts = summarizeProgressLines(progressLines);
				retries = Math.max(retries, counts.attempts - 1);
				continuations = Math.max(continuations, counts.continuations);
			}
			const heartbeat = readHeartbeat(runDir);
			const heartbeatAt = heartbeat?.at ?? 0;
			const changed = Boolean(newEvents.length || progressLines.length || (heartbeatAt && heartbeatAt !== lastHeartbeatAt));
			if (heartbeatAt) lastHeartbeatAt = heartbeatAt;
			const status = readStatus();
			const terminated = TERMINAL_STATUSES.has(status) || heartbeat?.phase === "ended";
			const lastActivityAt = Math.max(heartbeatAt, lastEventAt);
			const idleSec = lastActivityAt ? Math.max(0, Math.round((now - lastActivityAt) / 1000)) : 0;
			const frame: FollowFrame = {
				phase: heartbeat?.phase ?? (status || "未知"),
				idleSec,
				attempts: retries + 1,
				continuations,
				idleRemainingSec: Math.max(0, IDLE_STALL_SEC - idleSec),
				toolRows: toolRows.map((row) => ({ text: row.text, failed: row.failed })),
				thinking: oneLine(thinking || (thinkingWithoutText ? NO_THINKING_TEXT : ""), FOLLOW_THINKING_CHARS),
				stalled: idleSec > IDLE_STALL_SEC,
				terminated,
			};
			return { ...frame, lines: renderFollowLines(frame), changed };
		},
	};
}

export interface FollowClock {
	setTimeout(callback: () => void, ms: number): { unref?: () => void };
	clearTimeout(handle: { unref?: () => void }): void;
}

const systemClock: FollowClock = {
	setTimeout: (callback, ms) => setTimeout(callback, ms),
	// cast 的理由：全局 clearTimeout 要 NodeJS.Timeout，而注入的假时钟（用例）给的是普通对象；
	// 「句柄只要求 unref 可选」这个不变量类型系统表达不出来。
	clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface FollowControllerDeps {
	/** 空闲自动停时回调：调用方据此把底部交还给面板（否则会一直停在"让位"状态）。 */
	onIdleStop?: () => void;
	setWidget(lines: string[] | undefined): void;
	/** 自动停（终结/空闲）时告知用户，否则 widget 停住会被当成「跟随坏了」。 */
	notify?(text: string): void;
	clock?: FollowClock;
	now?(): number;
	refreshMs?: number;
	idleStopMs?: number;
}

export interface FollowController {
	follow(runDir: string): void;
	stop(): void;
	/** 定时器体；也公开给用例手动驱动一帧（不依赖真实 250ms 等待）。 */
	redraw(now?: number): void;
	readonly following: string | undefined;
	readonly ticking: boolean;
}

export function createFollowController(deps: FollowControllerDeps): FollowController {
	const clock = deps.clock ?? systemClock;
	const refreshMs = deps.refreshMs ?? FOLLOW_REFRESH_MS;
	const idleStopMs = deps.idleStopMs ?? FOLLOW_IDLE_STOP_MS;
	let tracker: FollowTracker | undefined;
	let runDir: string | undefined;
	let timer: { unref?: () => void } | undefined;
	let lastChangeAt = 0;

	function cancelTimer(): void {
		if (!timer) return;
		clock.clearTimeout(timer);
		timer = undefined;
	}

	function schedule(): void {
		cancelTimer();
		timer = clock.setTimeout(() => api.redraw(), refreshMs);
		// 跟随的定时器不该把一个已经结束的会话吊着不放（与 board.ts 的 boardTimer 同口径）
		timer.unref?.();
	}

	const api: FollowController = {
		get following() {
			return runDir;
		},
		get ticking() {
			return timer !== undefined;
		},
		follow(target: string): void {
			runDir = target;
			tracker = createFollowTracker(target);
			lastChangeAt = deps.now?.() ?? Date.now();
			api.redraw(lastChangeAt);
		},
		stop(): void {
			cancelTimer();
			tracker = undefined;
			runDir = undefined;
			deps.setWidget(undefined);
		},
		redraw(now = deps.now?.() ?? Date.now()): void {
			timer = undefined;
			if (!tracker) return;
			const frame = tracker.snapshot(now);
			if (frame.changed) lastChangeAt = now;
			deps.setWidget(frame.lines);
			if (frame.terminated) {
				deps.notify?.("跟随的 run 已结束，底部已交还给面板");
				deps.onIdleStop?.();
				return;
			}
			if (now - lastChangeAt >= idleStopMs) {
				const idle = Math.round((now - lastChangeAt) / 1000);
				deps.notify?.(`已 ${idle}s 没有新数据，底部已交还给面板（alt+w 再看）`);
				deps.onIdleStop?.();
				return;
			}
			schedule();
		},
	};
	return api;
}

/**
 * 找要跟随的 run 目录。
 *
 * 为什么不复用 store/runs.ts 的 latestRunDir()：它读模块常量 RUNS_DIR，而跟随必须用装配根注入的
 * state.runsDir（测试传临时目录），两者不一致时会出现「命令说在跟，widget 却是空的」。
 * 前缀匹配与 /codex log、/codex messages 同口径：包含即命中，取最新一个。
 */
export function resolveFollowRunDir(runsRoot: string, ref: string | undefined): string | undefined {
	try {
		const entries = readdirSync(runsRoot, { withFileTypes: true });
		const names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
		const wanted = names.filter((name) => !ref || ref === "latest" || name.includes(ref));
		let newest: { name: string; at: number } | undefined;
		for (const name of wanted) {
			const at = statSync(join(runsRoot, name)).mtimeMs;
			if (!newest || at > newest.at) newest = { name, at };
		}
		return newest ? join(runsRoot, newest.name) : undefined;
	} catch {
		return undefined;
	}
}

function wholeLines(path: string): string[] {
	try {
		return readFileSync(path, "utf8").split("\n");
	} catch {
		return [];
	}
}

/**
 * `/codex jobs` 的三列补充：attempt a/M · 续跑次数 · 距空闲上限剩余秒数。
 *
 * 这里**全量读** progress.log（不走增量读端）：jobs 是一次性命令，而增量读端是跨帧累积的，
 * 用在一次性命令上会漏掉本次之前就已经写下的重试行。
 * 计数优先取内存里的 RunResult（回执口径），磁盘只是它还没跑完时的兜底。
 */
export function describeJobLoad(job: Job, runsRoot = RUNS_DIR, now = Date.now()): string {
	// 作业快照来自磁盘（旧版本可能缺 results 字段）：这是边界，不是防自己人
	const results = job.results ?? [];
	let attempts = 1;
	let continuations = 0;
	for (const result of results) {
		attempts = Math.max(attempts, result.attempts ?? 1);
		continuations = Math.max(continuations, result.continuations ?? 0);
	}
	const listed = [...(job.runDirs ?? []), ...results.map((result) => result.runDir)];
	let idleSec: number | undefined;
	for (const entry of listed) {
		// runDirs 在旧快照里存的是目录名，在回执里是绝对路径：两种都要能读
		const dir = entry.includes("/") ? entry : join(runsRoot, entry);
		const counts = summarizeProgressLines(wholeLines(join(dir, "progress.log")));
		attempts = Math.max(attempts, counts.attempts);
		continuations = Math.max(continuations, counts.continuations);
		const heartbeat = readHeartbeat(dir);
		// 只看还没收工的心跳：已结束的 run 算「距上限剩余」没有意义，会让整列全是 0s
		if (heartbeat && heartbeat.phase !== "ended") idleSec = Math.max(idleSec ?? 0, Math.round((now - heartbeat.at) / 1000));
	}
	const remaining = idleSec === undefined ? "—" : `${Math.max(0, IDLE_STALL_SEC - idleSec)}s`;
	return `a${attempts}/${ATTEMPT_CEILING} 续${continuations} 空闲剩${remaining}`;
}

/**
 * 注册 `/codex follow`。
 *
 * widget 需要一个活着的 ctx，而 handler 的 ctx 只在调用期间有效：这里记住最近一次的 ctx
 * （与 state.uiCtx 同思路），并在 setWidget 外面兜一层 try——会话被替换后 Pi 会抛
 * "ctx is stale"，绘制失败不许掀翻定时器回调（board.ts 已经为这件事崩过一次进程）。
 */
/**
 * 键盘聚焦：`alt+w` 在**正在跑的 agent 之间循环**，底部 widget 随之切到那个 run 的事件流。
 *
 * 产品判断（2026-12-13 用户反馈"看别的 agent 要一直往上翻"）：观察实时状态不该靠敲命令，
 * 也不该靠"往对话里追加卡片"（条目是静态的，追加就是刷屏）。唯一能就地更新的表面是底部 widget，
 * 所以入口应当是一枚**按键**：按一下换一个 agent，再按一下换下一个，看完按 `alt+w`（只剩一个时）收起。
 */
export function registerWatchFocus(
	pi: ExtensionAPI,
	controller: FollowController,
	state: ExtensionState,
	notify: (text: string) => void = () => {},
): void {
	let cursor = 0;
	const cycle = async () => {
		// 候选 = 内存里在跑的 run（看板数据的同一来源），按启动时间排序，聚焦顺序稳定。
		const live = [...state.boardRows.values()].filter((row) => !row.done).sort((left, right) => left.startedAt - right.startedAt);
		if (!live.length) {
			// 静默收起会让人以为"按键坏了"（2026-12-13 用户实测反馈）：必须始终给一句回话。
			controller.stop();
			state.following = undefined;
			notify("现在没有在跑的 agent。派发后底部会自动出现；再按一次切换焦点。");
			return;
		}
		const pick = live[cursor % live.length];
		cursor = (cursor + 1) % live.length;
		state.following = pick.id;
		controller.follow(join(state.runsDir, pick.id));
		// 序号报"当前焦点是第几个"：cursor 已经前进过一格，所以用 (cursor-1) 回到刚选中的位置。
		const position = ((cursor - 1 + live.length) % live.length) + 1;
		const more = live.length > 1 ? `（${position}/${live.length}，再按一次换下一个）` : "（只剩这一个）";
		notify(`聚焦 ${pick.label || pick.id}${more}`);
	};
	// 两个绑定：`alt+w` 在部分终端/复用器里会被吞掉（与 alt+q 同一类问题），`ctrl+shift+w` 是兜底。
	for (const key of ["alt+w", "ctrl+shift+w"] as const) {
		pi.registerShortcut(key, {
			description: "在正在跑的 agent 之间切换实时视图（再按一次换下一个）",
			handler: cycle,
		});
	}
}

export function registerFollowCommand(pi: ExtensionAPI, router: CommandRegistrar, state: ExtensionState): void {
	let uiCtx: ExtensionContext | undefined;
	const controller = createFollowController({
		setWidget: (lines) => {
			// 为什么要有 state.uiCtx 兜底（2026-12-13 用户实测“alt+w 没反应”）：
			// 这里的 uiCtx 只在 `/codex watch` 的 handler 里赋过值，从没跑过该命令的会话里它是空的，
			// 于是 alt+w 每次都在“静默 return”上死掉——按键看着像坏的。工具调用会持续更新
			// state.uiCtx，直接回落到它即可。
			const ui = uiCtx?.ui ?? state.uiCtx?.ui;
			if (!ui || typeof ui.setWidget !== "function") return;
			try {
				ui.setWidget(FOLLOW_WIDGET_KEY, lines, { placement: "belowEditor" });
			} catch {
				/* ctx 失效：这一帧画不出来，但跟随状态不变，下一帧可能就好了 */
			}
		},
		onIdleStop: () => {
			state.following = undefined;
		},
		notify: (text) => {
			try {
				(uiCtx?.ui ?? state.uiCtx?.ui)?.notify(text, "info");
			} catch {
				/* 同上：通知失败不影响执行 */
			}
		},
	});
	/**
	 * `follow` 与 `watch` 是**同一个实现的两个名字**。
	 *
	 * 为什么要有 `watch`：用户对"运行卡"的期待是 Pi subagent 那种**同步**视图（就地更新、不用往上翻）。
	 * 静止的会话条目做不到这一点（每次更新都得再 append 一条），所以 `watch` 指向这个 250ms 重绘的 widget；
	 * `card` 才是"往对话里存一份"的入口。两个名字共用一处实现，避免行为漂移。
	 */
	const followHandler = async (
		args: string,
		ctx: Parameters<NonNullable<Parameters<CommandRegistrar["addCommand"]>[1]["handler"]>>[1],
	) => {
		uiCtx = ctx;
		const want = (args ?? "").trim();
		if (want === "off") {
			controller.stop();
			return ctx.ui.notify("已停止跟随（widget 已收起）", "info");
		}
		const isLatest = want === "" || want === "on" || want === "latest";
		const target = resolveFollowRunDir(state.runsDir, isLatest ? undefined : want);
		if (!target) return ctx.ui.notify(`没找到可跟随的 run（${state.runsDir}）`, "warning");
		state.following = target;
		controller.follow(target);
		const name = target.split("/").pop();
		const idleStop = Math.round(FOLLOW_IDLE_STOP_MS / 1000);
		const how = `${FOLLOW_REFRESH_MS}ms 刷新 · ${idleStop}s 无新数据自动停 · 关闭：/codex follow off`;
		ctx.ui.notify(`跟随 ${name}：${how}`, "info");
	};
	// 只留一个名字：`follow` 已合并进 `watch`（2026-12-13 产品精简：等价命令不许多存一个）。
	router.addCommand("watch", {
		description: "实时跟随某个 run（就地更新，不刷屏）；不带参数=最新：/codex watch [run-id|latest|off]",
		handler: followHandler,
	});
	// 命令之外再给一枚按键：观察"别的 agent 在干嘛"不该需要打字。
	registerWatchFocus(pi, controller, state, (text) => {
		try {
			(uiCtx?.ui ?? state.uiCtx?.ui)?.notify(text, "info");
		} catch {
			/* ctx 失效：回话发不出去不影响切换 */
		}
	});
}
