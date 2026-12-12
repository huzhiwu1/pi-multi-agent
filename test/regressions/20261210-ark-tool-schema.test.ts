/**
 * 回归：delegate 的工具 schema 必须能被严格端点接受。
 *
 * 背景（2026-12-10）：火山 Ark 的 kimi-k3.1-pro / deepseek-v4-pro 对带 tools 的请求
 * 直接返回 400 InvalidParameter，而"不带 tools"正常——整条用户请求被拒，delegate 根本
 * 没机会执行。二分到 `handoff.evidence.lines` 的 `Type.Tuple`（展开成 Draft-04 的
 * `items: [..]` + `additionalItems`）与 `Union[Literal]`（anyOf + const）。
 *
 * 这条用例不调网络：它把"哪些 JSON Schema 构造属于危险集合"钉在源码层面，
 * 以后任何人手写工具 schema 时，CI 就会拦住。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { delegateDefinition } from "../../extensions/multi-agent/ui/delegate-schema.js";

/**
 * 实测矩阵（kimi-k3.1-pro，2026-12-10，同一 endpoint、同一个工具）：
 *
 *   数组式 items: [..] (tuple)   → 400 ❌
 *   anyOf + const                → 200 ✅
 *   anyOf（字符串/对象混合）       → 200 ✅
 *   enum                         → 200 ✅
 *   $schema                      → 未测（delegate 本来就没带）
 *
 * 所以禁止集合只留**真正被拒**的构造。把 const/anyOf 也禁掉会让这条用例变成
 * 「与厂商行为无关的洁癖」——那类用例迟早被删掉，反而失去保护作用。
 */
const FORBIDDEN = [
	["数组式 items（Draft-04 元组）", /"items":\s*\[/],
	["additionalItems", /"additionalItems"/],
] as const;

test("delegate 的工具 schema 不含严格端点拒绝的构造", () => {
	const parameters = JSON.stringify(delegateDefinition().parameters);
	for (const [label, pattern] of FORBIDDEN) {
		assert.doesNotMatch(parameters, pattern, `schema 里出现了 ${label}：${pattern}`);
	}
});

test("枚举字段用 enum 表达（已被实测接受；anyOf 在 Ark 上也 OK，保持现状不折腾）", () => {
	const parameters = delegateDefinition().parameters as unknown as {
		properties: Record<string, { anyOf?: unknown; enum?: unknown[]; properties?: Record<string, { enum?: unknown[] }> }>;
	};
	assert.deepEqual(parameters.properties.handoff?.properties?.kind?.enum, ["bug", "contract", "decision", "repro"]);
	assert.deepEqual(parameters.properties.transport?.enum, ["app-server", "sdk-qoder"]);
	// inject 是字符串或对象，无法用 enum 表达；它已被实测为可接受（Ark 返回 200）。
	assert.ok(Array.isArray(parameters.properties.inject?.anyOf), "inject 仍应是 anyOf（保持现状）");
});
