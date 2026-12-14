/**
 * `cliRoleModel()`：角色声明的模型能不能传给外部 CLI。
 *
 * 为什么单独测：上游 `.pi/agents/*.md` 写的是 Pi 的 `provider/model`（`anthropic/claude-opus-4-6`），
 * 那玩意儿传给 codex CLI 会直接让整条派发失败——一个"兼容目录"不该把主流程打挂。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { cliRoleModel } from "./role.js";

test("角色模型：Pi 风格的 provider/model 不许传给 CLI，CLI 模型名照用", () => {
	assert.equal(cliRoleModel({ defaultModel: "gpt-6.2-sol" }), "gpt-6.2-sol");
	assert.equal(cliRoleModel({ defaultModel: "anthropic/claude-opus-4-6" }), undefined, "Pi 模型 id 传给 codex 会直接失败");
	assert.equal(cliRoleModel({ defaultModel: "  " }), undefined);
	assert.equal(cliRoleModel({}), undefined);
	assert.equal(cliRoleModel(undefined), undefined);
});
