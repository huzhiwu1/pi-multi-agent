import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadPiTui } from "./pi-tui.js";

/**
 * 这个模块存在的唯一理由：**不新增依赖**也能拿到 Pi 的渲染组件。
 * 所以两条都要锁住：能从"Pi 安装处"解析到；解析不到时必须安静地返回 undefined
 * （上一轮就是因为硬 import 让整个扩展 + CI 全部挂掉）。
 */
function fakePi(t: { after: (fn: () => void) => void }) {
	const root = mkdtempSync(join(tmpdir(), "pi-tui-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const pkgDir = join(root, "node_modules", "@earendil-works", "pi-tui");
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(
		join(pkgDir, "package.json"),
		JSON.stringify({ name: "@earendil-works/pi-tui", version: "0.0.0", type: "module", main: "index.js" }),
	);
	writeFileSync(
		join(pkgDir, "index.js"),
		"export class Text { constructor(t){ this.t=t; } }\nexport class Container {}\nexport class Markdown {}\nexport class Spacer {}\n",
	);
	const anchor = join(root, "package.json");
	writeFileSync(anchor, JSON.stringify({ name: "pi-coding-agent", version: "0.0.0" }));
	return anchor;
}

test("从 Pi 安装处解析到渲染组件（不新增依赖）", (t) => {
	const tui = loadPiTui([fakePi(t)]);
	assert.ok(tui, "应该解析到");
	assert.equal(typeof tui?.Text, "function");
	assert.equal(typeof tui?.Container, "function");
});

test("解析不到时返回 undefined，调用方回落到默认渲染（绝不让扩展加载失败）", () => {
	assert.equal(loadPiTui(["/nonexistent/package.json"]), undefined);
	assert.equal(loadPiTui([]), undefined);
});
