/**
 * 日目录归档：把 durable commit log 压缩成只含终态事实的 `archive.jsonl`。
 *
 * 为什么独立成模块：保留期负责决定"哪天过期"，这里负责决定"哪些事实不能随日目录删除"。
 * 读取走上游 `openNodeJsonlStorage + scanEntries`，不复制 commit、sidecar 与恢复格式的解析；
 * 写出则是 journal-days 已认识的 `{kind,data}` 行格式，跨天读取无需第二套折叠逻辑。
 *
 * 边界：只压缩 dispatch settled 与同日内 asked + answered/cancelled 成对的提问；
 * intent、notified、未终态提问及其它条目不进入归档。调用方必须等本函数 fsync 成功后才删源目录。
 */
import { closeSync, fsyncSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { DispatchEntry, type JournalEntry } from "./journal.js";
import { ARCHIVE_FILE, readArchivedEntries } from "./journal-days.js";
import { QuestionEntry } from "./question-journal.js";

type DurableContext = Parameters<typeof openNodeJsonlStorage>[1];
// 与 port 相同：上游运行时只读取消信号，空对象表示不归档操作不接受外部取消。
const archiveContext = {} as unknown as DurableContext;

export interface ArchiveDayResult {
	/** 上游扫描到的全部 entry 数（含会被压缩掉的过程事实与其它 kind）。 */
	readonly sourceEntries: number;
	/** 本次实际追加到 archive.jsonl 的终态事实数。 */
	readonly archivedEntries: number;
}

interface JournalFact {
	readonly entryKind: string;
	readonly data: Record<string, unknown>;
}

/** 磁盘是信任边界：自家 kind 形状坏时必须让归档失败，不能把它当过程事实静默删掉。 */
function readJournalFact(entry: JournalEntry): JournalFact | undefined {
	if (entry.kind !== DispatchEntry.kind && entry.kind !== QuestionEntry.kind) return undefined;
	if (entry.data === null || typeof entry.data !== "object" || Array.isArray(entry.data)) {
		throw new Error(`cannot archive malformed ${String(entry.kind)} entry`);
	}
	const data = entry.data as Record<string, unknown>;
	if (typeof data.runId !== "string" || data.runId.length === 0 || typeof data.kind !== "string") {
		throw new Error(`cannot archive malformed ${String(entry.kind)} payload`);
	}
	if (entry.kind === QuestionEntry.kind && (typeof data.questionId !== "string" || data.questionId.length === 0)) {
		throw new Error("cannot archive question without questionId");
	}
	return { entryKind: entry.kind, data };
}

function chainKey(entryKind: string, runId: string): string {
	return JSON.stringify([entryKind, runId]);
}

function questionKey(data: Record<string, unknown>): string {
	return JSON.stringify([data.runId, data.questionId]);
}

/** 读取归档已有链尾：追加第二个日目录时接着盖号，不能让同一 run 出现两个 seq=1。 */
function archiveSequenceTails(root: string): Map<string, number> {
	const tails = new Map<string, number>();
	for (const entry of readArchivedEntries(root)) {
		const fact = readJournalFact(entry);
		if (!fact || typeof fact.data.seq !== "number") continue;
		const key = chainKey(fact.entryKind, fact.data.runId as string);
		tails.set(key, Math.max(tails.get(key) ?? 0, fact.data.seq));
	}
	return tails;
}

/**
 * 过滤并按 run 重盖 seq。
 *
 * 为什么不能保留原号：intent/notified 被删掉后，原 settled/answered 往往从 seq=2、3 开始；
 * foldJournal/foldQuestions 会把这种链头判成 log-incomplete。重盖只改信封，不改任何业务事实。
 */
/**
 * 纯压缩：给定一批条目，返回应当永久保留的终态事实。
 *
 * 导出是**为了可测**：真正的 `archiveDay` 要开 durable storage，而压缩规则本身是纯函数，
 * 用测试锁规则比锁 IO 更可靠（IO 部分由 retention.test.ts 覆盖调用顺序）。
 */
export function compactEntries(entries: readonly JournalEntry[], tails: Map<string, number> = new Map()): JournalEntry[] {
	const askedQuestions = new Set<string>();
	const terminalQuestions = new Set<string>();
	for (const entry of entries) {
		const fact = readJournalFact(entry);
		if (fact?.entryKind !== QuestionEntry.kind) continue;
		if (fact.data.kind === "asked") askedQuestions.add(questionKey(fact.data));
		if (fact.data.kind === "answered" || fact.data.kind === "cancelled") terminalQuestions.add(questionKey(fact.data));
	}

	const compacted: JournalEntry[] = [];
	for (const entry of entries) {
		const fact = readJournalFact(entry);
		if (!fact) continue;
		if (fact.entryKind === DispatchEntry.kind && fact.data.kind !== "settled") continue;
		if (fact.entryKind === QuestionEntry.kind) {
			const paired = askedQuestions.has(questionKey(fact.data)) && terminalQuestions.has(questionKey(fact.data));
			const terminalPairPart = fact.data.kind === "asked" || fact.data.kind === "answered" || fact.data.kind === "cancelled";
			if (!paired || !terminalPairPart) continue;
		}
		const key = chainKey(fact.entryKind, fact.data.runId as string);
		const previous = tails.get(key) ?? 0;
		const seq = previous + 1;
		tails.set(key, seq);
		compacted.push({ kind: fact.entryKind, data: { ...fact.data, seq, prevSeq: previous === 0 ? null : previous } });
	}
	return compacted;
}

/** 用上游恢复逻辑读 main.jsonl，再逐会话升序扫描；条目顺序必须与写入时一致才能折叠 seq 链。 */
async function readDayEntries(dayPath: string): Promise<JournalEntry[]> {
	// 动态导入是有意的：retention 会被扩展启动路径静态加载，不能让 pi-durable 缺失拖垮整个扩展。
	const { openNodeJsonlStorage: openStorage } = await import("@earendil-works/pi-durable/storage/jsonl/node");
	const storage = await openStorage(dayPath, archiveContext);
	try {
		const entries: JournalEntry[] = [];
		let conversationCursor: Parameters<typeof storage.scanConversations>[2];
		do {
			const conversations = await storage.scanConversations({ order: "ascending" }, 1000, conversationCursor, archiveContext);
			for (const conversation of conversations.items) {
				let entryCursor: Parameters<typeof storage.scanEntries>[2];
				do {
					const scanned = await storage.scanEntries(
						{ conversationId: conversation.id, order: "ascending" },
						1000,
						entryCursor,
						archiveContext,
					);
					entries.push(...scanned.items.map((item) => ({ kind: item.kind, data: item.data })));
					entryCursor = scanned.next;
				} while (entryCursor !== undefined);
			}
			conversationCursor = conversations.next;
		} while (conversationCursor !== undefined);
		return entries;
	} finally {
		await storage.close(archiveContext);
	}
}

/**
 * 把一个日目录的终态事实追加到父根归档。
 * 只有整批文本写入并 fsync 后才返回；任何读、写、 flush 失败都 reject，由 prune 保留源目录。
 */
export async function archiveDay(root: string, dayPath: string): Promise<ArchiveDayResult> {
	const source = await readDayEntries(dayPath);
	const compacted = compactEntries(source, archiveSequenceTails(root));
	if (compacted.length > 0) {
		const serialized = compacted.map((entry) => `${JSON.stringify({ kind: entry.kind, data: entry.data })}\n`).join("");
		const descriptor = openSync(join(root, ARCHIVE_FILE), "a");
		try {
			writeFileSync(descriptor, serialized, "utf8");
			fsyncSync(descriptor);
		} finally {
			closeSync(descriptor);
		}
	}
	return { sourceEntries: source.length, archivedEntries: compacted.length };
}
