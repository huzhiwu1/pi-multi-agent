import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AGENT_DIR } from "../core/config.js";
import { delegateDefinition } from "./delegate-schema.js";

/**
 * `agent` 参数的"默认值"必须是**本机配置里的那个**，不能写死 codex。
 *
 * 现场：会话里那句 `codex (default)` 让模型每轮都主动补上 `agent:"codex"`，
 * 用户配了 `routing.prefer=qoder` 也没用。默认值属于"这台机器的事实"，
 * 应该由配置决定并显示给模型看——这才是"不填就等于 qoder"能成立的前提。
 */
function seedAgents(config: Record<string, unknown>): void {
	mkdirSync(AGENT_DIR, { recursive: true });
	writeFileSync(join(AGENT_DIR, "agents.json"), JSON.stringify(config));
}

test("不填 agent 时用 routing.prefer，并在参数说明里如实写出来", () => {
	seedAgents({ profiles: { "qoder-be": { agent: "qoder", model: "Qwen3.8-Flash" } }, routing: { prefer: "qoder" } });
	const description = (delegateDefinition().parameters as any).properties.agent.description as string;
	assert.match(description, /不填时默认 qoder/);
	assert.doesNotMatch(description, /不填时默认 codex/, "配置了 prefer 就不能再宣称默认 codex");
});

test("没有配置时退回历史默认 codex（不改既有行为）", () => {
	seedAgents({ profiles: {} });
	const description = (delegateDefinition().parameters as any).properties.agent.description as string;
	assert.match(description, /不填时默认 codex/);
});

test("回归（I-084）：`worktree` 必须在 tasks[] item 的 schema 里，否则会被静默裁剪", async () => {
	const { delegateDefinition } = await import("./delegate-schema.js");
	const def = delegateDefinition();
	const item = def.parameters.properties.tasks.items;
	assert.ok("worktree" in item.properties, "item 级也要能要求隔离：安全相关入参不许只存在于顶层");
	// 反向：顶层当然也要有（两条路径同源）
	assert.ok("worktree" in def.parameters.properties);
});
