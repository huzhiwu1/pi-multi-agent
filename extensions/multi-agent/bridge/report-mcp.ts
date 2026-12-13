/**
 * 把报告通道做成一个**真正的 MCP 工具**（`submit_report`），并生成可直接运行的 server 文件。
 *
 * 为什么生成而不是 import：Pi 用 jiti 加载 TS 扩展，而 MCP server 是被 qoder 以
 * `node <file>` 拉起的**独立子进程**——它不能 import 我们的 `.ts`（Node 不会把 `./x.js` 解析到 `x.ts`）。
 * 因此把 schema 一起内嵌生成一个自包含 `.mjs`：schema 仍是单一事实来源（来自 `core/report.ts`），
 * 运行时不依赖仓库代码，也不会因为扩展升级而残留旧行为（每次派发生成新文件）。
 *
 * 边界：server 只读入参、只写 `<reportDir>/report.json`；不碰仓库。
 * 挂了它 = 形状由函数调用强制；不挂/挂失败 = 完全回落到原有"提示词 + 返工"路径。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAgentsConfig } from "../core/agents-config.js";
import { RESULT_SCHEMA } from "../core/report.js";
import type { MountedMcpServers } from "../core/mount.js";

export const REPORT_TOOL_NAME = "submit_report";
export const REPORT_SERVER_FILE = "report-mcp.mjs";

/**
 * 自包含 server 源码。校验刻意保持"结构级"（required/枚举/基础类型）：
 * 这与 `validateReportSchema` 的严格度一致，但省掉了把整个报告校验器搬进子进程的成本。
 */
export function renderReportServerSource(): string {
	const schema = JSON.stringify(RESULT_SCHEMA);
	return `#!/usr/bin/env node
// 由 pi-multi-agent 生成（勿手改）：MCP stdio server，唯一工具 submit_report。
import { linkSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const SCHEMA = ${schema};
const TOOL = ${JSON.stringify(REPORT_TOOL_NAME)};
const REPORT_DIR = process.env.PI_REPORT_DIR || process.cwd();

function issueOf(payload) {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "入参必须是对象";
	// 模型常用 null 表示"没有内容"（实测 blocker/firstError 都写成 null）。这类 null 不算缺字段：
	// 下面按类型把 null 归一成空串/空数组/空对象，而不是让它返工一轮。
	for (const key of SCHEMA.required || []) {
		if (!(key in payload)) continue;
		if (payload[key] !== null) continue;
		// firstError 的 schema 本身就允许 null（anyOf），其余按类型归一。
		if (key === "firstError") continue;
		payload[key] = key === "changedFiles" || key === "evidence" || key === "commands" ? [] : "";
	}
	const missing = (SCHEMA.required || []).filter((key) => !(key in payload));
	if (missing.length) return "缺少字段：" + missing.join(", ");
	const status = payload.status;
	const allowed = ((SCHEMA.properties.status || {}).enum) || [];
	if (allowed.length && !allowed.includes(status)) return "status 只能是 " + allowed.join("|") + "（收到 " + JSON.stringify(status) + "）";
	for (const key of ["summary", "report", "tests", "blocker", "nextStep"])
		if (typeof payload[key] !== "string") return key + " 必须是字符串";
	for (const key of ["changedFiles", "evidence", "commands"])
		if (!Array.isArray(payload[key])) return key + " 必须是数组";
	return undefined;
}

let seq = 0;
function handle(message) {
	const id = message.id;
	const reply = (result) => ({ jsonrpc: "2.0", id, result });
	switch (message.method) {
		case "initialize":
			return reply({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "pi-report", version: "0.1.0" } });
		case "initialized":
		case "notifications/initialized":
			return undefined;
		case "tools/list":
			return reply({
				tools: [
					{ name: TOOL, description: "提交本轮任务的最终报告（唯一被接受的答复通道）", inputSchema: SCHEMA },
					{
						name: "pi_message",
						description:
							"给主 agent 或依赖你的任务发一条消息。type=question/info/discovery 时**不阻塞**（继续干活，答案下一轮出现）；type=blocker 才停下等答案。",
						inputSchema: {
							type: "object",
							properties: {
								to: { type: "string", description: "lead（主 agent）或 task-<id>（另一个任务）" },
								type: { type: "string", enum: ["question", "blocker", "discovery", "info"] },
								body: { type: "string", description: "消息正文" },
							},
							required: ["to", "type", "body"],
						},
					},
				],
			});
		case "tools/call": {
			const params = message.params || {};
			if (params.name === "pi_message") {
				const args = params.arguments || {};
				if (typeof args.body !== "string" || !args.body.trim())
					return reply({ content: [{ type: "text", text: "pi_message 需要 body" }], isError: true });
				const types = ["question", "blocker", "discovery", "info"];
				const dir = join(REPORT_DIR, "messages");
				mkdirSync(dir, { recursive: true });
				// 与 core/message-channel 的 id 规则一致：ts + pid + 进程内自增，避免同毫秒撞号。
				seq += 1;
				const msgId = \`msg-\${Date.now()}-\${process.pid}-\${seq}\`;
				const msg = {
					id: msgId,
					from: "agent",
					to: typeof args.to === "string" && args.to.trim() ? args.to : "lead",
					type: types.includes(args.type) ? args.type : "info",
					body: args.body,
					ts: Date.now(),
				};
				const target = join(dir, \`\${msgId}.json\`);
				const tmp = target + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
				try {
					writeFileSync(tmp, JSON.stringify(msg, null, 2));
					// 与 core/atomic-write 的 atomicClaim 一致：硬链接让同 id 只有一个写者成功。
					linkSync(tmp, target);
					// 链接成功即内容已落到 target：tmp 只是中转，不删就会每条消息在 messages/ 里留一个垃圾文件
					// （评审 set5 medium，实测一次评审跑了 36 条消息就多 36 个 .tmp-*）。
					try {
						unlinkSync(tmp);
					} catch {
						/* 删不掉不影响消息本身 */
					}
				} catch (writeError) {
					try { unlinkSync(tmp); } catch { /* best effort */ }
					throw writeError;
				}
				const hint = msg.type === "blocker" ? "（已标记为阻断，主 agent 会尽快答复）" : "（不阻塞，你可以继续做其他部分）";
				return reply({ content: [{ type: "text", text: \`消息 \${msgId} 已发送\${hint}\` }], isError: false });
			}
			if (params.name !== TOOL) return { jsonrpc: "2.0", id, error: { code: -32602, message: "unknown tool: " + String(params.name) } };
			const issue = issueOf(params.arguments);
			if (issue) return reply({ content: [{ type: "text", text: "报告校验未通过：" + issue }], isError: true });
			const target = join(REPORT_DIR, "report.json");
			try {
				mkdirSync(dirname(target), { recursive: true });
				// 与 core/atomic-write.ts 同语义：随机 tmp 名 + rename + 失败清理。
				// 子进程不能 import 我们的 TS，所以这里内联实现（保持两边行为一致）。
				const tmp = target + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
				try {
					writeFileSync(tmp, JSON.stringify(params.arguments, null, 2) + "\\n");
					renameSync(tmp, target);
				} catch (writeError) {
					try { unlinkSync(tmp); } catch { /* best effort */ }
					throw writeError;
				}
			} catch (error) {
				return reply({ content: [{ type: "text", text: "报告落盘失败：" + String(error) }], isError: true });
			}
			return reply({ content: [{ type: "text", text: "报告已接收，本轮结束。" }], isError: false });
		}
		default:
			return id === undefined ? undefined : { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found: " + String(message.method) } };
	}
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
	if (!line.trim()) return;
	let message;
	try {
		message = JSON.parse(line);
	} catch {
		process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) + "\\n");
		return;
	}
	const reply = handle(message);
	if (reply) process.stdout.write(JSON.stringify(reply) + "\\n");
});
`;
}

