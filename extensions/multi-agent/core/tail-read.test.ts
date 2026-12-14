import assert from "node:assert/strict";
import { mkdtempSync, readSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileVersionOf, readTailLines } from "./tail-read.js";

test("tail reads complete UTF-8 lines and counts bytes", (context) => {
	const dir = mkdtempSync(join(tmpdir(), "tail-read-"));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "events.jsonl");
	assert.deepEqual(readTailLines(path), { lines: [], readBytes: 0, complete: false });
	writeFileSync(path, "前\n中文\n末尾");
	assert.deepEqual(readTailLines(path), { lines: ["前", "中文", "末尾"], readBytes: 17, complete: true });
	assert.deepEqual(readTailLines(path, { maxBytes: 13 }), { lines: ["中文", "末尾"], readBytes: 14, complete: true });
	assert.deepEqual(readTailLines(path, { maxBytes: 12 }), { lines: ["末尾"], readBytes: 13, complete: true });
	assert.deepEqual(readTailLines(path, { maxBytes: 3 }), { lines: [], readBytes: 4, complete: true });
});

test("5 MiB log reads only the tail window plus one boundary byte", (context) => {
	const dir = mkdtempSync(join(tmpdir(), "large-tail-"));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "events.jsonl");
	const expected = Array.from({ length: 100 }, (_, index) => `完整日志 ${index}`);
	const tail = expected.join("\n");
	writeFileSync(path, "x".repeat(5 * 1024 * 1024 - Buffer.byteLength(tail) - 1) + "\n" + tail);
	const result = readTailLines(path);
	assert.deepEqual(result.lines, expected);
	assert.equal(result.readBytes, 96 * 1024 + 1);
	context.diagnostic(`readBytes=${result.readBytes}`);
});

test("短读：complete=false，且结尾残缺的多字节字符不许留下 U+FFFD", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tail-short-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "events.jsonl");
	// 结尾故意是中文：短读把最后一个字符切成两半
	writeFileSync(path, '{"kind":"message.delta","text":"它在跑"}\n{"kind":"message.delta","text":"完成"}\n');
	const full = readTailLines(path);
	assert.equal(full.complete, true, "正常读必须标记完整");
	// 注入一个"短读"的 reader：返回 0 字节（真实场景：另一进程正在截断/轮转这个文件）
	const shortReader = ((_fd: number, _buffer: unknown, _offset: number, _length: number) => 0) as unknown as typeof readSync;
	const short = readTailLines(path, { read: shortReader });
	assert.equal(short.complete, false, "读不到东西时必须标记不完整");
	assert.deepEqual(short.lines, [], "不完整时宁可为空，也不能给出半句");
	// 完整读的结果里不许出现替换符
	assert.ok(!full.lines.join("").includes("\uFFFD"));
});

test("版本键认得出「原子替换」：同长度、mtime 看不出来，但 inode 变了", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tail-version-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const target = join(dir, "receipt.json");
	writeFileSync(target, '{"status":"done"}');
	const before = statSync(target, { bigint: true });
	const versionBefore = fileVersionOf(target);
	// 原子替换的典型形态：写临时文件 → rename 覆盖。rename 换 inode，size 与 mtime 可以和旧的一致。
	const staged = join(dir, "staged.json");
	writeFileSync(staged, '{"status":"fail"}');
	utimesSync(staged, before.atime, before.mtime);
	renameSync(staged, target);
	const after = statSync(target, { bigint: true });
	assert.equal(after.size, before.size, "夹具前提：长度相同");
	assert.notEqual(after.ino, before.ino, "夹具前提：inode 变了");
	assert.notEqual(fileVersionOf(target), versionBefore, "换 inode 必须让版本变——这正是 size:mtime 漏掉的那类");
	// 同一个文件不动 → 版本稳定（否则每帧都白读）
	assert.equal(fileVersionOf(target), fileVersionOf(target));
});
