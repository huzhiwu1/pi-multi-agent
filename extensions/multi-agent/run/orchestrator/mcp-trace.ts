/**
 * 把"这次派发到底带了哪些 MCP server"写进 run 的 meta 与进度日志。
 *
 * 为什么需要：`prepareQoderMcp` 在名单为空或 mcp.json 缺失时**静默返回 undefined**，
 * 于是"配置里有、会话里没有"只能靠子 agent 的回执文案反推——实测为此浪费了两轮完整派发。
 * 留痕之后，一条 `progress.log` 就能回答"到底挂上了没有"。
 */
import { updateMeta } from "../../store/runs.js";
import { appendRetryDetail } from "../../store/logs.js";

export function traceMcpMount(runDir: string, mountedMcp: { servers?: Record<string, unknown> } | undefined): void {
	const servers = Object.keys(mountedMcp?.servers ?? {});
	try {
		updateMeta(runDir, { mcpServers: servers } as Parameters<typeof updateMeta>[1]);
	} catch {
		/* 留痕失败不影响派发 */
	}
	appendRetryDetail(runDir, 0, `MCP: ${servers.join(", ") || "无（未声明 withMcp，或 mcp.json 无已审核同名 server）"}`);
}
