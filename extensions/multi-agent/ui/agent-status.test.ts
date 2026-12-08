import { test } from "node:test";
import assert from "node:assert/strict";
import { describeRunTarget } from "./agent-status.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentsConfig } from "../core/types.js";

const cfg: AgentsConfig = {
	profiles: {
		"qoder-be": { agent: "qoder", model: "dmodel", effort: "high" },
		codex: { agent: "codex", model: "gpt-6-luna", effort: "medium" },
	},
	defaults: { qoder: "qoder-be", codex: "codex" },
};

test("profile 档位来自 profile 级并显示账户名", () => {
	const text = describeRunTarget("qoder", "qoder-be", {}, cfg);
	assert.equal(text, "qoder · qoder-be · dmodel · effort high");
});

test("任务级 model/effort 覆盖 profile 级", () => {
	const text = describeRunTarget("qoder", "qoder-be", { model: "dfmodel", effort: "xhigh" }, cfg);
	assert.equal(text, "qoder · qoder-be · dfmodel · effort xhigh");
});

test("没设过档位时回落到 CLI 自己配置里的真实模型（不是编一个名字）", () => {
	// 用一个不存在的 CODEX_HOME，隔离掉本机 ~/.codex/config.toml 的影响
	const saved = process.env.CODEX_HOME;
	process.env.CODEX_HOME = "/nonexistent-codex-home";
	try {
		const bare: AgentsConfig = { profiles: { codex: { agent: "codex" } }, defaults: { codex: "codex" } };
		assert.equal(describeRunTarget("codex", undefined, {}, bare), "codex · 档位未配置");
	} finally {
		if (saved === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = saved;
	}
});

test("本机有 config.toml / settings.json 时显示其中真实模型与强度", () => {
	const saved = process.env.CODEX_HOME;
	const dir = mkdtempSync(join(tmpdir(), "codex-home-"));
	try {
		writeFileSync(join(dir, "config.toml"), 'model = "gpt-6.1-sol"\nmodel_reasoning_effort = "high"\n');
		process.env.CODEX_HOME = dir;
		const bare: AgentsConfig = { profiles: { codex: { agent: "codex" } }, defaults: { codex: "codex" } };
		assert.equal(describeRunTarget("codex", undefined, {}, bare), "codex · gpt-6.1-sol · effort high");
	} finally {
		if (saved === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = saved;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("未知 profile 明确报错而不是静默回落到默认账户", () => {
	const text = describeRunTarget("qoder", "qoder-xx", {}, cfg);
	assert.match(text, /未知 profile/);
});

test("qoder 未注册时 pickProfile 明确报错；注册了但 defaults 漏写则用第一个", async () => {
	const { pickProfile } = await import("../core/agents-config.js");
	const homeOnly: AgentsConfig = { profiles: { codex: { agent: "codex" } }, defaults: { codex: "codex" } };
	const missing = pickProfile("qoder", homeOnly);
	assert.match(missing.error ?? "", /没有注册 qoder profile/, "家机没注册 qoder 时必须报错，不能默默调起 CLI");
	assert.equal(missing.profile.agent, "qoder");

	const noDefaults: AgentsConfig = { profiles: { "qoder-be": { agent: "qoder" } }, defaults: {} };
	assert.equal(pickProfile("qoder", noDefaults).name, "qoder-be", "注册过但 defaults 漏写：用第一个，不报错");
	assert.equal(pickProfile("qoder", noDefaults).error, undefined);
});
