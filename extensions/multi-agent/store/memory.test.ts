import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createMemory, MEMORY_CONTEXT_CHARS } from "./memory.js";
import { appendLedger, ledgerPath, readLedger } from "./ledger.js";
import { makePatch, readRepositoryFacts } from "../bridge/git.js";
import { buildBriefing } from "../ui/brief.js";
import { createExtensionState } from "../app/state.js";
import { createOrchestrator } from "../run/orchestrator.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "../../../test/helpers/app-server-fixture.js";
import { registerCommands } from "../ui/commands.js";
import { RUNS_DIR } from "../core/config.js";
import { skipResult } from "../ui/report.js";
import type { RunResult } from "../core/types.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function git(cwd: string, ...args: string[]) {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	return result.stdout.trim();
}
function init(path: string) {
	mkdirSync(path, { recursive: true });
	git(path, "init", "-q");
	writeFileSync(join(path, "source.txt"), "original\n");
	git(path, "add", ".");
	git(path, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
}
function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "bridge-memory-")),
		repo = join(root, `repo-${basename(root)}`),
		runs = join(root, "runs"),
		memoryRoot = join(root, "memory");
	init(repo);
	mkdirSync(runs);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { root, repo, runs, memoryRoot, memory: createMemory(readRepositoryFacts, { root: memoryRoot, runsRoot: runs }) };
}
function result(runs: string, id: string = randomUUID(), summary = "observed repository fact"): RunResult {
	const runDir = join(runs, id);
	mkdirSync(runDir, { recursive: true });
	return {
		...skipResult(id, ""),
		id,
		runDir,
		status: "completed",
		name: id,
		commands: [{ command: "node --test", exitCode: 0 }],
		structured: {
			status: "completed",
			summary,
			report: "evidence",
			changedFiles: [{ path: "source.txt", summary: "" }],
			tests: "node --test exit 0",
			blocker: "",
			firstError: null,
			evidence: [],
			commands: [],
			nextStep: "",
		},
		validation: {
			schemaVersion: 1,
			ok: true,
			repairable: false,
			errors: [],
			actualFiles: ["source.txt"],
			verify: { required: true, ok: true, command: "true", exitCode: 0 },
		},
	};
}
function index(root: string) {
	const dir = readdirSync(root).find((name) => !name.startsWith("."))!;
	const path = join(root, dir, "index.json");
	return { path, data: JSON.parse(readFileSync(path, "utf8")), dir: join(root, dir) };
}
function flags(t: TestContext, value: string) {
	for (const [key, current] of Object.entries({
		PI_CODEX_MEMORY_V2: value,
		PI_CODEX_SCHEDULER: "0",
		PI_CODEX_VALIDATE: "0",
		PI_CODEX_QUESTIONS: "0",
	})) {
		const previous = process.env[key];
		process.env[key] = current;
		t.after(() => {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		});
	}
}

test("writes versioned short/long/entity records with provenance, provisional status and idempotency", async (t) => {
	const f = fixture(t),
		r = result(f.runs, "一次运行", "durable fact");
	assert.equal(await f.memory.record(f.repo, r), true);
	const { data } = index(f.memoryRoot);
	assert.equal(data.schemaVersion, 1);
	assert.equal(data.version, 1);
	assert.deepEqual([...new Set(data.records.map((r: any) => r.layer))].sort(), ["entity", "long", "short"]);
	for (const entry of data.records) {
		assert.equal(entry.sourceRunId, r.id);
		assert.ok(entry.createdAt && entry.ttlDays && entry.sourceHash);
		assert.equal(entry.status, "provisional");
		assert.equal(entry.version, 1);
	}
	assert.ok(existsSync(join(r.runDir, "memory.json")));
	assert.match(f.memory.recall(f.repo)!, /provisional\/long.*sourceRunId=一次运行.*durable fact/);
	assert.doesNotMatch(f.memory.recall(f.repo)!, /\/short/);
	assert.match(f.memory.recall(f.repo, { runId: r.id })!, /\/short/);
	assert.match(f.memory.recall(f.repo, { entities: ["command:node --test"] })!, /durable fact/);
	assert.equal(f.memory.recall(f.repo, { entities: ["path:unknown"] }), undefined);
	assert.equal(await f.memory.record(f.repo, r), true);
	assert.equal(index(f.memoryRoot).data.version, 1);
	r.structured!.summary = "revised fact";
	assert.equal(await f.memory.record(f.repo, r), true);
	const revised = index(f.memoryRoot).data;
	assert.equal(revised.version, 2);
	assert.ok(revised.records.filter((r: any) => r.version === 1).every((r: any) => r.status === "superseded" && r.supersededBy));
	assert.match(f.memory.recall(f.repo)!, /revised fact/);
	assert.doesNotMatch(f.memory.recall(f.repo)!, /durable fact/);
	r.structured!.summary = "durable fact";
	assert.equal(await f.memory.record(f.repo, r), true);
	const reverted = index(f.memoryRoot).data;
	assert.equal(reverted.version, 3);
	assert.equal(new Set(reverted.records.map((r: any) => r.id)).size, reverted.records.length);
	assert.match(f.memory.recall(f.repo)!, /durable fact/);
});

