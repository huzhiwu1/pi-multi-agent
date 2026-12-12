/**
 * 日志快照接入同步读端的契约测试。
 *
 * 正例必须走真实 port 与真实 questions.json；反例锁定"任何不确定都回退文件"，
 * 因为这里最坏的事故不是迁移慢，而是用户的待答被空日志或旧快照吞掉。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createQuestions, type Question, type Questions } from "../ui/questions.js";
import type { OrchestrationPort } from "./port.js";
import { createOrchestrationPort } from "./port.js";
import { toAskedFacts, type QuestionJournalHooks } from "./question-journal.js";
import { questionsFileEpoch } from "./question-hydrate.js";
import { backfillQuestions, readFileQuestions } from "./question-reconcile.js";
import { createQuestionSnapshot } from "./question-snapshot.js";

interface QuestionFixture {
	readonly runsDir: string;
	readonly storageRoot: string;
	readonly port: OrchestrationPort;
}

async function withQuestionFixture(run: (fixture: QuestionFixture) => Promise<void>): Promise<void> {
	const runsDir = mkdtempSync(join(tmpdir(), "question-snapshot-runs-"));
	const storageRoot = mkdtempSync(join(tmpdir(), "question-snapshot-store-"));
	const port = createOrchestrationPort();
	try {
		await port.open({ storageRoot });
		await run({ runsDir, storageRoot, port });
	} finally {
		await port.close().catch(() => undefined);
		rmSync(runsDir, { recursive: true, force: true });
		rmSync(storageRoot, { recursive: true, force: true });
	}
}

function writeOpenQuestion(runsDir: string, runId: string, questionId: string, overrides: Partial<Question> = {}): Question {
	const question: Question = {
		questionId,
		runId,
		threadId: `thread-${runId}`,
		agent: "codex",
		question: `${questionId} 的问题`,
		context: "上下文",
		nextStep: "继续",
		createdAt: Date.now(),
		expiresAt: Date.now() + 60_000,
		revision: 1,
		state: "open",
		resumeSpec: { task: "继续原任务", cwd: runsDir },
		...overrides,
	};
	const runDir = join(runsDir, runId);
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(runDir, "questions.json"), JSON.stringify({ schemaVersion: 1, runId, questions: [question] }), "utf8");
	writeFileSync(
		join(runDir, "meta.json"),
		JSON.stringify({ status: "awaiting", questionRevision: question.revision, threadId: question.threadId }),
		"utf8",
	);
	return question;
}

async function recordAsked(port: OrchestrationPort, question: Question): Promise<void> {
	// askedAt 传原始 createdAt：真实链路里两者只差毫秒，用例里要显式对齐才能断言先后顺序
	await port.recordQuestion({ ...toAskedFacts(question), kind: "asked", askedAt: question.createdAt });
}

function pendingShape(questions: readonly Question[]) {
	return questions.map((question) => ({ questionId: question.questionId, revision: question.revision, question: question.question }));
}

function recordingHooks(port: OrchestrationPort, writes: Promise<void>[]): QuestionJournalHooks {
	return {
		onAsked(facts) {
			writes.push(port.recordQuestion({ ...facts, kind: "asked" }));
		},
		onAnswered(question, answer) {
			writes.push(port.recordQuestion({ ...question, kind: "answered", answer }));
		},
		onCancelled(question, reason) {
			writes.push(port.recordQuestion({ ...question, kind: "cancelled", reason }));
		},
	};
}

function finishAgentQuestion(questions: Questions, runsDir: string, runId: string, blocker: string, worktree?: string): Question {
	const runDir = join(runsDir, runId);
	mkdirSync(runDir, { recursive: true });
	const result = {
		id: runId,
		name: runId,
		status: "completed",
		threadId: `thread-${runId}`,
		lastMessage: JSON.stringify({ status: "blocked", blocker, nextStep: "等待答复", summary: "摘要", report: "报告" }),
	} as unknown as Parameters<Questions["finish"]>[0];
	questions.finish(result, { agent: "codex", cwd: runsDir, questionWorktree: worktree } as never);
	const file = JSON.parse(readFileSync(join(runDir, "questions.json"), "utf8")) as { questions: Question[] };
	const question = file.questions.at(-1)!;
	writeFileSync(
		join(runDir, "meta.json"),
		JSON.stringify({ status: "awaiting", questionRevision: question.revision, threadId: question.threadId }),
		"utf8",
	);
	return question;
}

test("开关开启且对账干净时，日志源与文件源的待答逐条同序", async () => {
	await withQuestionFixture(async ({ runsDir, port }) => {
		const first = writeOpenQuestion(runsDir, "run-1", "q-first", { createdAt: Date.now() - 2_000 });
		const second = writeOpenQuestion(runsDir, "run-2", "q-second", { createdAt: Date.now() - 1_000, revision: 2 });
		await recordAsked(port, first);
		await recordAsked(port, second);
		const snapshot = createQuestionSnapshot({ port: () => port, runsDir });
		await snapshot.refresh();
		assert.equal(snapshot.state()?.source, "journal", "干净对账必须允许切换，否则本用例仍在测文件源");
		const fromFile = createQuestions(runsDir).open();
		const fromJournal = createQuestions(runsDir, {}, snapshot.take).open();
		assert.deepEqual(pendingShape(fromJournal), pendingShape(fromFile), "id、revision、正文或顺序不同都会让答复选择器误选问题");
	});
});

test("日志读取抛错时仍返回文件里的待答并留下警告", async () => {
	await withQuestionFixture(async ({ runsDir, port }) => {
		writeOpenQuestion(runsDir, "run-1", "q-file");
		port.journalQuestions = async () => {
			throw new Error("journal unavailable");
		};
		const snapshot = createQuestionSnapshot({ port: () => port, runsDir });
		await snapshot.refresh();
		const pending = createQuestions(runsDir, {}, snapshot.take).open();
		assert.deepEqual(
			pending.map((question) => question.questionId),
			["q-file"],
			"读日志失败若变成空列表，用户唯一待答就会消失",
		);
		assert.match(snapshot.state()?.warnings.join("\n") ?? "", /读日志失败/, "失败不可静默，否则无法解释为何一直使用文件源");
		await snapshot.refresh();
	});
});

test("快照建立后文件纪元变化时，take 必须回退而不是返回旧列表", async () => {
	await withQuestionFixture(async ({ runsDir, port }) => {
		const question = writeOpenQuestion(runsDir, "run-1", "q-epoch");
		await recordAsked(port, question);
		const snapshot = createQuestionSnapshot({ port: () => port, runsDir });
		await snapshot.refresh();
		const questionPath = join(runsDir, "run-1", "questions.json");
		writeFileSync(questionPath, `${readFileSync(questionPath, "utf8")}\n`, "utf8");
		assert.notEqual(questionsFileEpoch(runsDir), snapshot.state()?.epoch, "文件写入必须改变纪元，否则反例没有触及过期快照");
		assert.equal(snapshot.take(), undefined, "继续使用旧纪元快照会漏掉刚写入但尚未记日志的新问题");
		await snapshot.refresh();
	});
});

test("日志缺少文件中的提问时，source 停在 file 且 take 回退", async () => {
	await withQuestionFixture(async ({ runsDir, port }) => {
		writeOpenQuestion(runsDir, "run-1", "q-missing");
		const snapshot = createQuestionSnapshot({ port: () => port, runsDir });
		await snapshot.refresh();
		assert.equal(snapshot.state()?.source, "file", "missing 非零仍切日志会直接丢掉这条待答");
		assert.equal(snapshot.take(), undefined, "同步读端必须继续使用文件，不能采用不完整的日志列表");
		assert.match(snapshot.state()?.warnings.join("\n") ?? "", /缺 1 条提问/, "对账缺口必须可读，不能表现为无待答");
		await snapshot.refresh();
	});
});

test("旧日志缺少 expiresAt 时，补默认期限后仍进入待答列表", async () => {
	await withQuestionFixture(async ({ runsDir, port }) => {
		const question = writeOpenQuestion(runsDir, "run-1", "q-no-expiry", { expiresAt: undefined });
		await recordAsked(port, question);
		const snapshot = createQuestionSnapshot({ port: () => port, runsDir });
		await snapshot.refresh();
		const pending = createQuestions(runsDir, {}, snapshot.take).open();
		assert.deepEqual(
			pending.map((item) => item.questionId),
			["q-no-expiry"],
			"缺省成 0 会被 expiresAt>now 过滤，等价于吞掉旧提问",
		);
		assert.equal(snapshot.state()?.source, "journal", "本用例必须确实读到日志源，而不是文件源碰巧放行");
	});
});

test("提问答复后重建 port 与读端，日志源和文件源只剩同一条待答", async () => {
	await withQuestionFixture(async ({ runsDir, storageRoot, port }) => {
		const writes: Promise<void>[] = [];
		const original = createQuestions(runsDir, recordingHooks(port, writes));
		const answered = finishAgentQuestion(original, runsDir, "run-answered", "已经回答的问题");
		const pending = finishAgentQuestion(original, runsDir, "run-pending", "重启后仍待答的问题", "/workspace/original-worktree");
		await Promise.all(writes);
		original.markAnswered(answered.questionId, "选择 A");
		await Promise.all(writes);
		await port.close();

		const restartedPort = createOrchestrationPort();
		try {
			await restartedPort.open({ storageRoot });
			const snapshot = createQuestionSnapshot({ port: () => restartedPort, runsDir });
			await snapshot.refresh();
			const fromFile = createQuestions(runsDir).open();
			const fromJournal = createQuestions(runsDir, {}, snapshot.take).open();
			assert.deepEqual(
				pendingShape(fromJournal),
				pendingShape(fromFile),
				"重启后的日志 fold 若丢终态，会让已答问题复活或丢掉未答问题",
			);
			assert.deepEqual(
				fromJournal.map((question) => question.questionId),
				[pending.questionId],
				"答复后应只剩第二条问题",
			);
			assert.equal(
				snapshot.take()?.find((question) => question.questionId === pending.questionId)?.worktree,
				"/workspace/original-worktree",
				"worktree 丢失会让答复续跑到错误工作区",
			);
		} finally {
			await restartedPort.close().catch(() => undefined);
		}
	});
});

test("待裁决走日志源时仍在待答列表（kind 与 discussionDir 不许在双写里丢）", async () => {
	await withQuestionFixture(async ({ runsDir, port }) => {
		const writes: Promise<void>[] = [];
		const questions = createQuestions(runsDir, recordingHooks(port, writes));
		const dir = join(runsDir, "discussion-1");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "manifest.json"), "{}", "utf8");
		const decision = questions.askDecision({ runId: "run-decide", question: "选 A 还是 B", options: ["A", "B"], discussionDir: dir });
		await Promise.all(writes);
		const snapshot = createQuestionSnapshot({ port: () => port, runsDir });
		await snapshot.refresh();
		assert.equal(snapshot.state()?.source, "journal", "本用例必须真的走日志源，否则测不到映射丢字段");
		const fromJournal = createQuestions(runsDir, {}, snapshot.take).open();
		assert.deepEqual(
			fromJournal.map((question) => question.questionId),
			[decision.questionId],
			"kind/discussionDir 丢了会被 current() 判死（它去查 run meta 而不是讨论目录），用户的待裁决就凭空消失",
		);
		assert.equal(fromJournal[0].kind, "decision");
		assert.equal(fromJournal[0].discussionDir, dir, "裁决落盘要知道写哪个 discussion/");
	});
});

test("旧事实缺 kind/discussionDir 时先判不干净；回填后待裁决回到待答列表", async () => {
	await withQuestionFixture(async ({ runsDir, port }) => {
		const dir = join(runsDir, "discussion-legacy");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "manifest.json"), "{}", "utf8");
		const runDir = join(runsDir, "run-legacy");
		mkdirSync(runDir, { recursive: true });
		const decision: Question = {
			questionId: "d-legacy",
			runId: "run-legacy",
			threadId: "",
			agent: "codex",
			question: "老版本的待裁决",
			context: "",
			nextStep: "选一个",
			createdAt: Date.now() - 60_000,
			expiresAt: Date.now() + 60_000,
			revision: 1,
			state: "open",
			kind: "decision",
			owner: "user",
			options: ["A", "B"],
			discussionDir: dir,
			resumeSpec: { task: "（讨论待裁决）", cwd: dir },
		};
		writeFileSync(
			join(runDir, "questions.json"),
			JSON.stringify({ schemaVersion: 1, runId: "run-legacy", questions: [decision] }),
			"utf8",
		);
		// 模拟修复前的写入：asked 事实里没有 decisionKind / discussionDir / owner
		await port.recordQuestion({
			runId: decision.runId,
			questionId: decision.questionId,
			kind: "asked",
			prompt: decision.question,
			options: decision.options,
			expiresAt: decision.expiresAt,
			revision: decision.revision,
			resumeSpec: decision.resumeSpec,
		});
		const snapshot = createQuestionSnapshot({ port: () => port, runsDir });
		await snapshot.refresh();
		assert.equal(snapshot.state()?.source, "file", "字段缺口必须算不干净，否则切过去这条待裁决就消失了（真实数据复现过）");
		assert.match(snapshot.state()?.warnings.join("\n") ?? "", /缺读端字段/, "缺口要能读出字段名，否则用户不知道 backfill 在补什么");

		const applied = await backfillQuestions(port, readFileQuestions(runsDir).questions, { apply: true });
		assert.equal(applied.applied, 1, "字段缺口靠追加一条 asked 修，不用重写历史");
		await snapshot.refresh();
		assert.equal(snapshot.state()?.source, "journal", "补齐后必须能切到日志源");
		const pending = createQuestions(runsDir, {}, snapshot.take).open();
		assert.deepEqual(
			pending.map((question) => question.questionId),
			[decision.questionId],
		);
		assert.equal(pending[0].owner, "user", "owner 丢了会把它从'待你回答'挪到'我处理中'");
		assert.equal(pending[0].kind, "decision");
	});
});

test("缺一条事实时切不过去；backfillQuestions 补齐后同一套判据切到日志源", async () => {
	await withQuestionFixture(async ({ runsDir, port }) => {
		// 两条都走 backfill 路径时要能保持原始先后：日志的 at 是写入时刻，直接当 askedAt 会把老问题排到最新
		const recorded = writeOpenQuestion(runsDir, "run-1", "q-known", { createdAt: Date.now() - 5_000 });
		await recordAsked(port, recorded);
		const missing = writeOpenQuestion(runsDir, "run-2", "q-missing", { createdAt: Date.now() - 1_000 });
		const snapshot = createQuestionSnapshot({ port: () => port, runsDir });
		await snapshot.refresh();
		assert.equal(snapshot.state()?.source, "file", "缺一条事实就该停在文件源，否则这条待答会消失");

		// 用户能做的修就是 `/codex orchestration backfill --apply`；这里直接验它背后的契约
		const files = readFileQuestions(runsDir).questions;
		const applied = await backfillQuestions(port, files, { apply: true });
		assert.equal(applied.applied, 1, "只补缺失的一条，已存在的不许重复写");
		await snapshot.refresh();
		assert.equal(snapshot.state()?.source, "journal", "补齐后必须能切过去，否则 backfill 等于白跑");
		const pending = createQuestions(runsDir, {}, snapshot.take).open();
		assert.deepEqual(
			pending.map((question) => question.questionId),
			[recorded.questionId, missing.questionId],
			"顺序也要一致：两条互不相干的待答换了先后，alt+a 会让你选错",
		);
	});
});
