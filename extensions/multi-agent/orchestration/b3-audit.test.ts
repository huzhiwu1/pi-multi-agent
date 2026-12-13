/**
 * 审计的判据：**只有读它才算依赖**。
 * 写一个文件不构成删除障碍（删文件时只需停写），所以"只在写路径出现"必须判为可删。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { auditDerivedFiles, deletionReady, existingDerived, DERIVED_FILES } from "./b3-audit.js";

test("引用即拦（fail-closed）：只写不读也必须先改掉写入方，才能删文件", () => {
	const root = mkdtempSync(join(tmpdir(), "b3-audit-"));
	try {
		const dir = join(root, "multi-agent");
		mkdirSync(join(dir, "store"), { recursive: true });
		writeFileSync(join(dir, "store", "writer.ts"), 'writeFileSync(join(dir, "meta.json"), "{}")\n');
		writeFileSync(join(dir, "store", "reader.ts"), 'const raw = readFileSync(join(dir, "meta.json"), "utf8")\n');
		const audit = auditDerivedFiles(root, ["meta.json"]);
		const meta = audit.find((item) => item.file === "meta.json");
		// 写入方也要算：删了文件它照样在写，等于把运行时错误留在原地
		assert.equal(meta?.possibleReaders.length, 1, "只写不读算'可能读'，同样拦");
		assert.equal(meta?.readers.length, 1, "明确读的必须拦");
		assert.ok(!deletionReady(audit).ready.includes("meta.json"), "有写入方引用就不许删");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("测试文件不算消费者（删派生文件不需要改测试）", () => {
	const root = mkdtempSync(join(tmpdir(), "b3-audit-"));
	try {
		mkdirSync(join(root, "a"), { recursive: true });
		writeFileSync(join(root, "a", "x.test.ts"), 'readFileSync("meta.json")\n');
		assert.deepEqual(deletionReady(auditDerivedFiles(root, ["meta.json"])).blocked, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("目录里存在哪些派生文件", () => {
	const runDir = mkdtempSync(join(tmpdir(), "b3-run-"));
	try {
		writeFileSync(join(runDir, "meta.json"), "{}");
		writeFileSync(join(runDir, "receipt.json"), "{}");
		assert.deepEqual(existingDerived(runDir, ["meta.json"]), ["meta.json"]);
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
		assert.deepEqual(deletionReady(auditDerivedFiles(root, ["meta.json"])).blocked, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("fail-closed：只是提到文件名（包装器/常量抽走）也算可能读，不许判可删", () => {
	const root = mkdtempSync(join(tmpdir(), "b3-audit-"));
	try {
		mkdirSync(join(root, "store"), { recursive: true });
		// 常量抽走：这里只有文件名，读操作在另一个文件
		writeFileSync(join(root, "store", "paths.ts"), 'export const META = "meta.json";\n');
		const audit = auditDerivedFiles(root, ["meta.json"]).find((item) => item.file === "meta.json");
		assert.deepEqual(audit?.readers, [], "没有读调用");
		assert.deepEqual(audit?.possibleReaders, ["store/paths.ts"], "但必须算'可能读'");
		assert.ok(!deletionReady(auditDerivedFiles(root, ["meta.json"])).ready.includes("meta.json"), "可能读也不许删");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("精确文件名：durable task 的 state.checkpoint 字段不会被当成磁盘读者", () => {
	const root = mkdtempSync(join(tmpdir(), "b3-audit-"));
	try {
		mkdirSync(join(root, "orchestration"), { recursive: true });
		// 复刻 port.ts 现场：只出现内存/编排日志里的 state.checkpoint 字段，与磁盘文件无关。
		// 旧实现按子串 "checkpoint" 匹配，会把这类源码误判成 checkpoint.json 的读者，门禁永远达不成。
		writeFileSync(
			join(root, "orchestration", "port.ts"),
			"const phase = (state.checkpoint as { phase?: string } | undefined)?.phase;\n",
		);
		const audit = auditDerivedFiles(root, ["meta.json"]);
		// checkpoint.json 已整模块退役：名单里没有它，也就不会被任何源码"误判成读者"
		assert.equal(
			audit.some((item) => item.file === "checkpoint.json"),
			false,
			"退役后不该再出现在审计名单里",
		);
		// 而真正在名单里的文件不受这段源码影响
		assert.deepEqual(
			audit.map((item) => item.file),
			["meta.json"],
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("fail-closed：读不出来的源码算不可删（原来会被排除）", () => {
	const root = mkdtempSync(join(tmpdir(), "b3-audit-"));
	try {
		mkdirSync(join(root, "a"), { recursive: true });
		writeFileSync(join(root, "a", "x.ts"), 'readFileSync("meta.json")\n');
		// 不可读文件（权限 000）：模拟读失败，必须算"不可审计"而不是"没在读"
		writeFileSync(join(root, "a", "y.ts"), 'readFileSync("meta.json")\n', { mode: 0o000 });
		const audit = auditDerivedFiles(root, ["meta.json"]);
		assert.ok(
			audit.some((item) => item.unauditable.length > 0),
			"读不出来的必须被记成不可审计",
		);
		assert.deepEqual(
			deletionReady(audit).ready,
			[],
			"有不可审计文件时谁都不许删（本机以 root 运行时权限位不生效，此断言会退化成空转）",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("fencing 身份文件不进派生名单：attempt.json 删了就等于 fencing 失明", () => {
	// 它是同步读（派发路径）、单写者，存在的理由就是"meta.json 被整体覆写会丢字段"。
	// 曾经把 attempt.json 与 attempts.json 当成同一文件的两种拼法，方向正好相反：
	// attempts.json 是副本（已退役），attempt.json 是**主状态**（永不删）。
	// 断言"不在名单里"需要绕开字面量联合：TS 会把 includes 的参数收窄成成员，这里就是要证明它不是成员
	const retired: readonly string[] = DERIVED_FILES;
	assert.ok(!retired.includes("attempt.json"), "fencing 身份不是派生文件");
	assert.ok(!retired.includes("attempts.json"), "attempts.json 已退役（是 bridge-events 那条事实的副本）");
	assert.ok(!retired.includes("questions.json"), "questions.json 已由编排日志取代");
	assert.equal(DERIVED_FILES.length, 0, "meta 退役 C1 后名单为空：已经没有派生文件的读者了");
});

test("已退役的 attempts.json 不再被审计（没人写也没人读后不该继续占位）", () => {
	const root = mkdtempSync(join(tmpdir(), "b3-audit-"));
	try {
		mkdirSync(join(root, "bridge"), { recursive: true });
		writeFileSync(join(root, "bridge", "events.ts"), 'writeFileSync(join(dir, "attempts.json"), "{}")\n');
		const audit = auditDerivedFiles(root, ["meta.json"]);
		assert.equal(
			audit.some((item) => item.file === "attempts.json"),
			false,
			"退役后不该继续占位",
		);
		assert.equal(
			audit.some((item) => item.file === "checkpoint.json"),
			false,
			"checkpoint 已整模块退役",
		);
		assert.deepEqual(
			audit.map((item) => item.file),
			["meta.json"],
			"名单要等于真实现状",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
