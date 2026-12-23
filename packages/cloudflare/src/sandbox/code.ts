import { DynamicWorkerExecutor, truncateResponse, truncateResult } from "@cloudflare/codemode";
import type { CodeRunner } from "@the-crm/core";

const TIMEOUT_MS = 30_000;
/** Code that never yields escapes the timeout; this stops it. */
const LIMITS = { cpuMs: 1_000, subRequests: 300 };
/** About 10 000 tokens. */
const MAX_RESULT_CHARS = 40_000;
const MAX_LOG_CHARS = 4_000;

/** Runs assistants' code with Cloudflare's Code Mode: a new Worker Loader isolate each time, without network or bindings. */
export class WorkerLoaderCode implements CodeRunner {
	private readonly executor: DynamicWorkerExecutor;

	constructor(loader: WorkerLoader) {
		this.executor = new DynamicWorkerExecutor({ loader, timeout: TIMEOUT_MS, globalOutbound: null, limits: LIMITS });
	}

	async run(code: string, namespaces: Parameters<CodeRunner["run"]>[1]): ReturnType<CodeRunner["run"]> {
		// The executor's own timeout runs inside the sandbox, where the code could replace it.
		let timer: ReturnType<typeof setTimeout> | null = null;
		const late = new Promise<{ result: undefined; error: string; logs?: string[] }>((resolve) => {
			timer = setTimeout(() => resolve({ result: undefined, error: "Execution timed out" }), TIMEOUT_MS + 2_000);
		});
		try {
			const providers = Object.entries(namespaces).map(([name, fns]) => ({ name, fns }));
			const { result, error, logs } = await Promise.race([this.executor.execute(code, providers), late]);
			return {
				result: truncateResult(result, { maxChars: MAX_RESULT_CHARS }),
				...(error !== undefined && { error: truncateResponse(error, { maxChars: MAX_LOG_CHARS }) }),
				...(logs?.length && { logs: [truncateResponse(logs.join("\n"), { maxChars: MAX_LOG_CHARS })] }),
			};
		} catch (error) {
			// Code that does not parse, runs out of CPU or returns what cannot be copied stops the isolate itself.
			return { error: `The code could not run: ${truncateResponse(error instanceof Error ? error.message : String(error), { maxChars: MAX_LOG_CHARS })}` };
		} finally {
			clearTimeout(timer);
		}
	}

	static fromEnv(env: { LOADER?: unknown }): WorkerLoaderCode | null {
		return env.LOADER ? new WorkerLoaderCode(env.LOADER as WorkerLoader) : null;
	}
}
