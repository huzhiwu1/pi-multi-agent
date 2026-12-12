/**
 * Groups extension commands under three Pi entry points so each handler can
 * keep its own argument grammar. The routing table belongs to one registration
 * pass because feature switches and handlers belong to that extension state.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type CommandHandler = Command["handler"];
type CommandNamespace = "codex" | "agent";

/** Pi 的补全项只需要这两个字段；不导入 pi-tui 类型，避免多一个 peer。 */
type CompletionItem = { value: string; label: string };

export interface CommandRegistrar {
	addCommand(name: string, command: Command): void;
}

export function parseCommandInput(input: string) {
	// Only the first token belongs to the router. Keep quoting and interior
	// whitespace in the rest because handlers may accept free-form instructions.
	const [, name = "", args = ""] = input.trimStart().match(/^(\S+)(?:\s+([\s\S]*))?$/) ?? [];
	return { name, args };
}

/**
 * 一级子命令补全：输入 `/codex ` 就列出全部子命令。
 *
 * 子命令化的代价是「看不见」：Pi 的 `/` 补全只认注册的命令名，三个入口下拉不出
 * jobs/runs/… 这些子命令。这里补上参数层补全，让用户不用背。
 * 首参数不匹配任何子命令时返回 null——`/codex 修个 bug` 的任务文本不能被拦截。
 */
function argumentCompletions(table: Map<string, Command>) {
	return (prefix: string): CompletionItem[] | null => {
		const items = [...table].map(([name, command]) => ({ value: name, label: `${name} — ${command.description}` }));
		const filtered = items.filter((item) => item.value.startsWith(prefix));
		return filtered.length ? filtered : null;
	};
}

/** 打错子命令时给最近的一个候选，减少「未知子命令」后的二次试错。 */
function nearestName(name: string, keys: string[]): string | undefined {
	const distance = (a: string, b: string): number => {
		const row = Array.from({ length: b.length + 1 }, (_, i) => i);
		for (let i = 1; i <= a.length; i++) {
			let prev = row[0];
			row[0] = i;
			for (let j = 1; j <= b.length; j++) {
				const next = row[j];
				row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
				prev = next;
			}
		}
		return row[b.length];
	};
	const ranked = keys
		.map((key) => ({ key, distance: distance(name, key) }))
		.filter(({ distance: d }) => d <= 2)
		.sort((a, b) => a.distance - b.distance);
	return ranked[0]?.key;
}

/**
 * 永远不会被当成任务描述的名字。
 *
 * 为什么不是"先查是否注册"：注册失败（开关关闭、模块加载出错）时更要安全——
 * 那时落到派发路径就会起一个付费 agent 去执行一个它根本不该执行的名字。
 */
const RESERVED = new Set([
	"orchestration",
	"jobs",
	"runs",
	"log",
	"follow",
	"steer",
	"merge",
	"resume",
	"open",
	"tasks",
	"messages",
	"budget",
	"discuss",
	"cost",
	"answer",
]);

export function createCommandRouter() {
	const commands = { codex: new Map<string, Command>(), agent: new Map<string, Command>() };
	const registrar = (namespace: CommandNamespace): CommandRegistrar => ({
		addCommand(name, command) {
			commands[namespace].set(name, command);
		},
	});
	return {
		codex: registrar("codex"),
		agent: registrar("agent"),
		register(pi: Pick<ExtensionAPI, "registerCommand">, dispatchCodex: CommandHandler, dispatchQoder: CommandHandler) {
			const route =
				(namespace: CommandNamespace, dispatch?: CommandHandler): CommandHandler =>
				async (input, ctx) => {
					const { name, args } = parseCommandInput(input ?? "");
					const table = commands[namespace];
					if (!name) {
						// 无参数先列子命令：子命令化后入口只有三个，不列出来就只能看文档。
						// 派发入口 `/codex` 也走这里，别再退到 dispatch 去只打一行用法。
						return ctx.ui.notify(
							[
								`/${namespace} 子命令`,
								...[...table].map(([sub, command]) => `  /${namespace} ${sub} — ${command.description}`),
								...(dispatch ? [`  /${namespace} <任务描述> — 直接派发`] : []),
							].join("\n"),
							"info",
						);
					}
					const command = table.get(name);
					if (command) return command.handler(args, ctx);
					// 保留字：这些名字**永远**不许落到派发路径。一次误派发 = 白烧额度 + 用户看到
					// 莫名其妙的任务（实测：`/codex orchestration` 被当成任务，agent 去列文件、跑 --version）。
					// 判据是"名字长得像我们的子命令"，而不是"当前是否注册成功"——注册失败也必须安全。
					if (dispatch && !RESERVED.has(name)) return dispatch(input, ctx);
					const suggestion = nearestName(name, [...table.keys()]);
					return ctx.ui.notify(
						`未知子命令 ${name}，可用：${[...table.keys()].join("、")}${suggestion ? `\n你是不是想输入 ${suggestion}？` : ""}`,
						"warning",
					);
				};
			pi.registerCommand("codex", {
				// 子命令列表按实际注册生成：`cost` / `answer` 随开关开关，写死会让菜单列出不存在的命令。
				description: `派发 Codex 任务；子命令 ${[...commands.codex.keys()].join(" ")}`,
				handler: route("codex", dispatchCodex),
				getArgumentCompletions: argumentCompletions(commands.codex),
			});
			pi.registerCommand("qoder", {
				description: "把任务派给本机 qoderclicn（credits 计费；--read 只读）",
				handler: dispatchQoder,
			});
			pi.registerCommand("agent", {
				description: `配置外部 agent；子命令 ${[...commands.agent.keys()].join(" ")}`,
				handler: route("agent"),
				getArgumentCompletions: argumentCompletions(commands.agent),
			});
			// 扁平别名：/codex-jobs、/agent-setup 这类名字靠 Pi 的 `/` 补全直接可发现，
			// 而 `/codex jobs` 需要背子命令。两种写法共用同一个 handler，不再二选一。
			for (const [name, command] of commands.codex) pi.registerCommand(`codex-${name}`, command);
			for (const [name, command] of commands.agent) pi.registerCommand(`agent-${name}`, command);
		},
	};
}
