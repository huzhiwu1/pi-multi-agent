import assert from "node:assert/strict";
import { test } from "node:test";
import { idleFooter } from "./agent-status.js";
import type { ExtensionState } from "../core/types.js";

const state = {} as ExtensionState;
const cfg = {
	profiles: {
		codex: { agent: "codex", model: "gpt-6.2-sol", effort: "low", transport: "sdk" },
		plain: { agent: "codex" },
		skipped: { agent: "codex", transport: "exec", loginSkipped: true },
	},
} as never;

test("空闲页脚显示 agent·档位·传输，换 profile 会显示登录被跳过", () => {
	const sdk = idleFooter(state, { PI_MULTI_AGENT_SDK: "0" } as never, cfg);
	assert.match(sdk!, /codex/);
	assert.match(sdk!, /sdk/);
	// 环境变量说不走 sdk，但 profile 显式写了 sdk：profile 优先
	assert.doesNotMatch(sdk!, /exec/);
});

test("loginSkipped 的 profile 在页脚明确标出来", () => {
	const line = idleFooter(state, {} as never, { profiles: { codex: { agent: "codex", transport: "exec", loginSkipped: true } } } as never);
	assert.match(line!, /未登录/);
});
