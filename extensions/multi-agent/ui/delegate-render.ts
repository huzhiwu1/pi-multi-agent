/**
 * delegate 工具的 TUI 渲染——**照 Pi 自家 renderer 的写法**（`core/tools/renderers/*.ts`）。
 *
 * 三条要点（都是 Pi 上游的做法，不是我们发明的）：
 * 1. **复用 `context.lastComponent`**：`renderCall` 复用 Text 并 `setText`，`renderResult` 复用
 *    Container 并 `clear()` 重建子节点。每次 onUpdate 新建组件会让对白区抖动/重复渲染
 *    （上一版就是每帧 new，实测"子任务进度一刷新整块重画"）。
 * 2. **折叠/展开两套排版**：`options.expanded` 决定给一行摘要还是完整报告；
 *    摘要行只放"状态 · 用时 · 成本 · 一句话"。
 * 3. **组件按需解析**：pi-tui 从 Pi 自己的安装处加载（`ui/pi-tui.ts`）。解析不到就**不注册**渲染器，
 *    回落到 Pi 默认渲染——渲染只是显示层，不能因为它让扩展加载失败（2026-12-11 连挂 8 次 CI 的教训）。
 */
import { defaultPiTuiAnchors, loadPiTui, type PiTui } from "./pi-tui.js";

type ThemeAny = { fg: (c: string, t: string) => string; bold: (t: string) => string; dim?: (t: string) => string };
type AnyComponent = { setText?: (text: string) => void; addChild?: (child: unknown) => void; clear?: () => void; invalidate?: () => void };
type RenderContext = { lastComponent?: AnyComponent; expanded?: boolean; args?: Record<string, unknown> };

type ResultView = {
	content?: { type: string; text?: string }[];
	details?: {
		results?: {
			name?: string;
			status?: string;
			durationMs?: number;
			cost?: number;
			runDir?: string;
			commands?: number;
			changedFiles?: string[];
		}[];
	};
	isError?: boolean;
};

const STATUS_ICON: Record<string, string> = {
	completed: "✓",
	done: "✓",
	failed: "✗",
	blocked: "⊘",
	skipped: "⤼",
	awaiting: "?",
	cancelled: "⊘",
};

function elapsed(ms: number | undefined): string {
	if (!ms || ms < 0) return "";
	const sec = Math.round(ms / 1000);
	return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, "0")}s`;
}

/** 头部一行：delegate <agent> · model · role · transport · sandbox(非默认才显示) · 后台 */
function headerLine(args: Record<string, unknown>, theme: ThemeAny): string {
	const agent = String(args.agent ?? args.profile ?? "codex");
	const dim = (t: string) => (theme.dim ? theme.dim(t) : theme.fg("muted", t));
	let text = theme.fg("toolTitle", theme.bold("delegate ")) + theme.fg("accent", agent);
	if (args.model) text += dim(` · ${args.model}`);
	if (args.role) text += dim(` · ${args.role}`);
	if (args.transport) text += dim(` · ${args.transport}`);
	if (args.sandbox && args.sandbox !== "workspace") text += dim(` · ${args.sandbox}`);
	if (args.job) text += theme.fg("warning", " · 后台");
	return text;
}

function taskPreview(args: Record<string, unknown>, expanded: boolean): string {
	const chain = args.chain as unknown[] | undefined;
	const tasks = args.tasks as unknown[] | undefined;
	const raw = chain?.length
		? `chain (${chain.length} steps)`
		: tasks?.length
			? `parallel (${tasks.length} tasks)`
			: String(args.task ?? "");
	return expanded ? raw : raw.slice(0, 70) + (raw.length > 70 ? "…" : "");
}

export function createDelegateRenderers():
	| {
			renderCall: (args: Record<string, unknown>, theme: ThemeAny, context?: RenderContext) => unknown;
			renderResult: (result: ResultView, options: { expanded: boolean }, theme: ThemeAny, context?: RenderContext) => unknown;
	  }
	| undefined {
	const tui: PiTui | undefined = loadPiTui(defaultPiTuiAnchors());
	if (!tui) return undefined;
	const Spacer = tui.Spacer as unknown as new (n: number) => unknown;

	return {
		renderCall(args, theme, context) {
			const text =
				(context?.lastComponent as { setText: (t: string) => void }) ??
				new (tui.Text as new (t: string, x?: number, y?: number) => { setText?: (t: string) => void })("", 0, 0);
			text.setText?.(`${headerLine(args, theme)}\n  ${theme.fg("muted", taskPreview(args, Boolean(context?.expanded)))}`);
			return text;
		},
		renderResult(result, options, theme, context) {
			const box =
				(context?.lastComponent as { addChild: (c: unknown) => void; clear: () => void }) ??
				new (tui.Container as new () => unknown)();
			box.clear?.();
			const results = result.details?.results ?? [];
			const textOf = (t: string) => new tui.Text(t, 0, 0);
			for (const [index, run] of results.entries()) {
				const icon = STATUS_ICON[run.status ?? ""] ?? "·";
				const colour =
					run.status === "completed" || run.status === "done" ? "success" : run.status === "failed" ? "error" : "warning";
				const bits = [
					elapsed(run.durationMs),
					run.cost !== undefined ? `${run.cost.toFixed(1)} credits` : "",
					run.commands ? `${run.commands} cmd` : "",
				].filter(Boolean);
				const name = run.name && results.length > 1 ? `${run.name} ` : "";
				box.addChild?.(
					textOf(
						`${theme.fg(colour, icon)} ${name}${run.status ?? "?"}${bits.length ? theme.fg("muted", ` · ${bits.join(" · ")}`) : ""}`,
					),
				);
				if (options.expanded) {
					if (run.changedFiles?.length)
						box.addChild?.(textOf(theme.fg("muted", `  改动：${run.changedFiles.slice(0, 8).join("、")}`)));
					if (run.runDir) box.addChild?.(textOf(theme.fg("muted", `  产物：${run.runDir}`)));
					if (index < results.length - 1) box.addChild?.(new Spacer(1));
				}
			}
			// 没有结构化 details（老回执/早期失败）时退回文本首行，避免渲染成空白块。
			if (!results.length) {
				const firstLine =
					result.content?.find((part) => part.type === "text")?.text?.split("\n")[0] ?? (result.isError ? "failed" : "…");
				box.addChild?.(textOf(theme.fg(result.isError ? "error" : "muted", firstLine)));
			}
			return box;
		},
	};
}
