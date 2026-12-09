import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { declaredContextWindow, readQoderSettings } from "./qoder-settings.js";

const root = mkdtempSync(join(tmpdir(), "qoder-settings-"));
test.after(() => rmSync(root, { recursive: true, force: true }));

function seed(name: string, settings: unknown): string {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
	return dir;
}

test("读账户声明的 contextWindow：键是 qoder/<别名>，按当前 model.name 取值", () => {
	const dir = seed("fe", {
		model: { name: "dfmodel", preferences: { "qoder/dfmodel": { contextWindow: 1000000, reasoning: { effort: "max" } } } },
	});
	assert.deepEqual(readQoderSettings(dir), { alias: "dfmodel", contexts: { dfmodel: 1000000 } });
	assert.equal(declaredContextWindow(dir), 1000000);
});

test("只声明了一个模型时按它取；多个模型且都没对上 model.name 时返回 undefined（不瞎猜）", () => {
	const single = seed("single", { model: { preferences: { "qoder/xfmodel": { contextWindow: 200000 } } } });
	assert.equal(declaredContextWindow(single), 200000);

	const multi = seed("multi", {
		model: {
			name: "missing",
			preferences: { "qoder/a": { contextWindow: 200000 }, "qoder/b": { contextWindow: 1000000 } },
		},
	});
	assert.equal(declaredContextWindow(multi), undefined);
});

test("没有 settings.json / 结构不对都安全返回空（不抛）", () => {
	assert.deepEqual(readQoderSettings(join(root, "nope")), { contexts: {} });
	const broken = join(root, "broken");
	mkdirSync(broken, { recursive: true });
	writeFileSync(join(broken, "settings.json"), "{not json");
	assert.deepEqual(readQoderSettings(broken), { contexts: {} });
	assert.equal(declaredContextWindow(join(root, "nope")), undefined);
});
