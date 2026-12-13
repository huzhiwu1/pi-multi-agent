import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "model-catalog-"));
test.after(() => rmSync(directory, { recursive: true, force: true }));
// AGENT_DIR 在 config.js 加载时定型，必须在 import 之前设置
process.env.PI_AGENT_DIR = directory;

const { catalogFor, catalogKey, checkEffort, clearCatalogCache, cliVersion, markModelUnavailable, probeQoderEfforts, unavailableModels } =
	await import("./model-catalog.js");

const versionFile = join(directory, "version.txt");
writeFileSync(versionFile, "1.0.0");
const calls = join(directory, "calls.log");
writeFileSync(calls, "");

/**
 * 假 qoder：--version 读版本文件；带非法 --reasoning-effort 时回放真实 CLI 的报错文案。
 * 每次被调用都记一行，用来断言"缓存命中不再起子进程"。
 */
const fakeCli = join(directory, "qoderclicn");
/** 模拟"换了一份二进制"：cliVersion 的缓存键含 mtimeNs，只改版本文件不会让缓存失效 */
const touch = (path: string) => {
	const future = new Date(Date.now() + 2000);
	utimesSync(path, future, future);
};
writeFileSync(
	fakeCli,
	`#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
if (process.argv.includes("--version")) {
	console.log(fs.readFileSync(${JSON.stringify(versionFile)}, "utf8").trim());
	process.exit(0);
}
if (process.argv.includes("--reasoning-effort")) {
	console.error("Error: Invalid reasoning effort: __probe__. Valid values are: auto, none, low, medium, high, xhigh, max, ultracode.");
	process.exit(1);
}
process.exit(0);
`,
	{ mode: 0o700 },
);

test("从 CLI 自己的报错里解析合法档位（不维护白名单）", () => {
	assert.deepEqual(probeQoderEfforts(fakeCli, undefined, process.env), [
		"auto",
		"none",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
		"ultracode",
	]);
});

test("解析不到就返回空：调用方回落到手动输入，而不是崩", () => {
	// 不带 --reasoning-effort 的普通 CLI 不会输出这句话
	const silent = join(directory, "silent");
	writeFileSync(silent, `#!${process.execPath}\nprocess.exit(0)\n`, { mode: 0o700 });
	assert.deepEqual(probeQoderEfforts(silent, undefined, process.env), []);
});

test("能力快照按版本缓存：命中后不再探测，版本变了自动重探", () => {
	clearCatalogCache();
	writeFileSync(calls, "");
	let probes = 0;
	const key = "qoder:cfg";
	const resolve = () => {
		probes += 1;
		return { models: ["GLM-5.4"], efforts: ["max"] };
	};
	assert.deepEqual(catalogFor(key, fakeCli, resolve, process.env), { models: ["GLM-5.4"], efforts: ["max"] });
	assert.deepEqual(catalogFor(key, fakeCli, resolve, process.env), { models: ["GLM-5.4"], efforts: ["max"] });
	assert.equal(probes, 1, "第二次命中缓存，不应再调用探测器");

	// 升级 CLI（版本号变）→ 缓存失效，重新探测。
	// 真实世界里版本号变意味着二进制被替换；这里显式改写 mtime，等价于"换了一份二进制"，
	// 因为 cliVersion 的缓存键就是 (路径, mtimeNs, size)——不碰二进制就断言重探，测的是不存在的行为。
	writeFileSync(versionFile, "2.0.0");
	touch(fakeCli);
	assert.deepEqual(catalogFor(key, fakeCli, resolve, process.env), { models: ["GLM-5.4"], efforts: ["max"] });
	assert.equal(probes, 2);

	const cache = JSON.parse(readFileSync(join(directory, "model-catalog.json"), "utf8"));
	assert.equal(cache[key].version, "2.0.0");
	writeFileSync(versionFile, "1.0.0");
});

test("刷新模型目录不会清除已记录的不可用模型", () => {
	clearCatalogCache();
	// 前一条用例恢复版本文件但不改变二进制戳；这里同时重置两者，确保首次读取到 1.0.0
	writeFileSync(versionFile, "1.0.0");
	touch(fakeCli);
	const configDir = join(directory, "unavailable-account");
	const key = catalogKey("qoder", configDir);
	const reason = "2026-12-14T08:00:00Z model_not_in_accessible_catalog: 当前套餐不可用";
	catalogFor(key, fakeCli, () => ({ models: ["GLM-5.4"], efforts: ["max"] }), process.env);
	markModelUnavailable("qoder", configDir, "GLM-5.4", reason);
	assert.deepEqual(unavailableModels("qoder", configDir), { "GLM-5.4": reason });

	writeFileSync(versionFile, "2.0.0");
	touch(fakeCli);
	try {
		const refreshed = catalogFor(key, fakeCli, () => ({ models: ["GLM-5.4", "GLM-5.5"], efforts: ["max", "xhigh"] }), process.env);
		assert.deepEqual(refreshed, { models: ["GLM-5.4", "GLM-5.5"], efforts: ["max", "xhigh"] });
		assert.deepEqual(unavailableModels("qoder", configDir), { "GLM-5.4": reason });
		const cache = JSON.parse(readFileSync(join(directory, "model-catalog.json"), "utf8"));
		assert.deepEqual(cache[key].unavailable, { "GLM-5.4": reason });
	} finally {
		writeFileSync(versionFile, "1.0.0");
	}
});

