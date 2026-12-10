/**
 * delegate 工具的 TUI 渲染（renderCall + renderResult）。
 *
 * 从 ui/tools.ts 抽出来是因为 tools.ts 已超 eslint max-lines（525 > 450）。
 * 与 Pi subagent 的渲染对齐：
 *   - renderCall：工具调用时的即时显示（agent 名、模型、传输、任务摘要）
 *   - renderResult（折叠）：图标 + 状态 + 摘要一行 + 用量 + Ctrl+O 提示
 *   - renderResult（展开）：Container 组件树（输出 Markdown + 工具调用 + 用量）
 *
 * 组件树不需要 key 管理（每次 onUpdate 重建），不存在 setStatus 的残留问题。
 */
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";

/** Pi 的 Theme 类型没有 dim 方法，我们通过 any 桥接。 */
type ThemeAny = { fg: (c: string, t: string) => string; bold: (t: string) => string; dim?: (t: string) => string };

export function delegateRenderCall(args: Record<string, unknown>, theme: ThemeAny): Text {
	const agentName = (args.agent as string) || (args.profile as string) || "codex";
	const transport = (args.transport as string) || "auto";
	const chainLen = (args.chain as unknown[])?.length;
	const tasksLen = (args.tasks as unknown[])?.length;
	const taskPreview = chainLen ? `chain (${chainLen} steps)` : tasksLen ? `parallel (${tasksLen} tasks)` : (args.task as string) || "...";
	const preview = taskPreview.length > 60 ? `${taskPreview.slice(0, 60)}...` : taskPreview;

	const dim = (t: string) => (theme.dim ? theme.dim(t) : theme.fg("muted", t));
	let text = theme.fg("toolTitle", theme.bold("delegate ")) + theme.fg("accent", agentName);
	if (args.model) text += theme.fg("muted", ` · ${args.model}`);
	if (args.effort) text += theme.fg("muted", ` · ${args.effort}`);
	text += theme.fg("muted", ` · ${transport}`);
	if (args.detach) text += theme.fg("warning", " · 后台");
	if (args.sandbox && args.sandbox !== "workspace") text += theme.fg("muted", ` · ${args.sandbox}`);
	text += `\n  ${dim(preview)}`;
	return new Text(text, 0, 0);
}

export function delegateRenderResult(
	result: { content: { type: string; text?: string }[]; details?: unknown },
	{ expanded }: { expanded: boolean },
	theme: ThemeAny,
): Text | Container {
	const dim = (t: string) => (theme.dim ? theme.dim(t) : theme.fg("muted", t));
	const detail = result.details as {
		results?: {
			name?: string;
			status?: string;
			agent?: string;
			durationMs?: number;
			usage?: { input: number; output: number; cached?: number; turns?: number };
			model?: string;
			lastMessage?: string;
			commands?: unknown[];
			error?: string;
		}[];
	};
	const runs = detail?.results ?? [];
	if (!runs.length) {
		const txt = result.content[0];
		return new Text(txt?.type === "text" ? (txt.text ?? "(no output)") : "(no output)", 0, 0);
	}

	if (!expanded) {
		let text = "";
		for (const r of runs) {
			const icon =
				r.status === "completed"
					? theme.fg("success", "✓")
					: r.status === "awaiting"
						? theme.fg("warning", "❓")
						: r.status === "running"
							? theme.fg("warning", "⏳")
							: theme.fg("error", "✗");
			const name = r.name || r.agent || "?";
			const summary = (r.lastMessage || r.error || "").split("\n")[0].slice(0, 60);
			const dur = r.durationMs ? `${Math.round(r.durationMs / 1000)}s` : "";
			const tok = r.usage ? `↑${formatRenderShort(r.usage.input)}↓${formatRenderShort(r.usage.output)}` : "";
			text += `${icon} ${theme.fg("accent", name)} ${theme.fg("muted", `[${r.status || "?"}]`)}`;
			if (dur) text += ` ${dim(dur)}`;
			if (summary) text += `\n  ${dim(summary)}`;
			if (tok) text += ` ${dim(tok)}`;
			text += "\n";
		}
		text += theme.fg("muted", "Ctrl+O 展开完整输出");
		return new Text(text, 0, 0);
	}

	const container = new Container();
	for (const r of runs) {
		const icon = r.status === "completed" ? "✓" : r.status === "awaiting" ? "❓" : r.status === "running" ? "⏳" : "✗";
		container.addChild(
			new Text(
				`${icon} ${theme.fg("accent", theme.bold(r.name || r.agent || "?"))} ${theme.fg("muted", `[${r.status || "?"}]`)}`,
				0,
				0,
			),
		);
		if (r.durationMs) container.addChild(new Text(dim(`耗时 ${Math.round(r.durationMs / 1000)}s`), 0, 0));
		if (r.lastMessage) {
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── 输出 ───"), 0, 0));
			container.addChild(new Markdown(r.lastMessage.slice(0, 4000), 0, 0, {} as never));
		}
		if (r.error) {
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("error", `错误: ${r.error.slice(0, 200)}`), 0, 0));
		}
		if (r.usage) {
			container.addChild(new Spacer(1));
			const u = r.usage;
			container.addChild(
				new Text(
					dim(
						`↑${formatRenderShort(u.input)} ↓${formatRenderShort(u.output)} R${formatRenderShort(u.cached ?? 0)}${r.model ? ` · ${r.model}` : ""}${u.turns ? ` · ${u.turns} turns` : ""}`,
					),
					0,
					0,
				),
			);
		}
		if (r.commands?.length) container.addChild(new Text(theme.fg("muted", `${r.commands.length} 条命令`), 0, 0));
		container.addChild(new Spacer(1));
	}
	return container;
}

function formatRenderShort(n: number): string {
	if (n < 1000) return String(n);
	if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 1000000) return `${Math.round(n / 1000)}k`;
	return `${(n / 1000000).toFixed(1)}M`;
}
