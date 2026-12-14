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
	assert.deepEqual(readTailLines(path), { lines: [], readBytes: 0, version: "", complete: false });
	writeFileSync(path, "前\n中文\n末尾");
	const full = readTailLines(path);
	assert.deepEqual(full.lines, ["前", "中文", "末尾"]);
	assert.equal(full.readBytes, 17);
	assert.equal(full.complete, true);
	assert.notEqual(full.version, "", "版本必须来自描述符，不能为空");
	assert.deepEqual(readTailLines(path, { maxBytes: 13 }).lines, ["中文", "末尾"]);
	assert.deepEqual(readTailLines(path, { maxBytes: 12 }).lines, ["末尾"]);
	assert.deepEqual(readTailLines(path, { maxBytes: 3 }).lines, []);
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

test("短读切在多字节字符中间：残片不许解码成 U+FFFD；合法的替换符也不许被误删", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tail-short-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "events.jsonl");
	// ① 合法 U+FFFD 收尾：完整读时必须原样保留（证明我们不是在无脑删替换符）
	writeFileSync(path, '{"text":"完成"}\n{"text":"\uFFFD"}\n');
	const full = readTailLines(path);
	assert.equal(full.complete, true);
	assert.ok(full.lines.at(-1)?.includes("\uFFFD"), `合法替换符必须保留：${full.lines.at(-1)}`);

	// ② 短读切在最后一个中文字符中间：模拟另一进程正在追加
	writeFileSync(path, "前\n完成");
	const size = statSync(path).size;
	const cutTo = size - 2; // 把"成"(3 字节) 切成 1 字节
	const partial = ((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) =>
		readSync(fd, buffer, offset, Math.min(length, cutTo), position)) as unknown as typeof readSync;
	const short = readTailLines(path, { read: partial });
	assert.equal(short.complete, false, "读不满窗口必须标记不完整");
	assert.ok(!short.lines.join("").includes("\uFFFD"), `残缺多字节不许变成替换符：${short.lines.join("|")}`);
});

test("版本键认得出「原子替换」：同长度、mtime 看不出来，但 inode 变了", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tail-version-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const target = join(dir, "receipt.json");
	writeFileSync(target, '{"status":"done"}');
	// 把两侧时间都钉在同一个 Date 上：否则 writeFileSync 的亚毫秒时间戳会让"mtime 相同"这个前提随机不成立。
	const pin = new Date(1_700_000_000_000);
	utimesSync(target, pin, pin);
	const before = statSync(target, { bigint: true });
	const versionBefore = fileVersionOf(target);
	// 原子替换的典型形态：写临时文件 → rename 覆盖。rename 换 inode，size 与 mtime 可以和旧的一致。
	const staged = join(dir, "staged.json");
	writeFileSync(staged, '{"status":"fail"}');
	utimesSync(staged, pin, pin);
	renameSync(staged, target);
	const after = statSync(target, { bigint: true });
	assert.equal(after.size, before.size, "夹具前提：长度相同");
	assert.notEqual(after.ino, before.ino, "夹具前提：inode 变了");
	// 夹具把两侧 mtime 都钉在同一个 Date 上，所以旧口径（size+mtime）确实看不出变化——
	// 这正是新键必须靠 inode 才能识别的场景（评审要求断言这一点，而不是靠运气）。
	assert.equal(after.mtimeMs, before.mtimeMs, "夹具前提：mtime 相同（旧键会误判为没变）");
	assert.notEqual(fileVersionOf(target), versionBefore, "换 inode 必须让版本变——这正是 size:mtime 漏掉的那类");
	// 同一个文件不动 → 版本稳定（否则每帧都白读）
	assert.equal(fileVersionOf(target), fileVersionOf(target));
});
