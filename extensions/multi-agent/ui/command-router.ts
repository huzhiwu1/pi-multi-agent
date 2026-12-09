/**
 * Groups extension commands under three Pi entry points so each handler can
 * keep its own argument grammar. The routing table belongs to one registration
 * pass because feature switches and handlers belong to that extension state.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type CommandHandler = Command["handler"];
type CommandNamespace = "codex" | "agent";

export interface CommandRegistrar {
	addCommand(name: string, command: Command): void;
}

export function parseCommandInput(input: string) {
	// Only the first token belongs to the router. Keep quoting and interior
	// whitespace in the rest because handlers may accept free-form instructions.
	const [, name = "", args = ""] = input.trimStart().match(/^(\S+)(?:\s+([\s\S]*))?$/) ?? [];
	return { name, args };
}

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
			const route = (namespace: CommandNamespace, dispatch?: CommandHandler): CommandHandler => async (input, ctx) => {
				const { name, args } = parseCommandInput(input ?? "");
				const table = commands[namespace];
				const command = table.get(name);
				if (command) return command.handler(args, ctx);
				// A disabled feature name is still reserved: intending to inspect
				// costs or answer a question must never start a paid delegation.
				if (dispatch && name !== "cost" && name !== "answer") return dispatch(input, ctx);
				if (!name) return ctx.ui.notify(
					[...table].map(([name, command]) => `/${namespace} ${name} — ${command.description}`).join("\n"),
					"info",
				);
				return ctx.ui.notify(`未知子命令 ${name}，可用：${[...table.keys()].join("、")}`, "warning");
			};
			pi.registerCommand("codex", {
				description: "派发 Codex 任务或管理派发记录",
				handler: route("codex", dispatchCodex),
			});
			pi.registerCommand("qoder", {
				description: "把任务派给本机 qoderclicn（credits 计费；--read 只读）",
				handler: dispatchQoder,
			});
			pi.registerCommand("agent", {
				description: "配置和管理外部 agent（无参数显示子命令）",
				handler: route("agent"),
			});
		},
	};
}
