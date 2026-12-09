import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveDispatchIntent } from "../core/sandbox.js";
import { compileDelegationPrompt } from "./compile.js";
import { resolveRoleForTask } from "./role.js";
import type { PromptLayer, RoleDefinition } from "./types.js";

const stableLayers: PromptLayer[] = [
	{ name: "global", stable: true, source: "global rules", text: "Safety rule.\r\n- second\n- first" },
	{ name: "profile", stable: true, source: "profile", text: "Profile guidance" },
	{ name: "role", stable: true, source: "role", text: "Implement scoped work" },
	{ name: "skills", stable: true, source: "skill index", text: "namespace/skill: triggers on tests" },
];

function makeRole(name: string, defaultSandbox: RoleDefinition["defaultSandbox"] = "workspace"): RoleDefinition {
	return {
		name,
		description: `${name} role`,
		version: 1,
		responsibilities: ["Complete the assigned task"],
		stance: "worker",
		defaultSandbox,
		allowedSkills: ["core/review"],
		forbiddenActions: ["Ignore safety rules"],
		routing: { tags: ["typescript"], intent: "write" },
	};
}

test("compileDelegationPrompt keeps a deterministic stable prefix for identical layers", () => {
	const first = compileDelegationPrompt([...stableLayers, { name: "task", stable: false, source: "task", text: "Change parser" }]);
	const second = compileDelegationPrompt([...stableLayers, { name: "task", stable: false, source: "task", text: "Change parser" }]);
	assert.equal(first.stablePrefix, second.stablePrefix);
	assert.equal(first.layerHashes.skills, second.layerHashes.skills);
});

test("compileDelegationPrompt leaves the stable prefix hash unchanged when task text changes", () => {
	const first = compileDelegationPrompt([...stableLayers, { name: "task", stable: false, source: "task", text: "Change parser" }]);
	const second = compileDelegationPrompt([...stableLayers, { name: "task", stable: false, source: "task", text: "Change renderer" }]);
	assert.equal(first.stablePrefix, second.stablePrefix);
	assert.notEqual(first.layerHashes.task, second.layerHashes.task);
});

test("resolveRoleForTask rejects a role that widens the profile sandbox", () => {
	assert.throws(
		() => resolveRoleForTask([makeRole("worker", "full")], { role: "worker", defaultRole: "worker", profileSandbox: "workspace" }),
		/widens sandbox/,
	);
});

test("compileDelegationPrompt reports conflicting fields within a layer", () => {
	assert.throws(
		() =>
			compileDelegationPrompt([
				{ name: "profile", stable: true, source: "profile one", text: "first", fields: { model: "model-a" } },
				{ name: "profile", stable: true, source: "profile two", text: "second", fields: { model: "model-b" } },
			]),
		/profile\.model/,
	);
});

test("compileDelegationPrompt trims optional content while retaining safety and acceptance sections", () => {
	const result = compileDelegationPrompt(
		[
			{
				name: "task",
				stable: false,
				source: "task contract",
				text: "",
				sections: [
					{ text: "Safety: do not expose secrets.", protected: true, label: "safety" },
					{ text: "Acceptance: typecheck must pass.", protected: true, label: "acceptance" },
					{ text: "A low value historical reference that can be removed.", priority: 1, label: "historical reference" },
				],
			},
		],
		{ budgets: { task: 55 } },
	);
	assert.ok(result.text.includes("Safety: do not expose secrets."));
	assert.ok(result.text.includes("Acceptance: typecheck must pass."));
	assert.ok(!result.text.includes("historical reference that can be removed"));
	assert.ok(result.trims.length > 0);
});

test("resolveRoleForTask reports ambiguity for equally ranked routing matches", () => {
	assert.throws(
		() =>
			resolveRoleForTask([makeRole("worker-a"), makeRole("worker-b")], {
				tags: ["typescript"],
				intent: "write",
				defaultRole: "worker-a",
				profileSandbox: "full",
			}),
		/Ambiguous role routing: worker-a, worker-b/,
	);
});

test("role routing rejects missing and invalid runtime profile sandbox values", () => {
	const role = makeRole("worker", "full");
	for (const value of [undefined, "invalid", "toString", null, ["full"]]) {
		assert.throws(
			() =>
				resolveRoleForTask([role], {
					role: role.name,
					defaultRole: role.name,
					profileSandbox: value as unknown as RoleDefinition["defaultSandbox"],
				}),
			{ message: `Invalid profileSandbox for role worker: received ${JSON.stringify(value)}` },
		);
	}
});

test("role routing honors the default, plan-only, and explicit full dispatch boundaries", () => {
	const defaultDispatch = resolveDispatchIntent(undefined, false);
	const planDispatch = resolveDispatchIntent("full", true);
	const fullDispatch = resolveDispatchIntent("full", false);
	assert.ok(defaultDispatch.ok && planDispatch.ok && fullDispatch.ok);
	const worker = makeRole("worker");
	const full = makeRole("full-worker", "full");
	const route = (role: RoleDefinition, profileSandbox: RoleDefinition["defaultSandbox"]) =>
		resolveRoleForTask([role], { defaultRole: role.name, profileSandbox });
	assert.equal(route(worker, defaultDispatch.intent.sandbox).role, worker);
	// 默认档位已是 full（用户要求"开最大权限"），因此 full 角色不再被收紧
	assert.equal(route(full, defaultDispatch.intent.sandbox).role, full);
	assert.throws(() => route(worker, planDispatch.intent.sandbox), /widens sandbox from read to workspace/);
	assert.throws(() => route(full, planDispatch.intent.sandbox), /widens sandbox from read to full/);
	assert.equal(route(full, fullDispatch.intent.sandbox).role, full);
});
