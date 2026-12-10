import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyMcpBlocks, planMcpBlocks, prepareQoderMcp, qoderMountPath } from "./mount.js";

/**
 * 回归：浏览器能力（chrome-devtools MCP）要能真正送到**派发时**的 qoder 侧。
 *
 * 现场（I-036）：平台操作类任务无法外派——codex 的 `codex mcp list` 里本来就有 chrome-devtools，
 * qoder 的是空的，于是"点页面/抓请求/看登录态"这类活只能派 codex；而 codex 额度一满就彻底没路。
 *
 * 链路：`<AGENT_DIR>/mcp.json`（唯一真源）→ `prepareQoderMcp` 按 profile 生成运行期配置 →
 * 派发时以 `mcpServers` 传给 SDK / `--mcp-config` 传给 exec。这里逐段验证，避免"配了却没送到"。
 */
function fixture(t: { after: (fn: () => void) => void }) {
	const agentDir = mkdtempSync(join(tmpdir(), "browser-mcp-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	mkdirSync(join(agentDir, "mounts"), { recursive: true });
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({ mcpServers: { "chrome-devtools": { command: "/opt/chrome-mcp.sh", args: [] } } }),
	);
	return agentDir;
}

test("mcp.json → 挂载文件 → 派发时的 servers 一路贯通", (t) => {
	const agentDir = fixture(t);
	const target = { agent: "qoder" as const, configDir: join(agentDir, "qoder-cn"), qoderMcpPath: qoderMountPath(agentDir, "qoder-fe") };
	applyMcpBlocks(planMcpBlocks(agentDir, target, "sync"));
	const runDir = join(agentDir, "run");
	mkdirSync(runDir, { recursive: true });
	const prepared = prepareQoderMcp(agentDir, "qoder-fe", runDir);
	assert.deepEqual(Object.keys(prepared?.servers ?? {}), ["chrome-devtools"], "派发时必须带上浏览器 MCP");
});

test("没配 mcp.json 时不硬塞（不能假装有浏览器能力）", (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "browser-mcp-empty-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const runDir = join(agentDir, "run");
	mkdirSync(runDir, { recursive: true });
	assert.equal(prepareQoderMcp(agentDir, "qoder-fe", runDir), undefined);
});
