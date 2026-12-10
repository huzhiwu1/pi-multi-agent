/**
 * 用例数塌陷检测：**用例变少比用例失败更危险**。
 *
 * 现场（ISSUES 2026-12-10）：brief 的 verify 指向 `/tmp/wvenv/bin/python`，`/tmp` 被系统清理后
 * venv 消失，agent 回落到系统 Python；缺 numpy/pillow 的测试模块在**导入期**就失败，
 * unittest 把这些模块记成 `_FailedTest`，于是用例总数从 549 悄悄掉到 480——
 * 失败数只是"14 failures"，看不出有 69 个用例根本没跑。
 *
 * 判据刻意保守：只有"能解析出数量 + 相对基线下降 ≥5% 且 ≥3 条"才提示，
 * 避免"我这条命令本来就只跑一个文件"被误报成塌陷。
 */
const COUNT_PATTERNS = [
	/\bRan\s+(\d+)\s+tests?\b/i, // unittest / pytest -q
	/#\s*tests?\s+(\d+)/i, // 部分 TAP 输出
	/\bTests?:\s+(\d+)\s+total/i, // vitest 汇总
	/\b(\d+)\s+passing\b/i, // mocha
];

/** 从一段测试输出里取用例总数；取不到返回 undefined（宁可不说，也不猜）。 */
export function parseTestCount(text: string | undefined): number | undefined {
	if (!text) return undefined;
	for (const pattern of COUNT_PATTERNS) {
		const hit = text.match(pattern);
		if (hit) {
			const value = Number(hit[1]);
			if (Number.isSafeInteger(value) && value > 0) return value;
		}
	}
	return undefined;
}

export interface CountDrop {
	previous: number;
	current: number;
	ratio: number;
}

/** 下降判定：≥5% 且绝对差 ≥3 条。两个条件都要满足，否则小仓库会天天误报。 */
export function detectCountDrop(previous: number | undefined, current: number | undefined): CountDrop | undefined {
	if (!previous || !current) return undefined;
	if (current >= previous) return undefined;
	const diff = previous - current;
	if (diff < 3) return undefined;
	const ratio = diff / previous;
	if (ratio < 0.05) return undefined;
	return { previous, current, ratio };
}

/** 回执里那句话：既说数字，也说最可能的原因（否则读者只知道"变少了"，不知道该查什么）。 */
export function describeCountDrop(drop: CountDrop): string {
	return `⚠ 用例数下降 ${drop.previous} → ${drop.current}（少了 ${drop.previous - drop.current} 个，${Math.round(drop.ratio * 100)}%）：通常不是"删了测试"，而是依赖缺失导致模块在**导入期**就失败（import error 会被计成失败用例，总数随之变少）。先确认 verify 的解释器/依赖与本机一致。`;
}
