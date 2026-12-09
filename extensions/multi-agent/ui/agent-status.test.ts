import assert from "node:assert/strict";
import { test } from "node:test";
import { attentionFooter, resolveEffectiveTransport } from "./agent-status.js";
import type { ExtensionState } from "../core/types.js";

const cfg = { profiles: { codex: { agent: "codex" }, skipped: { agent: "codex", loginSkipped: true } } } as never;

function state(over: Partial<ExtensionState> = {}): ExtensionState {
	return { questions: { open: () => [] }, scheduler: { cooling: () => 0 }, ...over } as never;
}

test("footer 在无事发生时保持空——不摆永远不变的配置行", () => {
	assert.equal(attentionFooter(state(), {} as never, cfg), undefined);
});

test("待回答 / 未登录 / 冷却 三类需要注意的状态都会被显示", () => {
	assert.equal(attentionFooter(state({ questions: { open: () => [1, 2] } as never }), {} as never, cfg), "?2 待回答");
	assert.match(
		attentionFooter(state(), {} as never, { profiles: { codex: { agent: "codex", loginSkipped: true } } } as never)!,
		/未登录/,
	);
	assert.match(attentionFooter(state({ scheduler: { cooling: () => 90_000 } as never }), {} as never, cfg)!, /冷却 2m/);
});

test("运行中标签带传输（决定能不能本轮插话）", () => {
	// profile 显式设置优先
	assert.equal(resolveEffectiveTransport("app-server", {}), "app-server");
	assert.equal(resolveEffectiveTransport("sdk", {}), "sdk");
	// 没有显式值时看环境开关，最后默认 exec
	assert.equal(resolveEffectiveTransport(undefined, { PI_MULTI_AGENT_SDK: "1" }), "sdk");
	assert.equal(resolveEffectiveTransport(undefined, {}), "exec");
});