test("same-name repositories stay separate; worktrees, subdirectories and symlinks share repository identity", async (t) => {
	const f = fixture(t),
		other = join(f.root, "other", basename(f.repo)),
		worktree = join(f.root, "worktree"),
		alias = join(f.root, "alias");
	init(other);
	git(f.repo, "worktree", "add", "--detach", worktree, "HEAD");
	symlinkSync(f.repo, alias);
	const a = result(f.runs, "repo-a", "only repository A"),
		b = result(f.runs, "repo-b", "only repository B");
	await f.memory.record(f.repo, a);
	await f.memory.record(other, b);
	assert.match(f.memory.recall(alias)!, /only repository A/);
	assert.doesNotMatch(f.memory.recall(f.repo)!, /repository B/);
	assert.match(f.memory.recall(other)!, /only repository B/);
	assert.doesNotMatch(f.memory.recall(other)!, /repository A/);
	assert.match(f.memory.recall(worktree)!, /only repository A/);
	mkdirSync(join(f.repo, "sub"));
	assert.match(f.memory.recall(join(f.repo, "sub"))!, /repository A/);
	assert.equal(readdirSync(f.memoryRoot).length, 2);
});

test("real processes serialize atomic read-modify-write without losing records", async (t) => {
	const f = fixture(t);
	const workers = Array.from({ length: 4 }, (_, worker) => {
		const child = spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
			import {createMemory} from ${JSON.stringify(new URL("./memory.js", import.meta.url).href)};
			import {readRepositoryFacts} from ${JSON.stringify(new URL("../bridge/git.js", import.meta.url).href)};
			import {mkdirSync} from 'node:fs'; import {join} from 'node:path';
			const memory=createMemory(readRepositoryFacts, {root:${JSON.stringify(f.memoryRoot)},runsRoot:${JSON.stringify(f.runs)},lockTimeoutMs:10000});
			for(let i=0;i<4;i++) {
				const id='worker-${worker}-'+i, runDir=join(${JSON.stringify(f.runs)},id); mkdirSync(runDir);
				const ok=await memory.record(${JSON.stringify(f.repo)}, {id,runDir,status:'completed',name:id,commands:[],structured:{status:'completed',summary:id,changedFiles:[]}});
				if(!ok) throw new Error('lost '+id);
			}
		`,
			],
			{ stdio: ["ignore", "ignore", "pipe"] },
		);
		let stderr = "";
		child.stderr.on("data", (data) => {
			stderr += data;
		});
		t.after(() => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		});
		return once(child, "exit").then(([code]) => assert.equal(code, 0, stderr));
	});
	await Promise.all(workers);
	const { data, dir } = index(f.memoryRoot);
	assert.equal(new Set(data.records.map((r: any) => r.sourceRunId)).size, 16);
	assert.equal(data.version, 16);
	assert.equal(existsSync(join(dir, ".write-lock")), false);
});

test("live/unknown locks time out safely, killed owners are reclaimed and old snapshots survive errors", async (t) => {
	const f = fixture(t),
		first = result(f.runs, "first");
	await f.memory.record(f.repo, first);
	const { dir, path } = index(f.memoryRoot),
		original = readFileSync(path, "utf8"),
		lock = join(dir, ".write-lock");
	mkdirSync(lock);
	writeFileSync(join(lock, "live.json"), JSON.stringify({ pid: process.pid, processStart: "", hostname: hostname() }));
	const shortWait = createMemory(readRepositoryFacts, { root: f.memoryRoot, runsRoot: f.runs, lockTimeoutMs: 20 });
	assert.equal(await shortWait.record(f.repo, result(f.runs, "blocked")), false);
	assert.equal(readFileSync(path, "utf8"), original);
	rmSync(lock, { recursive: true });
	const ready = join(f.root, "ready");
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
		import {mkdirSync,writeFileSync} from 'node:fs'; import {hostname} from 'node:os';
		mkdirSync(${JSON.stringify(lock)}); writeFileSync(${JSON.stringify(join(lock, "dead.json"))},JSON.stringify({pid:process.pid,processStart:'',hostname:hostname()}));
		writeFileSync(${JSON.stringify(ready)},'ready'); setInterval(()=>{},1000);
	`,
		],
		{ stdio: "ignore" },
	);
	const ended = once(child, "exit");
	t.after(() => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	});
	for (let i = 0; !existsSync(ready) && i < 200; i++) await pause(10);
	assert.ok(existsSync(ready));
	child.kill("SIGKILL");
	await ended;
	assert.equal(await shortWait.record(f.repo, result(f.runs, "after-crash")), true);
	assert.equal(index(f.memoryRoot).data.version, 2);
	writeFileSync(path, "corrupt evidence");
	assert.equal(await shortWait.record(f.repo, result(f.runs, "disk-corrupt")), false);
	assert.equal(readFileSync(path, "utf8"), "corrupt evidence");
});

