import { spawn } from "node:child_process";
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

/** Owns process handles and timers; stdout contents have no meaning at this layer. */
class AgentSpawn {
	private process?: ChildProcess;
	private exited = false;
	private aborted = false;
	private timedOut = false;
	private buffer = "";
	private stderrTail = "";
	private killTimer?: NodeJS.Timeout;
	private timer: NodeJS.Timeout;
	settled = false;

	constructor(private options: AgentSpawnOptions) {
		this.timer = setTimeout(() => {
			this.timedOut = true;
			this.kill();
		}, options.timeoutMs);
	}

	kill(): void {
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
				shell: false,
				env: launch.env,
			});
			options.onSpawned(process);
		} catch (error) {
			options.onSpawnFailed();
			options.onError(error, "launch");
			this.finish(null);
			return;
		}
		process.stdout?.on("data", (data) => {
			const lines = data.toString().split("\n");
			lines[0] = this.buffer + lines[0];
			this.buffer = lines.pop() || "";
			for (const line of lines) options.onLine(line);
		});
		process.stderr?.on("data", (data) => {
			this.stderrTail = (this.stderrTail + data.toString()).slice(-4000);
		});
		process.on("error", (error) => {
			if (!process.pid) options.onSpawnFailed();
			options.onError(error, "spawn");
			this.exited = true;
			this.finish(null);
		});
		process.on("exit", () => {
			this.exited = true;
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
