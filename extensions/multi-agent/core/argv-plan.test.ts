import assert from "node:assert/strict";
import { test } from "node:test";
import { buildArgv } from "./argv.js";
import type { ArgvCfg } from "./types.js";

test("plan-only resume forks the thread and passes the read-only sandbox", () => {
	const config: ArgvCfg = {
		cwd: "/repo",
		sandboxKey: "read",
		sandboxMode: "read-only",
		resumeThread: "thread-id",
		runDir: "/tmp/run",
		prompt: "make a plan",
		worktree: false,
		// 必须显式标 planOnly：判定依据是「只出计划」，不是 sandboxKey==="read"
		// （repair 也是 read，但它要走 resume，用 sandboxKey 判定会误伤）
		planOnly: true,
	};
	const { argv } = buildArgv("codex", config);
	// 全局参数 -a 必须在 exec 之前（clap 只接受 `codex -a never exec ...`）
	assert.deepEqual(argv.slice(0, 7), ["-a", "never", "exec", "-C", "/repo", "-s", "read-only"]);
	assert.ok(argv.indexOf("fork") < argv.indexOf("thread-id"), "fork 必须在 -C/-s 之后");
	assert.equal(argv[argv.indexOf("-s") + 1], "read-only");
});

test("repair-style read-only resume 仍走 resume（不会被 planOnly 的 fork 逻辑误伤）", () => {
	const config: ArgvCfg = {
		cwd: "/repo",
		sandboxKey: "read",
		sandboxMode: "read-only",
		resumeThread: "thread-id",
		runDir: "/tmp/run",
		prompt: "repair the report",
		worktree: false,
		planOnly: false,
	};
	const { argv } = buildArgv("codex", config);
	assert.equal(argv.includes("fork"), false);
	assert.ok(argv.indexOf("resume") < argv.indexOf("thread-id"));
	// repair 要真只读：-s read-only 必须在 resume 之前生效
	assert.equal(argv[argv.indexOf("-s") + 1], "read-only");
	assert.ok(argv.indexOf("-C") < argv.indexOf("resume"));
});
