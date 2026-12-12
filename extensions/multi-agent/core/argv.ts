import type { AgentName, ArgvCfg } from "./types.js";
import { AGENT_DIR, QODER_EFFORT, QODER_MODEL } from "./config.js";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * 共享 skills 只读根：注入退役（mount=none）后，agent 直接用 Pi 的 skills 真源目录，
 * 不再往对方 home 软链。与其它 roots 走同一个 sandbox=read 闸门——read 时一律不加，
 * 不开后门；目录不存在就不加（换机器/未安装 skills 时派发照常）。
 */
function sharedSkillsRoots(): string[] {
	const skillsDir = join(AGENT_DIR, "skills");
	return existsSync(skillsDir) ? [skillsDir] : [];
}

/**
 * 两个 agent 的 CLI 方言：
 *  codex —— `exec -C <cwd> -s <mode> [resume|fork <id>] --json -o last.md -`（prompt 走 stdin）
 *            -C/-s/--add-dir 是 exec 级选项，必须在子命令**之前**，否则 resume/fork 会报 unexpected argument；
 *  qoder —— `-p -o stream-json --permission-mode <mode> -w <cwd> [-r <id>] <prompt>`（prompt 是位置参数）
 */
export function buildArgv(agent: AgentName, c: ArgvCfg & { mountedMcpConfig?: string }): { argv: string[]; promptViaStdin: boolean } {
	if (agent === "qoder") {
		// qoder 没有 OS 级 sandbox，只有 permission-mode
		// 读任务用 dont_ask（不弹审批但也不放写）；写任务走 yolo（bypass_permissions）——
		// 半自动的 accept_edits 在无 TTY 环境下遇到"要不要执行这条命令"就会停住，
		// 表现同样是"跑一半不动"。权限边界由我们的 roots/protected 守卫兜底。
		const mode = c.sandboxKey === "read" ? "dont_ask" : "bypass_permissions";
		const argv = ["-p", "-o", "stream-json", "--permission-mode", mode, "-w", c.cwd];
		if (c.configDir) argv.push("--config-dir", c.configDir);
		// Strict mode keeps the reviewed run snapshot from merging with ambient MCP settings.
		// 默认**不加** --strict-mcp-config：跑题不等于封锁。
		// strict 的语义是"只准用这份配置里的 MCP，忽略用户自己配的"，
		// 会把 browser / 搜索类 MCP 一起屏蔽掉——研究类任务直接用不了。
		// 需要完全隔离的机器（公司合规）用 PI_MULTI_AGENT_STRICT_MCP=1 显式打开。
		if (c.mountedMcpConfig) {
			argv.push("--mcp-config", c.mountedMcpConfig);
			if (process.env.PI_MULTI_AGENT_STRICT_MCP === "1") argv.push("--strict-mcp-config");
		}
		if (mode === "bypass_permissions") argv.push("--dangerously-skip-permissions");
		if (c.resumeThread) argv.push("-r", c.resumeThread);
		// 显式值 > 环境变量；都没有就交给 qoder 自身配置（不加 -m / --reasoning-effort）
		const model = c.model || QODER_MODEL;
		const effort = c.effort || QODER_EFFORT;
		if (model) argv.push("-m", model);
		if (effort) argv.push("--reasoning-effort", effort);
		// 只在显式配置时传：不传表示"沿用 CLI/模型默认"（日志里体现为 context_window=none）
		if (c.contextWindow) argv.push("--context-window", String(c.contextWindow));
		// qoder 的 dont_ask 会拒绝 workspace 外的读：brief 在 ~/.pi/agent/codex-runs/<id>/，
		// 不加进去它读不到任务书（实测整轮只能 blocked 提问）。codex 的 read-only 没这个限制，
		// 所以这里只对 qoder 生效；写任务继续叠加 roots。
		const briefDir = c.runDir && c.runDir !== c.cwd ? [c.runDir] : [];
		for (const root of new Set([c.cwd, ...briefDir, ...(c.sandboxKey === "read" ? [] : [...(c.roots ?? []), ...sharedSkillsRoots()])]))
			argv.push("--add-dir", root);
		argv.push(c.prompt);
		return { argv, promptViaStdin: false };
	}
	// `-a` 是 codex 的**全局**参数，只能出现在 `exec` 之前：
	//   codex -a never exec ...   ✅
	//   codex exec -a never ...   ❌ unexpected argument '-a'（实测 clap 直接报错）
	const argv: string[] = ["-a", "never", "exec"];
	// -C/-s/--add-dir 是 exec 级选项，必须放在 resume/fork 子命令**之前**：
	// 子命令不接受它们（clap 报 unexpected argument），而一旦不传 -s，
	// resume 会沿用上一轮的 sandbox —— plan 阶段留下的 read-only 会被静默带进实现阶段。
	argv.push("-C", c.cwd, "-s", c.sandboxMode);
	if (c.sandboxMode !== "read-only") {
		for (const root of new Set([c.cwd, ...(c.roots ?? []), ...sharedSkillsRoots()])) argv.push("--add-dir", root);
	}
	// resume 绑定首轮 cwd；要换 cwd 就 fork（fork 接受 exec 级 -C，且保留原会话上下文）
	if (c.forkFrom) argv.push("fork", c.forkFrom);
	// 只出计划的 run 走 fork：不污染原线程的执行历史，便于和实现阶段分开审计。
	// 注意判定用 planOnly，不能用 sandboxKey === "read" —— repair 也是 read，它会走 resume，
	// 用 sandboxKey 判定会把 repair 一起改成 fork（实测导致 awaiting / repair 用例失败）。
	else if (c.planOnly && c.resumeThread) argv.push("fork", c.resumeThread);
	else if (c.resumeThread) argv.push("resume", c.resumeThread);
	argv.push("--json", "--skip-git-repo-check");
	if (c.outputSchema) argv.push("--output-schema", c.outputSchema);
	argv.push("-o", join(c.runDir, "last.md"));
	// 模型/强度的解析已统一在 agents-config.resolveModelSpec（orchestrator 调用）；
	// 这里只保证"没值就不加 -m / -c"，即沿用 CLI 自身配置。
	const model = c.model;
	const effort = c.effort;
	if (model) argv.push("-m", model);
	if (effort) argv.push("-c", `model_reasoning_effort=${JSON.stringify(effort)}`);
	argv.push("-");
	return { argv, promptViaStdin: true };
}
