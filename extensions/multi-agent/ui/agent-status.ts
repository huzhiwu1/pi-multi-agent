import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { pickProfile, readCliDefaultModel, resolveModelSpec } from "../core/agents-config.js";
import { processAlive } from "../run/leases.js";
import { patchBar } from "../../status-bar.js";
import { CODEX_EFFORT, CODEX_MODEL, QODER_EFFORT, QODER_MODEL } from "../core/config.js";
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
	const cli = resolved.model ? { model: resolved.model, effort: resolved.effort, source: resolved.source } : readCliDefaultModel(agent, picked.profile.configDir);
	const named = picked.name && picked.name !== agent ? picked.name : "";
	return [agent, named, cli.model ?? "档位未配置", cli.effort ? `effort ${cli.effort}` : ""]
		.filter(Boolean)
		.join(" · ");
}

/**
 * 空闲时的页脚文案。
 *
 * 为什么要有：只有派发期间才显示"谁在跑"的话，footer 在 99% 的时间里是空的——
 * 用户看不出当前用的是哪个 agent、哪个模型、走的哪条传输，也不知道登录是不是被跳过了。
 * 这三件事都是"配错了不会报错、但会一直亏"的东西，值得常驻一行。
 */
export function idleFooter(
	state: ExtensionState,
	env: NodeJS.ProcessEnv = process.env,
	cfg?: AgentsConfig,
): string | undefined {
	const agent: AgentName = "codex";
	const picked = pickProfile(agent, cfg);
	if (picked.error) return undefined;
	const target = describeRunTarget(agent, picked.name, {}, cfg);
	const transport = (picked.profile as { transport?: string }).transport ?? (env.PI_MULTI_AGENT_SDK === "1" ? "sdk" : "exec");
	const skipped = (picked.profile as { loginSkipped?: boolean }).loginSkipped ? " · ⚠未登录" : "";
	return `${target} · ${transport}${skipped}`;
}

export function registerAgentStatus(pi: ExtensionAPI, state: ExtensionState) {
	const activeTools = new Map<string, string>();

	const render = (ctx: any) => {
		// 只数「状态是 running 且进程还活着」的：状态是文件里写死的，Pi 被 kill -9 后会永远停在 running
		const runningJobs = [...state.jobs.values()].filter(
			(job) => job.status === "running" && processAlive(job.ownerPid) !== false,
		);
		const labels = [...activeTools.values()];
		// 后台任务数量交给统一状态栏（status-bar），这里只保留「谁在跑」的简短标签，
		// 避免 footer 出现两处意思相同的话。
		if (runningJobs.length) {
			const local = runningJobs.filter((job) => !job.cwd || job.cwd === ctx?.cwd).length;
			patchBar(ctx, { jobs: local, jobsOther: runningJobs.length - local });
		} else {
			patchBar(ctx, { jobs: 0, jobsOther: 0 });
		}
		if (typeof ctx?.ui?.setStatus === "function") ctx.ui.setStatus(AGENT_RUN_STATUS_KEY, labels.join(" · ") || undefined);
	};

	// 缺 toolCallId 的历史事件用"按 agent 归并"的 key：宁可两个并发委托共享一行，也不要残留一行。
	const toolKey = (entry: { toolCallId?: unknown; input?: { agent?: string } }) =>
		typeof entry?.toolCallId === "string" && entry.toolCallId
			? entry.toolCallId
			: `agent:${entry?.input?.agent === "qoder" ? "qoder" : "codex"}`;

	// 会话开始就把"当前配置"写进 footer；之后每次工具起止都会覆盖它，跑完再落回这一行。
	pi.on("session_start", async (_event, ctx) => {
		const idle = idleFooter(state);
		if (idle) ctx.ui.setStatus(AGENT_RUN_STATUS_KEY, idle);
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		const entry: any = event;
		if (entry?.toolName !== "delegate") return;
		const input: any = entry.input ?? {};
		const agent: AgentName = input.agent === "qoder" ? "qoder" : "codex";
		// 用同一个 key 登记与删除：start 用 `toolCallId ?? agent`、end 用 `toolCallId ?? ""`，
		// 缺 ID 时两边 key 不一致 → 页脚标签会一直挂着不消失。
		activeTools.set(toolKey(entry), describeRunTarget(agent, input.profile, { model: input.model, effort: input.effort }));
		render(ctx);
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		const entry: any = event;
		if (entry?.toolName !== "delegate") return;
		activeTools.delete(toolKey(entry));
		render(ctx);
		if (!activeTools.size) {
			const idle = idleFooter(state);
			if (idle) ctx.ui.setStatus(AGENT_RUN_STATUS_KEY, idle);
		}
	});
}
