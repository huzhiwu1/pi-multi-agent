/**
 * 把「控制正在运行的派发」这一类工具集中注册：job 状态 / 插话 / 取消 / 合并。
 *
 * 为什么单独一个注册函数：这四件事原本只有斜杠命令（人敲），模型一个都做不到——
 * steer 与 cancel 各踩过一次（能力存在但模型没有入口）。集中在一处，下次加一条控制能力
 * 不会漏掉工具端，也让 `ui/tools.ts` 不越过 eslint 的行数上限。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";
import { registerJobTool } from "./job-tool.js";
import { registerSteerTool } from "./steer-tool.js";
import { registerCancelTool } from "./cancel-tool.js";
import { registerMergeTool } from "./merge-tool.js";
import { registerPlanTool } from "./plan-tool.js";

export function registerControlTools(pi: ExtensionAPI, state: ExtensionState): void {
	registerJobTool(pi, state);
	registerSteerTool(pi, state);
	registerCancelTool(pi, state);
	registerMergeTool(pi, state);
	registerPlanTool(pi); // 计划审批：没有入口 = 审批流实现了没人能用（评审 P1）
}
