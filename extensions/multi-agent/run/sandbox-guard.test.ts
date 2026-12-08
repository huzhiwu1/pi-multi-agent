import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkWriteScope } from "./sandbox-guard.js";

const root = () => mkdtempSync(join(tmpdir(), "guard-"));

test("仓库内任意路径放行；白名单之外只记 drift", (t) => {
	const cwd = root();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const r = checkWriteScope(cwd, ["src/a.ts", "docs/other.md"], ["src/a.ts"]);
	assert.deepEqual(r.escaped, []);
	assert.deepEqual(r.protected, []);
	assert.deepEqual(r.drift, ["docs/other.md"], "仓库内的白名单外改动只审计，不拦");
});

test("逃出仓库根必须硬拦（../ 与绝对路径）", (t) => {
	const cwd = root();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const r = checkWriteScope(cwd, ["../outside.txt", "/etc/passwd"]);
	assert.equal(r.escaped.length, 2);
});

test("受保护路径硬拦：.git / node_modules / .env / 凭据", (t) => {
	const cwd = root();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const r = checkWriteScope(cwd, [".git/config", "node_modules/x/index.js", ".env.local", "secrets/id_rsa"]);
	assert.equal(r.protected.length, 4);
	assert.ok(r.protected.some((p) => p === ".env.local"));
});

test("给了白名单就只对白名单外计数；没给白名单则一律不 drift", (t) => {
	const cwd = root();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	assert.deepEqual(checkWriteScope(cwd, ["any/thing.ts"], []).drift, []);
});

test("多端开发：显式声明 roots 后，另一个仓库/工作树里的改动不算逃逸", (t) => {
	const main = root();
	const other = root();
	t.after(() => {
		rmSync(main, { recursive: true, force: true });
		rmSync(other, { recursive: true, force: true });
	});
	const changed = [join(other, "pkg/a.ts")];
	assert.equal(checkWriteScope(main, changed).escaped.length, 1, "没声明 roots 时，外部路径按逃逸处理");
	assert.equal(checkWriteScope(main, changed, [], { roots: [other] }).escaped.length, 0, "声明 roots 后放行");
});

test("worktree 场景：边界是本次 run 的 cwd，不是主 agent 的仓库根", (t) => {
	const worktree = root();
	t.after(() => rmSync(worktree, { recursive: true, force: true }));
	const r = checkWriteScope(worktree, ["src/a.ts", "src/b.ts"], ["src/a.ts"]);
	assert.deepEqual(r.escaped, []);
	assert.deepEqual(r.drift, ["src/b.ts"]);
});
