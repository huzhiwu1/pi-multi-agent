import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AGENT_DIR } from "../core/config.js";
import { createExtensionState } from "./state.js";

/**
 * 提问通道默认必须是**开**的。
 *
 * 现场：本机 `PI_CODEX_QUESTIONS` 未设置 → questions 通道整个 undefined →
 * 讨论的待裁决静默跳过、footer 的 `⚖N 待裁决` 不出现，用户视角是"跑完了没反应"。
 * 扩展装完就该能用，而不是让用户先读文档去设环境变量。
 */
test("提问通道默认开；环境变量与 agents.json 可以关掉它", async (t) => {
	const configPath = join(AGENT_DIR, "agents.json");
	const before = (() => {
		try {
			return readFileSync(configPath, "utf8");
		} catch {
			return undefined;
		}
	})();
	t.after(() => {
		if (before === undefined) rmSync(configPath, { force: true });
		else writeFileSync(configPath, before);
		delete process.env.PI_CODEX_QUESTIONS;
	});

	// 没有任何配置也没有环境变量 → 开
	rmSync(configPath, { force: true });
	delete process.env.PI_CODEX_QUESTIONS;
	assert.ok(createExtensionState().questions, "不配置时必须默认可用");

	// agents.json 显式 false → 关
	mkdirSync(AGENT_DIR, { recursive: true });
	writeFileSync(configPath, JSON.stringify({ questions: false }));
	assert.equal(createExtensionState().questions, undefined, "agents.json 的 false 要生效");

	// 环境变量优先（排障/迁移用）
	writeFileSync(configPath, JSON.stringify({ questions: false }));
	process.env.PI_CODEX_QUESTIONS = "1";
	assert.ok(createExtensionState().questions, "env=1 覆盖 agents.json 的 false");
	process.env.PI_CODEX_QUESTIONS = "0";
	assert.equal(createExtensionState().questions, undefined, "env=0 可强制关闭");
});