test("TTL, changed files, source tampering and invalid entity indexes invalidate recall with bounded legacy fallback", async (t) => {
	const f = fixture(t);
	let now = Date.now();
	const memory = createMemory(readRepositoryFacts, { root: f.memoryRoot, runsRoot: f.runs, now: () => now }),
		r = result(f.runs, "ttl-run", "traceable fact");
	await appendLedger(f.repo, r, memory);
	const { path } = index(f.memoryRoot),
		valid = readFileSync(path, "utf8");
	now += 2 * 86400_000;
	assert.doesNotMatch(memory.recall(f.repo, { runId: r.id })!, /\/short/);
	assert.match(memory.recall(f.repo)!, /traceable fact/);
	now += 30 * 86400_000;
	assert.equal(memory.recall(f.repo), undefined);
	assert.match(readLedger(f.repo, 30, memory), /legacy.*\n.*traceable fact/);
	now -= 32 * 86400_000;
	writeFileSync(join(f.repo, "source.txt"), "changed after evidence\n");
	assert.equal(memory.recall(f.repo), undefined);
	writeFileSync(join(f.repo, "source.txt"), "original\n");
	assert.match(memory.recall(f.repo)!, /traceable fact/);
	const receiptPath = join(r.runDir, "memory.json"),
		receipt = readFileSync(receiptPath, "utf8");
	// run 目录里的回执只是副本（会受 KEEP_RUNS/KEEP_DAYS 裁剪），篡改它不应影响召回
	writeFileSync(receiptPath, receipt.replace("traceable fact", "invented claim"));
	assert.match(memory.recall(f.repo)!, /traceable fact/);
	writeFileSync(receiptPath, receipt);
	// 记忆自有归档才是权威来源：篡改归档必须使召回失效
	const archived = join(index(f.memoryRoot).dir, "sources", `${r.id}-memory.json`),
		archivedBytes = readFileSync(archived, "utf8");
	writeFileSync(archived, archivedBytes.replace("traceable fact", "invented claim"));
	assert.equal(memory.recall(f.repo), undefined);
	writeFileSync(archived, archivedBytes);
	// run 目录被 prune 后，归档仍能支撑召回（这是归档存在的原因）
	const runDirBackup = `${r.runDir}.bak`;
	renameSync(r.runDir, runDirBackup);
	assert.match(memory.recall(f.repo)!, /traceable fact/);
	renameSync(runDirBackup, r.runDir);
	const corrupted = JSON.parse(valid);
	corrupted.entities["path:source.txt"] = ["missing-record"];
	writeFileSync(path, JSON.stringify(corrupted));
	assert.match(readLedger(f.repo, 30, memory), /legacy/);
	assert.equal(readFileSync(path, "utf8"), JSON.stringify(corrupted));
	writeFileSync(path, valid);
	const modified = JSON.parse(valid);
	modified.records
		.filter((r: any) => r.layer === "long")
		.forEach((r: any) => {
			r.text = "forged record body";
		});
	writeFileSync(path, JSON.stringify(modified));
	assert.doesNotMatch(memory.recall(f.repo) ?? "", /forged/);
	assert.ok(readLedger(f.repo, 30, memory).length <= MEMORY_CONTEXT_CHARS);
});

