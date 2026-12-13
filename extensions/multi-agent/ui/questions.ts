/**
 * 提问通道：编排日志负责持久化，内存缓存负责 footer / 快捷键等同步读端。
 * 所有改变状态的操作都先提交日志再改缓存；答复由端口在锁内认领，避免双会话重复消费。
 * 本模块只写 DAG manifest：run 的会话归属与活跃度一律从真源读（attempt.json / 回执），
 * 不写 meta.json（C2 已退役），也不创建 questions.json 或自己的文件锁。
 */
import { Type } from "typebox";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentName, ExtensionState, RunResult, SpawnArgs, TaskSpec } from "../core/types.js";
import { journalStateToQuestionFields, toAskedFacts, type QuestionFacts, type QuestionState } from "../orchestration/question-journal.js";
import { KEEP_DAYS, RUNS_DIR } from "../core/config.js";
import { readIdentity } from "../core/run-identity.js";
import { readReceipt } from "../store/receipt.js";
import { judgeLiveness } from "../store/run-liveness.js";
import { lintDelegateTasks } from "../core/brief-lint.js";
import { classifyQuestionOwner } from "../core/question-owner.js";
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
	kind?: "agent" | "decision";
	owner?: "pi" | "user";
	options?: string[];
	discussionDir?: string;
	cancelledAt?: number;
	notifiedAt?: number;
	answer?: string;
	answeredAt?: number;
	resumeSpec: TaskSpec;
	worktree?: string;
}

export interface QuestionDependencies {
	ensure(): Promise<void>;
	write(facts: readonly QuestionFacts[]): Promise<void>;
	claim(runId: string, questionId: string, answer: string): Promise<{ readonly claimed: boolean }>;
	hydrate(): Promise<readonly QuestionState[]>;
}

function read<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8"));
}
function atomic(path: string, data: unknown) {
	const temporary = `${path}.${randomUUID()}.tmp`;
	writeFileSync(temporary, JSON.stringify(data, null, 2));
	renameSync(temporary, path);
}
// 映射本身在 journal 侧（它解读的是日志的数据结构）；这里只做 AgentName/TaskSpec 的类型收窄。
const fromJournal = (state: QuestionState): Question => journalStateToQuestionFields(state, KEEP_DAYS) as unknown as Question;

