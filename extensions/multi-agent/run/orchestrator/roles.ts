/**
 * 派发前的角色决议：自动选角色 + 解析角色文件 + 用角色的 defaultSandbox 收窄沙箱。
 *
 * 为什么单独一个文件：主 orchestrator 已顶到 eslint 上限（620 行），而这段有独立语义
 * （"谁的身份执行、沙箱被收窄到哪一级"），抽出来也顺便让它可以单独测。
 */
import type { SandboxKey } from "../../core/sandbox.js";
import { autoRoleForTask } from "../../core/browser-task.js";
import type { LoadedRole } from "../../prompt/role-loader.js";

export function resolveDispatchRole(
	spec: { task?: string; acceptance?: string[]; role?: string; sandbox?: string },
	prep: { cwd: string; sandboxKey: string },
	resolve: (cwd: string, name: string, sandbox: SandboxKey) => LoadedRole,
): { role?: LoadedRole; error?: string } {
	// 浏览器验收任务没指定角色时自动用 qa-browser：外部 agent 看不到主 agent 的历史，
	// 角色是它拿到"我是谁 / 边界在哪 / 交什么证据"的唯一来源（漏了就退化成"看渲染说正常"）。
	spec.role ??= autoRoleForTask(spec);
	if (spec.role === undefined) return {};
	try {
		const role = resolve(prep.cwd, spec.role, prep.sandboxKey as SandboxKey);
		prep.sandboxKey = role.defaultSandbox;
		return { role };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}
