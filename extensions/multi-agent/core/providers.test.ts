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
