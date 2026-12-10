import assert from "node:assert/strict";
import { test } from "node:test";
import { BATCH_DEFAULT_KEYS, mergeDispatchStep, sharedDefaults } from "./dispatch-defaults.js";

/**
 * 回归：顶层默认值必须传到 tasks / chain 的每一步。
 *
 * 现场（2026-12-10）：`delegate({cwd: ".../wecom-auto-sender", tasks: [{files: ["src/x.py"]}]})`
 * 四个任务全部被拒「不存在或不可读」——批量分支只 spread 了 preflight 参数，
 * 顶层 cwd 被丢掉，预检退回 session cwd 解析。这条用例把"哪些键算默认值"钉住。
 */
test("顶层 cwd/files/creates/acceptance/context/verify 会进每个步骤", () => {
	const params = {
		cwd: "/repo/pkg",
		files: ["src/a.ts"],
		creates: ["src/b.ts"],
		acceptance: ["tsc 通过"],
		context: "已知结论",
		verify: "pnpm run check:fast",
		task: "顶层形态字段不该泄漏",
	};
	const merged = mergeDispatchStep(params, { task: "步骤目标" });
	const defaults = sharedDefaults(params);
	assert.equal(defaults.cwd, "/repo/pkg");
	assert.equal(merged.cwd, "/repo/pkg");
	assert.deepEqual(merged.files, ["src/a.ts"]);
	assert.deepEqual(merged.creates, ["src/b.ts"]);
	assert.deepEqual(merged.acceptance, ["tsc 通过"]);
	assert.equal(merged.context, "已知结论");
	assert.equal(merged.verify, "pnpm run check:fast");
	assert.equal(merged.task, "步骤目标", "步骤自己的 task 必须赢");
});

test("步骤显式给了就覆盖默认值，而不是被默认值覆盖", () => {
	const merged = mergeDispatchStep({ cwd: "/repo", files: ["a.ts"] }, { task: "t", cwd: "/repo/sub", files: ["b.ts"] });
	assert.equal(merged.cwd, "/repo/sub");
	assert.deepEqual(merged.files, ["b.ts"]);
});

test("派发形态字段不参与默认值传播", () => {
	const defaults = sharedDefaults({ task: "x", tasks: [{ task: "y" }], chain: [{ task: "z" }], name: "n", resumeRun: "r", cwd: "/repo" });
	for (const key of ["task", "tasks", "chain", "name", "resumeRun"]) assert.ok(!(key in defaults), `${key} 不该传播`);
	assert.ok(!(BATCH_DEFAULT_KEYS as readonly string[]).includes("resumeRun"), "续跑是入口动作，不是步骤默认值");
	assert.equal(defaults.cwd, "/repo");
});

test("没给的键不注入 undefined（会覆盖下游默认判定）", () => {
	const defaults = sharedDefaults({ cwd: "/repo", allowNonGit: undefined });
	assert.ok(!("allowNonGit" in defaults), "显式 undefined 也必须当作没给");
});

test("role 只在调用方给了时注入", () => {
	assert.equal(mergeDispatchStep({ cwd: "/r" }, { task: "t" }, "reviewer").role, "reviewer");
	assert.ok(!("role" in mergeDispatchStep({ cwd: "/r" }, { task: "t" })));
});
