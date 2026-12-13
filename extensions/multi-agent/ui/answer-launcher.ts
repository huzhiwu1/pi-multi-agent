/**
 * 答复的"发射器"：把 `codex_answer` / 快捷键 / 命令 三条入口统一到**后台作业**。
 *
 * 为什么必须后台：答复要续跑同一个会话，一次可能几分钟。原来直接在工具调用里 `await spawnOne`，
 * 主 agent 就被锁在这一次调用里，用户等其他活全停（反馈原话："codex_answer 为啥需要卡在前台，这不合理"）。
 *
 * 边界：`PI_ALLOW_FOREGROUND=1` 时保留同步语义，供自动化测试断言"答复 → 续跑结果"这条链路。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentName, ExtensionState, RunResult, TaskSpec } from "../core/types.js";
import { startDetachedJob } from "../run/detach-job.js";
import { createCardInserter } from "./run-card.js";
import { questionJobStatus } from "./questions.js";
import { summarize } from "./report.js";

export type AnswerLaunch = (spec: TaskSpec, cwd: string) => Promise<RunResult | { kind: "detached"; jobId: string }>;

export function createAnswerLauncher(options: {
	pi: ExtensionAPI;
	state: ExtensionState;
	spawnOne: (spec: TaskSpec, cwd: string) => Promise<RunResult>;
}): AnswerLaunch {
	const { pi, state, spawnOne } = options;
	return async (spec, cwd) => {
		if (process.env.PI_ALLOW_FOREGROUND === "1") return spawnOne(spec, cwd);
		const started = await startDetachedJob({
			pi,
			state,
			agent: (spec.agent ?? "codex") as AgentName,
			opts: { name: spec.name, task: spec.task, wakeOn: "done" },
			startedAt: Date.now(),
			hasTask: true,
			hasTasks: false,
			// 作业体就是"续跑这一个 spec"：不再重新解析 task/tasks/chain。
			runBatch: async () => [await spawnOne(spec, cwd)],
			runOptions: {},
			summarize,
			questionJobStatus,
			// 续跑同样是"一次派发"，结束后也该有一张存档卡；不传就会静默少一张（已由 DetachedDeps 必填拦住）。
			archiveCard: createCardInserter(pi),
		});
		const jobId = (started.details as { jobId?: string }).jobId;
		// 拿不到 job id（极少见）时退回同步，宁可慢也不要静默丢掉这次答复。
		return jobId ? { kind: "detached" as const, jobId } : spawnOne(spec, cwd);
	};
}
