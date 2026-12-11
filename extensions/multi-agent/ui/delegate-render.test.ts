import assert from "node:assert/strict";
import { test } from "node:test";
import { createDelegateRenderers } from "./delegate-render.js";

/**
 * 渲染器照 Pi 自家 `core/tools/renderers/*.ts` 的写法：**复用 context.lastComponent**
 * （Text 用 setText、Container 用 clear 后重建子节点）。不复用就会每帧新建组件，
 * 子任务进度一刷新整块重画（上一版实测的抖动）。
 * pi-tui 拿不到时返回 undefined = 不注册渲染器，扩展照常工作。
 */
const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

test("拿不到 pi-tui 时返回 undefined（绝不因为渲染让扩展加载失败）", () => {
	// 本进程的 argv[1] 不是 Pi 入口，且没有 PI_TUI_ANCHOR → 解析不到
	const saved = process.env.PI_TUI_ANCHOR;
	delete process.env.PI_TUI_ANCHOR;
	try {
		assert.equal(createDelegateRenderers(), undefined);
	} finally {
		if (saved !== undefined) process.env.PI_TUI_ANCHOR = saved;
	}
});

test("能解析到 pi-tui 时：renderCall 复用同一个 Text，renderResult 复用同一个 Container 并清空重建", async (t) => {
	const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = mkdtempSync(join(tmpdir(), "delegate-render-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const pkgDir = join(root, "node_modules", "@earendil-works", "pi-tui");
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-tui", type: "module", main: "index.js" }));
	writeFileSync(
		join(pkgDir, "index.js"),
		`export class Text { constructor(text){ this.text = text; } setText(t){ this.text = t; } }
export class Container { constructor(){ this.children = []; } addChild(c){ this.children.push(c); } clear(){ this.children = []; } invalidate(){} }
export class Markdown { constructor(t){ this.t = t; } }
export class Spacer { constructor(n){ this.n = n; } }`,
	);
	const anchor = join(root, "package.json");
	writeFileSync(anchor, JSON.stringify({ name: "pi-coding-agent" }));
	const saved = process.env.PI_TUI_ANCHOR;
	process.env.PI_TUI_ANCHOR = anchor;
	t.after(() => {
		if (saved === undefined) delete process.env.PI_TUI_ANCHOR;
		else process.env.PI_TUI_ANCHOR = saved;
	});

	const renderers = createDelegateRenderers();
	assert.ok(renderers, "应能解析到 fixture 里的 pi-tui");
	const callText: { text?: string; setText: (t: string) => void } = {
		setText(t) {
			this.text = t;
		},
	};
	const first = renderers!.renderCall({ agent: "qoder", model: "Qwen3.8-Max", role: "qa-browser", task: "打开页面验收" }, theme, {
		lastComponent: callText,
	}) as { text?: string };
	assert.equal(first, callText, "必须复用 lastComponent，而不是每帧新建");
	assert.match(String((first as { text?: string }).text), /delegate qoder/);

	const box = {
		children: [] as unknown[],
		addChild(c: unknown) {
			this.children.push(c);
		},
		clear() {
			this.children = [];
		},
	};
	const rendered = renderers!.renderResult(
		{ details: { results: [{ status: "completed", durationMs: 188000, cost: 10.9, runDir: "/runs/x", commands: 2 }] } },
		{ expanded: false },
		theme,
		{ lastComponent: box },
	) as { children: unknown[] };
	assert.equal(rendered, box, "Container 也要复用");
	assert.equal(box.children.length, 1, "折叠时只给一行摘要");
	renderers!.renderResult(
		{ details: { results: [{ status: "completed", changedFiles: ["a.ts"], runDir: "/runs/x" }] } },
		{ expanded: true },
		theme,
		{ lastComponent: box },
	);
	assert.ok(box.children.length > 1, "展开后要清空重建并显示更多信息");
});
