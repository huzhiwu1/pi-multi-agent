import { processStart, signalProcessGroupVerified } from "../core/sys.js";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { ChildProcess } from "node:child_process";

export interface AgentExit {
	code: number | null;
	aborted: boolean;
	timedOut: boolean;
	stderrTail: string;
}
interface AgentSpawnOptions {
	timeoutMs: number;
	signal?: AbortSignal;
	onLine: (line: string) => void;
	onFinish: (exit: AgentExit) => void;
	onError: (error: unknown, phase: "launch" | "spawn") => void;
	onLaunching: () => void;
	onSpawned: (process: ChildProcess) => void;
	onSpawnFailed: () => void;
}
interface AgentLaunch {
	bin: string;
	argv: string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
	promptViaStdin: boolean;
	prompt: string;
}

function processGroupExists(groupId: number): boolean {
	try {
		process.kill(-groupId, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH" || code === "EPERM") return false;
		throw error;
	}
}

/**
 * 组长的启动标识：每次发组信号前都要拿它验证 pgid 还是"我们那个"。
 * 少了这一步，组长被回收后的迟到 kill(-pgid) 可能打到终端自己的进程组上（用户看到的是"终端被关掉"）。
 */
function leaderIdentity(pid: number | undefined): string | undefined {
	if (!pid) return undefined;
	return processStart(pid);
}

/** Owns process handles and timers; stdout contents have no meaning at this layer. */
class AgentSpawn {
	private process?: ChildProcess;
	private exited = false;
	private aborted = false;
	private timedOut = false;
	private buffer = "";
	private stderrTail = "";
	private groupCleanupPending = false;
	private afterGroupCleanup?: () => void;
	private killTimer?: NodeJS.Timeout;
	private leaderStart?: string;
	private timer: NodeJS.Timeout;
	settled = false;

	constructor(private options: AgentSpawnOptions) {
		this.timer = setTimeout(() => {
			this.timedOut = true;
			this.kill();
		}, options.timeoutMs);
	}

	private groupId(): number | undefined {
		return process.platform === "win32" ? undefined : this.process?.pid;
	}

	private signalGroup(groupId: number, signal: NodeJS.Signals): boolean {
		try {
			// 必须走"验证过组长身份"的版本：裸 kill(-pgid) 在 pgid 被复用时会误杀别的进程组
			return this.leaderStart ? signalProcessGroupVerified(groupId, signal, this.leaderStart) : false;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			// A sandbox can refuse group signals even when the child handle is signalable.
			if (code === "ESRCH" || code === "EPERM") return false;
			throw error;
		}
	}

	kill(): void {
		if (this.killTimer || this.settled) return;
		const groupId = this.groupId();
		if (groupId !== undefined && this.signalGroup(groupId, "SIGTERM")) {
			this.groupCleanupPending = true;
			// The leader can exit while a descendant still owns the pipes or ignores TERM.
			// Give the process group time to clean up before forcing termination.
			this.killTimer = setTimeout(() => {
				if (!this.signalGroup(groupId, "SIGKILL") && !this.exited) this.process?.kill("SIGKILL");
				this.groupCleanupPending = false;
				this.afterGroupCleanup?.();
			}, 5000);
			return;
		}
		if (this.exited || !this.process) return;
		this.process.kill("SIGTERM");
		this.killTimer = setTimeout(() => {
			if (!this.exited) this.process?.kill("SIGKILL");
		}, 5000);
	}

	private onAbort = () => {
		this.aborted = true;
		this.kill();
	};

	finish(code: number | null): void {
		const groupId = this.groupId();
		// Finishing early would clear the escalation timer while descendants may still need it.
		if (this.groupCleanupPending && groupId !== undefined && processGroupExists(groupId)) {
			this.afterGroupCleanup = () => this.finish(code);
			return;
		}
		if (this.settled) return;
		this.settled = true;
		if (this.killTimer) clearTimeout(this.killTimer);
		clearTimeout(this.timer);
		this.options.signal?.removeEventListener("abort", this.onAbort);
		this.options.onFinish({ code, aborted: this.aborted, timedOut: this.timedOut, stderrTail: this.stderrTail });
	}

	start(launch: AgentLaunch): void {
		const options = this.options;
		let process: ChildProcess;
		try {
			options.onLaunching();
			process = this.process = spawn(launch.bin, launch.argv, {
				cwd: launch.cwd,
				stdio: ["pipe", "pipe", "pipe"],
				// A separate POSIX group lets cleanup signal descendants without signalling Pi.
				detached: globalThis.process.platform !== "win32",
				shell: false,
				env: launch.env,
			});
			// 记下组长身份：之后所有组信号都用它验证，防止 pgid 复用误杀
			this.leaderStart = leaderIdentity(process.pid);
			options.onSpawned(process);
		} catch (error) {
			options.onSpawnFailed();
			options.onError(error, "launch");
			this.finish(null);
			return;
		}
		// 必须用 StringDecoder：Buffer.toString() 逐块解码会把跨块的 UTF-8 字符（中文/emoji）
		// 变成 U+FFFD，报告正文和 JSON 字段会被静默污染——而这类错误在英文输出里永远看不到。
		const decoder = new StringDecoder("utf8");
		process.stdout?.on("data", (data) => {
			const lines = decoder.write(data).split("\n");
			lines[0] = this.buffer + lines[0];
			this.buffer = lines.pop() || "";
			for (const line of lines) options.onLine(line);
		});
		process.stderr?.on("data", (data) => {
			this.stderrTail = (this.stderrTail + decoder.write(data)).slice(-4000);
		});
		process.on("error", (error) => {
			if (!process.pid) options.onSpawnFailed();
			options.onError(error, "spawn");
			this.exited = true;
			this.finish(null);
		});
		process.on("exit", () => {
			this.exited = true;
			// A successful CLI may still leave descendants holding inherited descriptors.
			if (this.groupId() !== undefined) this.kill();
		});
		process.on("close", (code) => {
			if (this.buffer.trim()) options.onLine(this.buffer);
			this.finish(code);
		});
		try {
			if (launch.promptViaStdin && launch.prompt) process.stdin?.write(launch.prompt);
			process.stdin?.end();
		} catch {
			/* ignore */
		}
		if (options.signal) {
			if (options.signal.aborted) this.onAbort();
			else options.signal.addEventListener("abort", this.onAbort, { once: true });
		}
	}
}

/** Created before binary discovery so timeout accounting starts at the original point. */
export function createAgentSpawn(options: AgentSpawnOptions) {
	return new AgentSpawn(options);
}
