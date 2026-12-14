import assert from "node:assert/strict";
import { test } from "node:test";
import { cliModelCacheSize, formatProfileHint, readCliDefaultModel, resolveModelSpec, type CheckedAgentsConfig } from "./agents-config.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 账户清单是**模型选路的输入**，不是给人看的装饰。
 *
 * 现场（用户反馈）：本机注册 3 个 qoder 账户，模型只写 `agent:"qoder"`（= 默认账户），
 * 另外两个账户额度一直空转。清单里必须同时给出「每个账户什么模型/多大上下文/最近用了几次」，
 * 并显式提示多账户要分摊——只列名字时模型没有理由离开默认值。
 */
const cfg: CheckedAgentsConfig = {
	profiles: {
		"qoder-fe": { agent: "qoder", model: "DeepSeek-V4-Pro", contextWindow: 1_000_000 },
		"qoder-be": { agent: "qoder", model: "Qwen3.8-Flash", effort: "max", contextWindow: 128_000 },
		codex: { agent: "codex", model: "gpt-6.2-sol", effort: "low" },
	},
	defaults: { qoder: "qoder-fe", codex: "codex" },
};

test("只列事实字段：agent / 模型 / 思考强度 / 上下文窗口", () => {
	const hint = formatProfileHint(cfg);
	assert.match(hint, /qoder-fe（qoder · DeepSeek-V4-Pro · 1M 上下文）/);
	assert.match(hint, /qoder-be（qoder · Qwen3.8-Flash · effort max · 128k 上下文）/);
	assert.match(hint, /默认 qoder→qoder-fe、codex→codex/);
	// 不许出现倾向性引导或使用次数（那是给 /agent profile list 看的，模型侧只看有哪些可选）
	assert.doesNotMatch(hint, /请分账户|不要都堆给默认那个|建议|推荐|近 24h/);
});

test("单账户时不拼接多余内容", () => {
	const hint = formatProfileHint({ profiles: { codex: { agent: "codex", model: "gpt-6.2-luna" } }, defaults: { codex: "codex" } });
	assert.equal(hint, "本机已注册：codex（codex · gpt-6.2-luna）；默认 codex→codex。");
});

test("没有登记的账户时如实写「无」，不编造", () => {
	assert.match(formatProfileHint({}), /本机已注册：无/);
});

/**
 * ③ CLI 模型缓存（2026-12-14）：改配置必须立刻生效，且键不随编辑次数膨胀。
 *
 * 现场：底部面板 400ms 一帧，`formatAgentTarget` 每次回退都同步读一遍
 * `~/.codex/config.toml` / qoder `settings.json`（无缓存）。引入缓存后，
 * "改完配置不生效"是最容易付出代价的方向，所以这条反向断言比正向更重要。
 */
test("CLI 模型缓存：重复读命中、改内容立刻生效、切换 CODEX_HOME 不串味", (t) => {
	const homeA = mkdtempSync(join(tmpdir(), "cli-model-a-"));
	const homeB = mkdtempSync(join(tmpdir(), "cli-model-b-"));
	const prev = process.env.CODEX_HOME;
	t.after(() => {
		if (prev === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = prev;
		rmSync(homeA, { recursive: true, force: true });
		rmSync(homeB, { recursive: true, force: true });
	});

	process.env.CODEX_HOME = homeA;
	writeFileSync(join(homeA, "config.toml"), 'model = "gpt-A"\nmodel_reasoning_effort = "low"\n');
	assert.deepEqual(readCliDefaultModel("codex"), { model: "gpt-A", effort: "low", source: "config.toml" });
	assert.equal(readCliDefaultModel("codex").model, "gpt-A", "第二次必须命中缓存且结果一致");

	// 改内容 → mtimeNs 必变 → 下一帧必须拿到新模型（缓存不许让改配置失效）
	writeFileSync(join(homeA, "config.toml"), 'model = "gpt-B"\nmodel_reasoning_effort = "high"\n');
	assert.equal(readCliDefaultModel("codex").model, "gpt-B", "改配置必须立刻生效");

	// 版本在值里、不在键里：反复编辑同一个文件也不该新增条目
	assert.ok(cliModelCacheSize() <= 4, `键不该随编辑次数增长：${cliModelCacheSize()}`);

	// 换 CODEX_HOME → 另一个键，读到另一份配置
	writeFileSync(join(homeB, "config.toml"), 'model = "gpt-C"\n');
	process.env.CODEX_HOME = homeB;
	assert.equal(readCliDefaultModel("codex").model, "gpt-C", "不同路径不许串味");

	// stat 失败（文件不存在）仍走真读 → 如实返回"未配置"，不靠缓存猜
	const empty = mkdtempSync(join(tmpdir(), "cli-model-empty-"));
	t.after(() => rmSync(empty, { recursive: true, force: true }));
	process.env.CODEX_HOME = empty;
	assert.equal(readCliDefaultModel("codex").source, "未配置");
});

test("resolveModelSpec 的优先级：task > role > profile > agents.json", () => {
	// 角色声明只在该层没有显式值时生效——任务显式指定永远赢
	assert.equal(resolveModelSpec("codex", {}, {}, {}, {}, { model: "role-m", effort: "high" }).model, "role-m");
	assert.equal(resolveModelSpec("codex", {}, {}, {}, {}, { model: "role-m" }).source, "role");
	assert.equal(
		resolveModelSpec("codex", { model: "task-m" }, {}, {}, {}, { model: "role-m" }).model,
		"task-m",
		"任务显式指定必须压过角色",
	);
	const prof = resolveModelSpec("codex", {}, { model: "profile-m" }, {}, {}, { model: "role-m" });
	assert.equal(prof.model, "role-m", "角色声明压过 profile 默认（角色是'这活适合什么模型'的自述）");
	assert.equal(resolveModelSpec("codex", {}, { model: "profile-m" }, {}, {}).model, "profile-m");
});
