/**
 * 审计的判据：**只有读它才算依赖**。
 * 写一个文件不构成删除障碍（删文件时只需停写），所以"只在写路径出现"必须判为可删。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { auditDerivedFiles, deletionReady, existingDerived } from "./b3-audit.js";

test("读它才拦：只写不读的派生文件判为可删", () => {
	const root = mkdtempSync(join(tmpdir(), "b3-audit-"));
	try {
		const dir = join(root, "multi-agent");
		mkdirSync(join(dir, "store"), { recursive: true });
		writeFileSync(join(dir, "store", "writer.ts"), 'writeFileSync(join(dir, "meta.json"), "{}")\n');
		writeFileSync(join(dir, "store", "reader.ts"), 'const raw = readFileSync(join(dir, "result.json"), "utf8")\n');
		const audit = auditDerivedFiles(root);
		const { ready, blocked } = deletionReady(audit);
		assert.ok(ready.includes("meta.json"), "只写不读 = 可删");
		assert.equal(blocked.find((item) => item.file === "result.json")?.readers.length, 1, "读它的必须拦下");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("测试文件不算消费者（删派生文件不需要改测试）", () => {
	const root = mkdtempSync(join(tmpdir(), "b3-audit-"));
	try {
		mkdirSync(join(root, "a"), { recursive: true });
		writeFileSync(join(root, "a", "x.test.ts"), 'readFileSync("meta.json")\n');
		assert.deepEqual(deletionReady(auditDerivedFiles(root)).blocked, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("目录里存在哪些派生文件", () => {
	const runDir = mkdtempSync(join(tmpdir(), "b3-run-"));
	try {
		writeFileSync(join(runDir, "meta.json"), "{}");
		writeFileSync(join(runDir, "receipt.json"), "{}");
		assert.deepEqual(existingDerived(runDir), ["meta.json"]);
	} finally {
		rmSync(runDir, { recursive: true, force: true });
	}
});

test("审计模块自己不算消费者（否则永远不可删）", () => {
	const root = mkdtempSync(join(tmpdir(), "b3-audit-"));
	try {
		mkdirSync(join(root, "orchestration"), { recursive: true });
		writeFileSync(join(root, "orchestration", "b3-audit.ts"), 'const FILES = ["meta.json"]; readFileSync("x")\n');
		// 只有审计自己提到这些文件名：任何文件都不该被判成"被读"
		assert.deepEqual(deletionReady(auditDerivedFiles(root)).blocked, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
