import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PROVIDERS } from "./providers.js";

test("qoder 认证区分 PAT 与本地登录：本地登录够跑 exec，但 SDK 只认 PAT", (context) => {
	const root = mkdtempSync(join(tmpdir(), "provider-qoder-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const provider = PROVIDERS.find((entry) => entry.id === "qoder-cn")!;
	const configDir = join(root, "cfg");
	// 显式给 configDir，否则会去探真实的 ~/.qoder-cn，测试结果取决于本机是否登录过。
	assert.equal(provider.detectAuth({ configDir, env: {} }), false);
	assert.equal(provider.describeAuth!({ configDir, env: {} }), "未认证");
	assert.equal(provider.detectAuth({ configDir, env: { QODERCN_PERSONAL_ACCESS_TOKEN: "   " } }), false);

	mkdirSync(join(configDir, ".auth"), { recursive: true });
	writeFileSync(join(configDir, ".auth", "user"), "{}");
	assert.equal(provider.detectAuth({ configDir, env: {} }), true);
	assert.equal(provider.describeAuth!({ configDir, env: {} }), "本地登录（仅 exec）");

	// 落在 agents.json profile.env 里的 PAT 必须被看见，否则用户照文档存了盘，状态表仍报未就绪。
	const env = { QODERCN_PERSONAL_ACCESS_TOKEN: " pt-from-agents-json " };
	assert.equal(provider.detectAuth({ configDir, env }), true);
	assert.equal(provider.describeAuth!({ configDir, env }), "PAT");
});

test("Codex auth detection needs only recent file metadata, even if contents cannot be read", (context) => {
	const home = mkdtempSync(join(tmpdir(), "provider-auth-"));
	context.after(() => rmSync(home, { recursive: true, force: true }));
	const provider = PROVIDERS.find((entry) => entry.id === "codex")!;
	const directory = join(home, ".codex");
	mkdirSync(directory);
	const path = join(directory, "auth.json");
	assert.equal(provider.detectAuth({ home, env: {} }), false);
	writeFileSync(path, "not valid JSON", { mode: 0 });
	assert.equal(provider.detectAuth({ home, env: {} }), true);
	const stale = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
	utimesSync(path, stale, stale);
	assert.equal(provider.detectAuth({ home, env: {} }), false);
});

test("codex 模型候选来自 CLI 缓存的模型表，默认模型排第一（不然只能手打模型名）", (context) => {
	const home = mkdtempSync(join(tmpdir(), "provider-codex-models-"));
	context.after(() => rmSync(home, { recursive: true, force: true }));
	const provider = PROVIDERS.find((entry) => entry.id === "codex")!;
	// codexHome 默认是 <home>/.codex：测试也走这条路径，避免只测到 configDir 分支
	const codexHome = join(home, ".codex");
	mkdirSync(codexHome, { recursive: true });
	assert.deepEqual(provider.discoverModels({ home, env: {} }), []);

	writeFileSync(join(codexHome, "config.toml"), 'model = "gpt-6-luna"\nmodel_reasoning_effort = "medium"\n');
	writeFileSync(
		join(codexHome, "models_cache.json"),
		JSON.stringify({
			models: [
				{ slug: "gpt-6.2-sol", supported_reasoning_levels: [{ effort: "low" }, { effort: "xhigh" }] },
				{ slug: "gpt-6-luna", supported_reasoning_levels: [{ effort: "medium" }, { effort: "ultra" }] },
			],
		}),
	);
	// 默认模型（config.toml 里的）排第一：它就是当前真正在跑的那个
	assert.deepEqual(provider.discoverModels({ home, env: {} }), ["gpt-6-luna", "gpt-6.2-sol"]);
	// 强度按模型自己的支持表，不是全局白名单（codex 有 ultra）
	assert.deepEqual(provider.effortsFor!({ home, env: {} }, "gpt-6-luna"), ["medium", "ultra"]);
	assert.deepEqual(provider.effortsFor!({ home, env: {} }, "gpt-6.2-sol"), ["low", "xhigh"]);
	// 没指定模型时用默认模型；查不到就返回空（调用方回落到通用档位）
	assert.deepEqual(provider.effortsFor!({ home, env: {} }), ["medium", "ultra"]);
});
