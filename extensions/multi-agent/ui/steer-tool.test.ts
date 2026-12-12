import assert from "node:assert/strict";
import { test } from "node:test";
import { createExtensionState } from "../app/state.js";
import { registerSteerTool } from "./steer-tool.js";

/**
 * 为什么要有这个工具：插话原本只挂在 `/codex steer` 斜杠命令上，而**斜杠命令只有人能敲**，
 * 模型手上没有任何入口 → "常驻进程可插话"对主 agent 实际不可用（用户实测发现）。
 * 这里锁住三条：能投递、已收工要说清怎么办、没有可投递会话时给出可操作的解释。
 */
function tool(sessions: unknown, state = createExtensionState(undefined, {})) {
	state.liveSessions = sessions as never;
	let registered:
		| {
				execute: (
					id: string,
					params: { run: string; message: string },
				) => Promise<{ content: { text: string }[]; details: { status: string } }>;
		  }
		| undefined;
	registerSteerTool(
		{
			registerTool: (entry: { name: string }) => {
				if (entry.name === "codex_steer") registered = entry as never;
			},
		} as never,
		state,
	);
	return registered!;
}

test("applied / deferred 都回一句人话，且 status 如实回传", async () => {
	const applied = tool({ sendMessage: async () => ({ status: "applied", runId: "run-1" }) });
	const ok = await applied.execute("1", { run: "latest", message: "改方向：只改文档" });
	assert.match(ok.content[0].text, /已投递/);
	assert.equal(ok.details.status, "applied");

	const deferred = tool({ sendMessage: async () => ({ status: "deferred", runId: "run-2" }) });
	assert.match((await deferred.execute("2", { run: "run-2", message: "x" })).content[0].text, /排队/);
});

test("投递成功记录文本与工具基线，dropped 不记录", async () => {
	const state = createExtensionState(undefined, {});
	state.boardRows.set("protocol:run-1", { tools: 4 } as never);
	const observed: [string, string, number | undefined][] = [];
	state.bridgeEvents = {
		steer: (runId: string, text: string, tools?: number) => {
			observed.push([runId, text, tools]);
			return true;
		},
	} as never;
	const applied = tool({ sendMessage: async () => ({ status: "applied", runId: "run-1", method: "steer" }) }, state);
	await applied.execute("1", { run: "run-1", message: "补回归用例" });
	const dropped = tool({ sendMessage: async () => ({ status: "dropped", runId: "run-2", reason: "already settled" }) }, state);
	await dropped.execute("2", { run: "run-2", message: "不应落事件" });
	assert.deepEqual(observed, [["run-1", "补回归用例", 4]]);
});

test("已收工时保留队列消息，并明确下次 resume 注入", async () => {
	const queued = tool({ sendMessage: async () => ({ status: "queued", runId: "run-3", method: "queue-only" }) });
	const answered = await queued.execute("3", { run: "run-3", message: "x" });
	assert.match(answered.content[0].text, /已写入消息队列.*resume/);
	assert.equal(answered.details.status, "queued");
});

test("run 目录不存在时明确报错，不能伪称已入队", async () => {
	const dropped = tool({ sendMessage: async () => ({ status: "dropped", runId: "missing", reason: "no such run" }) });
	const out = (await dropped.execute("4", { run: "missing", message: "x" })).content[0].text;
	assert.match(out, /找不到 run 目录（no such run）/);
});

test("没有活跃会话时，解释清楚而不是静默失败", async () => {
	const unsupported = tool(undefined);
	const out = (await unsupported.execute("4", { run: "latest", message: "x" })).content[0].text;
	assert.match(out, /仍在运行的 app-server \/ sdk-qoder 会话/);
	assert.equal((await unsupported.execute("4", { run: "latest", message: "x" })).details.status, "unsupported");
});
