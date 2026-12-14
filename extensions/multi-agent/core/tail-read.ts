/**
 * 给运行卡和面板提供低成本的日志快照。
 * 追加型日志可能远大于视图窗口，定位读让重绘成本与窗口大小相关。
 * 文件版本由调用方管理，因为只有视图知道何时重绘。
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/** 文件缺失或正在轮转时允许这一帧为空，观察面仍可渲染其余信息。 */
export function readTailLines(path: string, { maxBytes = 96 * 1024 } = {}): { lines: string[]; readBytes: number } {
	try {
		const descriptor = openSync(path, "r");
		try {
			// 从打开的文件取尺寸，避免轮转时用旧文件的偏移读新文件。
			const { size } = fstatSync(descriptor);
			const offset = Math.max(0, size - maxBytes);
			const probe = offset > 0 ? 1 : 0;
			const buffer = Buffer.alloc(size - offset + probe);
			const readBytes = readSync(descriptor, buffer, 0, buffer.length, offset - probe);
			const bytes = buffer.subarray(0, readBytes);
			let start = probe;
			// 前一字节若是换行，切点处就是完整行。否则先按字节跳过半行，避免解码半个 UTF-8 字符。
			if (probe && bytes[0] !== 0x0a) {
				const newline = bytes.indexOf(0x0a);
				start = newline === -1 ? readBytes : newline + 1;
			}
			const lines = start < readBytes ? bytes.subarray(start).toString("utf8").split("\n") : [];
			if (lines.at(-1) === "") lines.pop();
			return { lines, readBytes };
		} finally {
			closeSync(descriptor);
		}
	} catch {
		return { lines: [], readBytes: 0 };
	}
}
