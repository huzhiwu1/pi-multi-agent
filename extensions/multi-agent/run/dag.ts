import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RunResult, TaskSpec } from "../core/types.js";
import { RUNS_DIR } from "../core/config.js";
import { skipResult } from "./report.js";
import { accepted, captureWorkspace } from "./validation.js";

// Planning rejects invalid dependency graphs before a batch gets a durable manifest.
// Runtime skips use the same RunResult shape as an early orchestration rejection.
export interface DagPlan {
	tasks: (TaskSpec & { id: string; needs: string[] })[];
	hasEdges: boolean;
	error?: string;
}
export function planDag(tasks: TaskSpec[], enabled: boolean, prerequisites: boolean): DagPlan {
	const plan: DagPlan = {
		tasks: tasks.map((task, i) => ({ ...task, id: task.id ?? `task-${i + 1}`, needs: task.needs ?? [] })),
		hasEdges: false,
	};
	const reject = (error: string) => ({ ...plan, error });
	if (!enabled) return tasks.some((task) => task.needs !== undefined) ? reject("PI_CODEX_DAG=0: needs is not supported") : plan;
	const ids = new Set<string>();
	for (const task of plan.tasks) {
		if (typeof task.id !== "string" || !task.id.trim() || ids.has(task.id)) return reject("DAG ids must be nonempty and unique");
		ids.add(task.id);
		if (!Array.isArray(task.needs) || task.needs.some((id) => typeof id !== "string") || new Set(task.needs).size !== task.needs.length)
			return reject(`Invalid needs for ${task.id}`);
	}
	for (const task of plan.tasks) {
		if (task.needs.some((id) => !ids.has(id) || id === task.id)) return reject(`Missing or self dependency for ${task.id}`);
	}
	// A node may be reached from several descendants, so distinguish a shared ancestor from a cycle.
	const byId = new Map(plan.tasks.map((task) => [task.id, task]));
	const visiting = new Set<string>(),
		visited = new Set<string>();
	const visit = (id: string): boolean => {
		if (visiting.has(id)) return false;
		if (visited.has(id)) return true;
		visiting.add(id);
		for (const parent of byId.get(id)!.needs) if (!visit(parent)) return false;
		visiting.delete(id);
		visited.add(id);
		return true;
	};
	for (const id of ids) if (!visit(id)) return reject("DAG contains a cycle");
	plan.hasEdges = plan.tasks.some((task) => task.needs.length > 0);
	if (plan.hasEdges && !prerequisites) return reject("DAG dependencies require PI_CODEX_SCHEDULER=1 and PI_CODEX_VALIDATE=1");
	if (plan.hasEdges && plan.tasks.some((task) => task.sandbox !== "read" || task.worktree))
		return reject("P0 DAG requires all tasks sandbox=read without worktree");
	return plan;
}
export async function runDag(
	plan: DagPlan,
	opts: { baseCwd: string; batchId?: string; signal?: AbortSignal; launch: (task: TaskSpec, batchId: string) => Promise<RunResult> },
): Promise<RunResult[]> {
	if (plan.error) return plan.tasks.map((task) => ({ ...skipResult(task.name ?? task.id, plan.error!), taskId: task.id }));
	const batchId = opts.batchId ?? randomUUID();
	const dir = join(RUNS_DIR, `batch-${batchId}`),
		manifestRef = join(dir, "dag.json");
	const base = captureWorkspace(opts.baseCwd);
	const nodes = plan.tasks.map((task) => ({
		id: task.id,
		needs: task.needs,
		cwd: resolve(opts.baseCwd, task.cwd ?? "."),
		status: "pending" as string,
		runId: "",
		reportRef: "",
		validationRef: "",
	}));
	// Rename keeps readers from seeing a partial batch manifest.
	const persist = () => {
		mkdirSync(dir, { recursive: true });
		writeFileSync(`${manifestRef}.tmp`, JSON.stringify({ schemaVersion: 1, batchId, baseCommit: base.head, nodes }, null, 2));
		renameSync(`${manifestRef}.tmp`, manifestRef);
	};
	let storageError = base.error ?? "";
	try {
		if (!storageError) persist();
	} catch (error) {
		storageError = String(error);
	}
	if (storageError) return plan.tasks.map((task) => ({ ...skipResult(task.name ?? task.id, storageError), taskId: task.id }));
	// Share one launch promise per node even when multiple children await it.
	const promises = new Map<string, Promise<RunResult>>();
	const byId = new Map(plan.tasks.map((task) => [task.id, task]));
	const launch = (id: string): Promise<RunResult> => {
		if (promises.has(id)) return promises.get(id)!;
		const task = byId.get(id)!;
		const promise = (async () => {
			const parents = await Promise.all(task.needs.map(launch));
			let result: RunResult;
			// Recheck after waiting on ancestors because the original baseline may have drifted.
			const current = captureWorkspace(resolve(opts.baseCwd, task.cwd ?? "."));
			if (current.error || current.head !== base.head || current.root !== base.root) storageError = "DAG baseCommit/root drift";
			const blocked = task.needs.filter((_id, i) => !accepted(parents[i]));
			if (blocked.length || storageError || opts.signal?.aborted)
				result = {
					...skipResult(
						task.name ?? id,
						storageError || (opts.signal?.aborted ? "DAG aborted" : `Blocked by ${blocked.join(", ")}`),
					),
					blockedBy: blocked,
				};
			else {
				const upstream = parents.map((parent, i) => ({
					taskId: task.needs[i],
					runId: parent.id,
					attemptId: parent.attemptId,
					baseCommit: base.head,
					summary: parent.structured?.summary ?? "",
					reportRef: parent.reportRef!,
					validationRef: parent.validationRef!,
				}));
				try {
					result = await opts.launch({ ...task, upstream, dagManifestRef: manifestRef }, batchId);
				} catch (error) {
					result = { ...skipResult(task.name ?? id, String(error)), status: "failed" };
				}
			}
			result.taskId = id;
			result.dagManifestRef = manifestRef;
			const node = nodes.find((item) => item.id === id)!;
			Object.assign(node, {
				status: accepted(result) ? "accepted" : result.status === "skipped" ? "blocked" : "failed",
				runId: result.id,
				reportRef: result.reportRef ?? "",
				validationRef: result.validationRef ?? "",
			});
			try {
				persist();
			} catch (error) {
				storageError = String(error);
				result.bridgeError = "DAG persistence failed";
				result.status = "failed";
			}
			return result;
		})();
		promises.set(id, promise);
		return promise;
	};
	return Promise.all(plan.tasks.map((task) => launch(task.id)));
}
