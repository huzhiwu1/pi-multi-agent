import assert from "node:assert/strict";
import { test } from "node:test";
import { sandboxNetworkHint } from "./sandbox-diagnosis.js";

/**
 * 判据是"成片命中 + 端口上下文"，不是"看到 EPERM 就提示"。
 * 太松会让每条回执都挂一句噪音，最后没人看提示（和"假警告"同一个失败模式）。
 */
test("成片的 bind/listen 权限错误 → 提示沙箱可能拒网，并给出处置", () => {
	const text = [
		"Ran 538 tests",
		"25 × test_sidebar_bridge.SidebarBridgeTest → PermissionError: [Errno 1] Operation not permitted",
		"  File http.server, line 5, in bind",
		"Socket bind failed: 127.0.0.1:8765",
	].join("\n");
	const hint = sandboxNetworkHint(text);
	assert.match(String(hint), /沙箱不允许 bind\/listen/);
	assert.match(String(hint), /本机复跑/, "必须给出「先自己验」的动作");
	assert.match(String(hint), /TROUBLESHOOTING/, "要指向怎么放开");
});

test("单条无关的权限错误不提示（避免制造噪音）", () => {
	assert.equal(sandboxNetworkHint("chmod: Operation not permitted\n"), undefined);
	assert.equal(sandboxNetworkHint(""), undefined);
	assert.equal(sandboxNetworkHint(undefined), undefined);
	// 有成片 EPERM 但没有端口上下文：也可能是文件权限问题，不该猜
	assert.equal(sandboxNetworkHint("Operation not permitted\nOperation not permitted\nOperation not permitted"), undefined);
});
