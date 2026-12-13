/**
 * 保留期用例。重点不是"能删"，而是**不该删的不能删**：
 * 非日期目录（混在同一个根里的别的东西）、当天的根、被时钟回拨后被当成未来的根。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dayKey, orchestrationStorageRoot } from "./paths.js";
import { isDayDir, pruneOrchestrationRoots, retentionDays } from "./retention.js";

const NOW = Date.parse("2026-12-12T10:00:00Z");

test("删过期日期根；当天与未来天必须保留", async () => {
	const root = mkdtempSync(join(tmpdir(), "b0-ret-"));
	try {
		for (const day of ["2026-12-01", "2026-12-04", "2026-12-11", "2026-12-13"]) {
			mkdirSync(join(root, day), { recursive: true });
			writeFileSync(join(root, day, "notes.txt"), "x".repeat(64)); // 空目录也可回收，这里只为断言释放字节数
		}
		const result = await pruneOrchestrationRoots(root, { days: 7, now: NOW });
		assert.deepEqual(result.removed.sort(), ["2026-12-01", "2026-12-04"], "只删早于 cutoff 的（12-05 之前）");
		assert.equal(result.kept, 2, "当天之前的 12-11 与未来 12-13 都在保留期");
		assert.ok(result.bytes > 0, "要报告释放了多少字节");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("不删非日期目录（同根下的其它数据不能被保留期误伤）", async () => {
	const root = mkdtempSync(join(tmpdir(), "b0-ret-"));
	try {
		mkdirSync(join(root, "archive"), { recursive: true });
		mkdirSync(join(root, "2026-01-01"), { recursive: true });
		const result = await pruneOrchestrationRoots(root, { days: 7, now: NOW });
		assert.deepEqual(result.removed, ["2026-01-01"]);
		assert.equal(isDayDir("archive"), false);
		assert.equal(isDayDir("2026-12-12"), true);
		assert.equal(isDayDir("2026-13-01"), false, "形状对但日期非法也要拒");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("存储根按天分目录；显式 env 覆盖时不按天（测试要能精确定位）", () => {
	assert.match(orchestrationStorageRoot("/repo", NOW, { PI_AGENT_DIR: "/agent" }), /\/agent\/orchestration\/.+\/2026-12-12$/);
	assert.equal(orchestrationStorageRoot("/repo", NOW, { PI_MULTI_AGENT_ORCHESTRATION_DIR: "/tmp/x" }), "/tmp/x");
	assert.equal(dayKey(NOW), "2026-12-12");
});

test("保留天数可配，非法值回落 7 天", () => {
	assert.equal(retentionDays({}), 7);
	assert.equal(retentionDays({ PI_MULTI_AGENT_RETENTION_DAYS: "3" }), 3);
	assert.equal(retentionDays({ PI_MULTI_AGENT_RETENTION_DAYS: "0" }), 7, "0/负数/NaN 一律回落默认，不能变成'删光'");
});
