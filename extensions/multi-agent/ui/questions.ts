import { Type } from "typebox";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentName, ExtensionState, RunResult, SpawnArgs, TaskSpec } from "../core/types.js";
import { KEEP_DAYS, RUNS_DIR } from "../core/config.js";
import { lintDelegateTasks } from "../core/brief-lint.js";
import { answerDecisionQuestion } from "./decision-answer.js";
import { accepted } from "../run/validation.js";
import { parseAgentReport } from "./report.js";

export interface Question {
	questionId: string;
	runId: string;
	threadId: string;
	agent: AgentName;
	question: string;
	context: string;
	nextStep: string;
	createdAt: number;
	expiresAt: number;
	revision: number;
	state: "open" | "answered" | "cancelled";
	/** `decision` = 讨论待裁决（不续跑 agent，作答直接写决策卡）；缺省 = 外部 agent 的提问 */
	kind?: "agent" | "decision";
	/** 待裁决的候选项；作答界面用它做选择器，并自动追加「其他（自己描述）」 */
	options?: string[];
	/** 讨论目录：裁决落盘要知道写哪个 discussion/ */
	discussionDir?: string;
	/** 取消时间：回收测试 fixture / 失效工作目录时写入，便于排查"问题为什么消失" */
	cancelledAt?: number;
	notifiedAt?: number;
	answer?: string;
	answeredAt?: number;
	resumeSpec: TaskSpec;
	worktree?: string;
}
interface QuestionFile {
	schemaVersion: 1;
	runId: string;
	questions: Question[];
}
function read<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8"));
}
function atomic(path: string, data: unknown) {
	const tmp = `${path}.${randomUUID()}.tmp`;
	writeFileSync(tmp, JSON.stringify(data, null, 2));
	renameSync(tmp, path);
}
function createQuestionStore(root: string) {
	const dir = (runId: string) => join(root, runId);
	const path = (runId: string) => join(dir(runId), "questions.json");
	const load = (runId: string): QuestionFile =>
		existsSync(path(runId)) ? read<QuestionFile>(path(runId)) : { schemaVersion: 1, runId, questions: [] };
	const locked = <T>(runId: string, action: () => T): T => {
		const lock = join(dir(runId), ".questions.lock");
		mkdirSync(lock);
		try {
			return action();
		} finally {
			rmdirSync(lock);
		}
	};
	const meta = (runId: string) => read<Record<string, any>>(join(dir(runId), "meta.json"));
	const patch = (runId: string, extra: Record<string, unknown>) => atomic(join(dir(runId), "meta.json"), { ...meta(runId), ...extra });
	const all = (): Question[] => {
		if (!existsSync(root)) return [];
		return readdirSync(root, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && existsSync(path(entry.name)))
			.flatMap((entry) => load(entry.name).questions);
	};
	const current = (q: Question) => {
		// 待裁决不续跑 agent，也没有 thread/meta 参与判定：它的"还新鲜吗"只看讨论本身，
		// 用 meta 去判会把它从待答列表里误删（讨论 run 的 meta 可能已被回收）。
		if (q.kind === "decision") return existsSync(q.discussionDir ? join(q.discussionDir, "manifest.json") : path(q.runId));
		let m: Record<string, any>;
		try {
			m = meta(q.runId);
		} catch {
			return false;
		}
		// A stale question must not resume a thread after a newer revision or run transition.
		return m.status === "awaiting" && m.questionRevision === q.revision && m.threadId === q.threadId;
	};
	// Keep expired questions out of the answerable list even when their run still awaits input.
	// 最久没答的排最前：新问题不断进来时，老问题不该被淹没（选择器只显示前几条时尤其重要）。
	// cwd 已失效的问题一律不列：选中它只会得到「不是可访问目录」（实测踩过——测试 fixture
	// 的临时目录被删后，假问题仍挂在真实列表里，用户按 ctrl+q 选中就报错）。
	const usable = (q: Question) => {
		const cwd = q.resumeSpec?.cwd;
		return typeof cwd !== "string" || existsSync(cwd);
	};
	const open = () =>
		all()
			.filter((q) => q.state === "open" && q.expiresAt > Date.now() && current(q) && usable(q))
			.sort((a, b) => a.createdAt - b.createdAt);
	const listing = () =>
		open()
			.map((q) => `${q.questionId}  run=${q.runId}  revision=${q.revision}\n    ${q.question}`)
			.join("\n") || "（无可用 questionId）";
	return { dir, path, load, locked, meta, patch, all, current, open, listing };
}
// Keep the manifest consistent with the visible run status for later continuations.
function settleDag(results: RunResult[]) {
	for (const ref of new Set(results.map((r) => r.dagManifestRef).filter((ref): ref is string => !!ref))) {
		const manifest = read<{ nodes: { id: string; status: string }[] }>(ref);
		for (const result of results) {
			// Match by task ID so parallel branches retain their own outcomes.
			const node = manifest.nodes.find((item) => item.id === result.taskId);
			if (node)
				node.status =
					result.status === "awaiting"
						? "awaiting"
						: accepted(result)
							? "accepted"
							: result.status === "skipped"
								? "blocked"
								: "failed";
		}
		atomic(ref, manifest);
	}
}
function recoverQuestions(root: string) {
	const { dir, meta, patch } = createQuestionStore(root);
	if (!existsSync(root)) return;
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory() || !existsSync(join(dir(entry.name), "meta.json"))) continue;
		const m = meta(entry.name);
		if (m.status !== "running") continue;
		let alive = false;
		for (const pid of m.pid ? [m.pid] : [m.ownerPid]) {
			if (!Number.isInteger(pid) || pid <= 0) continue;
			try {
				process.kill(pid, 0);
				alive = true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EPERM") alive = true;
			}
		}
		if (!alive) patch(entry.name, { status: "orphaned" });
	}
	// 顺手回收"工作目录已不存在"的问题：它们永远派不出去，留着只会污染待答列表。
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const file = join(root, entry.name, "questions.json");
		if (!existsSync(file)) continue;
		try {
			const data = JSON.parse(readFileSync(file, "utf8")) as QuestionFile;
			let changed = false;
			for (const q of data.questions ?? []) {
				const cwd = q.resumeSpec?.cwd;
				if (q.state === "open" && typeof cwd === "string" && !existsSync(cwd)) {
					q.state = "cancelled";
					q.cancelledAt = Date.now();
					changed = true;
				}
			}
			if (changed) writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
		} catch {
			/* 坏文件交给 recover 之外的路径处理，这里不阻塞其它 run */
		}
	}
}
export function createQuestions(root = process.env.PI_CODEX_RUNS_DIR ?? RUNS_DIR) {
	// 默认根在**调用时**读环境：模块级常量在 import 时就算死了，单跑某个测试文件
	// （不经 scripts/test.mjs 设 env）会把 fixture 写进真实的 ~/.pi/agent/codex-runs。
	// 实测后果：52 个 `Which option?` 测试假问题挂在用户的待答列表里。
	const { dir, path, load, locked, meta, patch, all, current, open, listing } = createQuestionStore(root);
	/** 提问只依赖这几个字段：exec 的 settle 与 app-server 的编排层都要能直接调。 */
	type QuestionContext = Pick<SpawnArgs, "agent" | "cwd" | "questionTask" | "questionWorktree">;
	function finish(result: RunResult, args: QuestionContext) {
		// Only a normally exited agent can ask for input. Transport/cancel precedence stays intact.
		if (result.status !== "completed") return;
		result.structured = parseAgentReport(result.lastMessage);
		const report = result.structured;
		// partial 也要能提问：模型做完了能做的、卡在缺一个输入时，习惯报
		// `status: "partial"` + blocker（实测 a-share 的 research-eval 任务：
		// 347 笔结算已完成，只缺冻结 bundle 路径，却因为报 partial 被直接判 failed，
		// 用户的答复等于白给）。判据必须是"有没有说清卡点"，而不是状态枚举的字面值。
		const knowsBlocker = report?.status === "blocked" || report?.status === "partial";
		if (
			!knowsBlocker ||
			typeof report.blocker !== "string" ||
			!report.blocker.trim() ||
			typeof report.nextStep !== "string" ||
			!report.nextStep.trim()
		)
			return;
		if (!result.threadId) {
			result.status = "failed";
			result.retryable = false;
			result.error = "人工问题缺 threadId，拒绝恢复；可用 questionId：" + listing();
			return;
		}
		try {
			const q = locked(result.id, () => {
				const file = load(result.id);
				const last = file.questions.at(-1);
				if (last?.state === "open" && last.question === report.blocker && last.threadId === result.threadId) return last;
				for (const previous of file.questions) if (previous.state === "open") previous.state = "cancelled";
				const revision = (last?.revision ?? 0) + 1;
				const questionId = `q-${createHash("sha256").update(`${result.id}:${revision}:${report.blocker}`).digest("hex").slice(0, 20)}`;
				const question: Question = {
					questionId,
					runId: result.id,
					threadId: result.threadId!,
					agent: args.agent,
					question: report.blocker!,
					context: `${report.summary ?? ""}\n${report.report ?? ""}`.slice(0, 2000),
					nextStep: report.nextStep!,
					createdAt: Date.now(),
					expiresAt: Date.now() + KEEP_DAYS * 86400_000,
					revision,
					state: "open",
					resumeSpec: { ...(args.questionTask ?? { task: "继续原任务", cwd: args.cwd }), answer: undefined },
					worktree: args.questionWorktree,
				};
				file.questions.push(question);
				atomic(path(result.id), file);
				return question;
			});
			result.questionId = q.questionId;
			result.questionRevision = q.revision;
			result.status = "awaiting";
		} catch (error) {
			result.status = "failed";
			result.bridgeError = `question persistence failed: ${error}`;
			result.error = result.bridgeError;
		}
	}
	function consume(
		ref: string,
		answer: string,
		expectedRevision?: number,
		validate?: (spec: TaskSpec) => string[] | undefined,
	): TaskSpec {
		try {
			const matches = all().filter((q) => q.questionId === ref || q.runId === ref);
			const selected = matches.at(-1);
			if (!selected) throw new Error("问题不存在");
			return locked(".", () =>
				locked(selected.runId, () => {
					const file = load(selected.runId);
					const q = file.questions.find((item) => item.questionId === selected.questionId)!;
					if (q.state !== "open") throw new Error(`问题已 ${q.state}，答复只允许消费一次`);
					if (!q.threadId) throw new Error("缺 threadId，拒绝恢复");
					if (q.expiresAt <= Date.now()) throw new Error("问题已过期");
					if ((expectedRevision !== undefined && q.revision !== expectedRevision) || !current(q))
						throw new Error("revision 已过期或 run 不处于 awaiting");
					for (const entry of readdirSync(root, { withFileTypes: true })) {
						if (!entry.isDirectory() || entry.name === q.runId || !existsSync(join(dir(entry.name), "meta.json"))) continue;
						const other = meta(entry.name);
						if (other.threadId === q.threadId && ["running", "enqueued"].includes(other.status))
							throw new Error("同 thread 已有运行中/排队的答复");
					}
					const oneLine = answer.replace(/\s+/g, " ").trim();
					if (!oneLine) throw new Error("答复不能为空");
					// Resume against the original worktree so the answer sees the changes that prompted the question.
					const spec: TaskSpec = {
						...q.resumeSpec,
						resume: q.threadId,
						worktree: false,
						answer: {
							runId: q.runId,
							revision: q.revision,
							worktree: q.worktree,
							prompt: `继续上一次未完成的同一任务：你已有完整上下文，不要重读仓库或 brief。人工答复（${q.questionId} revision=${q.revision}）：${oneLine}。按原 brief 第 7 / 7.1 节交付最终答复。`,
						},
					};
					// 预检在**落盘之前**跑：拒绝时必须把问题留在 open 状态，否则这条答复就永久丢了。
					const problems = validate?.(spec);
					if (problems?.length) throw new Error(`答复无法派发：\n${problems.join("\n")}`);
					// Consume only after preflight so a rejected continuation leaves the revision usable.
					q.state = "answered";
					q.answer = oneLine;
					q.answeredAt = Date.now();
					atomic(path(q.runId), file); // Consume before enqueue: crashes never replay an answer.
					// Record which revision owns the continuation before handing it to the caller.
					patch(q.runId, { status: "enqueued", answerRevision: q.revision });
					return spec;
				}),
			);
		} catch (error) {
			throw new Error(`${error instanceof Error ? error.message : error}；可用 questionId：\n${listing()}`);
		}
	}
	function renderNotification(result: RunResult, render: (notice: string) => string): string {
		if (result.status !== "awaiting" || !result.questionId) return render("");
		return locked(result.id, () => {
			const file = load(result.id);
			const question = file.questions.find((item) => item.questionId === result.questionId);
			if (!question || question.notifiedAt || question.state !== "open") return render("");
			const notice = `待人工回答 ${question.questionId} (revision=${question.revision})：${question.question}\n/codex answer ${question.questionId} <answer>`;
			const text = render(notice);
			if (text.trim() && text.includes(notice)) {
				question.notifiedAt = Date.now();
				atomic(path(result.id), file);
			}
			return text;
		});
	}
	function claimNotifications(results: RunResult[]): string {
		return results
			.map((result) => renderNotification(result, (notice) => notice))
			.filter(Boolean)
			.join("\n");
	}
	/**
	 * 登记一条「待裁决」：它必须落盘（而不是只存在内存里），否则重启后没人知道有东西等人拍板。
	 * 与 agent 提问共用同一个 questions.json：`/codex answer`、ctrl+q、footer 计数因此自动生效。
	 */
	function askDecision(input: { runId: string; question: string; options: string[]; discussionDir: string; context?: string }): Question {
		// 讨论目录可能比 run 目录先就位（例如从磁盘恢复的讨论），这里补一次 mkdir：
		// locked() 会在这个目录下建 .questions.lock，父目录不存在就直接 ENOENT。
		mkdirSync(dir(input.runId), { recursive: true });
		return locked(input.runId, () => {
			const file = load(input.runId);
			for (const previous of file.questions) if (previous.state === "open") previous.state = "cancelled";
			const revision = (file.questions.at(-1)?.revision ?? 0) + 1;
			const question: Question = {
				questionId: `d-${createHash("sha256").update(`${input.runId}:${revision}:${input.question}`).digest("hex").slice(0, 20)}`,
				runId: input.runId,
				threadId: "",
				agent: "codex",
				kind: "decision",
				options: input.options,
				discussionDir: input.discussionDir,
				question: input.question,
				context: input.context ?? "",
				nextStep: "选一个候选，或用「其他（自己描述）」写下你的决定",
				createdAt: Date.now(),
				expiresAt: Date.now() + KEEP_DAYS * 86400_000,
				revision,
				state: "open",
				resumeSpec: { task: "（讨论待裁决）", cwd: input.discussionDir },
			};
			file.questions.push(question);
			atomic(path(input.runId), file);
			return question;
		});
	}

	/** 只读查一条问题（不消费）：answerQuestion 用它判断"这是待裁决还是 agent 提问"。 */
	function peek(ref: string): Question | undefined {
		const key = ref.trim();
		return all().find((question) => question.questionId === key && question.state === "open");
	}

	/** 把一条问题标成已答（不派发）：待裁决走这条，决策卡由调用方落盘。 */
	function markAnswered(ref: string, answer: string): Question | undefined {
		const key = ref.trim();
		const hit = all().find((question) => question.questionId === key && question.state === "open");
		if (!hit) return undefined;
		locked(hit.runId, () => {
			const file = load(hit.runId);
			const target = file.questions.find((question) => question.questionId === hit.questionId);
			if (target && target.state === "open") {
				target.state = "answered";
				target.answer = answer;
				target.answeredAt = Date.now();
				atomic(path(target.runId), file);
			}
		});
		return hit;
	}

	return {
		finish,
		consume,
		open,
		listing,
		claimNotifications,
		renderNotification,
		recover: () => recoverQuestions(root),
		settleDag,
		askDecision,
		peek,
		markAnswered,
	};
}
export type Questions = ReturnType<typeof createQuestions>;

