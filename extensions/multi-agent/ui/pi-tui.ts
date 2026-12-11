/**
 * 按需加载 Pi 的 TUI 组件（`@earendil-works/pi-tui`），**不加依赖**。
 *
 * 背景（2026-12-11，踩过一次）：扩展是"按路径被 Pi 加载"的，我们仓库里没有 pi-tui，
 * 直接 `import "@earendil-works/pi-tui"` 会 ERR_MODULE_NOT_FOUND——tsc 与 smoke 全红，
 * CI 连续 8 次 failure。但那个包其实**就在 Pi 自己的 node_modules 里**，可以用
 * `createRequire(<Pi 包入口>)` 解析到它；Node 24 支持同步 `require(esm)`，所以能在注册工具时同步取到。
 *
 * 设计取舍：
 * - 解析失败就返回 undefined，调用方**不注册自定义渲染**（回落到 Pi 默认渲染）——TUI 是锦上添花，
 *   不能因为一个渲染器让整个扩展加载失败（这正是上一轮的教训）。
 * - 候选路径由调用方传入，本模块不读 process 全局，方便单测。
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";

const PACKAGE = "@earendil-works/pi-tui";

export type PiTui = {
	Text: new (text: string, x?: number, y?: number) => unknown;
	Container: new (...args: never[]) => unknown;
	Markdown: new (...args: never[]) => unknown;
	Spacer: new (...args: never[]) => unknown;
};

/** 从给定的"某个已知文件"出发解析 pi-tui；都不行就返回 undefined（调用方回落到默认渲染）。 */
export function loadPiTui(anchorFiles: (string | undefined)[]): PiTui | undefined {
	for (const anchor of anchorFiles) {
		if (!anchor || !existsSync(anchor)) continue;
		try {
			const mod = createRequire(anchor)(PACKAGE) as Partial<PiTui>;
			if (mod?.Text && mod.Container && mod.Markdown) return mod as PiTui;
		} catch {
			// 该候选不可用，试下一个
		}
	}
	return undefined;
}

/**
 * 默认候选：`process.argv[1]`（Pi 自己的入口，通常在 `<pi 包>/dist/main.js`）。
 * 这是**唯一**可靠的锚点——扩展文件在用户仓库里，从它出发永远解析不到 Pi 的依赖。
 */
export function defaultPiTuiAnchors(argv1 = process.argv[1]): string[] {
	const anchors = [argv1];
	if (argv1) anchors.push(join(dirname(argv1), "package.json"), join(dirname(dirname(argv1)), "package.json"));
	// 排障用覆盖：Pi 装在非常规位置时显式指定（不写进默认值，避免把某台机器的路径固化成事实）
	if (process.env.PI_TUI_ANCHOR) anchors.unshift(process.env.PI_TUI_ANCHOR);
	return anchors.filter(Boolean) as string[];
}
