import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { identityText, readAccountIdentity } from "./account.js";

const directory = mkdtempSync(join(tmpdir(), "account-"));
test.after(() => rmSync(directory, { recursive: true, force: true }));

function fakeCli(name: string, body: string): string {
	const path = join(directory, name);
	writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
	return path;
}

test("身份取自 CLI status 的 Username / Email", () => {
	const bin = fakeCli("qoder-ok", 'echo "Version: 1.0"\necho "Username: 胡瑶"\necho "Email: yao.hu@qlchat.com"');
	assert.deepEqual(readAccountIdentity(bin, join(directory, "cfg")), { name: "胡瑶", email: "yao.hu@qlchat.com" });
	assert.equal(identityText(readAccountIdentity(bin)), "胡瑶 · yao.hu@qlchat.com");
});

test("探测失败不影响主流程：空对象而不是抛错", () => {
	const bin = fakeCli("qoder-fail", "echo 'not logged in' >&2; exit 1");
	assert.deepEqual(readAccountIdentity(bin), {});
	assert.equal(identityText({}), "");
	// 不存在的可执行文件也必须安全返回（公司机上 qoderclicn 可能没装）
	assert.deepEqual(readAccountIdentity(join(directory, "missing-bin")), {});
});
