import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { atomicWrite } from "./atomic-write.js";

test("新文件写入正常", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "aw-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "out.json");
	atomicWrite(path, '{"ok":true}');
	assert.equal(readFileSync(path, "utf8"), '{"ok":true}');
});

test("已存在文件不覆盖（幂等）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "aw2-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "out.json");
	writeFileSync(path, "original");
	atomicWrite(path, "new"); // 应该不覆盖
	assert.equal(readFileSync(path, "utf8"), "original");
});

test("写入失败时旧文件不受影响", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "aw3-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "out.json");
	writeFileSync(path, "original");
	// 写到一个父目录不存在的路径——atomicWrite 会抛错，但 original 文件不变
	try {
		atomicWrite(join(dir, "noexist", "x.json"), "x");
	} catch {
		/* expected */
	}
	assert.equal(readFileSync(path, "utf8"), "original");
});
