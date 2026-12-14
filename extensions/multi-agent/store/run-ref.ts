/**
 * 按 ref 找 run 目录：先精确，再按 **包含** 匹配（与历史行为一致，别再写成"前缀"）。
 *
 * 为什么单独一个模块：`/codex merge`、`/codex discuss`、计划闸门、修订播种、回归用例都在找目录，
 * 各自复制一份 readdir+includes+sort+reverse 迟早分叉（已经分叉过一次：一处注释写"前缀"、代码是"包含"）。
 *
 * 边界：只读目录名，不读文件内容；找不到返回 undefined（调用方决定是报错还是放行）。
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";

export function findRunDirByRef(ref: string, runsDir: string): string | undefined {
	if (!ref) return undefined;
	try {
		const direct = join(runsDir, ref);
		if (readdirSync(runsDir).includes(ref)) return direct;
		const hit = readdirSync(runsDir)
			.filter((name) => name.includes(ref))
			.sort()
			.reverse()[0];
		return hit ? join(runsDir, hit) : undefined;
	} catch {
		return undefined;
	}
}
