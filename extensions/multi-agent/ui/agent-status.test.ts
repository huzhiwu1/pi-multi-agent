import assert from "node:assert/strict";
import { test } from "node:test";
import { attentionFooter, describeTransportCapability, resolveEffectiveTransport } from "./agent-status.js";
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
	assert.equal(resolveEffectiveTransport("app-server"), "app-server");
	assert.equal(resolveEffectiveTransport("sdk"), "sdk-codex");
	assert.equal(resolveEffectiveTransport(undefined), "app-server");
	assert.equal(resolveEffectiveTransport(undefined, "qoder"), "exec");
	assert.equal(describeTransportCapability(resolveEffectiveTransport()), "常驻 · 可插话 · 热启动");
	assert.equal(describeTransportCapability("exec"), "一次性 · 不可插话");
	assert.equal(describeTransportCapability("sdk-codex"), "一次性 · 不可插话");
});
