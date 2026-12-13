import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { pickProfile, readCliDefaultModel, resolveModelSpec } from "../core/agents-config.js";
import { previewQuestion } from "../core/question-owner.js";
import { processAlive } from "../run/leases.js";
import { AGENT_DIR, CODEX_EFFORT, CODEX_MODEL, QODER_EFFORT, QODER_MODEL } from "../core/config.js";
import { readJobSnapshotStatus } from "../store/job-snapshots.js";
import { join } from "node:path";
import { unansweredCount } from "./messages-view.js";
import { latestRunDir } from "../store/runs.js";
import { readHeartbeat } from "../store/heartbeat.js";
import { IDLE_STALL_SEC } from "../core/config.js";
import type { AgentName, AgentsConfig, ExtensionState } from "../core/types.js";

/**
 * 页脚：把「现在是谁在跑、用哪个模型、思考强度几档」显示出来。
 *
 * 两件事都归这里：
 *  1) `delegate` 工具（前台同步或后台 detach）开跑时置位，跑完清除；
 *  2) 后台任务还在跑时按 `state.jobs` 计数常显，避免「明明在跑、底部一片空」。
 *
 * 用独立 setStatus key（agent-run），不与 `pi-model`（Pi 自身）、`ark-turn`、`codex` 互相覆盖。
 */

export const AGENT_RUN_STATUS_KEY = "agent-run";

function envFor(agent: AgentName) {
	return agent === "codex"
		? { model: CODEX_MODEL, effort: CODEX_EFFORT }
		: { model: QODER_MODEL || undefined, effort: QODER_EFFORT || undefined };
}

/** 一行式档位描述。没显式设过的层就用「CLI 默认档位」，不编假模型名。 */
export function describeRunTarget(
	agent: AgentName,
	profileName?: string,
	task: { model?: string; effort?: string } = {},
	cfg?: AgentsConfig,
): string {
	const picked = profileName ? pickProfile(profileName, cfg) : pickProfile(agent, cfg);
	if (picked.error) return `${agent} · ${picked.error}`;
	const resolved = resolveModelSpec(agent, task, picked.profile, envFor(agent), cfg);
	// 桥上没配档位时，显示 CLI 自己配置里**实际生效**的模型（绝不写「未知」糊过去）
	const cli = resolved.model
		? { model: resolved.model, effort: resolved.effort, source: resolved.source }
		: readCliDefaultModel(agent, picked.profile.configDir);
	const named = picked.name && picked.name !== agent ? picked.name : "";
	return [agent, named, cli.model ?? "档位未配置", cli.effort ? `effort ${cli.effort}` : ""].filter(Boolean).join(" · ");
}

/**
 * 空闲页脚：**只在"需要你注意"时才出现**。
 *
 * 设计取舍（这版之前显示的是常驻配置行 `codex · 模型 · effort · exec`，实测意义不大——
 * 这些值一天也不变，看久了就是噪音）。footer 只留给三类会变、且会让人吃亏的信息：
 *   1. 待回答的问题（不处理就会一直卡着）
 *   2. 未登录导致的能力受限（不处理就一直走降级路径）
 *   3. 额度冷却中（这时候派发只会排队，得知道为什么）
 * 三条都没有 → 清空。宁可空着，也不要摆一排永远不变的字。
 */
/** 最新 run 里 agent 发出的未答消息数；读不到就当 0（页脚不该因为 IO 失败而报错）。 */
function agentPendingMessages(): number {
	try {
		const dir = latestRunDir();
		return dir ? unansweredCount(dir) : 0;
	} catch {
		return 0;
	}
}

/**
 * 正在跑的作业：`● qoder-fe 修 discuss 的三个产品缺陷 · tool · 3s`
 *
 * 为什么进页脚（2026-12-11 改口径）：页脚原先只回答"有没有事等人处理"，
 * 于是"它在动吗"只能靠人敲 `/codex log`。实测用户的第一反应就是"为什么我得自己敲"——
 * 运行态属于**即时反馈**，不是历史查询。只显示最近一个在跑的作业（多于一个会撑爆一行）。
 * 静默超过看门狗阈值时换成警告文案——那正是人需要知道"该不该管"的时刻。
 */