// Keep the manifest consistent with the visible run status for later continuations.
function settleDag(results: RunResult[]) {
	for (const ref of new Set(results.map((result) => result.dagManifestRef).filter((ref): ref is string => !!ref))) {
		const manifest = read<{ nodes: { id: string; status: string }[] }>(ref);
		for (const result of results) {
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

export function createQuestions(root = process.env.PI_CODEX_RUNS_DIR ?? RUNS_DIR, deps: QuestionDependencies) {
	// 缓存归会话服务所有，不做模块级单例；会话释放后整棵 Map 可回收。
	const cache = new Map<string, Question>();
	const pendingWrites = new Set<Promise<unknown>>();
	const notificationClaims = new Set<string>();
	/**
	 * 这条 run 现在挂的是哪个会话。
	 *
	 * 顺序与 `core/resume-run.ts` 一致（同一事实不许两种读法）：attempt.json 是派发期唯一在场的
	 * 载体，codex 在结算时才知道 threadId，所以回退到回执证据。meta.json 已退役，不再读。
	 */
	const sessionId = (runId: string): string | undefined => {
		const dir = join(root, runId);
		return readIdentity(dir)?.threadId ?? readReceipt(dir)?.evidence?.threadId;
	};
	/**
	 * 同一个 thread 是否已被一个**还活着**的 run 占用。
	 *
	 * 只用身份文件 + pid 判活（不折叠日志）：这里要的只是「另一轮正在写这个会话」这一件事，
	 * 全量折叠会让每次答复都扫一遍历史。原先还认 meta.status==="enqueued"，而那个标记只由
	 * 本模块自己写（C2 后无人写也无人读）；真正的并发保护来自端口在锁内 claim。
	 */
	const heldByLiveRun = (runId: string): boolean => {
		const identity = readIdentity(join(root, runId));
		if (identity?.status !== "running") return false;
		return (
			judgeLiveness({
				host: hostname(),
				attempt: { status: identity.status, ownerPid: identity.ownerPid },
			}).state === "alive"
		);
	};
	const track = <T>(work: Promise<T>): Promise<T> => {
		pendingWrites.add(work);
		void work.finally(() => pendingWrites.delete(work)).catch(() => undefined);
		return work;
	};
	// Hydration starts immediately so normal UI reads converge without an explicit startup hook.
	// Until it settles, synchronous reads intentionally expose the accepted empty startup window.
	// A rejected hydration stays rejected: later writes must not mistake an unreadable journal for an empty one.
	const hydration = track(
		(async () => {
			// 先让出一个微任务：`createQuestions` 是在 `app/state.ts` 的 `state` 字面量里调用的，
			// 而 deps.ensure 会同步读 `state`。构造期直接调它 = ReferenceError: Cannot access 'state'
			// before initialization（实测 2026-12-13 两个外派任务都因此报 question persistence failed）。
			// 微任务在当前同步段跑完之后才执行，那时 state 已经赋值。
			await Promise.resolve();
			await deps.ensure();
			for (const state of await deps.hydrate()) cache.set(state.questionId, fromJournal(state));
		})(),
	);
	// 失败必须留痕（评审 2026-12-13）：以前这里 `void hydration.catch(() => undefined)` 把错误吞掉，
	// 于是"日志读不出来"和"真的没有问题在等"在 UI 上完全同形——用户永远看不到有题在等。
	// 现在把原因存下来，由 listing()/hydrationFailure() 暴露给 /codex status 与页脚。
	let hydrationError: string | undefined;
	void hydration.catch((error: unknown) => {
		hydrationError = error instanceof Error ? error.message : String(error);
	});
	async function ready(): Promise<void> {
		await hydration;
		while (pendingWrites.size > 0) await Promise.all([...pendingWrites]);
	}
	const current = (question: Question) => {
		if (question.kind === "decision") return existsSync(join(question.discussionDir ?? "", "manifest.json"));
		// 同一 run 有更晚 revision 的问题（不论它还开着还是已被取消）⇒ 这条已被取代。
		// 原判据读的是 meta.questionRevision，而它写的正是「这个 run 最后一条提问的 revision」，
		// 账本本身就是那份事实的真源（meta 退役后不再需要第二份）。
		const superseded = [...cache.values()].some((other) => other.runId === question.runId && other.revision > question.revision);
		// 会话没换过才算同一现场：换新会话（already open 恢复）后旧问题的上文已不存在。
		return !superseded && sessionId(question.runId) === question.threadId;
	};
	const usable = (question: Question) => typeof question.resumeSpec?.cwd !== "string" || existsSync(question.resumeSpec.cwd);
	const open = () =>
		[...cache.values()]
			.filter((question) => question.state === "open" && question.expiresAt > Date.now() && current(question) && usable(question))
			.sort((left, right) => left.createdAt - right.createdAt);
	const listing = () => {
		const rows = open().map(
			(question) => `${question.questionId}  run=${question.runId}  revision=${question.revision}\n    ${question.question}`,
		);
		if (rows.length) return rows.join("\n");
		// 空列表要区分两种情况：真的没有待答 vs 账本读不出来（后者绝不能说"没有"）
		return hydrationError ? `⚠️ 提问通道不可用：${hydrationError}` : "（无可用 questionId）";
	};
	/** 供 footer / 状态视图判断"空列表是不是真的空"（undefined = 正常）。 */
	const hydrationFailure = () => hydrationError;
	/**
	 * 顺序就是耐久性本身：**先提交日志，成功后才改缓存**。
	 * 反过来（先改缓存再写日志）在端口拒绝时会留下"界面显示已答复、账本里没有"的假状态，
	 * 重启后答复消失、任务却已经按答复派发过——这类错最难查。
	 */
	async function write(facts: readonly QuestionFacts[], apply: () => void): Promise<void> {
		const work = deps.write(facts).then(apply);
		// `.then(apply)` 是耐久性顺序本身：端口拒绝时缓存必须保留旧状态，让调用方能重试。
		track(work);
		await work;
	}

	type QuestionContext = Pick<SpawnArgs, "agent" | "cwd" | "questionTask" | "questionWorktree">;
	async function finish(result: RunResult, args: QuestionContext): Promise<void> {
		if (result.status !== "completed") return;
		result.structured = parseAgentReport(result.lastMessage);
		const report = result.structured;
		const knowsBlocker = report?.status === "blocked" || report?.status === "partial";
		if (!knowsBlocker || !report.blocker?.trim() || !report.nextStep?.trim()) return;
		if (!result.threadId) {
			result.status = "failed";
			result.retryable = false;
			result.error = "人工问题缺 threadId，拒绝恢复；可用 questionId：" + listing();
			return;
		}
		try {
			await ready();
			const previous = [...cache.values()].filter((question) => question.runId === result.id).sort((a, b) => a.revision - b.revision);
			const last = previous.at(-1);
			if (last?.state === "open" && last.question === report.blocker && last.threadId === result.threadId) {
				result.questionId = last.questionId;
				result.questionRevision = last.revision;
				result.status = "awaiting";
				return;
			}
			const cancelled = previous.filter((question) => question.state === "open");
			const revision = (last?.revision ?? 0) + 1;
			const question: Question = {
				questionId: `q-${createHash("sha256").update(`${result.id}:${revision}:${report.blocker}`).digest("hex").slice(0, 20)}`,
				runId: result.id,
				threadId: result.threadId,
				agent: args.agent,
				question: report.blocker,
				context: `${report.summary ?? ""}\n${report.report ?? ""}`.slice(0, 2000),
				nextStep: report.nextStep,
				createdAt: Date.now(),
				expiresAt: Date.now() + KEEP_DAYS * 86400_000,
				revision,
				state: "open",
				owner: classifyQuestionOwner(report.blocker),
				resumeSpec: { ...(args.questionTask ?? { task: "继续原任务", cwd: args.cwd }), answer: undefined },
				worktree: args.questionWorktree,
			};
			const facts: QuestionFacts[] = [
				...cancelled.map((item) => ({
					runId: item.runId,
					questionId: item.questionId,
					kind: "cancelled" as const,
					reason: "replaced-by-newer-question",
				})),
				{ ...toAskedFacts(question), kind: "asked" },
			];
			await write(facts, () => {
				for (const item of cancelled) cache.set(item.questionId, { ...item, state: "cancelled", cancelledAt: Date.now() });
				cache.set(question.questionId, question);
			});
			result.questionId = question.questionId;
			result.questionRevision = question.revision;
			result.status = "awaiting";
		} catch (error) {
			result.status = "failed";
			result.bridgeError = `question persistence failed: ${error}`;
			result.error = result.bridgeError;
		}
	}

	async function consume(
		ref: string,
		answer: string,
		expectedRevision?: number,
		validate?: (spec: TaskSpec) => string[] | undefined,
	): Promise<TaskSpec> {
		try {
			await ready();
			const matches = [...cache.values()].filter((question) => question.questionId === ref || question.runId === ref);
			const selected = matches.at(-1);
			if (!selected) throw new Error("问题不存在");
			if (selected.state !== "open") throw new Error(`问题已 ${selected.state}，答复只允许消费一次`);
			if (!selected.threadId) throw new Error("缺 threadId，拒绝恢复");
			if (selected.expiresAt <= Date.now()) throw new Error("问题已过期");
			if ((expectedRevision !== undefined && selected.revision !== expectedRevision) || !current(selected))
				throw new Error("revision 已过期或 run 不处于 awaiting");
			for (const entry of readdirSync(root, { withFileTypes: true })) {
				if (!entry.isDirectory() || entry.name === selected.runId) continue;
				if (sessionId(entry.name) === selected.threadId && heldByLiveRun(entry.name))
					throw new Error("同 thread 已有运行中/排队的答复");
			}
			const oneLine = answer.replace(/\s+/g, " ").trim();
			if (!oneLine) throw new Error("答复不能为空");
			const spec: TaskSpec = {
				...selected.resumeSpec,
				resume: selected.threadId,
				worktree: false,
				answer: {
					runId: selected.runId,
					revision: selected.revision,
					worktree: selected.worktree,
					prompt: `继续上一次未完成的同一任务：你已有完整上下文，不要重读仓库或 brief。人工答复（${selected.questionId} revision=${selected.revision}）：${oneLine}。按原 brief 第 7 / 7.1 节交付最终答复。`,
				},
			};
			const problems = validate?.(spec);
			if (problems?.length) throw new Error(`答复无法派发：\n${problems.join("\n")}`);
			// 端口在锁内重新判 open；本地 ready() 不能替代跨 Pi 会话的认领。
			const claim = track(deps.claim(selected.runId, selected.questionId, oneLine));
			if (!(await claim).claimed) throw new Error("问题已被另一会话答复或取消");
			cache.set(selected.questionId, { ...selected, state: "answered", answer: oneLine, answeredAt: Date.now() });
			// 不再往 run 目录补一个 "enqueued" 标记：答复的消费事实在账本（claim 成功即已落盘），
			// 而"这条 run 正在跑"由 attempt.json 在派发开始后自己说。
			return spec;
		} catch (error) {
			throw new Error(`${error instanceof Error ? error.message : error}；可用 questionId：\n${listing()}`);
		}
	}

	function renderNotification(result: RunResult, render: (notice: string) => string): string {
		if (result.status !== "awaiting" || !result.questionId) return render("");
		const question = cache.get(result.questionId);
		if (!question || question.notifiedAt || question.state !== "open" || notificationClaims.has(question.questionId)) return render("");
		const notice = `待人工回答 ${question.questionId} (revision=${question.revision})：${question.question}\n/codex answer ${question.questionId} <answer>`;
		const text = render(notice);
		if (text.trim() && text.includes(notice)) {
			// UI 渲染不能改成异步，所以只把通知事实挂进 ready() 的在飞写集合。
			// notificationClaims 在提交前就去重；notifiedAt 则仍等提交成功，失败允许下次重试通知。
			notificationClaims.add(question.questionId);
			const work = deps
				.write([{ runId: question.runId, questionId: question.questionId, kind: "notified" }])
				.then(() => {
					const latest = cache.get(question.questionId);
					if (latest) latest.notifiedAt = Date.now();
				})
				.catch(() => undefined)
				.finally(() => notificationClaims.delete(question.questionId));
			track(work);
		}
		return text;
	}
	const claimNotifications = (results: RunResult[]) =>
		results
			.map((result) => renderNotification(result, (notice) => notice))
			.filter(Boolean)
			.join("\n");

	async function askDecision(input: {
		runId: string;
		question: string;
		options: string[];
		discussionDir: string;
		context?: string;
	}): Promise<Question> {
		await ready();
		const previous = [...cache.values()].filter((question) => question.runId === input.runId && question.state === "open");
		const revision =
			Math.max(0, ...[...cache.values()].filter((question) => question.runId === input.runId).map((question) => question.revision)) +
			1;
		const question: Question = {
			questionId: `d-${createHash("sha256").update(`${input.runId}:${revision}:${input.question}`).digest("hex").slice(0, 20)}`,
			runId: input.runId,
			threadId: "",
			agent: "codex",
			kind: "decision",
			owner: "user",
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
		await write(
			[
				...previous.map((item) => ({ runId: item.runId, questionId: item.questionId, kind: "cancelled" as const })),
				{ ...toAskedFacts(question), kind: "asked" },
			],
			() => {
				for (const item of previous) cache.set(item.questionId, { ...item, state: "cancelled", cancelledAt: Date.now() });
				cache.set(question.questionId, question);
			},
		);
		return question;
	}
	const peek = (ref: string) => [...cache.values()].find((question) => question.questionId === ref.trim() && question.state === "open");
	async function markAnswered(ref: string, answer: string): Promise<Question | undefined> {
		await ready();
		const hit = peek(ref);
		if (!hit) return undefined;
		const claim = track(deps.claim(hit.runId, hit.questionId, answer));
		if (!(await claim).claimed) return undefined;
		const answered = { ...hit, state: "answered" as const, answer, answeredAt: Date.now() };
		cache.set(hit.questionId, answered);
		return answered;
	}
	async function recover(): Promise<void> {
		await ready();
		if (!existsSync(root)) return;
		// 原先这里还扫 run 目录、把"进程已死"的 run 回写成 orphaned。C2 之后 orphaned 是
		// **读时投影**（store/runs.ts 的 projectStatus）：回写等于新增一个写者与覆盖风险，
		// 而"这条 run 死没死"与本模块的职责无关——提问只要 threadId 还对得上就能答。
		const stale = [...cache.values()].filter((question) => question.state === "open" && !usable(question));
		if (stale.length)
			await write(
				stale.map((question) => ({
					runId: question.runId,
					questionId: question.questionId,
					kind: "cancelled",
					reason: "cwd-missing",
				})),
				() => {
					for (const question of stale)
						cache.set(question.questionId, { ...question, state: "cancelled", cancelledAt: Date.now() });
				},
			);
	}
	return {
		ready,
		finish,
		consume,
		open,
		listing,
		hydrationFailure,
		claimNotifications,
		renderNotification,
		recover,
		settleDag,
		askDecision,
		peek,
		markAnswered,
	};
}
export type Questions = ReturnType<typeof createQuestions>;

/** 命令与工具共用一个答复入口，保证 claim-before-enqueue 与 job 回写只有一套语义。 */
export type AnswerOutcome = { kind: "result"; result: RunResult } | { kind: "detached"; jobId: string };
export async function answerQuestion(
	questions: Questions,
	state: ExtensionState,
	ref: string,
	answer: string,
	cwd: string,
	launch: (spec: TaskSpec, cwd: string) => Promise<RunResult | { kind: "detached"; jobId: string }>,
): Promise<RunResult | { kind: "detached"; jobId: string }> {
	await questions.recover();
	const pending = questions.peek(ref);
	if (pending?.kind === "decision") return answerDecisionQuestion(questions, pending, answer);
	const spec = await questions.consume(ref, answer, undefined, (candidate) => lintDelegateTasks([candidate], cwd).errors);
	const outcome = await launch(spec, cwd);
	if ("kind" in outcome && outcome.kind === "detached") return outcome;
	const result = outcome as RunResult;
	const job = spec.jobId ? state.jobs.get(spec.jobId) : undefined;
	if (job) {
		job.results = job.results.map((item) => (item.id === result.id ? result : item));
		job.status = questionJobStatus(job.results);
		job.finishedAt = Date.now();
	}
	return result;
}

export function questionJobStatus(results: RunResult[]): "done" | "failed" | "awaiting" {
	const waiting = new Set(results.filter((result) => result.status === "awaiting").map((result) => result.taskId));
	let changed = true;
	while (changed) {
		changed = false;
		for (const result of results)
			if (result.blockedBy?.length && result.blockedBy.every((id) => waiting.has(id)) && !waiting.has(result.taskId)) {
				waiting.add(result.taskId);
				changed = true;
			}
	}
	if (
		results.some(
			(result) => result.status !== "completed" && result.status !== "awaiting" && !(result.taskId && waiting.has(result.taskId)),
		)
	)
		return "failed";
	return results.some((result) => result.status === "awaiting") ? "awaiting" : "done";
}

/** ask_user 只收集人的决定，不消费外部 agent 问题；取消与空答复必须区分。 */
export const OTHER_OPTION = "其他（自己描述）";
export function registerAskUserTool(pi: ExtensionAPI, state: ExtensionState) {
	if (!state.questions) return;
	pi.registerTool({
		name: "ask_user",
		label: "Ask the user a question",
		description:
			"Ask the user a question and wait for the answer. Use it when an external agent's question cannot be settled from the repo or the user's instructions.",
		promptSnippet: "Ask the user when a decision is theirs",
		promptGuidelines: ["Ask the user only after trying the repo, docs and prior receipts; then relay the answer with codex_answer."],
		parameters: Type.Object({
			question: Type.String({ description: "What you need the user to decide, in one question" }),
			options: Type.Optional(Type.Array(Type.String(), { description: "Optional choices; shown as a picker" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const picked = params.options?.length
				? await ctx.ui.select(params.question, [...params.options, OTHER_OPTION])
				: await ctx.ui.input(params.question);
			const typed = picked === OTHER_OPTION ? await ctx.ui.input(`${params.question}\n（自己描述你的决定）`) : picked;
			const answer = typed?.trim();
			if (!answer)
				return {
					content: [
						{
							type: "text" as const,
							text: "用户没有回答（取消或不作答）。不要把这个当答案转给外部 agent；保留 awaiting 并说明卡点。",
						},
					],
					details: { answered: false },
				};
			return { content: [{ type: "text" as const, text: answer }], details: { answered: true } };
		},
	});
}