/** 写入 run 目录并返回可执行的 server 路径（每次派发生成，确保 schema 与当前代码一致）。 */
export function writeReportServer(runDir: string): string {
	const path = join(runDir, REPORT_SERVER_FILE);
	mkdirSync(runDir, { recursive: true });
	writeFileSync(path, renderReportServerSource());
	return path;
}

/**
 * 给 qoder 侧挂载用的 MCP server 条目（默认关：`PI_REPORT_MCP=1` 才挂）。
 *
 * 三条边界：
 * 1. 只读任务**同样要挂**——报告是"结论"，不是"改动清单"；只读分析恰恰最需要结构化结论
 *    （早先把 read 排除是一个判断错误：那样只读任务的报告又回到散文解析）；
 * 2. 每次派发生成一份 server 文件，schema 永远跟当前代码一致（不担心旧文件残留旧协议）；
 * 3. 生成/读目录失败返回 undefined —— 挂不上就回落到"提示词 + 返工"，绝不阻断派发。
 */
export interface ReportMountOptions {
	runDir?: string;
	mountedMcp?: { servers?: MountedMcpServers };
	enabled?: boolean;
}
export function reportServerMount(options: ReportMountOptions): MountedMcpServers | undefined {
	// 配置优先；环境变量只在显式设置时作为排障覆盖（0 关、1 开）。
	// 默认**开**：功能装完就该能用，而不是让用户先去设一个环境变量（用户明确要求）。
	const env = process.env.PI_REPORT_MCP;
	const configured = options.enabled ?? loadAgentsConfig().reportTool ?? true;
	const enabled = env === undefined ? configured : env === "1";
	if (!enabled) return undefined;
	if (!options.runDir) return undefined;
	// 已经有人挂了同名 server 时不覆盖用户的选择。
	if (options.mountedMcp?.servers?.["pi-report"]) return undefined;
	try {
		return {
			"pi-report": {
				command: process.execPath,
				args: [writeReportServer(options.runDir)],
				env: { PI_REPORT_DIR: options.runDir },
			},
		};
	} catch {
		return undefined;
	}
}
