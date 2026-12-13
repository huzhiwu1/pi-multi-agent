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
 * 命令名 → "你是不是想输入"提示用的候选集。
 *
 * 曾经它是"保留字黑名单"，用于阻止未知子命令落到派发路径（那时 `/codex orchestration` 会被当成任务派出去，
 * 白烧额度）。2026-12-13 起斜杠命令不再派发，黑名单失去意义——只剩"相近名字纠错"这一用途。
 */
const KNOWN_SUBCOMMANDS = [
	"watch",
	"card",
	"runs",
	"jobs",
	"log",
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
	"orchestration",
];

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
		/**
		 * `dispatchCodex` / `dispatchQoder` 保留形参只为兼容调用点：2026-12-13 起斜杠命令不再派发，
		 * 派发统一由 Pi 的 `delegate` 工具负责（用户原话："用这个扩展就是不想自己给其他 agent 派任务"）。
		 */
		register(pi: Pick<ExtensionAPI, "registerCommand">, _dispatchCodex?: CommandHandler, _dispatchQoder?: CommandHandler) {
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
								...(dispatch ? [`  /${namespace} <任务描述> — 直接派发（已弃用，见 README）`] : []),
							].join("\n"),
							"info",
						);
					}
					const command = table.get(name);
					if (command) return command.handler(args, ctx);
					// 斜杠命令**不再承担派发**（2026-12-13 用户裁决）：用这个扩展的人本来就不想手派任务，
					// 派发由 Pi 通过 `delegate` 工具完成；命令面只留"看、干预、配置"。
					// 于是这里也不再需要"保留字防误派"那套（RESERVED 仍用于给相近名字提示）。
					const suggestion = nearestName(name, [...new Set([...table.keys(), ...KNOWN_SUBCOMMANDS])]);
					return ctx.ui.notify(
						`未知子命令 ${name}，可用：${[...table.keys()].join("、")}${suggestion ? `\n你是不是想输入 ${suggestion}？` : ""}`,
						"warning",
					);
				};
			pi.registerCommand("codex", {
				// 子命令列表按实际注册生成：`cost` / `answer` 随开关开关，写死会让菜单列出不存在的命令。
				description: `看 / 干预 / 配置（派发由 Pi 负责）；子命令 ${[...commands.codex.keys()].join(" ")}`,
				handler: route("codex"),
				getArgumentCompletions: argumentCompletions(commands.codex),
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
