/**
 * 接线的两条硬要求（评审给的口径）：
 * 1. 开关关时**零副作用**：state 里没有端口、也没有 enabled；
 * 2. 开关开时 state 只是"允许打开"，端口本身必须由入口在 session_start 惰性创建——
 *    因为 port.js 静态依赖 pi-durable，装不上时不能让整个扩展在加载期崩掉。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createExtensionState } from "../app/state.js";

function withEnv(key: string, value: string | undefined, run: () => void) {
	const before = process.env[key];
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
	try {
		run();
	} finally {
		if (before === undefined) delete process.env[key];
		else process.env[key] = before;
	}
}

const tempRuns = (): string => mkdtempSync(join(tmpdir(), "b0-wiring-"));

test("开关关：state 不持有端口（关掉即与今天一致）", () => {
	const runsDir = tempRuns();
	try {
		withEnv("PI_MULTI_AGENT_ORCHESTRATION", undefined, () => {
			const state = createExtensionState(undefined, { runsDir, questions: false });
			assert.equal(state.orchestrationEnabled, false);
			assert.equal(state.orchestration, undefined, "关掉时不能有任何端口实例");
		});
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("开关开：state 只置 enabled，端口留给入口惰性创建（避免静态 import 拖垮加载）", () => {
	const runsDir = tempRuns();
	try {
		withEnv("PI_MULTI_AGENT_ORCHESTRATION", "1", () => {
			const state = createExtensionState(undefined, { runsDir, questions: false });
			assert.equal(state.orchestrationEnabled, true);
			assert.equal(state.orchestration, undefined, "装配根不打开端口：打开是入口 session_start 的事");
		});
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});
