/**
 * 焦点切换（`alt+w` / `/codex focus`）的回归：这两个入口是"看别人在跑什么"的唯一不滚动路径。
 *
 * 为什么单独成文件：实现在 watch-focus.ts（从 follow-view.ts 拆出来，那边顶到 450 行上限）。
 * 这里只锁住两条契约：① 没有在跑的 agent 时也必须给回话（沉默等于按坏了）；
 * ② 有多个时按一次换一个、循环且报序号。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerWatchFocus } from "./watch-focus.js";

/**
 * 快捷键的"按键没反应"回归（2026-12-13 用户实测：按 alt+w 静默无输出）。
 *
 * 两条契约：① **任何情况下都要有一句回话**（没有在跑的 agent 也要说）；
 * ② 两个绑定都要注册（alt 在部分终端/复用器里被吞，ctrl+shift+w 兜底）。
 */
test("alt+w：没有在跑的 agent 时给出提示，不静默", async () => {
	const shortcuts: { key: string; handler: () => Promise<void> }[] = [];
	const notes: string[] = [];
	const state = { boardRows: new Map(), runsDir: "/runs" } as never;
	registerWatchFocus(
		{
			registerShortcut: (key: string, options: { handler: () => Promise<void> }) => shortcuts.push({ key, handler: options.handler }),
		} as never,
		{ follow: () => {}, stop: () => {} } as never,
		state,
		(text: string) => notes.push(text),
	);
	assert.deepEqual(shortcuts.map((entry) => entry.key).sort(), ["alt+w", "ctrl+shift+w"], "两个绑定都要有");
	await shortcuts[0].handler();
	assert.match(notes.join("\n"), /没有在跑的 agent/, "沉默等于「按键坏了」");
});

test("alt+w：有在跑的 agent 时循环切换并报出聚焦对象", async () => {
	const shortcuts: { key: string; handler: () => Promise<void> }[] = [];
	const notes: string[] = [];
	const followed: string[] = [];
	const state = {
		runsDir: "/runs",
		boardRows: new Map([
			["r1", { id: "r1", label: "alpha", startedAt: 1, done: undefined }],
			["r2", { id: "r2", label: "beta", startedAt: 2, done: undefined }],
		]),
	} as never;
	registerWatchFocus(
		{
			registerShortcut: (key: string, options: { handler: () => Promise<void> }) => shortcuts.push({ key, handler: options.handler }),
		} as never,
		{ follow: (dir: string) => followed.push(dir), stop: () => {} } as never,
		state,
		(text: string) => notes.push(text),
	);
	await shortcuts[0].handler();
	await shortcuts[0].handler();
	assert.deepEqual(followed, ["/runs/r1", "/runs/r2"], "按一次换一个，循环");
	assert.match(notes[0], /alpha/);
	assert.match(notes[1], /beta.*2\/2/);
});

test("只有一个在跑：再按一次是「收起」，不是重复聚焦同一个", async () => {
	const shortcuts: { key: string; handler: () => Promise<void> }[] = [];
	const notes: string[] = [];
	const followed: string[] = [];
	let stopped = 0;
	const state = {
		runsDir: "/runs",
		boardRows: new Map([["r1", { id: "r1", label: "alpha", startedAt: 1, done: undefined }]]),
	} as { runsDir: string; boardRows: Map<string, unknown>; following?: string };
	registerWatchFocus(
		{
			registerShortcut: (key: string, options: { handler: () => Promise<void> }) => shortcuts.push({ key, handler: options.handler }),
		} as never,
		{ follow: (dir: string) => followed.push(dir), stop: () => void stopped++ } as never,
		state as never,
		(text: string) => notes.push(text),
	);
	await shortcuts[0].handler();
	await shortcuts[0].handler();
	assert.deepEqual(followed, ["/runs/r1"], "只聚焦一次");
	assert.equal(stopped, 1, "第二次按键要收起跟随");
	assert.equal(state.following, undefined, "收起后焦点必须清空，否则面板一直被让位");
	assert.match(notes[1], /收起/);
});
