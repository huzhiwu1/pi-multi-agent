/**
 * 在场标记的契约：只探测、不拦派发。
 *
 * 为什么不用共享租约（`run/leases.ts`）：租约是准入闸门，启用就把 qoder 挡在门外
 * （`bridge/transport.ts` 明确要求 qoder 未绑定租约）。所以跨会话"别互踩"改用这里。
 * 判据错的两个方向都要防：漏报 → 两个会话写同一棵树；误报 → 每个任务都开 worktree，并发白废。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

test("自己的标记不算冲突；别的进程算；过期的不算", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "presence-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	t.after(() => process.env.PI_AGENT_DIR && delete process.env.PI_AGENT_DIR);
	process.env.PI_AGENT_DIR = join(root, "agent");
	const { announceWriter, foreignWriters, retireWriter } = await import("./presence.js");

	const mine = announceWriter(root, "run-1");
	assert.ok(mine, "应当能在可写目录登记");
	assert.equal(foreignWriters(root), 0, "自己的标记不能算冲突（否则每次派发都退化）");

	// 冒充别的活进程：用一个必然不是自己的 pid
	const dir = join(root, "agent", "active-writers");
	const scope = readdirSync(dir)[0];
	writeFileSync(join(dir, scope, "999999-other.json"), JSON.stringify({ pid: 999999, runId: "o", hostname: hostname(), at: Date.now() }));
	assert.equal(foreignWriters(root), 1, "别的进程在写必须算冲突");

	// 过期标记（超过 TTL）不算：进程被 kill -9 后不会留尸体影响后来人
	writeFileSync(
		join(dir, scope, "888888-stale.json"),
		JSON.stringify({ pid: 888888, runId: "s", hostname: hostname(), at: Date.now() - 3_600_000 }),
	);
	assert.equal(foreignWriters(root), 1, "过期标记不该继续算冲突");

	// 反向：不同仓库互不影响
	assert.equal(foreignWriters(join(root, "another-repo")), 0, "不同仓库不应互相阻塞");

	retireWriter("run-1");
	assert.equal(readdirSync(join(dir, scope)).includes(mine!.key + ".json"), false, "收工要撤掉标记");
});

test("坏文件一律跳过：一条坏标记不能让所有派发都变成有冲突", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "presence-bad-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	process.env.PI_AGENT_DIR = join(root, "agent");
	const { announceWriter, foreignWriters } = await import("./presence.js");
	const mine = announceWriter(root, "run-2");
	assert.ok(mine);
	const dir = join(root, "agent", "active-writers");
	const scope = readdirSync(dir)[0];
	writeFileSync(join(dir, scope, "broken.json"), "{not json");
	writeFileSync(join(dir, scope, "wrong-shape.json"), JSON.stringify({ hello: 1 }));
	assert.equal(foreignWriters(root), 0, "读不懂的文件跳过即可，不应判成冲突");
});
