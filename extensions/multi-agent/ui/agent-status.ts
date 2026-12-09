import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { pickProfile, readCliDefaultModel, resolveModelSpec } from "../core/agents-config.js";
import { processAlive } from "../run/leases.js";
import { AGENT_DIR, CODEX_EFFORT, CODEX_MODEL, QODER_EFFORT, QODER_MODEL } from "../core/config.js";
import { readJobSnapshotStatus } from "../store/job-snapshots.js";
import { join } from "node:path";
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
export function attentionFooter(state: ExtensionState, _env: NodeJS.ProcessEnv = process.env, cfg?: AgentsConfig): string | undefined {
	const pending = state.questions?.open?.().length ?? 0;
	const picked = pickProfile("codex", cfg);
	const skipped = (picked.profile as { loginSkipped?: boolean } | undefined)?.loginSkipped === true;
	const cooling = (state.scheduler as { cooling?: () => number } | undefined)?.cooling?.() ?? 0;
	const parts = [
		// 带上操作入口：只有「?1 待回答」时用户还得回想命令怎么敲。
		pending ? `?${pending} 待答 · ctrl+q` : "",
		skipped ? "⚠未登录" : "",
		cooling ? `⏳冷却 ${Math.ceil(cooling / 60_000)}m` : "",
	].filter(Boolean);
	return parts.length ? parts.join(" · ") : undefined;
}

/** 命令展示配置意图，实际运行标签只从回执取值，以免把降级显示成常驻。 */
export function resolveEffectiveTransport(profileTransport?: string, agent: AgentName = "codex"): string {
	return profileTransport === "sdk" ? `sdk-${agent}` : (profileTransport ?? (agent === "codex" ? "app-server" : "exec"));
}

/** Codex SDK 每次起一个子进程，只有 app-server 和 Qoder daemon 提供插话通道。 */
export function describeTransportCapability(transport: string): string {
	return transport === "app-server" || transport === "sdk-qoder" ? "常驻 · 可插话 · 热启动" : "一次性 · 不可插话";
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
		// 运行中：`▶ codex · sol · 12s · app-server`。
		// 为什么带传输：它决定"能不能本轮插话"（只有 app-server / qoder daemon 可以）和快慢，
		// 是运行期真正会变、也真的会影响你下一步动作的信息——空闲时不显示（配置类信息不占位）。
		// footer 空间有限：模型名只留尾段（gpt-6.2-sol → sol、Qwen3.8-Flash → Flash），
		// 最多列 2 个，其余折成 +N——细节去 /agent-status 或回执里看。
		// 展示口径：`账户/模型尾段·强度`，例如 `qoder-be/Flash·max`、`codex/sol·low`。
		// 模型全名太长（DeepSeek-V4-Pro），footer 只留辨识用的尾段；全名在回执里。
		const compactLabel = (label: string, effort?: string) => {
			const [agent, named, model] = label.split(" · ");
			const shortModel = model ? (model.split("-").pop() ?? model) : "";
			const head = [named && named !== agent ? named : agent, shortModel].filter(Boolean).join("/");
			return effort ? `${head}·${effort}` : head;
		};
		const items = [...activeTools.values()].map(({ label, startedAt, task, effort, beatAt }) => {
			const secs = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
			const idle = Math.max(0, Math.round((Date.now() - beatAt) / 1000));
			// 静默超过 45s 说明可能卡住（模型在想 / 上游挂了），这是运行期唯一值得打断视线的信号
			const stalled = idle >= 45 ? ` ⚠${idle}s没输出` : "";
			return { text: `${compactLabel(label, effort)} ${secs}s${task ? ` · ${task}` : ""}${stalled}` };
		});
		const labels =
			items.length <= 2
				? items.map((item) => `▶ ${item.text}`)
				: [`▶ ${items.length} 个在跑`, ...items.slice(0, 2).map((item) => item.text), `+${items.length - 2}`];
		// 运行态只在这行说一次。以前还会 patchBar({jobs}) 再写一遍「后台任务1个」，
		// 同一个事实出现在两个位置、单位还不一样（作业 vs 任务），用户当然看不懂。
		// detach 派发在工具返回后仍继续跑：footer 要说清"谁在跑"，不能只报一个总数。
		// 数据源用 board 的在跑行（和右侧 agents 面板同源），名字取账户名，避免 footer 与面板对不上。
		const rows = [...state.boardRows.values()].filter((row) => !row.done);
		// 哪些 run 正在等人回答：面板行据此打 ❓ 标记（footer 只给数字，不说是谁在等）。
		const waitingRuns = new Set((state.questions?.open?.() ?? []).map((q) => q.runId));
		// Capability comes from the active attempt row because the last receipt may belong to another task.
		const names = [
			...new Set(
				rows.map((row) =>
					[
						(row.target ?? row.agent).split(" · ")[0],
						row.transport && describeTransportCapability(row.transport),
						waitingRuns.has(row.id) ? "❓等回答" : "",
					]
						.filter(Boolean)
						.join(" · "),
				),
			),
		];
		// 没有活跃任务但还有作业：要么本目录的作业在收尾（写报告/校验），要么作业属于别的目录。
		// 这两种情况含义完全不同，必须分开说——之前统一叫"别处"，用户根本不知道"别处"是哪儿。
		const localJobs = runningJobs.filter((job) => !job.cwd || job.cwd === ctx?.cwd).length;
		const otherJobs = runningJobs.length - localJobs;
		const background = rows.length
			? `▶ ${rows.length} 个任务在跑 · ${names.slice(0, 3).join(" / ")}${names.length > 3 ? ` +${names.length - 3}` : ""}`
			: localJobs
				? `▶ 这次派发的任务都跑完了，正在收尾（写报告/校验）· ${localJobs} 个批次`
				: otherJobs
					? `▶ 别的目录还有 ${otherJobs} 个派发在跑（/codex jobs 看列表）`
					: "";
		// 页脚的第一职责是「有没有事等人处理」，不是「跑得多热闹」：
		// 有积压问题时只显示待答（运行状态在上方 agents 面板里本来就看得见，
		// 两边都写会让待答提示被运行态挤掉 —— 用户实测反复遇到）。
		const pending = state.questions?.open?.().length ?? 0;
		const attention = pending ? `?${pending} 待答 · ctrl+q` : "";
		const line = attention || [labels.join(" · "), background].filter(Boolean).join(" · ");
		if (typeof ctx?.ui?.setStatus === "function") ctx.ui.setStatus(AGENT_RUN_STATUS_KEY, line || undefined);
		// 渲染完再保证 ticker 在转：时长与"静默 Ns"都靠它推进，detach 派发没有别的触发点。
		if (!ticker && (rows.length || localJobs || otherJobs)) ensureTicker(ctx);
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
		ticker = setInterval(() => {
			// 只要还有"在跑的任务行"或"未结束的作业"就继续刷新：
			// detach 派发不经过 activeTools，旧逻辑下 footer 会一直停在第一帧（用户看到"收尾中"但面板已有 3 个任务）。
			const liveRows = [...state.boardRows.values()].some((row) => !row.done);
			const liveJobs = [...state.jobs.values()].some((job) => job.status === "running" && processAlive(job.ownerPid) !== false);
			if (activeTools.size || liveRows || liveJobs) render(ctx);
			else stopTicker();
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
			const running = [...state.jobs.values()].filter((job) => job.status === "running" && processAlive(job.ownerPid) !== false);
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
