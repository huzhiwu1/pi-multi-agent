/**
 * `/agent config <key> ...` —— 低频配置的统一入口。
 *
 * 为什么单独一个文件：`agent-commands.ts` 已顶到 450 行上限（lint 硬闸），而这段是**纯转发**：
 * 把 `/<key>` 派给同一份 handler，不复制任何逻辑。分出来也让"配置面有多少个入口"一眼可见。
 */
import type { CommandRegistrar } from "./command-router.js";

type SubCommand = Parameters<CommandRegistrar["addCommand"]>[1];

export function registerAgentConfigCommand(router: CommandRegistrar, subs: Map<string, SubCommand>): void {
	router.addCommand("config", {
		description: `低频配置（${["bin", "profile", "quota", "mem", "transport", "sync-skills", "mount", "parallel"].join(" / ")}）：/agent config <key> ...`,
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			const [key, ...rest] = raw.split(/\s+/);
			const command = key ? subs.get(key) : undefined;
			if (!command) {
				const list = [...subs].map(([name, item]) => `  ${name} — ${item.description ?? ""}`).join("\n");
				return ctx.ui.notify(`/agent config <key>\n${list}`, key ? "warning" : "info");
			}
			return command.handler(rest.join(" "), ctx);
		},
	});
}
