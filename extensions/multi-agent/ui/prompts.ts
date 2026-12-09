import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";

export function registerPrompts(pi: ExtensionAPI, _state: ExtensionState) {
	pi.on("before_agent_start", async (event) => {
		// Pi 会按 section 名自动加 XML 包裹，这里不要再手写一层（实测会变成双层嵌套）
		// Pi 会按 section 名自动加 XML 包裹，这里不要再手写一层（实测会变成双层嵌套）。
		// 判据只写这一处：全局 AGENTS.md 里的派单段落指向本段，避免两套说法互相稀释。
		event.systemPromptOptions.sections["codex-delegation"] = [
			"你有一个 `delegate` 工具，把可并行的重活外包给本机 agent CLI：`agent:\"codex\"` 或 `agent:\"qoder\"`；账户用 `profile` 选（见 /agent-profile）。",
			"",
			"## 什么时候派（命中任意一条就派，不要凭感觉）",
			"- 要改 **≥3 个文件**，或改完还得跑 **≥2 轮**测试/构建才能收敛；",
			"- 有 **≥2 个互不相干**的子任务，能同时做（或分给不同账户/模型）；",
			"- 需要通读 **>2000 行** 才能回答（整模块审计、跨仓库追一条链路）；",
			"- 需要一个**独立视角**（第二评审者、对照实现、独立复现）。",
			"",
			"## 什么时候自己做",
			"- 单文件小改、一次 grep/read 能答、纯问答、要快速试一个假设；",
			"- 需要边看边改、下一步取决于上一步结果的探索；",
			"- 派出去省下的回合数 < 写 brief + 复核的开销。",
			"",
			"## 拿不准就先做一轮",
			"先自己动手做 1 轮（读 + 改 + 验证）。如果发现还需要第 2 轮才开始考虑派——**这个规则就是让你先别派**。",
			"",
			"## 派之前/之后",
			"- 派前：把已知事实、文件指针、验收命令、不要动什么写进 brief（外部 agent 零继承，前缀也不便宜）；追问用 `resume:<name>` 复用同一会话；",
			"- 派后：**自己跑一次验证**再信结论，不凭摘要下结论；报告与代码冲突时以代码为准。",
		].join("\n");
		const tg = (event.systemPromptOptions.toolGuidelines ??= {}) as Record<string, string[]>;
		const list = (tg.delegate ??= []);
		if (!list.some((r) => r.includes("~3 Pi requests"))) {
			list.push("Delegate only when the work would cost more than ~3 Pi requests; otherwise do it yourself.");
		}
	});
}
