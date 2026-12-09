import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";

export function registerPrompts(pi: ExtensionAPI, _state: ExtensionState) {
	pi.on("before_agent_start", async (event) => {
		// Pi 会按 section 名自动加 XML 包裹，这里不要再手写一层（实测会变成双层嵌套）
		event.systemPromptOptions.sections["codex-delegation"] = [
			'你有一个 `delegate` 工具，可把重活外包给本机 agent CLI：`agent:"codex"`（ChatGPT 额度）或 `agent:"qoder"`（Qoder credits），都不占 Ark 的按次额度。多实例/多账户用 `profile` 选（见 /agent-profile）。',
			"派它：① 预计 Pi 侧 >3 次请求才能闭环（多文件改动 + 测试迭代）；② ≥2 个独立子任务可并行；③ 需要长时间自主循环；④ 需要独立上下文（通读大模块）；⑤ 需要第二评审者。",
			"不派：单文件小改、一次 survey/read 能答、纯问答、预计省不下请求的活。判据是「派一次能省掉 ≥3 次 Pi 请求」。",
			"派之前先把已知信息放进 files/context（外部 agent 的固定前缀不便宜，别让它从零探索）；追问用 resume:<name> 复用同一会话；要合回主工作区就先给 verify 命令。",
			"拿到报告后必须自己复核一次（一次批量调用跑验证），不要凭摘要下结论。",
		].join("\n");
		const tg = (event.systemPromptOptions.toolGuidelines ??= {}) as Record<string, string[]>;
		const list = (tg.delegate ??= []);
		if (!list.some((r) => r.includes("~3 Pi requests"))) {
			list.push("Delegate only when the work would cost more than ~3 Pi requests; otherwise do it yourself.");
		}
	});
}
