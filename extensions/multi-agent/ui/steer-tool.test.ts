import assert from "node:assert/strict";
import { test } from "node:test";
import { createExtensionState } from "../app/state.js";
import { registerSteerTool } from "./steer-tool.js";

/**
 * 为什么要有这个工具：插话原本只挂在 `/codex steer` 斜杠命令上，而**斜杠命令只有人能敲**，
 * 模型手上没有任何入口 → "常驻进程可插话"对主 agent 实际不可用（用户实测发现）。
 * 这里锁住三条：能投递、已收工要说清怎么办、没有可投递会话时给出可操作的解释。
 */
function tool(sessions: unknown) {
	const state = createExtensionState(undefined, {});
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
	const applied = tool({ steer: async () => ({ status: "applied", runId: "run-1" }) });
	const ok = await applied.execute("1", { run: "latest", message: "改方向：只改文档" });
	assert.match(ok.content[0].text, /已投递/);
	assert.equal(ok.details.status, "applied");

	const deferred = tool({ steer: async () => ({ status: "deferred", runId: "run-2" }) });
	assert.match((await deferred.execute("2", { run: "run-2", message: "x" })).content[0].text, /排队/);
});

test("已收工时说清'怎么接着干'（不自动重启）", async () => {
	const dropped = tool({ steer: async () => ({ status: "dropped", runId: "run-3", reason: "no active turn" }) });
	const out = (await dropped.execute("3", { run: "run-3", message: "x" })).content[0].text;
	assert.match(out, /投递失败（no active turn）/);
	assert.match(out, /resumeRun/, "要指向显式续跑，而不是假装投递成功");
});

test("没有活跃会话时，解释清楚而不是静默失败", async () => {
	const unsupported = tool(undefined);
	const out = (await unsupported.execute("4", { run: "latest", message: "x" })).content[0].text;
	assert.match(out, /仍在运行的 app-server \/ sdk-qoder 会话/);
	assert.equal((await unsupported.execute("4", { run: "latest", message: "x" })).details.status, "unsupported");
});