/**
 * 回答一个 awaiting 问题并续跑同一会话。
 *
 * 命令与工具共用这一段：消费粒度（consume 先于 enqueue）和 job 状态回写必须同一处，
 * 否则 /codex answer 与 codex_answer 会出现两套不同的丢失/重放行为。
 * 与 agent 无关：codex / qoder 的结果都经过同一 `launch`，qoder 的 SDK 也支持 resume。
 */
export async function answerQuestion(
	questions: Questions,
	state: ExtensionState,
	ref: string,
	answer: string,
	cwd: string,
	launch: (spec: TaskSpec, cwd: string) => Promise<RunResult>,
): Promise<RunResult> {
	questions.recover();
	// 待裁决不派发 agent：人的回答直接写决策卡（decidedBy=user），校验不过则保持 open。
	const pending = questions.peek(ref);
	if (pending?.kind === "decision") return answerDecisionQuestion(questions, pending, answer);
	const spec = questions.consume(ref, answer, undefined, (candidate) => lintDelegateTasks([candidate], cwd).errors);
	const result = await launch(spec, cwd);
	const job = spec.jobId ? state.jobs.get(spec.jobId) : undefined;
	if (job) {
		job.results = job.results.map((r) => (r.id === result.id ? result : r));
		job.status = questionJobStatus(job.results);
		job.finishedAt = Date.now();
	}
	return result;
}

