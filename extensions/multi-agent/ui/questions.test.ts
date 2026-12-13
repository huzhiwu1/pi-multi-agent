import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createQuestions, questionJobStatus, registerAskUserTool } from "./questions.js";
import { createMemoryQuestionJournal } from "../../../test/helpers/question-journal-memory.js";
import { registerAnswerCommand, registerAnswerShortcut } from "./answer-ui.js";
import { createExtensionState } from "../app/state.js";
import { createOrchestrator } from "../run/orchestrator.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "../../../test/helpers/app-server-fixture.js";
import { isTransportFailure } from "../bridge/termination.js";
import { registerCommands } from "./commands.js";
import { skipResult } from "./report.js";
import { renderDelegateReceipts } from "./receipt-view.js";
import type { RunResult, SpawnArgs } from "../core/types.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const blocked = {
	status: "blocked",
	summary: "human input",
	report: "context".repeat(1000),
	changedFiles: [],
	tests: "",
	blocker: "Which option?",
	firstError: null,
	evidence: [],
	commands: [],
	nextStep: "Continue with the selected option",
};
const threadId = "11111111-1111-4111-8111-111111111111";
/** 供"独立分支 resume 一条没人持有的 thread"用：不参与任何并发冲突。 */
const spareThread = "00000000-0000-4000-8000-000000000000";
function temp(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "bridge-questions-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}
/**
 * 会话归属现在只写在 `attempt.json`（meta.json 已退役，C2）：提问的 `current()` 读它判断
 * 「这条问题还对得上当前会话吗」。fixture 必须写这份文件，否则一切提问都判「会话已变」。
 */
function plantIdentity(runDir: string, threadId: string | undefined, extra: Record<string, unknown> = {}) {
	mkdirSync(runDir, { recursive: true });
	writeFileSync(
		join(runDir, "attempt.json"),
		JSON.stringify({
			ownerPid: process.pid,
			attemptId: `${basename(runDir)}@1`,
			startedAt: Date.now(),
			status: "done",
			...(threadId === undefined ? {} : { threadId }),
			...extra,
		}),
	);
}

function flags(t: TestContext, values: Record<string, string>) {
	for (const [key, value] of Object.entries(values)) {
		const previous = process.env[key];
		process.env[key] = value;
		t.after(() => {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		});
	}
}

async function fixture(t: TestContext, report = blocked) {
	const root = temp(t),
		runDir = join(root, "run-one");
	mkdirSync(runDir);
	const journal = createMemoryQuestionJournal();
	const questions = createQuestions(root, journal.deps);
	const result: RunResult = {
		...skipResult("one", ""),
		id: "run-one",
		runDir,
		status: "completed",
		threadId,
		agent: "codex",
		lastMessage: JSON.stringify(report),
	};
	const args = { agent: "codex", cwd: root, questionTask: { task: "original goal", cwd: root, sandbox: "read" } } as SpawnArgs;
	const persist = () => plantIdentity(runDir, result.threadId);
	await questions.finish(result, args);
	persist();
	return { root, runDir, questions, result, args, persist, journal };
}

test("extracts one question, preserves original text, bounds context, atomically persists and deduplicates notifications", async (t) => {
	const f = await fixture(t);
	assert.equal(f.result.status, "awaiting");
	assert.equal(isTransportFailure(f.result), false);
	const [q] = f.questions.open();
	assert.equal(q.question, blocked.blocker);
	assert.equal(q.nextStep, blocked.nextStep);
	assert.equal(q.context.length, 2000);
	assert.equal(q.agent, "codex");
	assert.equal(q.revision, 1);
	assert.match(f.questions.claimNotifications([f.result]), /codex answer q-/);
	await f.questions.ready();
	const restarted = createQuestions(f.root, f.journal.deps);
	await restarted.ready();
	assert.equal(restarted.claimNotifications([f.result]), "");
	f.result.status = "completed";
	await f.questions.finish(f.result, f.args);
	f.persist();
	assert.equal(f.questions.open().length, 1);
	assert.equal(f.questions.open()[0].questionId, q.questionId);
	assert.equal(f.questions.claimNotifications([f.result]), "");
	assert.equal(f.journal.entries.filter((entry) => entry.data.kind === "asked").length, 1);
	assert.equal(existsSync(join(f.runDir, "questions.json")), false);
});

test("restart rebuilds open questions; answer is one line, same thread, same run and consumed once", async (t) => {
	const f = await fixture(t),
		restarted = createQuestions(f.root, f.journal.deps);
	await restarted.ready();
	assert.equal(restarted.open().length, 1);
	await assert.rejects(() => restarted.consume(f.result.questionId!, "yes", 0), /revision.*可用 questionId/s);
	const spec = await restarted.consume(f.result.id, "option A\n carry on", 1);
	assert.equal(spec.resume, threadId);
	assert.equal(spec.answer!.runId, f.result.id);
	assert.equal(spec.answer!.revision, 1);
	assert.ok(spec.answer!.prompt.includes("option A carry on"));
	assert.ok(!spec.answer!.prompt.includes("\n"));
	assert.ok(!spec.answer!.prompt.includes("original goal"));
	assert.equal(restarted.open().length, 0);
	await assert.rejects(() => restarted.consume(f.result.questionId!, "again"), /answered.*可用 questionId/s);
	// 契约变更（C2）：答复被消费时不再往 run 目录写 "enqueued" 标记（meta 已无写者），
	// 消费事实落在账本里——"答复只允许消费一次"靠的就是它。
	assert.ok(
		f.journal.entries.some((entry) => entry.data.kind === "answered"),
		"答复必须落进提问账本（这是唯一的消费证据）",
	);
});

test("rejects expired, stale revision, missing thread, unknown and cancelled questions with available IDs", async (t) => {
	const f = await fixture(t);
	const original = structuredClone(f.journal.entries[0].data);
	for (const [change, expected] of [
		[{ expiresAt: 0 }, /过期/],
		[{ threadId: "" }, /缺 threadId/],
		// 契约变更（C2）：revision 只有一处真源（提问账本），"账本说 9、run 只知道 1"这种
		// 双份字段互相对不上的场景已不存在。真正该拒的是**会话对不上**：这条问题属于另一个会话，
		// 拿它去 resume 等于把答案塞进别人的上下文。
		[{ threadId: "another-thread" }, /revision 已过期/],
		[{ kind: "cancelled" }, /cancelled/],
	] as const) {
		Object.assign(f.journal.entries[0].data, structuredClone(original), change);
		const questions = createQuestions(f.root, f.journal.deps);
		await questions.ready();
		await assert.rejects(() => questions.consume(f.result.questionId!, "yes"), expected);
	}
	Object.assign(f.journal.entries[0].data, original);
	const questions = createQuestions(f.root, f.journal.deps);
	await questions.ready();
	await assert.rejects(() => questions.consume("unknown", "yes"), new RegExp(`不存在.*可用 questionId：\\n${f.result.questionId}`, "s"));
});

test("new question cancels the previous revision; two runs cannot consume answers concurrently on one thread", async (t) => {
	const f = await fixture(t),
		oldId = f.result.questionId!;
	f.result.status = "completed";
	f.result.lastMessage = JSON.stringify({ ...blocked, blocker: "New decision?" });
	await f.questions.finish(f.result, f.args);
	f.persist();
	assert.equal(f.questions.open()[0].revision, 2);
	await assert.rejects(() => f.questions.consume(oldId, "old answer"), /cancelled/);
	const otherDir = join(f.root, "other");
	// 同 thread 已被另一个**还活着**的 run 占用：判据换成 attempt.json（running + 活进程）
	plantIdentity(otherDir, threadId, { status: "running" });
	await assert.rejects(() => f.questions.consume(f.result.questionId!, "yes"), /同 thread/);
	assert.equal(f.questions.open().length, 1);
});

test("recover 不再回写 run 目录：判活是读时投影，提问仍按会话归属可答", async (t) => {
	const f = await fixture(t);
	for (const [id, ownerPid] of [
		["dead", 2147483647],
		["live", process.pid],
	] as const) {
		plantIdentity(join(f.root, id), threadId, { ownerPid, status: "running" });
	}
	const before = readdirSync(join(f.root, "dead"));
	await f.questions.recover();
	// 契约变更（C2）：recover 不再回写 orphaned（那是读时投影）；threadId 对得上就能答。
	assert.deepEqual(readdirSync(join(f.root, "dead")), before, "recover 不许碰 run 目录");
	assert.equal(readFileSync(join(f.root, "dead", "attempt.json"), "utf8").includes("orphaned"), false);
	assert.equal(f.questions.open().length, 1, "提问列表不因进程死活而变（过期只看 expiresAt）");
});

function fakeCli(t: TestContext) {
	const cwd = temp(t),
		bin = join(cwd, "fake-codex"),
		inputs = join(cwd, "inputs.jsonl");
	// 验收恒开：cwd 必须是真 git 仓库，否则 captureWorkspace 按 diff-unavailable 判失败
	// （非 git 目录 = 不可验证，fail-closed 契约不许悄悄放行）。
	for (const args of [
		["init", "-q"],
		["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"],
	])
		assert.equal(spawnSync("git", args, { cwd }).status, 0);
	writeFileSync(
		bin,
		`#!${process.execPath}
${APP_SERVER_FIXTURE_PRELUDE}
const fs = require('node:fs');
let prompt = '';
process.stdin.on('data', d => prompt += d);
process.stdin.on('end', () => {
 const args = process.argv.slice(2), resume = args.includes('resume');
 fs.appendFileSync(${JSON.stringify(inputs)}, JSON.stringify({args, prompt}) + '\\n');
 const report = resume ? {...${JSON.stringify(blocked)}, status: 'completed', blocker: '', nextStep: '', summary: 'answered'} : ${JSON.stringify(blocked)};
 fs.writeFileSync(args[args.indexOf('-o')+1], JSON.stringify(report));
 if (!args.includes('--missing-thread')) console.log(JSON.stringify({type:'thread.started',thread_id: resume ? args[args.indexOf('resume')+1] : ${JSON.stringify(threadId)}}));
 console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(report)}}));
 console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1, output_tokens:1}}));
});
}
`,
	);
	chmodSync(bin, 0o755);
	return { cwd, bin, inputs };
}

test("orchestrator releases scheduler slot on awaiting, does not retry and resumes once without rewriting the brief", async (t) => {
	flags(t, { PI_CODEX_QUESTIONS: "1", PI_CODEX_SCHEDULER: "1", PI_CODEX_BRIDGE_EVENTS: "0" });
	const f = fakeCli(t),
		state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	state.questions = createQuestions(state.runsDir, createMemoryQuestionJournal().deps);
	const orchestrator = createOrchestrator(state.board, state);
	const [first] = await orchestrator.runBatch({
		baseCwd: f.cwd,
		task: { task: "substantial original task", binPath: f.bin, sandbox: "read", transport: "app-server" },
	});
	assert.equal(first.status, "awaiting");
	assert.equal(state.scheduler!.snapshot().active, 0);
	assert.equal(first.structured!.blocker, blocked.blocker); // last.md is authoritative even without strict validation.
	assert.equal(readFileSync(f.inputs, "utf8").trim().split("\n").length, 1);
	const before = readFileSync(join(first.runDir, "briefing.md"), "utf8");
	const spec = await state.questions!.consume(first.questionId!, "A");
	const second = await orchestrator.spawnOne(spec, f.cwd);
	assert.equal(second.status, "completed");
	assert.equal(second.id, first.id);
	assert.equal(second.threadId, first.threadId);
	assert.equal(readFileSync(join(first.runDir, "briefing.md"), "utf8"), before);
	const calls = readFileSync(f.inputs, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.equal(calls.length, 2);
	assert.ok(calls[1].args.includes("resume"));
	assert.ok(calls[1].args.includes(threadId));
	assert.ok(calls[1].prompt.includes("人工答复"));
	assert.ok(!calls[1].prompt.includes("substantial original task"));
	assert.equal(state.scheduler!.snapshot().active, 0);
	await assert.rejects(() => state.questions!.consume(first.questionId!, "again"), /answered/);
});

test("strict validation keeps awaiting distinct from failed and lets independent DAG branches finish", async (t) => {
	flags(t, { PI_CODEX_QUESTIONS: "1", PI_CODEX_SCHEDULER: "1", PI_CODEX_BRIDGE_EVENTS: "1" });
	const f = fakeCli(t);
	const repoCwd = join(f.cwd, "repo");
	mkdirSync(repoCwd);
	for (const args of [
		["init", "-q"],
		["-c", "user.name=Test", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-qm", "base"],
	]) {
		assert.equal(spawnSync("git", args, { cwd: repoCwd }).status, 0);
	}
	const state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	state.questions = createQuestions(state.runsDir, createMemoryQuestionJournal().deps);
	const orchestrator = createOrchestrator(state.board, state);
	const results = await orchestrator.runBatch({
		baseCwd: repoCwd,
		tasks: [
			{ id: "a", task: "ask A", sandbox: "read", transport: "app-server", binPath: f.bin },
			// b 的 resume 换成一条**没人持有**的 thread：原先它复用 fixture 的固定 threadId，
			// 而 a 正持有那条会话，按 I-078 的租约契约 b 必须排队/失败（那是 P1/P2，另有用例守）。
			{ id: "b", task: "independent", sandbox: "read", transport: "app-server", binPath: f.bin, resume: spareThread },
			{ id: "c", needs: ["a"], task: "dependent", sandbox: "read", transport: "app-server", binPath: f.bin },
		],
	});
	assert.deepEqual(
		results.map((r) => r.status),
		["awaiting", "completed", "skipped"],
	);
	assert.equal(questionJobStatus(results), "awaiting");
	assert.equal(state.scheduler!.snapshot().active, 0);
	const manifest = JSON.parse(readFileSync(results[0].dagManifestRef!, "utf8"));
	assert.deepEqual(
		manifest.nodes.map((n: { status: string }) => n.status),
		["awaiting", "accepted", "blocked"],
	);
	// attempts.json 已退役：终态事实只在 bridge-events.jsonl 里
	const ended = readFileSync(join(results[0].runDir, "bridge-events.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { type: string; payload?: { status?: string } })
		.filter((event) => event.type === "attempt-ended");
	assert.equal(ended[0]?.payload?.status, "awaiting", "awaiting 必须作为终态事件落盘");
});

test("flag disabled preserves blocked posterior report, creates no file and does not register codex-answer", async (t) => {
	flags(t, { PI_CODEX_QUESTIONS: "0", PI_CODEX_SCHEDULER: "0", PI_CODEX_BRIDGE_EVENTS: "0" });
	const f = fakeCli(t),
		state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	assert.equal(state.questions, undefined);
	const commands: string[] = [];
	registerAnswerCommand({ addCommand: (name: string) => commands.push(name) }, state, async () => skipResult("unused", ""));
	assert.deepEqual(commands, []);
	const [result] = await createOrchestrator(state.board, state).runBatch({
		baseCwd: f.cwd,
		task: { task: "legacy blocked task", binPath: f.bin, sandbox: "read", transport: "app-server" },
	});
	// 验收恒开后：blocked 报告没有提问通道可答 → report-not-completed → 终态 failed。
	// 后验（structured.status）必须仍是 blocked，让"它为什么失败"可读。
	assert.equal(result.status, "failed");
	assert.equal(result.structured!.status, "blocked");
	assert.equal(existsSync(join(result.runDir, "questions.json")), false);
	// 契约变更（C2）：不再有 meta.json 可以"没有字段"——这份派生文件整体消失，
	// 提问身份任何情况下都不许写进 run 目录。
	assert.equal(existsSync(join(result.runDir, "meta.json")), false, "开关关闭时连 meta.json 都不该被创建");
});

test("missing thread is explicitly refused and cannot become a transport retry", async (t) => {
	const f = await fixture(t);
	f.result.status = "completed";
	f.result.threadId = undefined;
	f.result.lastMessage = JSON.stringify({ ...blocked, blocker: "超时后怎么办？" });
	await f.questions.finish(f.result, f.args);
	assert.equal(f.result.status, "failed");
	assert.match(f.result.error!, /缺 threadId/);
	assert.match(f.result.error!, /可用 questionId/);
	assert.equal(isTransportFailure(f.result), false);
});

async function loadTools(t: TestContext) {
	// Match smoke's ESM dependency setup: use Pi's existing TypeBox, not a new dependency.
	// Pi 的 TypeBox 在 Pi 的安装布局里：mac 是 ~/Library/pnpm/global/5/.pnpm，linux/volta 是另一套
	// 全局目录——以前只写死 mac 路径，公司机（Linux）上直接 ENOENT 失败。
	const packages = [
		join(homedir(), "Library/pnpm/global/5/.pnpm"),
		join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "pnpm/global/10/.pnpm"),
		join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "pnpm/global/5/.pnpm"),
	].find((root) => existsSync(root));
	if (!packages) return undefined;
	const typebox = readdirSync(packages)
		.filter((name) => name.startsWith("typebox@"))
		.sort()
		.at(-1);
	if (!typebox) return undefined;
	const modules = join(dirname(dirname(fileURLToPath(import.meta.url))), "node_modules");
	mkdirSync(modules, { recursive: true });
	const link = join(modules, "typebox");
	if (!existsSync(link)) {
		symlinkSync(join(packages, typebox, "node_modules/typebox"), link);
		t.after(() => rmSync(link, { force: true }));
	}
	return import("./tools.js");
}

for (const wakeOn of ["fail", "done", "never"])
	for (const idle of [true, false]) {
		test(`detached question notification uses existing wakeOn=${wakeOn}, idle=${idle} path`, async (t) => {
			flags(t, {
				PI_CODEX_QUESTIONS: "1",
				PI_CODEX_SCHEDULER: "1",
				PI_CODEX_BRIDGE_EVENTS: "0",
			});
			const f = fakeCli(t),
				state = createExtensionState();
			t.after(() => state.appServerPool?.closeAll());
			state.questions = createQuestions(state.runsDir, createMemoryQuestionJournal().deps);
			const messages: { text: string; options: unknown }[] = [];
			let tool: any;
			const pi = {
				registerTool: (entry: any) => {
					if (entry.name === "delegate") tool = entry;
				},
				appendEntry: () => {},
				registerShortcut: () => {},
				sendMessage: (message: any, options: unknown) => messages.push({ text: message.content[0].text, options }),
			} as unknown as ExtensionAPI;
			const tools = await loadTools(t);
			if (!tools) return t.skip("本机找不到 Pi 的 typebox（pnpm/npm 全局都没有）");
			const { registerTools } = tools;
			registerTools(pi, state);
			const ctx = {
				cwd: f.cwd,
				isIdle: () => idle,
				ui: { notify() {}, setStatus() {}, setWidget() {} },
			} as unknown as ExtensionContext;
			await tool.execute(
				"id",
				{
					task: "long independent delegated task",
					name: "question",
					force: true,
					binPath: f.bin,
					transport: "app-server",
					sandbox: "read",
					detach: true,
					wakeOn,
				},
				undefined,
				undefined,
				ctx,
			);
			// 假 CLI 起进程偶发 >2s（实测 2242ms）；2000ms 上限会造成间歇性误红，且会让 /codex merge 绿灯门禁随机变红
			for (let i = 0; i < 400 && !messages.length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
			assert.equal(messages.length, 1);
			assert.deepEqual(
				messages[0].options,
				wakeOn === "never" ? { deliverAs: "nextTurn" } : idle ? { triggerTurn: true } : { deliverAs: "followUp" },
			);
			assert.match(messages[0].text, /codex answer q-/);
			assert.equal([...state.jobs.values()][0].status, "awaiting");
			assert.equal(state.questions!.claimNotifications([...state.jobs.values()][0].results), "");
		});
	}

test("codex-jobs and codex-answer rebuild pending list from disk without in-memory jobs", async (t) => {
	const f = await fixture(t),
		state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	state.questions = createQuestions(f.root, f.journal.deps);
	const handlers = new Map<string, any>(),
		notices: string[] = [];
	registerCommands(
		{ registerCommand: (name: string, command: any) => handlers.set(name, command.handler) } as unknown as ExtensionAPI,
		state,
	);
	// 无参数 answer 现在是交互式选择：用「取消」证明它读到了磁盘上的问题（文案里带 run 名）。
	const ctx = {
		cwd: f.root,
		ui: {
			notify: (text: string) => notices.push(text),
			select: async () => undefined,
			input: async () => undefined,
		},
	} as unknown as ExtensionContext;
	await handlers.get("codex")("jobs", ctx);
	await handlers.get("codex")("answer", ctx);
	assert.equal(notices.length, 2);
	assert.ok(
		notices.some((text) => text.includes(f.result.questionId!)),
		"jobs 输出要带 questionId",
	);
	assert.ok(
		notices.some((text) => /已取消/.test(text)),
		"取消作答不能消费问题",
	);
});

test("question notification remains pending when rendering is empty, incomplete, or throws", async (context) => {
	const { questions, result } = await fixture(context);
	assert.equal(
		questions.renderNotification(result, () => ""),
		"",
	);
	assert.equal(
		questions.renderNotification(result, () => "Missing question"),
		"Missing question",
	);
	assert.throws(
		() =>
			questions.renderNotification(result, () => {
				throw new Error("render failed");
			}),
		/render failed/,
	);
	assert.equal(questions.open()[0].notifiedAt, undefined);
	assert.match(questions.claimNotifications([result]), /Which option\?/);
	assert.equal(questions.claimNotifications([result]), "");
});

test("brief receipt displays an oversized human question verbatim before marking it notified", async (context) => {
	const questionText = "第一行\n  保留缩进与间距  \n" + "人工问题".repeat(700);
	const { questions, result } = await fixture(context, { ...blocked, blocker: questionText });
	const { text } = renderDelegateReceipts([result], { questions });
	await questions.ready();
	const receiptPath = join(result.runDir, "receipt.json");
	assert.ok(text.indexOf("状态：awaiting") < text.indexOf(receiptPath));
	assert.ok(text.indexOf(receiptPath) < text.indexOf(`待人工回答 ${result.questionId}`));
	assert.ok(text.includes(`${questionText}\n/codex answer ${result.questionId} <answer>`));
	assert.ok(questions.open()[0].notifiedAt);
	assert.equal(questions.claimNotifications([result]), "");
});

test("答复预检失败时问题保持 open，答复不会被消费", async (t) => {
	const f = await fixture(t);
	const rejected = (): string[] => ["预算超限"];
	await assert.rejects(() => f.questions.consume(f.result.questionId!, "yes", undefined, rejected), /答复无法派发.*预算超限/s);
	// 仍能消费一次：说明上次拒绝没有把状态改成 answered
	const spec = await f.questions.consume(f.result.questionId!, "yes");
	assert.equal(spec.answer?.runId, f.result.id);
});

/**
 * 回归：awaiting 必须与传输无关。
 *
 * 曾经的 bug：questions.finish 只在 exec 的 runner-settlement 里调用，而 codex 默认走
 * app-server——blocked 报告因此直接变 failed（report-not-completed: blocked），
 * 「agent 停下提问」只对 exec 生效。这条用例用一个只会回 JSON-RPC 的假 app-server 卡住它。
 */
test("app-server 传输下 blocked 报告同样进入 awaiting", async (t) => {
	flags(t, { PI_CODEX_QUESTIONS: "1", PI_CODEX_STRUCTURED: "1", PI_CODEX_BRIDGE_EVENTS: "0" });
	const cwd = temp(t);
	// 验收恒开：cwd 必须是真 git 仓库，否则 captureWorkspace 按 diff-unavailable 判失败。
	for (const args of [
		["init", "-q"],
		["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"],
	])
		assert.equal(spawnSync("git", args, { cwd }).status, 0);
	const bin = join(cwd, "codex");
	writeFileSync(
		bin,
		`#!${process.execPath}
if (process.argv.includes("--help")) process.exit(0);
const readline = require("node:readline");
const write = (m) => console.log(JSON.stringify(m));
const report = ${JSON.stringify(JSON.stringify(blocked))};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method } = JSON.parse(line);
	const reply = (result) => write({ id, result });
	if (method === "initialize") return reply({});
	if (method === "thread/start") return reply({ thread: { id: "thread-ask" } });
	if (method === "turn/start") {
		reply({ turn: { id: "turn-ask" } });
		write({ method: "item/completed", params: { threadId: "thread-ask", turnId: "turn-ask", item: { type: "agentMessage", text: report } } });
		write({ method: "turn/completed", params: { threadId: "thread-ask", turn: { id: "turn-ask", status: "completed" } } });
		// 假 server 必须自己退出：连接池保留连接时，stdio 句柄会让 node:test 卡到超时。
		setTimeout(() => process.exit(0), 100).unref();
	}
});
`,
	);
	chmodSync(bin, 0o755);
	const state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	state.questions = createQuestions(state.runsDir, createMemoryQuestionJournal().deps);
	const orchestrator = createOrchestrator(state.board, state);
	const [result] = await orchestrator.runBatch({
		baseCwd: cwd,
		task: { task: "ask me something", binPath: bin, sandbox: "read", transport: "app-server" },
	});
	assert.equal(result.transport, "app-server");
	assert.equal(result.status, "awaiting", `expected awaiting, got ${result.status}: ${result.error ?? ""}`);
	assert.ok(result.questionId);
});

/**
 * ask_user：把「只有人能定」的问题交给人，并区分「取消」与「回答」。
 *
 * 取消必须被明确标注：外部 agent 的 awaiting 还挂着，主 agent 若把「用户没答」
 * 当成答案转回去，等于替人做了一个空决定。
 */
test("ask_user 在开关打开时注册，回答/取消/选项三条路径都可区分", async (t) => {
	flags(t, { PI_CODEX_QUESTIONS: "1" });
	const state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	const tools: { name: string; execute: (...a: unknown[]) => Promise<any> }[] = [];
	const pi = { registerTool: (def: { name: string; execute: (...a: unknown[]) => Promise<any> }) => tools.push(def) } as never;
	registerAskUserTool(pi, state);
	const tool = tools.find((entry) => entry.name === "ask_user");
	assert.ok(tool, "QUESTIONS=1 时必须注册 ask_user");

	const answered = await tool.execute("id", { question: "用哪个方案？" }, undefined, undefined, {
		ui: { input: async () => "  方案 B  " },
	});
	assert.equal(answered.content[0].text, "方案 B");
	assert.equal(answered.details.answered, true);

	const cancelled = await tool.execute("id", { question: "用哪个方案？" }, undefined, undefined, {
		ui: { input: async () => undefined },
	});
	assert.equal(cancelled.details.answered, false);
	assert.match(cancelled.content[0].text, /不要把这个当答案/);

	const picked = await tool.execute("id", { question: "选一个", options: ["A", "B"] }, undefined, undefined, {
		ui: { select: async (_q: string, options: string[]) => options[0] },
	});
	assert.equal(picked.content[0].text, "A");
	assert.equal(picked.details.answered, true);
});

/**
 * 待裁决必须"选项 + 自由描述"两条路都给。
 *
 * 现场（讨论的待裁决）：如果只给固定选项，用户常常只能选"最接近的"，等于替他做了取舍；
 * 而只给自由输入，他又得重新读一遍讨论才能写出决定。所以选择器永远追加「其他（自己描述）」，
 * 选了它就再弹一次输入框——两条路都通，且都走到同一个 answer。
 */
test("ask_user 的选项永远带「其他（自己描述）」，选中后走自由输入", async (t) => {
	flags(t, { PI_CODEX_QUESTIONS: "1" });
	const state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	const tools: { name: string; execute: (...a: unknown[]) => Promise<any> }[] = [];
	const pi = { registerTool: (def: never) => tools.push(def) } as never;
	registerAskUserTool(pi, state);
	const tool = tools.find((entry) => entry.name === "ask_user")!;
	let offered: string[] = [];
	const other = await tool.execute("id", { question: "采哪个方案？", options: ["引入状态机", "沿用轮询"] }, undefined, undefined, {
		ui: {
			select: async (_q: string, options: string[]) => {
				offered = options;
				return options[options.length - 1];
			},
			input: async () => "折中：先加状态机的外壳，轮询兜底",
		},
	});
	assert.deepEqual(offered, ["引入状态机", "沿用轮询", "其他（自己描述）"], "必须追加自己描述出口");
	assert.equal(other.content[0].text, "折中：先加状态机的外壳，轮询兜底");
	assert.equal(other.details.answered, true);
});

test("ask_user 在 PI_CODEX_QUESTIONS 关闭时不注册", async (t) => {
	flags(t, { PI_CODEX_QUESTIONS: "0" });
	const state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	const tools: unknown[] = [];
	registerAskUserTool({ registerTool: (def: unknown) => tools.push(def) } as never, state);
	assert.equal(tools.length, 0);
});

/**
 * 无参数 /codex answer = 交互式作答：用户看到 footer 的「?N 待答」后只敲命令，
 * 由选择器认出问题、输入框收答复。取消必须保留问题（不能默默消费掉）。
 */
test("无参数 /codex answer 走交互：选中问题-输入答复后派发，取消则保留", async (t) => {
	flags(t, { PI_CODEX_QUESTIONS: "1" });
	const f = await fixture(t);
	const state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	state.questions = f.questions;
	const commands: Record<string, { handler: (args: string, ctx: unknown) => Promise<unknown> }> = {};
	const launched: string[] = [];
	registerAnswerCommand(
		{
			addCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<unknown> }) => {
				commands[name] = def;
			},
		} as never,
		state,
		async (spec) => {
			launched.push(spec.answer?.prompt ?? "");
			return { ...skipResult("run-one", ""), status: "completed", id: "run-one" };
		},
	);

	const notices: string[] = [];
	const ctx = (answer?: string) => ({
		cwd: f.root,
		ui: {
			notify: (text: string) => notices.push(text),
			input: async () => answer,
			select: async () => undefined,
		},
	});
	await commands.answer.handler("", ctx(undefined));
	assert.deepEqual(launched, [], "取消时不能派发");
	assert.match(notices.join("\n"), /已取消/);

	await commands.answer.handler("", ctx("选方案 B"));
	assert.equal(launched.length, 1);
	assert.match(launched[0], /选方案 B/);
});

/**
 * 搁置契约：awaiting 的 run 不会被 recover 判死，因此可以隔很久再回来答。
 *
 * recover 只处理 status=running（进程没了才判 orphaned）。若它也扫 awaiting，
 * 用户离开一会儿回来就发现「问题已过期」——那这套问答等于不可用。
 */
test("awaiting 的问题在 recover 后仍可回答（搁置不丢）", async (t) => {
	flags(t, { PI_CODEX_QUESTIONS: "1" });
	const f = await fixture(t);
	// 模拟「run 的进程早已退出」：归属仍指向同一会话（attempt.json 的 status=done、pid 已死），
	// 判活是读时投影，不会再变成可清掉的 orphaned。
	plantIdentity(f.runDir, threadId, { ownerPid: 2147483647 });
	await f.questions.recover();
	assert.equal(f.questions.open().length, 1, "awaiting 不能被 recover 清掉");
	const spec = await f.questions.consume(f.result.questionId!, "迟到的答复");
	assert.equal(spec.answer?.prompt.includes("迟到的答复"), true);
});

test("待答列表按等待时间排序，最久的在最前", async (t) => {
	flags(t, { PI_CODEX_QUESTIONS: "1" });
	const root = temp(t);
	const journal = createMemoryQuestionJournal();
	const make = async (runId: string, createdAt: number) => {
		mkdirSync(join(root, runId), { recursive: true });
		await journal.deps.write([
			{
				runId,
				questionId: `q-${runId}`,
				kind: "asked",
				askedAt: createdAt,
				prompt: `question of ${runId}`,
				threadId,
				agent: "codex",
				nextStep: "continue",
				expiresAt: Date.now() + 86400_000,
				revision: 1,
				resumeSpec: { task: "t", cwd: root },
			},
		]);
		plantIdentity(join(root, runId), threadId);
	};
	await make("newer", Date.now());
	await make("older", Date.now() - 7_200_000);
	const questions = createQuestions(root, journal.deps);
	await questions.ready();
	assert.deepEqual(
		questions.open().map((question) => question.runId),
		["older", "newer"],
	);
});

/**
 * 快捷键与命令共用同一段交互：注册了就必须能触发，且开关关闭时不注册。
 * 注册**两个键**：`alt+o` 在很多终端/tmux 里是 XON 流控（0x11），按键到不了 Pi——
 * 用户按了"没反应"而页脚还写着 ctrl+q（当时注册的键）（实测反馈）。`alt+a` 走 ESC 序列，终端不拦。
 */
test("回答快捷键在开关打开时注册 alt+a 与 alt+o，关闭时不注册", async (t) => {
	flags(t, { PI_CODEX_QUESTIONS: "1" });
	const state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	const shortcuts: { key: string; description: string }[] = [];
	registerAnswerShortcut(
		{ registerShortcut: (key: string, options: { description: string }) => shortcuts.push({ key, ...options }) } as never,
		state,
		async () => skipResult("unused", ""),
	);
	assert.deepEqual(
		shortcuts.map((s) => s.key),
		["alt+a", "alt+o"],
		"两个键都要注册；缺 alt+a 就等于在多数终端里没有快捷键",
	);

	flags(t, { PI_CODEX_QUESTIONS: "0" });
	const off: unknown[] = [];
	registerAnswerShortcut(
		{ registerShortcut: (key: string, options: unknown) => off.push({ key, options }) } as never,
		createExtensionState(),
		async () => skipResult("unused", ""),
	);
	assert.equal(off.length, 0);
});

/**
 * 失效工作目录的问题不能再出现在待答列表里。
 *
 * 实测事故：测试 fixture 的临时目录被删后，假问题仍挂在真实列表，用户按 alt+a（当时是 ctrl+q）
 * 选中后只得到「delegate cwd ... 不是可访问目录」——一个点了必然报错的选项。
 */
test("cwd 已不存在的问题不出现在待答列表，且被 recover 回收", async (t) => {
	flags(t, { PI_CODEX_QUESTIONS: "1" });
	const root = temp(t);
	const deadCwd = join(root, "gone");
	mkdirSync(deadCwd, { recursive: true });
	plantIdentity(join(root, "run-dead"), threadId);
	const journal = createMemoryQuestionJournal();
	await journal.deps.write([
		{
			runId: "run-dead",
			questionId: "q-dead",
			kind: "asked",
			prompt: "还答得了吗？",
			threadId,
			agent: "codex",
			nextStep: "continue",
			expiresAt: Date.now() + 86400_000,
			revision: 1,
			resumeSpec: { task: "t", cwd: deadCwd },
		},
	]);
	const questions = createQuestions(root, journal.deps);
	await questions.ready();
	rmSync(deadCwd, { recursive: true, force: true });
	assert.deepEqual(questions.open(), [], "cwd 没了就不该列出");
	await questions.recover();
	const folded = await journal.deps.hydrate();
	assert.equal(folded[0].state, "cancelled");
});

/**
 * partial + blocker 也必须能提问。
 *
 * 现场（a-share run mxgfaqxz）：用户答复后 resume 跑了 581s，模型报
 * `status: "partial"` + blocker（缺三个输入路径），旧的 finish() 只认 blocked，
 * 于是 run 被判 failed、用户的答复等于白给。
 */
test("partial + 完整 blocker 进 awaiting；partial 无 blocker 仍失败", async (t) => {
	flags(t, { PI_CODEX_QUESTIONS: "1" });
	const withBlocker = await fixture(t, { ...blocked, status: "partial" });
	withBlocker.result.status = "completed";
	await withBlocker.questions.finish(withBlocker.result, withBlocker.args);
	assert.equal(withBlocker.result.status, "awaiting", "partial + blocker 应当停下来问人");

	const withoutBlocker = await fixture(t, { ...blocked, status: "partial", blocker: "", nextStep: "" });
	withoutBlocker.result.status = "completed";
	await withoutBlocker.questions.finish(withoutBlocker.result, withoutBlocker.args);
	assert.equal(withoutBlocker.result.status, "completed", "没说清卡点就不该打扰人");
});

/**
 * 待裁决必须落成**持久**问题，且作答要真的写决策卡。
 *
 * 现场：讨论停在 awaiting-decision 时，如果只有内存状态，重启后没人知道有东西等人拍板；
 * 而作答若走"续跑 agent"的老路径，就会去 resume 一个并不存在的线程。
 * 这条用例锁三件事：登记后出现在 open 列表、能按 ref 查到、作答后状态变 answered 且不再 open。
 */
test("待裁决登记为持久问题：可查、可答、答后不再出现在待答列表", async (t) => {
	flags(t, { PI_CODEX_QUESTIONS: "1" });
	const { createQuestions } = await import("./questions.js");
	const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const discussionDir = mkdtempSync(join(tmpdir(), "discuss-question-"));
	mkdirSync(discussionDir, { recursive: true });
	// 讨论目录里必须有 manifest：待裁决的"还新鲜吗"按它判（没有 manifest 说明讨论已被回收）
	writeFileSync(join(discussionDir, "manifest.json"), JSON.stringify({ runId: "run-decide-1" }));
	t.after(() => rmSync(discussionDir, { recursive: true, force: true }));
	const questions = createQuestions(discussionDir, createMemoryQuestionJournal().deps);
	const registered = await questions.askDecision({
		runId: "run-decide-1",
		question: "侧边栏等待回复要不要引入状态机？",
		options: ["引入状态机", "沿用轮询+超时"],
		discussionDir,
		context: "纪要",
	});
	assert.equal(registered.kind, "decision");
	assert.equal(registered.state, "open");
	assert.deepEqual(registered.options, ["引入状态机", "沿用轮询+超时"]);
	assert.ok(
		questions.open().some((entry) => entry.questionId === registered.questionId),
		"必须出现在待答列表（footer 的 ?N 与 /codex answer 都靠它）",
	);
	const peeked = questions.peek(registered.questionId);
	assert.equal(peeked?.kind, "decision", "answerQuestion 靠 peek 区分待裁决与 agent 提问");
	await questions.markAnswered(registered.questionId, "引入状态机");
	assert.equal(questions.peek(registered.questionId), undefined, "答过的不该再被 peek 到");
	assert.ok(!questions.open().some((entry) => entry.questionId === registered.questionId));
});

test("构造期不许同步读 state：hydration 必须延后一个微任务（TDZ 真 bug）", async () => {
	// 现场：`app/state.ts` 在 state 字面量里调 createQuestions，而 deps.ensure 会同步读 state。
	// 若 createQuestions 构造期就调用 ensure，会抛
	// `ReferenceError: Cannot access 'state' before initialization`，
	// 被 catch 成 "question persistence failed"，两个外派任务因此报废（2026-12-13）。
	const root = mkdtempSync(join(tmpdir(), "questions-tdz-"));
	try {
		let created: { hydrationFailure: () => string | undefined } | undefined;
		// 这段就是 app/state.ts 的形状：闭包读外层的 const，而 const 正在初始化
		const state = {
			questions: createQuestions(root, {
				ensure: async () => {
					// 故意同步读 state：TDZ 会在这里炸
					void (state as { ready?: boolean }).ready;
				},
				hydrate: async () => [],
				record: async () => {},
				claim: async () => undefined,
				journal: async () => [],
			} as never),
		};
		created = state.questions as unknown as { hydrationFailure: () => string | undefined };
		await new Promise((resolve) => setTimeout(resolve, 20));
		const failure = created.hydrationFailure();
		assert.equal(failure, undefined, `构造期同步读 state 会让 hydration 失败：${failure}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
