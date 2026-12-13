/**
 * daemon 复用键的契约用例：回答"两个 profile 会不会不小心共用同一个 daemon"。
 *
 * 这三件事写错的后果都是"看起来对、实际用错账户/token"，靠肉眼读代码很难发现，所以用用例钉住：
 * 1. `configDir` 必须**最后**覆盖 env（反过来调用方传一个同名环境变量就能悄悄换隔离目录）；
 * 2. 凭据指纹只看 token，且**不许**把 token 原文写进键（键会落进日志/内存快照）；
 * 3. env 指纹只吃 PATH/HOME（daemon 只在首启时吃 env）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { credentialFingerprint, daemonEnv, envFingerprint } from "./daemon-env.js";
import type { QoderRunOptions } from "./sdk-qoder.js";

const options = (extra: Partial<QoderRunOptions> = {}): QoderRunOptions => ({ profile: "p", ...extra }) as QoderRunOptions;

test("configDir 最后覆盖：调用方传同名 env 变量也换不掉隔离目录", () => {
	const env = daemonEnv(options({ configDir: "/tmp/agent-profile", envExtra: { QODERCN_CONFIG_DIR: "/tmp/other" } }));
	assert.equal(env.QODERCN_CONFIG_DIR, "/tmp/agent-profile");
});

test("指纹随 token 变化，且不含 token 原文", () => {
	const a = credentialFingerprint(options({ envExtra: { QODERCN_PERSONAL_ACCESS_TOKEN: "pt-aaaa" } }));
	const b = credentialFingerprint(options({ envExtra: { QODERCN_PERSONAL_ACCESS_TOKEN: "pt-bbbb" } }));
	assert.notEqual(a, b, "换 token 必须换键，否则会连上绑着旧凭据的 daemon");
	assert.equal(a.length, 8);
	assert.ok(!a.includes("pt-"), "键里不许出现 token 原文");
	assert.equal(credentialFingerprint(options()), "notoken");
});

test("env 指纹只吃 PATH/HOME：无关 env 变化不该造出新 daemon", () => {
	const base = envFingerprint(options());
	const withExtra = envFingerprint(options({ envExtra: { UNRELATED: "x" } }));
	const withHome = envFingerprint(options({ envExtra: { HOME: "/tmp/home-b" } }));
	assert.equal(base, withExtra, "无关环境变量不该改变复用键");
	assert.notEqual(base, withHome, "换 HOME 必须换键（daemon 只在首启时吃 env）");
});