/**
 * codex_answer 工具：给主 agent 一条自己能走的回答通道。
 *
 * 为什么要有它：awaiting 原本只暴露为 `/codex answer` 斜杠命令，而那只有人能敲。
 * 主 agent 看到 blocker 也只能建议用户去答——与「先自己答，答不了再问用户」相反。
 */
export function registerAnswerTool(pi: ExtensionAPI, state: ExtensionState, launch: (spec: TaskSpec, cwd: string) => Promise<RunResult>) {
	const questions = state.questions;
	if (!questions) return;
	pi.registerTool({
		name: "codex_answer",
		label: "Answer a waiting external agent",
		description:
			"Answer a question from an external agent that stopped in `awaiting`, then resume its session with your answer (works for codex and qoder). Get the question id from codex_job or a receipt. Answer it yourself when the repo or the user's instructions already determine it; ask the user only for decisions that are theirs.",
		promptSnippet: "Answer an awaiting external agent and resume its session",
		promptGuidelines: [
			"Use codex_answer for questions you can settle from the repo or the current request; ask the user when the decision is a product tradeoff, destructive change, or external constraint.",
			"Use codex_answer with the question id from codex_job; the answer is delivered verbatim to the waiting agent, so state the decision, not the reasoning.",
		],
		parameters: Type.Object({
			question_id: Type.String({ description: "Question id or run id (from codex_job / receipt)" }),
			answer: Type.String({ description: "The decision, delivered verbatim to the waiting agent" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = await answerQuestion(questions, state, params.question_id, params.answer, ctx.cwd ?? process.cwd(), launch);
			const notice = questions.claimNotifications([result]);
			return {
				content: [
					{
						type: "text" as const,
						text: notice || `${result.id}: ${result.status}\n${result.error ?? result.structured?.summary ?? ""}`,
					},
				],
				details: { status: result.status },
			};
		},
	});
}

/**
 * 选一个待答问题：一个就直接用，多个让用户挑。
 *
 * 为什么不要求用户记 questionId：footer 只写了「?N 待回答」，人回来时多半已经忘了 id；
 * 让他从问题原文里认，比让他翻 /codex log 找 20 位哈希现实。
 */

export function questionJobStatus(results: RunResult[]): "done" | "failed" | "awaiting" {
	// Awaiting settles the current dispatch with a continuation available to the caller.
	// DAG descendants blocked solely by that pause must not make the whole job fail.
	const waiting = new Set(results.filter((r) => r.status === "awaiting").map((r) => r.taskId));
	let changed = true;
	while (changed) {
		changed = false;
		for (const r of results)
			// Require every blocker to be waiting so mixed failures stay visible.
			if (r.blockedBy?.length && r.blockedBy.every((id) => waiting.has(id)) && !waiting.has(r.taskId)) {
				waiting.add(r.taskId);
				changed = true;
			}
	}
	// A failure unrelated to a pending answer still takes precedence over the waiting branch.
	if (results.some((r) => r.status !== "completed" && r.status !== "awaiting" && !(r.taskId && waiting.has(r.taskId)))) return "failed";
	return results.some((r) => r.status === "awaiting") ? "awaiting" : "done";
}

/**
 * ask_user 工具：主 agent 把「只有人能定」的问题问出来，并等到答复。
 *
 * 为什么要有它：外部 agent 的问题里混着两类——一类主 agent 查代码就能定（codex_answer），
 * 另一类是产品取舍/外部约束，只能问人。没有这个工具时，主 agent 只能把问题贴在回复里
 * 等用户下次开口，awaiting 的 run 就干等着（实测：一次派发要等用户自己发现）。
 *
 * 取消（undefined）必须显式区分：不能把「用户没答」当成答案转给外部 agent。
 */
/** 选择器里永远追加的"自己描述"出口。集中一处，测试与讨论裁决共用同一个字符串。 */
export const OTHER_OPTION = "其他（自己描述）";

export function registerAskUserTool(pi: ExtensionAPI, state: ExtensionState) {
	if (!state.questions) return;
	pi.registerTool({
		name: "ask_user",
		label: "Ask the user a question",
		description:
			"Ask the user a question and wait for the answer. Use it when an external agent's question cannot be settled from the repo or the user's instructions (product tradeoffs, external constraints, credentials). Then pass the answer to codex_answer.",
		promptSnippet: "Ask the user when a decision is theirs",
		promptGuidelines: ["Ask the user only after trying the repo, docs and prior receipts; then relay the answer with codex_answer."],
		parameters: Type.Object({
			question: Type.String({ description: "What you need the user to decide, in one question" }),
			options: Type.Optional(Type.Array(Type.String(), { description: "Optional choices; shown as a picker" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			// 选项里永远追加「其他（自己描述）」：待裁决的问题常常"选项都不完全对"，
			// 只给固定选项会逼用户选一个最接近的，等于替他把取舍做掉（讨论场景尤其明显）。
			const picked = params.options?.length
				? await ctx.ui.select(params.question, [...params.options, OTHER_OPTION])
				: await ctx.ui.input(params.question);
			const typed = picked === OTHER_OPTION ? await ctx.ui.input(`${params.question}\n（自己描述你的决定）`) : picked;
			const answer = typed?.trim();
			if (!answer) {
				// 显式区分取消：这条回给模型的是「没拿到答案」，它不能拿它去 codex_answer。
				return {
					content: [
						{
							type: "text" as const,
							text: "用户没有回答（取消或不作答）。不要把这个当答案转给外部 agent；保留 awaiting 并说明卡点。",
						},
					],
					details: { answered: false },
				};
			}
			return { content: [{ type: "text" as const, text: answer }], details: { answered: true } };
		},
	});
}
