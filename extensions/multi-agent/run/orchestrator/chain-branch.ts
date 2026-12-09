/**
 * chain 派发：同一条 thread 上顺序跑多步，`{previous}` 注入上一步的结论。
 *
 * 为什么单独成文件：orchestrator.ts 已到 eslint 的 max-lines 边界（编排核心，反复
 * 拆分过两轮）。这一段只依赖「派发函数 + 会话登记」，与编排的其余部分没有共享状态，
 * 搬出来不改变调用顺序。
 *
 * 契约：调用方给一个 `spawn(spec, id)`，并且已经做过 tagged（jobId 注入）；
 * 本文件只负责步序、`{previous}` 替换与 thread 登记。
 */
import { resolve } from "node:path";
import type { RunResult, TaskSpec } from "../../core/types.js";
import { resolveDispatchIntent } from "../../core/sandbox.js";
import { skipResult } from "../report.js";
import { loadThreads, saveThreads } from "../../store/runs.js";

export async function runChain(args: {
	chain: TaskSpec[];
	name?: string;
	batchId?: string;
	baseCwd: string;
	spawn: (spec: TaskSpec) => Promise<RunResult>;
}): Promise<RunResult[]> {
	const { chain, name, baseCwd, spawn } = args;
	const out: RunResult[] = [];
	let prev = "";
	for (const [i, step] of chain.entries()) {
		const dispatchIntent = resolveDispatchIntent(step.sandbox ?? chain[0].sandbox, Boolean(step.planOnly));
		if (!dispatchIntent.ok) {
			out.push(skipResult(step.name ?? `chain-${i + 1}`, dispatchIntent.error));
			break;
		}
		const spec: TaskSpec = {
			...step,
			name: step.name ?? `chain-${i + 1}`,
			task: step.task.replace(/\{previous\}/g, prev),
			resume: i === 0 ? step.resume : out[i - 1]?.threadId,
			cwd: step.cwd ?? chain[0].cwd,
			sandbox: dispatchIntent.intent.sandbox,
			planOnly: dispatchIntent.intent.planOnly,
		};
		const result = await spawn(spec);
		out.push(result);
		prev = result.lastMessage || prev;
		if (result.status !== "completed") break;
	}
	const last = out[out.length - 1];
	if (name && last?.threadId) {
		const registry = loadThreads();
		const runs = registry[name]?.threadId === last.threadId ? registry[name].runs : 0;
		registry[name] = {
			threadId: last.threadId,
			cwd: resolve(baseCwd, chain[0].cwd ?? "."),
			sandbox: chain[0].sandbox ?? "workspace",
			lastActiveAt: Date.now(),
			runs: runs + 1,
		};
		saveThreads(registry);
	}
	return out;
}
