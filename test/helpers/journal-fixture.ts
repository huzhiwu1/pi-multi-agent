/**
 * 测试用：往**编排日志**里写一条 settled 事实。
 *
 * 为什么要这个助手：`meta.json` 正在退役，凡是"读 run 摘要/状态"的用例都必须改成
 * "写日志事实"。各测试各写一份 JSONL 字面量，改一次格式就要改十几处——集中在这里，
 * 格式变了只改一个文件。真实格式（commit + entry）由 port 写，这里只造最小合法形状。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export interface JournalFactOptions {
	runId: string;
	name?: string;
	status?: string;
	agent?: string;
	profile?: string;
	startedAt?: number;
	durationMs?: number;
	jobId?: string;
	structured?: unknown;
	/** 会话指针：名字→会话解析（B4「会话只存指针」）读的就是这两个字段。 */
	threadId?: string;
	cwd?: string;
}

export function writeSettledFact(agentDirPath: string, options: JournalFactOptions): void {
	const base = join(agentDirPath, "orchestration", "owner-test", "2026-12-13");
	mkdirSync(base, { recursive: true });
	const data = {
		runId: options.runId,
		kind: "settled",
		seq: 1,
		prevSeq: null,
		at: options.startedAt ?? Date.now(),
		status: options.status ?? "completed",
		agent: options.agent ?? "codex",
		name: options.name ?? options.runId,
		startedAt: options.startedAt ?? Date.now(),
		...(options.profile ? { profile: options.profile } : {}),
		...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
		...(options.jobId ? { jobId: options.jobId } : {}),
		...(options.structured ? { structured: options.structured } : {}),
		...(options.threadId ? { threadId: options.threadId } : {}),
		...(options.cwd ? { cwd: options.cwd } : {}),
	};
	const line = {
		format: 1,
		type: "commit",
		seq: 1,
		writes: [{ type: "entry", value: { kind: "orchestration.dispatch", id: 1, conversationId: 2, data } }],
	};
	appendFileSync(join(base, "main.jsonl"), `${JSON.stringify(line)}\n`);
}
