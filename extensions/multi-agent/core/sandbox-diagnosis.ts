/**
 * 沙箱"疑似拒网"的诊断：把 agent 的假失败翻译成一句可操作提示。
 *
 * 为什么需要：codex 的 `workspace-write` 沙箱默认不允许 bind/listen，本地起端口跑测试的仓库
 * （`http.server`、uvicorn、pytest 插件）会成片报 `PermissionError: [Errno 1] Operation not permitted`。
 * 外部 agent 只能照实报告"25 个回归"，于是主 agent 每轮都要人工复跑才能判真假 —— 实测这条命中率极高。
 *
 * 边界：**只提示，不改沙箱、不默认放开网络**。放开网络等于给所有任务开出口，代价由全部用户承担；
 * 需要真跑端口测试的人应在自己的配置里显式打开（见 TROUBLESHOOTING）。
 * 判据刻意要求"多次命中"：单条 EPERM 太常见，单独一条不值得打断判断。
 */
const LOOPBACK_CUES = [
	/Operation not permitted/i,
	/Errno 1\b/,
	/cannot assign requested address/i,
	/Address already in use/i,
	/permission denied.*(?:bind|listen|socket)/i,
];
const SOCKET_CONTEXT = /\b(?:bind|listen|socket|http\.server|uvicorn|127\.0\.0\.1|localhost|::1)\b/i;
// 2 而不是 3：一次失败通常同时带 `Errno 1` 与 `Operation not permitted`，两条就够，
// 再高会把真实的成片失败漏掉（实测 agent 只贴摘要时只剩这两处痕迹）。
const MIN_HITS = 2;

/** 返回一句提示；没有足够证据时返回 undefined（不许为了"有帮助"而制造噪音）。 */
export function sandboxNetworkHint(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const hits = LOOPBACK_CUES.reduce((count, cue) => count + (text.match(new RegExp(cue.source, "gi"))?.length ?? 0), 0);
	if (hits < MIN_HITS || !SOCKET_CONTEXT.test(text)) return undefined;
	return `⚠ 这次有 ${hits} 处「Operation not permitted / 端口绑定失败」：很可能是**沙箱不允许 bind/listen**（本地端口测试被拒），不是代码回归。先用同一条命令在本机复跑一次再判断；需要真跑端口测试时，按 docs/TROUBLESHOOTING.md 的说明在配置里显式放开网络。`;
}
