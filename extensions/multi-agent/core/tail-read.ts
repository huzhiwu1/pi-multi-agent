/**
 * 给运行卡和面板提供两样东西：低成本的日志快照 + 文件的"内容版本"。
 *
 * 为什么版本也放这里：两处缓存（卡片三槽、面板单槽）过去各自算 `size:mtimeMs`，
 * 既会重写同一份逻辑，又都漏掉了两类真实变化（原子替换换了 inode、同一毫秒内原地改写）。
 * 版本与读取用同一套 stat/bigint，才不会出现"版本说没变、内容其实变了"。
 *
 * 快照不上缓存：缓存由视图自己持有（只有视图知道何时重绘）。
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

/**
 * 文件的内容版本：`ino:size:mtimeNs`。
 *
 * 为什么三个都要（评审 R2 实测的漏网场景）：
 * - `ino`：原子替换（写临时文件 + rename）会**换 inode**，此时 size/mtime 可以和旧文件完全一样；
 * - `mtimeNs`：同一毫秒内的两次原地改写，ms 级时间戳看不出来，纳秒级能；
 * - `size`：轮转截断后 size 可能回到旧值，配合另外两个才不误判。
 * 取不到（文件还不存在）→ 空串，与"初始版本"相同，免得首帧白读一次。
 */
export function fileVersionOf(path: string): string {
	try {
		const stat = statSync(path, { bigint: true });
		return `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
	} catch {
		return "";
	}
}

/**
 * 尾部快照。`complete=false` 表示这一帧**没读全**（文件缺失/打开失败/短读），
 * 调用方据此决定"要不要把这个版本写进缓存"——把失败的结果缓存下来，
 * 会让文件恢复可读之后仍然一直显示旧数据（评审 R1）。
 */
export interface TailSnapshot {
	lines: string[];
	readBytes: number;
	complete: boolean;
}

/** 文件缺失或正在轮转时允许这一帧为空，观察面仍可渲染其余信息。 */
export function readTailLines(
	path: string,
	{ maxBytes = 96 * 1024, read = readSync }: { maxBytes?: number; read?: typeof readSync } = {},
): TailSnapshot {
	try {
		const descriptor = openSync(path, "r");
		try {
			// 从打开的文件取尺寸，避免轮转时用旧文件的偏移读新文件。
			const { size } = fstatSync(descriptor);
			const offset = Math.max(0, size - maxBytes);
			const probe = offset > 0 ? 1 : 0;
			const buffer = Buffer.alloc(size - offset + probe);
			const readBytes = read(descriptor, buffer, 0, buffer.length, offset - probe);
			// 短读 = 这一帧不完整（另一进程正在追加/截断）。返回已有片段，但**不许当作完整快照**。
			const complete = readBytes === buffer.length;
			const bytes = buffer.subarray(0, readBytes);
			let start = probe;
			// 前一字节若是换行，切点处就是完整行。否则先按字节跳过半行，避免解码半个 UTF-8 字符。
			if (probe && bytes[0] !== 0x0a) {
				const newline = bytes.indexOf(0x0a);
				start = newline === -1 ? readBytes : newline + 1;
			}
			const decoded = start < readBytes ? bytes.subarray(start).toString("utf8") : "";
			// 短读可能把最后一个多字节字符切成半个 → decode 出 U+FFFD。这一帧不完整时就丢掉残片，
			// 宁可少一行也不要给用户看 ""。
			const text = complete ? decoded : decoded.replace(/\uFFFD$/u, "");
			const lines = text ? text.split("\n") : [];
			if (lines.at(-1) === "") lines.pop();
			return { lines, readBytes, complete };
		} finally {
			closeSync(descriptor);
		}
	} catch {
		return { lines: [], readBytes: 0, complete: false };
	}
}