test("不同账户各自缓存（企业档位不同账户看到的模型可能不同）", () => {
	clearCatalogCache();
	const a = catalogFor("qoder:/home/a", fakeCli, () => ({ models: ["A"] }), process.env);
	const b = catalogFor("qoder:/home/b", fakeCli, () => ({ models: ["B"] }), process.env);
	assert.deepEqual(a.models, ["A"]);
	assert.deepEqual(b.models, ["B"]);
});

test("负结果不缓存：偶发失败不会把选择框钉死一整版", () => {
	clearCatalogCache();
	let calls = 0;
	const empty = () => {
		calls += 1;
		return {};
	};
	assert.deepEqual(catalogFor("qoder:mute", fakeCli, empty, process.env), { models: [], efforts: [] });
	assert.deepEqual(catalogFor("qoder:mute", fakeCli, empty, process.env), { models: [], efforts: [] });
	assert.equal(calls, 2, "空结果不写缓存，所以第二次仍会重探");

	// 只探到一项时逐字段合并：另一项下次探到后不会被空值覆盖
	catalogFor("qoder:partial", fakeCli, () => ({ efforts: ["max"] }), process.env);
	const both = catalogFor("qoder:partial", fakeCli, () => ({ models: ["GLM-5.4"] }), process.env);
	assert.deepEqual(both, { models: ["GLM-5.4"], efforts: ["max"] });
	const cached = JSON.parse(readFileSync(join(directory, "model-catalog.json"), "utf8"));
	assert.deepEqual(cached["qoder:partial"].models, ["GLM-5.4"]);
	assert.deepEqual(cached["qoder:partial"].efforts, ["max"]);
});

test("checkEffort：探测不到时必须放行，交给 CLI 自己校验", () => {
	assert.deepEqual(checkEffort(["max", "ultracode"], "ultracode"), { ok: true, known: true });
	assert.deepEqual(checkEffort(["max"], "ultracode"), { ok: false, known: true });
	assert.deepEqual(checkEffort([], "任意厂商值"), { ok: true, known: false });
});

test("cliVersion 按 (路径,mtime,size) 缓存：能力探测第二次不再 spawn", async () => {
	const { mkdtempSync, writeFileSync, chmodSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const catalog = await import("./model-catalog.js");
	catalog.resetCliVersionCache();
	const dir = mkdtempSync(join(tmpdir(), "cli-version-"));
	const counter = join(dir, "count");
	const bin = join(dir, "fake-codex");
	writeFileSync(bin, `#!/bin/sh\necho x >> ${counter}\necho "codex-cli 9.9.9"\n`);
	chmodSync(bin, 0o755);
	// discoverModels 对未知结构返回空即可；这里只关心 --version 被起了几次
	catalog.cliVersion(bin, process.env);
	catalog.cliVersion(bin, process.env);
	const { readFileSync } = await import("node:fs");
	const calls = readFileSync(counter, "utf8").trim().split("\n").length;
	assert.ok(calls <= 1, `第二次探测不该再 spawn（实际 ${calls} 次）`);
});

test("缓存键含 ctimeNs/ino：同尺寸且保留 mtime 的替换也必须失效", () => {
	const dir = mkdtempSync(join(tmpdir(), "cli-version-"));
	try {
		const bin = join(dir, "fake-cli.sh");
		writeFileSync(bin, "#!/bin/sh\necho v1\n", { mode: 0o755 });
		const stamp = statSync(bin);
		assert.equal(cliVersion(bin), "v1");
		// 同尺寸内容替换 + 把 mtime 还原：只有 ctime/ino 会变
		writeFileSync(bin, "#!/bin/sh\necho v2\n", { mode: 0o755 });
		utimesSync(bin, stamp.atime, stamp.mtime);
		assert.equal(cliVersion(bin), "v2", "同尺寸+同 mtime 的替换不许读回旧版本");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
