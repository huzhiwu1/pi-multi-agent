import assert from "node:assert/strict";
import { test } from "node:test";

test("daemon 复用带 ready 标记：第二次才是 warm，且换 PAT 会换 daemon", async () => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "qoder-daemon-"));
	process.env.PI_AGENT_DIR = dir;
	const mod = await import(`./sdk-qoder.js?t=${Math.random()}`);
	let starts = 0;
	const sdk = {
		accessTokenFromEnv: () => "tok",
		startDaemon: async () => {
			starts += 1;
			return { state: "ready", id: `daemon-${starts}` };
		},
		shutdownDaemon: async () => undefined,
		query: (() => ({
			async *[Symbol.asyncIterator]() {},
			interrupt: async () => undefined,
		})) as never,
	};
	const options = { profile: "p1", pathToQoderCLIExecutable: "/bin/true", envExtra: { QODERCN_PERSONAL_ACCESS_TOKEN: "a" } };
	const first = await mod.readyDaemonForTest(sdk, options);
	const second = await mod.readyDaemonForTest(sdk, options);
	assert.equal(first.warm, false, "第一次是启动");
	assert.equal(second.warm, true, "第二次命中已就绪 daemon 才算 warm");
	assert.equal(starts, 1, "同 profile 同凭据只起一次");
	// 换 PAT：键里含凭据指纹 → 必须重新起 daemon，而不是继续用旧 token 的实例
	await mod.readyDaemonForTest(sdk, { ...options, envExtra: { QODERCN_PERSONAL_ACCESS_TOKEN: "b" } });
	assert.equal(starts, 2, "换 PAT 必须换 daemon");
	await mod.shutdownAll().catch(() => undefined);
	rmSync(dir, { recursive: true, force: true });
});
