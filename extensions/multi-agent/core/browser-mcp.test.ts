import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkMcpRequest, prepareQoderMcp } from "./mount.js";

/**
 * 回归：浏览器能力（chrome-devtools MCP）要能真正送到**派发时**的 qoder 侧。
 *
 * 现场（I-036）：平台操作类任务无法外派——codex 的 `codex mcp list` 里本来就有 chrome-devtools，
 * qoder 的是空的，于是"点页面/抓请求/看登录态"这类活只能派 codex；而 codex 额度一满就彻底没路。
 *
 * B4 之后链路改为显式 opt-in：`<AGENT_DIR>/mcp.json`（唯一真源）→ 任务 `withMcp` 名单 →
 * `prepareQoderMcp` 过滤后写 per-attempt 快照 → 派发时以 `mcpServers` 传给 SDK /
 * `--mcp-config` 传给 exec。profile 级挂载文件已退役，未声明名单就一个都不投递。
 */
function fixture(t: { after: (fn: () => void) => void }) {
	const agentDir = mkdtempSync(join(tmpdir(), "browser-mcp-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({ mcpServers: { "chrome-devtools": { command: "/opt/chrome-mcp.sh", args: [] } } }),
	);
	mkdirSync(join(agentDir, "run"), { recursive: true });
	return agentDir;
}

test("mcp.json → withMcp 名单 → 派发时的 servers 一路贯通", (t) => {
	const agentDir = fixture(t);
	assert.equal(checkMcpRequest(agentDir, ["chrome-devtools"]), undefined);
	const prepared = prepareQoderMcp(agentDir, join(agentDir, "run"), ["chrome-devtools"]);
	assert.deepEqual(Object.keys(prepared?.servers ?? {}), ["chrome-devtools"], "声明了的浏览器 MCP 必须送达派发快照");
	assert.ok(prepared?.path.endsWith(join("run", "config", "mcp.json")));
});

test("未声明 withMcp 不投递；没配 mcp.json 不硬塞；未知名字在派发边界报错", (t) => {
	const agentDir = fixture(t);
	// 反向断言：配了 mcp.json 但任务没声明 → 一个都不投递（mount=none 默认，不能假装有浏览器能力）
	assert.equal(prepareQoderMcp(agentDir, join(agentDir, "run"), []), undefined);
	// 反向断言：未知名字必须报错，而不是静默丢弃
	assert.match(checkMcpRequest(agentDir, ["nope"]) ?? "", /nope/);
	const empty = mkdtempSync(join(tmpdir(), "browser-mcp-empty-"));
	t.after(() => rmSync(empty, { recursive: true, force: true }));
	mkdirSync(join(empty, "run"), { recursive: true });
	assert.equal(prepareQoderMcp(empty, join(empty, "run"), ["chrome-devtools"]), undefined);
	assert.match(checkMcpRequest(empty, ["chrome-devtools"]) ?? "", /chrome-devtools/, "没配 mcp.json 时任何名字都未知");
});
