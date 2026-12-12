/**
 * qoder 失败原因的契约：不能只给代号。
 *
 * 为什么锁这条：`terminal_reason: "auth_required"` 单独出现时用户无从下手（不知道是没登录、
 * PAT 过期还是账户停了）。上游 `errors` 里才有可操作信息，而 codex 侧本来就从
 * `turn.error.message` 拿到具体原因——两侧粒度必须一致（评审 2026-12-13 指出的不对称）。
 *
 * 输入用**原始形态**（上游 result 消息里的 errors 数组），不是预先构造好的 good/bad 结论。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { withUpstreamDetail } from "./qoder-errors.js";

test("认证失败：代号 + 上游原文 + 可执行修复命令", () => {
	const reason = withUpstreamDetail("auth_required", ["Authentication required: token expired"]);
	assert.match(reason ?? "", /^auth_required: Authentication required: token expired/);
	assert.match(reason ?? "", /\/agent setup 重新登录/);
});

test("反向：普通失败不得冒充认证问题（不许乱给登录提示）", () => {
	const reason = withUpstreamDetail("max_turns", ["reached turn limit"]);
	assert.match(reason ?? "", /max_turns: reached turn limit/);
	assert.doesNotMatch(reason ?? "", /重新登录/);
});

test("没有上游详情时只回代号，不编造内容", () => {
	assert.equal(withUpstreamDetail("blocked", undefined), "blocked");
	assert.equal(withUpstreamDetail(undefined, undefined), undefined);
});

test("详情截断并压平：换行不得把一行原因拆成多行，且不超过 200 字", () => {
	const long = `${"x".repeat(300)}\nSECOND LINE`;
	const reason = withUpstreamDetail("failed", [long]) ?? "";
	assert.equal(reason.includes("\n"), false);
	assert.ok(reason.length <= 240, `实际长度 ${reason.length}`);
});