test("only accepted and actually applied patches become verified through codex-merge; verified ranks before recent provisional", async (t) => {
	const f = fixture(t),
		worktree = join(f.root, "writer");
	flags(t, "1");
	const id = `memory-merge-${randomUUID()}`,
		r = result(RUNS_DIR, id, "verified conclusion ".repeat(80));
	t.after(() => rmSync(r.runDir, { recursive: true, force: true }));
	git(f.repo, "worktree", "add", "--detach", worktree, "HEAD");
	writeFileSync(join(worktree, "source.txt"), "new version\n");
	const patch = makePatch(worktree, r.runDir)!;
	r.worktree = worktree;
	r.patchPath = patch.patchPath;
	const memory = createMemory(readRepositoryFacts, { root: f.memoryRoot, runsRoot: RUNS_DIR });
	assert.equal(await memory.record(f.repo, r), true);
	assert.ok(index(f.memoryRoot).data.records.every((r: any) => r.status === "provisional"));
	assert.equal(await memory.merge(f.repo, id, r.patchPath!, "true", 0), false); // Target has not received the patch.
	assert.equal(await memory.merge(worktree, id, r.patchPath!, "true", 0), false); // Source tree is not the merge target.
	// 契约变更（meta 退役 C1）：合并门禁读回执（补丁/worktree/verify/planOnly）。
	writeFileSync(
		join(r.runDir, "receipt.json"),
		JSON.stringify({
			schemaVersion: 2,
			runId: id,
			callId: `c-${id}`,
			status: "done",
			sourceStatus: "completed",
			durationMs: 1,
			reason: "完成",
			commands: [],
			artifacts: [],
			artifactsEmptyReason: "x",
			noArtifactByDesign: false,
			checks: [],
			next: null,
			effectiveApprovalPolicy: "allow-all",
			evidence: { patch: r.patchPath, worktree, verify: "true", planOnly: false },
		}),
	);
	const state = createExtensionState();
	state.memory = memory;
	const commands = new Map<string, any>(),
		notices: string[] = [];
	registerCommands(
		{
			registerEntryRenderer() {},
			registerShortcut() {},
			registerCommand(name: string, command: unknown) {
				commands.set(name, command);
			},
		} as unknown as ExtensionAPI,
		state,
	);
	await commands.get("codex").handler(`merge ${id}`, {
		cwd: f.repo,
		ui: {
			setStatus() {},
			notify(text: string) {
				notices.push(text);
			},
		},
	} as unknown as ExtensionContext);
	assert.ok(
		notices.some((text) => text.includes("已合并")),
		notices.join("\n"),
	);
	assert.equal(readFileSync(join(f.repo, "source.txt"), "utf8"), "new version\n");
	assert.equal(existsSync(worktree), false);
	assert.ok(index(f.memoryRoot).data.records.every((r: any) => r.status === "verified"));
	assert.ok(existsSync(join(r.runDir, "memory-merge.json")));
	assert.ok(existsSync(join(index(f.memoryRoot).dir, "sources", `${id}-memory-merge.json`)));
	const recent = result(RUNS_DIR, `recent-${randomUUID()}`, "recent provisional fact");
	t.after(() => rmSync(recent.runDir, { recursive: true, force: true }));
	await memory.record(f.repo, recent);
	const context = memory.recall(f.repo, { budget: 700 })!;
	assert.ok(context.length <= 700);
	assert.match(context, /verified\/long/);
	assert.doesNotMatch(context, /recent provisional/);
	// 只删 run 目录的凭据不影响 verified（归档才是权威）
	rmSync(join(r.runDir, "memory-merge.json"));
	assert.match(memory.recall(f.repo)!, /verified conclusion/);
	rmSync(join(index(f.memoryRoot).dir, "sources", `${id}-memory-merge.json`));
	assert.doesNotMatch(memory.recall(f.repo)!, /verified conclusion/);
});

