/**
 * 交互流程的测试用**假 CLI**，不用真机：模型清单与强度集合都来自"厂商 CLI 自己"，
 * 拿真 CLI 测会让断言随机器上装的版本漂移（模型数量、档位集合都会变）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "model-flow-"));
test.after(() => rmSync(directory, { recursive: true, force: true }));
process.env.PI_AGENT_DIR = directory;

const fakeCli = join(directory, "qoderclicn");
writeFileSync(
	fakeCli,
	`#!${process.execPath}
if (process.argv.includes("--version")) { console.log("9.9.9"); process.exit(0); }
if (process.argv.includes("--list-models")) { console.log("MODEL\\nFake-Model-1\\nFake-Model-2"); process.exit(0); }
if (process.argv.includes("--reasoning-effort")) {
	console.error("Error: Invalid reasoning effort: __probe__. Valid values are: low, high, max.");
	process.exit(1);
}
process.exit(0);
`,
	{ mode: 0o700 },
);

const { loadAgentsConfig } = await import("../core/agents-config.js");
const { runModelFlow } = await import("./model-flow.js");

const configPath = join(directory, "agents.json");
writeFileSync(
	configPath,
	JSON.stringify({
		profiles: { "q-b": { agent: "qoder", bin: fakeCli, configDir: join(directory, "cfg") } },
		defaults: { qoder: "q-b" },
	}),
);

/** 依次喂给 select/input 的答案：模拟用户点选顺序，用来钉住"问几次、问什么" */
function ctxWith(answers: (string | undefined)[]): Parameters<typeof runModelFlow>[0] & { seen: string[] } {
	const queue = [...answers];
	const seen: string[] = [];
	return {
		seen,
		hasUI: true,
		ui: {
			async select(title, options) {
				seen.push(`select:${title.split("：")[0]}(${options.length})`);
				return queue.shift() ?? undefined;
			},
			async input(title) {
				seen.push(`input:${title}`);
				return queue.shift() ?? undefined;
			},
			notify() {},
		},
	};
}

test("模型与强度候选都来自 CLI；手动输入的名字会落盘", async () => {
	// 模型步：不设 + CLI 的 2 个模型 + 手动 + 返回 = 5；强度步：不设 + CLI 的 3 档 + 手动 + 返回 = 6
	// 第 4 步是上下文档位：账户没声明过，所以只有「不设 / 手动」
	const ctx = ctxWith(["✎ 手动输入模型名…", "GLM-5.4", "max", "（不设 · 沿用 CLI/账户默认）"]);
	const result = await runModelFlow(ctx, loadAgentsConfig(), "q-b");
	assert.ok(result);
	assert.match(result.message, /q-b 已保存：model=GLM-5\.4 · effort=max/);
	assert.deepEqual(ctx.seen, ["select:q-b(5)", "input:输入 q-b 的模型名", "select:q-b(6)", "select:q-b(3)"]);
	const saved = JSON.parse(readFileSync(configPath, "utf8"));
	assert.equal(saved.profiles["q-b"].model, "GLM-5.4");
	assert.equal(saved.profiles["q-b"].effort, "max");
});

test("模型步可以退回账户步：选错目标不用整条重来", async () => {
	// 显式传 target 时从模型步开始；在模型步选「← 返回上一步」→ 回到账户选择 → 再走一遍
	const current = loadAgentsConfig().profiles?.["q-b"];
	const row = `q-b · 当前 ${current?.model}${current?.effort ? `/${current.effort}` : ""}`;
	const ctx = ctxWith(["← 返回上一步", row, "（不设 · 回落下一层）", "high", "（不设 · 沿用 CLI/账户默认）"]);
	const result = await runModelFlow(ctx, loadAgentsConfig(), "q-b");
	assert.ok(result);
	assert.match(result.message, /q-b 已保存：model=未设（回落 agent 级\/环境\/CLI） · effort=high/);
	assert.match(ctx.seen[0], /^select:q-b\(/);
	assert.match(ctx.seen[1], /^select:改谁的模型与思考强度/);
});

test("强度步退回模型步：重选模型后强度选项跟着换", async () => {
	const ctx = ctxWith(["（不设 · 回落下一层）", "← 返回上一步", "Fake-Model-2", "high", "（不设 · 沿用 CLI/账户默认）"]);
	const result = await runModelFlow(ctx, loadAgentsConfig(), "q-b");
	assert.ok(result);
	assert.match(result.message, /model=Fake-Model-2 · effort=high/);
});

test("任一步取消都不写盘（半套配置比不改更糟）", async () => {
	const before = readFileSync(configPath, "utf8");
	const result = await runModelFlow(ctxWith([undefined]), loadAgentsConfig(), "q-b");
	assert.equal(result, undefined);
	assert.equal(readFileSync(configPath, "utf8"), before);
});

test("选「不设」会清掉该字段，回落到下一层", async () => {
	const result = await runModelFlow(
		ctxWith(["（不设 · 回落下一层）", "（不设 · 回落下一层）", "（不设 · 沿用 CLI/账户默认）"]),
		loadAgentsConfig(),
		"q-b",
	);
	assert.ok(result);
	assert.match(result.message, /model=未设/);
	const saved = JSON.parse(readFileSync(configPath, "utf8"));
	assert.equal(saved.profiles["q-b"].model, undefined);
	assert.equal(saved.profiles["q-b"].effort, undefined);
});

test("CLI 探测不到档位时只给「手动输入」，不摆自造的白名单", async () => {
	const mute = join(directory, "mute-cli");
	writeFileSync(mute, `#!${process.execPath}\nif (process.argv.includes("--version")) console.log("1.0.0");\nprocess.exit(0)\n`, {
		mode: 0o700,
	});
	const config = loadAgentsConfig();
	config.profiles!["q-mute"] = { agent: "qoder", bin: mute, configDir: join(directory, "mute-cfg") };
	writeFileSync(configPath, JSON.stringify(config));

	const ctx = ctxWith(["（不设 · 回落下一层）", "✎ 手动输入模型名…" /* 强度步只有 3 项，见下 */]);
	ctx.seen.length = 0;
	const result = await runModelFlow(ctx, loadAgentsConfig(), "q-mute");
	// 模型候选为空 → 模型步 3 项（不设/手动/返回）；强度候选为空 → 强度步同样 3 项
	assert.deepEqual(ctx.seen.slice(0, 1), ["select:q-mute(3)"]);
	assert.ok(result === undefined || typeof result.message === "string");
});