/**
 * 页脚里的"运行态"——**只在需要人注意时才出现**。
 *
 * 为什么不常显：页脚只回答一件事「有没有事等人处理」。谁在跑、什么传输、能不能插话
 * 全归 agents 面板；两处都报同一件事，用户读到的是重复信息（实测被抱怨过：
 * "页脚说 1 个任务在跑，面板又说 agents 1 个在跑，到底几个"）。
 * 保留的唯一情形是**静默过久**：那是真的需要人看一眼（卡死/等审批/网络停了），
 * 而面板要人主动去看，页脚是被动的——所以这类"该被推给人"的信息留在页脚。
 */
function runningLine(state: ExtensionState, now = Date.now()): string | undefined {
	const running = [...(state.jobs?.values() ?? [])].filter((job) => job.status === "running" && processAlive(job.ownerPid) !== false);
	if (!running.length) return undefined;
	const job = running[running.length - 1];
	const runDir = job.runDirs?.[job.runDirs.length - 1] ?? (job.results.at(-1)?.runDir as string | undefined);
	const heartbeat = runDir ? readHeartbeat(runDir) : undefined;
	const task = job.label.split("\n")[0].slice(0, 16);
	// 没有心跳 = 刚开始还没写第一个心跳：不提示（那是正常启动态，不是异常）
	if (!heartbeat) return undefined;
	const idleMs = now - heartbeat.at;
	if (idleMs <= IDLE_STALL_SEC * 1000) return undefined;
	const idle = idleMs < 60_000 ? `${Math.round(idleMs / 1000)}s` : `${Math.round(idleMs / 60_000)}m`;
	return `⚠ ${task} · ${heartbeat.phase} · 静默 ${idle}`;
}

export function attentionFooter(state: ExtensionState, _env: NodeJS.ProcessEnv = process.env, cfg?: AgentsConfig): string | undefined {
	// 只有"该人回答"的才进页脚（`owner==="user"`）；其余归 Pi 自己答——
	// 把只读核对类问题推给人，等于让用户当传话筒（实测抱怨）。
	const openQuestions = state.questions?.open?.() ?? [];
	const mine = openQuestions.filter((q) => (q.owner ?? "pi") === "user");
	const pending = mine.length;
	const picked = pickProfile("codex", cfg);
	const skipped = (picked.profile as { loginSkipped?: boolean } | undefined)?.loginSkipped === true;
	const cooling = (state.scheduler as { cooling?: () => number } | undefined)?.cooling?.() ?? 0;
	const awaiting = [...(state.discussions?.values() ?? [])].filter((entry) => entry.state === "awaiting-decision").length;
	// agent 侧还在等答复的消息（question/blocker）：与上面的"待你回答"是两个通道——
	// 那个是 owner=user 的问题（要人答），这个是 agent 发给 lead 的问题（该 Pi 答）。
	// 只显示计数，入口指向 /codex messages（不抢人的注意力，但也不让它静默堆着）。
	const agentAsks = agentPendingMessages();
	const running = runningLine(state);
	const parts = [
		running ?? "",
		// 带上操作入口与**问题预览**：只有计数的话，人根本不知道在问什么（要像思考块那样能看见内容）。
		// 提示 alt+q：ctrl+q 在很多终端/tmux 里是 XON 流控，按键到不了 Pi（实测"按了没反应"）。
		pending ? `?${pending} 待你回答 · alt+a 或 /codex answer` : "",
		pending && mine[0] ? `↳ ${previewQuestion(mine[0].question)}` : "",
		// 讨论在等人拍板：这条必须出现在页脚（它决定整场讨论能否收尾），
		// 但"谁在跑/用什么传输"不再写这里——那是 agents 面板的职责。
		awaiting ? `⚖${awaiting} 待裁决 · alt+a 或 /codex answer` : "",
		agentAsks ? `✉${agentAsks} 条 agent 消息待答 · /codex messages --unanswered` : "",
		skipped ? "⚠未登录" : "",
		cooling ? `⏳冷却 ${Math.ceil(cooling / 60_000)}m` : "",
	].filter(Boolean);
	return parts.length ? parts.join(" · ") : undefined;
}

