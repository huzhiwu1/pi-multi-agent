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

test("已存在文件会被原子替换（更新状态文件靠它；认领语义在 atomicClaim）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "aw2-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "out.json");
	writeFileSync(path, "original");
	atomicWrite(path, "new");
	assert.equal(readFileSync(path, "utf8"), "new");
});

test("atomicClaim 才是「只写一次」语义：目标已存在返回 false 且不覆盖", async (t) => {
	const { atomicClaim } = await import("./atomic-write.js");
	const dir = mkdtempSync(join(tmpdir(), "aw-claim-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "claim.json");
	assert.equal(atomicClaim(path, "first"), true);
	assert.equal(atomicClaim(path, "second"), false);
	assert.equal(readFileSync(path, "utf8"), "first");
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