test("unaccepted reports and missing/failed verification never promote; unsafe file paths never become memories", async (t) => {
	const f = fixture(t),
		r = result(f.runs, "unaccepted");
	r.validation!.ok = false;
	const patchPath = join(r.runDir, "changes.patch");
	writeFileSync(patchPath, "patch evidence");
	r.patchPath = patchPath;
	await f.memory.record(f.repo, r);
	assert.equal(await f.memory.merge(f.repo, r.id, patchPath, "true", 0), false);
	assert.equal(await f.memory.merge(f.repo, r.id, patchPath, "", 0), false);
	assert.equal(await f.memory.merge(f.repo, r.id, patchPath, "false", 1), false);
	assert.ok(index(f.memoryRoot).data.records.every((r: any) => r.status === "provisional"));
	const bad = result(f.runs, "traversal");
	bad.validation!.actualFiles = ["../outside"];
	assert.equal(await f.memory.record(f.repo, bad), false);
	symlinkSync(f.root, join(f.repo, "escape"));
	bad.validation!.actualFiles = ["escape/anything"];
	assert.equal(await f.memory.record(f.repo, bad), false);
	assert.equal(index(f.memoryRoot).data.version, 1);
});

test("记忆恒开（无开关）；台账字节不变、显式 context 优先、记忆段有上界", async (t) => {
	const f = fixture(t),
		r = result(f.runs, "legacy-only");
	// 记忆能力不再有开关：删掉 PI_CODEX_MEMORY_V2 的判断后它永远存在
	flags(t, "0");
	const state = createExtensionState();
	assert.notEqual(state.memory, undefined);
	appendLedger(f.repo, r);
	const raw = readFileSync(ledgerPath(f.repo), "utf8");
	assert.match(
		raw,
		/^- \d{4}-\d\d-\d\dT\d\d:\d\d `legacy-only` codex 0s：observed repository fact\n {2}改动：source.txt\n {2}验证：node --test exit 0\n$/,
	);
	assert.equal(readLedger(f.repo), `### 跨 run 台账（同仓库历史派发的结论，先信这个再自己探索）\n${raw.trimEnd()}`);
	assert.equal(existsSync(f.memoryRoot), false);
	assert.equal(existsSync(join(r.runDir, "memory.json")), false);
	const fallback = readLedger(f.repo, 30, f.memory);
	assert.match(fallback, /legacy.*归属未核验/);
	assert.doesNotMatch(fallback, /observed repository fact/);
	const explicit = buildBriefing({ task: "read", context: "explicit context" }, f.repo, undefined, undefined, "ignored memory");
	assert.match(explicit, /explicit context/);
	assert.doesNotMatch(explicit, /ignored memory/);
	const brief = buildBriefing({ task: "read" }, f.repo, undefined, undefined, "x".repeat(8000));
	assert.equal(brief.split("## 5 Pi 已经查到的结论\n")[1].split("\n\n## 6")[0].length, MEMORY_CONTEXT_CHARS);
});

test("orchestrator records final run evidence and injects memory only when state enables it", async (t) => {
	const f = fixture(t);
	flags(t, "1");
	const state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	assert.ok(state.memory);
	const memory = createMemory(readRepositoryFacts, { root: f.memoryRoot, runsRoot: RUNS_DIR });
	state.memory = memory;
	const bin = join(f.root, "fake-codex"),
		report = {
			status: "completed",
			summary: "CLI conclusion",
			report: "done",
			changedFiles: [],
			tests: "",
			blocker: "",
			nextStep: "",
			firstError: null,
			evidence: [],
			commands: [],
		};
	writeFileSync(
		bin,
		`#!${process.execPath}\n${APP_SERVER_FIXTURE_PRELUDE}\nconsole.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(JSON.stringify(report))}}}));console.log(JSON.stringify({type:'turn.completed'}));\n}\n`,
		{ mode: 0o755 },
	);
	const orchestrator = createOrchestrator(state.board, state);
	const [a] = await orchestrator.runBatch({
		task: { task: "read", transport: "app-server", name: `memory-a-${randomUUID()}`, sandbox: "read", binPath: bin },
		baseCwd: f.repo,
	});
	t.after(() => rmSync(a.runDir, { recursive: true, force: true }));
	assert.equal(a.status, "completed", a.error);
	assert.ok(existsSync(join(a.runDir, "memory.json")));
	const [b] = await orchestrator.runBatch({
		task: { task: "read again", transport: "app-server", name: `memory-b-${randomUUID()}`, sandbox: "read", binPath: bin },
		baseCwd: f.repo,
	});
	t.after(() => rmSync(b.runDir, { recursive: true, force: true }));
	assert.equal(b.status, "completed");
	assert.match(readFileSync(join(b.runDir, "briefing.md"), "utf8"), /分层记忆.*\n.*sourceRunId=.*CLI conclusion/);
	assert.ok(index(f.memoryRoot).data.records.every((r: any) => r.status === "provisional"));
});
