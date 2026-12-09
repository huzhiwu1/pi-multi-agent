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
const FORBIDDEN = [
	["数组式 items（Draft-04 元组）", /"items":\s*\[/],
	["additionalItems", /"additionalItems"/],
	["const", /"const"\s*:/],
	["prefixItems", /"prefixItems"/],
	["$schema", /"\$schema"\s*:/],
	["$ref", /"\$ref"\s*:/],
];
test("delegate 的工具 schema 不含严格端点拒绝的构造", () => {
	const parameters = JSON.stringify(delegateDefinition().parameters);
	for (const [label, pattern] of FORBIDDEN) {
		assert.doesNotMatch(parameters, pattern, `schema 里出现了 ${label}：${pattern}`);
	}
});
test("联合类型用 enum 表达（anyOf 只在真正的多类型分支上保留）", () => {
	const parameters = delegateDefinition().parameters;
	assert.deepEqual(parameters.properties.handoff?.properties?.kind?.enum, ["bug", "contract", "decision", "repro"]);
	assert.deepEqual(parameters.properties.transport?.enum, ["exec", "app-server"]);
	// inject 是字符串或对象，无法用 enum 表达；它已被实测为可接受（Ark 返回 200）。
	assert.ok(Array.isArray(parameters.properties.inject?.anyOf), "inject 仍应是 anyOf（保持现状）");
});
