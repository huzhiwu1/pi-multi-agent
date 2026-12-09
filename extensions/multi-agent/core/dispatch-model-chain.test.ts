/**
 * 链路贯通：一次解析出来的 model/effort 必须**真的**出现在每种传输的启动参数里。
 *
 * 为什么单独立一文件：档位解析（agents-config）与传输（exec / app-server / codex-sdk / qoder-sdk）
 * 分属不同层，各自都有测试，但"改了解析层却没接上某个传输"这种断链只有把它们串起来断言才抓得到。
 * 本文件不启动真实 agent、不花钱：exec 只看 argv，SDK 看传给 SDK 的 options，app-server 用假子进程回放协议。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildArgv } from "./argv.js";
import { resolveModelSpec } from "./agents-config.js";
import { runCodexSdk, type CodexLike } from "../bridge/sdk-codex.js";
import { buildQoderQueryOptions } from "../bridge/sdk-qoder.js";
import { runAppServerTurn, startAppServer } from "../bridge/app-server.js";

const model = "gpt-6.2-sol";
const effort = "xhigh";

/** 统一按"配置里写了什么"解析，模拟一个 profile 级档位 */
function resolved(agent: "codex" | "qoder") {
	return resolveModelSpec(agent, {}, { model, effort }, {}, {});
}

test("解析层：profile 级档位被认出来且标注来源", () => {
	for (const agent of ["codex", "qoder"] as const) {
		assert.deepEqual(resolved(agent), { model, effort, source: "profile" });
	}
});

test("exec：qoder 与 codex 的 argv 都带上模型与强度", () => {
	// 与 argv.test.ts 同一套最小配置，只关心 model/effort 两个字段的去向
	const base = { cwd: "/repo", sandboxKey: "read", sandboxMode: "read-only", runDir: "/tmp/run", prompt: "p", worktree: false };
	const qoder = buildArgv("qoder", { ...base, model, effort, contextWindow: 1_000_000 });
	const qoderArgv = qoder.argv;
	assert.deepEqual(qoderArgv.slice(qoderArgv.indexOf("-m"), qoderArgv.indexOf("-m") + 4), ["-m", model, "--reasoning-effort", effort]);
	// 上下文窗口只在显式配置时出现（不传 = 沿用 CLI/模型默认，日志里是 context_window=none）
	assert.deepEqual(qoderArgv.slice(qoderArgv.indexOf("--context-window"), qoderArgv.indexOf("--context-window") + 2), [
		"--context-window",
		"1000000",
	]);
	assert.equal(buildArgv("qoder", { ...base, model, effort }).argv.includes("--context-window"), false);

	const codex = buildArgv("codex", { ...base, model, effort, outputSchema: "/tmp/s.json" });
	const codexArgv = codex.argv;
	assert.ok(codexArgv.includes("-m") && codexArgv[codexArgv.indexOf("-m") + 1] === model);
	// codex 的强度走 -c 覆盖，不是独立旗标
	assert.ok(codexArgv.includes(`model_reasoning_effort="${effort}"`));
});

test("codex-sdk：模型与 modelReasoningEffort 都进了 thread options", async () => {
	let seen: Record<string, unknown> | undefined;
	const fake: CodexLike = {
		startThread(options) {
			seen = options as unknown as Record<string, unknown>;
			return {
				async runStreamed() {
					return { events: (async function* () {})() };
				},
			} as never;
		},
		resumeThread() {
			throw new Error("unexpected resume");
		},
	};
	for await (const _ of runCodexSdk(fake, { prompt: "p", cwd: "/repo", sandbox: "read", model, effort } as never)) {
		assert.fail("没有任何事件");
	}
	assert.equal(seen?.model, model);
	assert.equal(seen?.modelReasoningEffort, effort);
});

test("qoder-sdk：强度走 extraArgs 的 reasoning-effort，模型进 model 字段", () => {
	const queryOptions = buildQoderQueryOptions(
		{ prompt: "p", cwd: "/repo", sandbox: "read", model, effort } as never,
		{ profile: "qoder-cn", pathToQoderCLIExecutable: "/bin/qoderclicn", effort, contextWindow: 200_000 } as never,
		{ daemon: true },
	);
	assert.equal(queryOptions.model, model);
	// 两个都走官方 CLI flag，必须合并而不是互相覆盖
	assert.deepEqual(queryOptions.extraArgs, { "reasoning-effort": effort, "context-window": "200000" });
});

test("app-server：thread/start 带 model，turn/start 带 effort", async (context) => {
	const cwd = mkdtempSync(join(tmpdir(), "pma-chain-"));
	context.after(() => rmSync(cwd, { recursive: true, force: true }));
	// 假 codex：参数不对就直接非零退出，让测试以"进程挂了"的形式失败
	const bin = join(cwd, "codex");
	writeFileSync(
		bin,
		`#!${process.execPath}
if (process.argv.includes("--help")) process.exit(0);
const readline = require("node:readline");
const write = (message) => console.log(JSON.stringify(message));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method, params } = JSON.parse(line);
	if (method === "initialize") return write({ id, result: {} });
	if (method === "initialized") return;
	if (method === "thread/start") {
		if (params.model !== ${JSON.stringify(model)}) process.exit(21);
		return write({ id, result: { thread: { id: "thread" } } });
	}
	if (method === "turn/start") {
		if (params.effort !== ${JSON.stringify(effort)}) process.exit(22);
		write({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item: { type: "agentMessage", text: "OK" } } });
		write({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } });
		return write({ id, result: { turn: { id: "turn" } } });
	}
});
`,
		{ mode: 0o700 },
	);
	const connection = await startAppServer({ bin, cwd });
	context.after(() => connection.close());
	const messages: string[] = [];
	for await (const event of runAppServerTurn(connection, { prompt: "p", cwd, sandbox: "read", model, effort } as never)) {
		if (event.kind === "message.completed") messages.push(event.text);
	}
	assert.deepEqual(messages, ["OK"]);
	connection.close();
});
