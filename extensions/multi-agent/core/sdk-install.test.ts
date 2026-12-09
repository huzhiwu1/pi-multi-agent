import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "sdk-install-"));
test.after(() => rmSync(root, { recursive: true, force: true }));
// 让解析落在临时目录，不碰真实的 ~/.pi/agent/sdk
process.env.PI_AGENT_SDK_DIR = root;

const { importSdk, resolveSdkFromRoot, sdkRoot, SDK_PACKAGES } = await import("./sdk-install.js");

function seedPackage(name: string, body: string): void {
	const dir = join(root, "node_modules", name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", type: "module", main: "index.js" }));
	writeFileSync(join(dir, "index.js"), body);
}

test("没装时解析返回 undefined（调用方据此退回 exec）", () => {
	assert.equal(sdkRoot(), root);
	assert.equal(resolveSdkFromRoot("qoder"), undefined);
	assert.equal(resolveSdkFromRoot("codex"), undefined);
});

test("装到 <sdkRoot> 后既能解析入口也能被 importSdk 加载", async () => {
	seedPackage(SDK_PACKAGES.qoder, "export const marker = 'qoder-sdk-loaded';\n");
	const entry = resolveSdkFromRoot("qoder");
	assert.ok(entry?.endsWith("index.js"));
	const loaded = (await importSdk("qoder")) as { marker?: string };
	assert.equal(loaded.marker, "qoder-sdk-loaded");
	// 另一个 agent 不受影响
	assert.equal(resolveSdkFromRoot("codex"), undefined);
});

test("两个包各装各的，互不覆盖", async () => {
	seedPackage(SDK_PACKAGES.codex, "export const marker = 'codex-sdk-loaded';\n");
	assert.equal(((await importSdk("codex")) as { marker?: string }).marker, "codex-sdk-loaded");
	assert.equal(((await importSdk("qoder")) as { marker?: string }).marker, "qoder-sdk-loaded");
});