/** 命令展示配置意图，实际运行标签只从回执取值，以免把降级显示成常驻。 */
export function resolveEffectiveTransport(profileTransport?: string, agent: AgentName = "codex"): string {
	if (profileTransport === "app-server" || profileTransport === "sdk-qoder") return profileTransport;
	return agent === "codex" ? "app-server" : "sdk-qoder";
}

/** 两条保留传输都有常驻会话、插话与连接复用能力。 */
export function describeTransportCapability(transport: string): string {
	return transport === "app-server" || transport === "sdk-qoder" ? "常驻 · 可插话 · 热启动" : "未知传输";
}

/**
 * 让 footer 立刻重画一次。作业跑到终态时必须有这个动作：
 * footer 只在自己被触发时才渲染，而"作业结束"不经过任何工具事件，
 * 于是最后那句话会停在"正在收尾"，看起来像幽灵作业（用户实测遇到过两次）。
 */
export function refreshAgentRunStatus(state: ExtensionState): void {
	const ctx = state.uiCtx ?? state.lastCtx;
	if (!ctx) return;
	const handler = state.refreshAgentStatus;
	if (typeof handler === "function") handler(ctx);
}

export function registerAgentStatus(pi: ExtensionAPI, state: ExtensionState) {
	// Detached jobs can outlive tool execution, so pending updates follow the registry lifecycle.
	let unsubscribeSteering: (() => void) | undefined;
	// label 展示用（agent · profile · model），task 是"在干什么"，beat 是"还活着吗"
	const activeTools = new Map<string, { label: string; startedAt: number; task: string; effort?: string; beatAt: number }>();
	let ticker: ReturnType<typeof setInterval> | undefined;

	const render = (ctx: any) => {
		// 异步路径（detach 完成、ticker）可能拿到过期的 ctx 或 undefined：
		// 宁可这一帧不画，也不要拿旧 ctx 去写别人的状态栏（Pi 没有 getContext，我们只有事件里存的快照）。
		if (!ctx || typeof ctx?.ui?.setStatus !== "function") return;
		// ctx 在 session 切换后失效（Pi 抛 "...is stale after session replacement or reload"）：
		// 这条路径由事件与定时器共同触发，抛出会掀翻进程、把正在跑的作业全变成假失败（实测）。
		try {
			return renderStatus(ctx);
		} catch (error) {
			if (/stale/i.test(String((error as Error)?.message ?? error))) stopTicker();
		}
	};
	const renderStatus = (ctx: any) => {
		// 只数「状态是 running 且进程还活着」的：状态是文件里写死的，Pi 被 kill -9 后会永远停在 running
		// 内存里的作业是启动那一刻的快照：如果磁盘上早已终态（或别的进程判成孤立），
		// 就不能继续报"在跑/在收尾"——footer 相信证据，不相信记忆。
		const diskSaysRunning = (jobId: string) => {
			const status = readJobSnapshotStatus(join(AGENT_DIR, "codex-jobs"), jobId);
			return status === undefined || status === "running" || status === "awaiting";
		};
		const runningJobs = [...state.jobs.values()].filter(
			(job) => job.status === "running" && processAlive(job.ownerPid) !== false && diskSaysRunning(job.id),
		);
		// 页脚只回答一件事：**有没有事等人处理**。
		// 运行态（谁在跑、什么传输、可不可以插话、热启动没有）全部归 agents 面板——
		// 用户在页脚/面板同时看到「1 个任务在跑」与「agents 1 个在跑」，是重复信息。
		const line = attentionFooter(state);
		if (typeof ctx?.ui?.setStatus === "function") ctx.ui.setStatus(AGENT_RUN_STATUS_KEY, line || undefined);
		// 渲染完再保证 ticker 在转：时长与"静默 Ns"都靠它推进，detach 派发没有别的触发点。
		const rows = [...state.boardRows.values()].filter((row) => !row.done);
		if (!ticker && (rows.length || runningJobs.length)) ensureTicker(ctx);
	};

	// 供其它模块（作业终态）主动触发一次重画
	state.refreshAgentStatus = (ctx: unknown) => render(ctx);

	// 缺 toolCallId 的历史事件用"按 agent 归并"的 key：宁可两个并发委托共享一行，也不要残留一行。
	// Pi 的 tool_execution_* 事件里参数叫 `args`（不是 `input`）：读错字段会让 agent 永远
	// 落成默认的 codex，页脚于是把 qoder 任务标成 codex 的档位（实测显示 gpt-6.2-sol）。
	const toolArgs = (entry: { args?: unknown; input?: unknown }) => ((entry?.args ?? entry?.input ?? {}) as { agent?: string }) ?? {};
	const toolKey = (entry: { toolCallId?: unknown; args?: unknown; input?: unknown }) =>
		typeof entry?.toolCallId === "string" && entry.toolCallId
			? entry.toolCallId
			: `agent:${toolArgs(entry).agent === "qoder" ? "qoder" : "codex"}`;
	/**
	 * start 与 end 的 key 必须来自同一处。
	 *
	 * 实测：`tool_execution_end` 事件只带 toolCallId、不带 input，于是 toolKey 退化成
	 * `agent:codex`，而 start 登记的是 `agent:qoder` —— 行删不掉，页脚一直显示上一个
	 * 任务（用户看到 qoder 在跑、标签却是 `gpt-6.2-sol/effort low`）。
	 * 这里记住 callId→登记 key，end 时按它删，不依赖事件自带的 input。
	 */
	const registeredKeys = new Map<string, string>();

	// 会话开始就把"当前配置"写进 footer；之后每次工具起止都会覆盖它，跑完再落回这一行。
	const startTicker = (ctx: any) => {
		if (ticker) return;
		// 上一帧画出来的内容与判活结果：内容没变就不重绘（纯展示，重绘只为反映变化）
		let lastFrame = "";
		const aliveCache = new Map<number, { at: number; alive: boolean }>();
		// pid 判活一秒一次是浪费：存活状态只可能"进程退出"这一种变化，而 job 行本身有心跳/时间戳兜底
		const PID_CHECK_MS = 5000;
		const aliveThrottled = (pid: number): boolean => {
			const now = Date.now();
			const hit = aliveCache.get(pid);
			if (hit && now - hit.at < PID_CHECK_MS) return hit.alive;
			const alive = processAlive(pid) !== false;
			aliveCache.set(pid, { at: now, alive });
			return alive;
		};
		ticker = setInterval(() => {
			// 只要还有"在跑的任务行"或"未结束的作业"就继续刷新：
			// detach 派发不经过 activeTools，旧逻辑下 footer 会一直停在第一帧（用户看到"收尾中"但面板已有 3 个任务）。
			const liveRows = [...state.boardRows.values()].some((row) => !row.done);
			const liveJobs = [...state.jobs.values()].some(
				(job) => job.status === "running" && (job.ownerPid === undefined || aliveThrottled(job.ownerPid)),
			);
			if (!activeTools.size && !liveRows && !liveJobs) {
				stopTicker();
				return;
			}
			// 内容指纹：行数 + 每行的关键字段 + 是否有活动工具。不变就不重绘。
			const frame = [
				[...state.boardRows.values()].map((row) => `${row.label}|${row.done ? 1 : 0}|${row.lastAction}|${row.tools}`).join(";"),
				[...state.jobs.values()].map((job) => `${job.id}|${job.status}`).join(";"),
				[...activeTools].join(","),
			].join("#");
			if (frame === lastFrame) return;
			lastFrame = frame;
			// 会话切换后 ctx 已失效：render 内部写状态栏会抛 stale，
			// 这里捕获并按"该停了"处理（否则进程被定时器带崩，正在跑的作业全成假失败）。
			try {
				render(ctx);
			} catch (error) {
				if (/stale/i.test(String((error as Error)?.message ?? error))) stopTicker();
			}
		}, 1000);
		// 不要让一个纯展示用的定时器把进程钉住
		(ticker as unknown as { unref?: () => void }).unref?.();
	};
	const stopTicker = () => {
		if (ticker) clearInterval(ticker);
		ticker = undefined;
	};

	pi.on("session_start", async (_event, ctx) => {
		unsubscribeSteering?.();
		unsubscribeSteering = state.liveSessions?.subscribe((count) =>
			ctx.ui.setStatus("agent-steering", count ? `↳${count} 待投递` : undefined),
		);
		const attention = attentionFooter(state);
		if (attention) ctx.ui.setStatus(AGENT_RUN_STATUS_KEY, attention);
	});

	pi.on("session_shutdown", async () => {
		unsubscribeSteering?.();
		// 定时器必须停：session 结束后 ctx 失效，继续跳秒只会在下一次 tick 抛 stale。
		stopTicker();
	});
	pi.on("tool_execution_start", async (event, ctx) => {
		const entry: any = event;
		if (entry?.toolName !== "delegate") return;
		const input: any = toolArgs(entry);
		const agent: AgentName = input.agent === "qoder" ? "qoder" : "codex";
		// 用同一个 key 登记与删除：start 用 `toolCallId ?? agent`、end 用 `toolCallId ?? ""`，
		// 缺 ID 时两边 key 不一致 → 页脚标签会一直挂着不消失。
		const startKey = toolKey(entry);
		if (typeof entry.toolCallId === "string" && entry.toolCallId) registeredKeys.set(entry.toolCallId, startKey);
		activeTools.set(startKey, {
			label: describeRunTarget(agent, input.profile, { model: input.model, effort: input.effort }),
			startedAt: Date.now(),
			// 任务名取首行前 18 字符：footer 要回答"在干什么"，不是"跑了多久"
			task: String(input.task ?? input.tasks?.[0]?.task ?? input.chain?.[0]?.task ?? "")
				.split("\n")[0]
				.slice(0, 18),
			effort: input.effort,
			beatAt: Date.now(),
		});
		startTicker(ctx);
		render(ctx);
	});

	// onUpdate → Pi 的 tool_execution_update：把它当心跳。qoder / codex 一视同仁，都用同一条通道。
	// 板上有新行（detach 派发就是这样：工具早就返回了）也要把 ticker 拉起来，否则时长不会走。
	const ensureTicker = (ctx: any) => {
		if (ticker) return;
		if ([...state.boardRows.values()].some((row) => !row.done)) startTicker(ctx);
	};

	pi.on("tool_execution_update", async (event, ctx) => {
		const entry: any = event;
		if (entry?.toolName !== "delegate") return;
		const active = activeTools.get(toolKey(entry));
		if (!active) return;
		active.beatAt = Date.now();
		render(ctx);
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		const entry: any = event;
		if (entry?.toolName !== "delegate") return;
		// 按 start 时登记的 key 删；事件本身缺 input 时 toolKey 会算错一个 agent 前缀。
		const callId = typeof entry.toolCallId === "string" && entry.toolCallId ? entry.toolCallId : undefined;
		const registered = callId ? registeredKeys.get(callId) : undefined;
		activeTools.delete(registered ?? toolKey(entry));
		if (callId) registeredKeys.delete(callId);
		render(ctx);
		if (!activeTools.size) {
			stopTicker();
			const running = [...(state.jobs?.values() ?? [])].filter(
				(job) => job.status === "running" && processAlive(job.ownerPid) !== false,
			);
			if (running.length) {
				// 后台还在跑：继续 1s 心跳，让时长与数量都是活的
				startTicker(ctx);
				render(ctx);
			} else {
				const attention = attentionFooter(state);
				ctx.ui.setStatus(AGENT_RUN_STATUS_KEY, attention);
			}
		}
	});
}
