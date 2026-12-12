/**
 * 存储根与小开关的用例。两条硬要求：
 * 1. 显式 env 覆盖时**绝不**拼 owner 子目录（测试与验收要能精确指到临时目录）；
 * 2. 默认路径必须在 AGENT_DIR 的独立子目录下、且按 host+repo 分根（不要与 runs/ 混在一起）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	addAck,
	ensureBaseline,
	orchestrationEnabled,
	orchestrationOwnerKey,
	orchestrationRoot,
	readAck,
	readBaseline,
	setEnabledFlag,
} from "./paths.js";

test("显式 env 覆盖：原样使用，不拼 owner 子目录", () => {
	assert.equal(orchestrationRoot("/repo", { PI_MULTI_AGENT_ORCHESTRATION_DIR: "/tmp/orch" }), "/tmp/orch");
});

test("默认路径：AGENT_DIR/orchestration/<owner>，与 codex-runs 平级而不是其子目录", () => {
	const root = orchestrationRoot("/repo", { PI_AGENT_DIR: "/agent" });
	assert.ok(root.startsWith("/agent/orchestration/"), root);
	assert.ok(!root.includes("codex-runs"), "日志即真相不能落在会被 prune 的 runs/ 下");
});

test("owner 分根：不同目录得到不同根，同一目录稳定（重启后仍能找到自己的日志）", () => {
	// 用真实临时目录：repositoryKey 对不存在的路径会抛（非 git 目录走 cwd 兜底）
	const a = mkdtempSync(join(tmpdir(), "repo-a-"));
	const b = mkdtempSync(join(tmpdir(), "repo-b-"));
	try {
		assert.notEqual(orchestrationOwnerKey(a), orchestrationOwnerKey(b));
		assert.equal(orchestrationOwnerKey(a), orchestrationOwnerKey(a), "同一目录必须稳定，否则 kill -9 后恢复找不到日志");
	} finally {
		rmSync(a, { recursive: true, force: true });
		rmSync(b, { recursive: true, force: true });
	}
});

test("开关：env 显式 1 覆盖一切；没有 env 时看持久化标记（默认关）", () => {
	// 必须给 PI_AGENT_DIR：否则会读真实的 ~/.pi/agent，用户点过 on 之后本用例就不再是"默认关"了
	const isolate = { PI_AGENT_DIR: mkdtempSync(join(tmpdir(), "switch-")) };
	try {
		assert.equal(orchestrationEnabled(isolate), false, "没点过 on 就是关");
		assert.equal(orchestrationEnabled({ ...isolate, PI_MULTI_AGENT_ORCHESTRATION: "0" }), false);
		assert.equal(orchestrationEnabled({ ...isolate, PI_MULTI_AGENT_ORCHESTRATION: "1" }), true);
		setEnabledFlag(true, isolate);
		assert.equal(
			orchestrationEnabled({ ...isolate, PI_MULTI_AGENT_ORCHESTRATION: "0" }),
			false,
			"env=0 是强制关（显式关闭优先于文件标记）",
		);
	} finally {
		rmSync(isolate.PI_AGENT_DIR, { recursive: true, force: true });
	}
});

test("迁移基线：只写一次，之后复用（否则每次启用都刷新，丢写判定会漏）", () => {
	const root = mkdtempSync(join(tmpdir(), "baseline-"));
	try {
		const first = ensureBaseline(root, 1_000);
		const second = ensureBaseline(root, 2_000);
		assert.equal(first, 1_000);
		assert.equal(second, 1_000, "基线一旦写下就不许被后续启用改晚");
		assert.equal(readBaseline(root), 1_000);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("开关持久化：on 记住、off 忘掉，且不影响 env 显式值", () => {
	const dir = mkdtempSync(join(tmpdir(), "flag-"));
	try {
		const env = { PI_AGENT_DIR: dir };
		assert.equal(orchestrationEnabled(env), false, "默认关");
		setEnabledFlag(true, env);
		assert.equal(orchestrationEnabled(env), true, "on 之后必须记住（/reload 不该忘）");
		setEnabledFlag(false, env);
		assert.equal(orchestrationEnabled(env), false);
		assert.equal(orchestrationEnabled({ ...env, PI_MULTI_AGENT_ORCHESTRATION: "1" }), true, "env 仍可强制打开");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("env=0 是强制关：文件标记还在也不许开（显式关闭的直觉）", () => {
	const dir = mkdtempSync(join(tmpdir(), "switch0-"));
	try {
		const env = { PI_AGENT_DIR: dir };
		setEnabledFlag(true, env);
		assert.equal(orchestrationEnabled(env), true);
		assert.equal(orchestrationEnabled({ ...env, PI_MULTI_AGENT_ORCHESTRATION: "0" }), false, "写 0 的意图就是别开");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("确认清单：追加不覆盖、幂等、坏文件当空", () => {
	const root = mkdtempSync(join(tmpdir(), "ack-"));
	try {
		assert.equal(addAck(root, ["a", "b"]), 2);
		assert.equal(addAck(root, ["b", "c"]), 3, "重复确认不重复计数");
		assert.deepEqual([...readAck(root)].sort(), ["a", "b", "c"]);
		writeFileSync(join(root, "acked.json"), "not json", "utf8");
		assert.deepEqual([...readAck(root)], [], "坏文件当空，不许抛");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
