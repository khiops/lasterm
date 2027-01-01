import type { Reporter, TestCase, TestModule } from "vitest/node";

/** Longer than any test, hook or import of the suite may take without a word. */
const SILENCE_MS = 5 * 60_000;

/**
 * Ends a run that reports nothing any more, and says which files it waits for (#1478).
 *
 * Vitest bounds a test and a hook from the page or the worker that runs them. When that
 * one stops running, as a browser page can, Vitest waits for its file for ever and prints
 * nothing (vitest-dev/vitest#11243): the CI job is then cancelled at its limit, without
 * the name of the file nor the test that failed in it before.
 */
export default class SilentRunReporter implements Reporter {
	/** By id: the module queued and the one that ends are two objects. */
	private readonly unfinished = new Map<string, { module: TestModule; last: string }>();
	private timer: NodeJS.Timeout | undefined;

	constructor(private readonly silenceMs = SILENCE_MS) {}

	onTestRunStart(): void {
		this.timer = setTimeout(() => this.giveUp(), this.silenceMs);
	}
	onTestRunEnd(): void {
		clearTimeout(this.timer);
	}
	onTestModuleQueued(module: TestModule): void {
		this.heard(module, "queued");
	}
	onTestModuleCollected(module: TestModule): void {
		this.heard(module, "its tests are known");
	}
	onTestCaseReady(test: TestCase): void {
		this.heard(test.module, `started "${test.fullName}"`);
	}
	onTestCaseResult(test: TestCase): void {
		this.heard(test.module, `ended "${test.fullName}"`);
	}
	onTestModuleEnd(module: TestModule): void {
		this.timer?.refresh();
		this.unfinished.delete(module.id);
	}

	private heard(module: TestModule, what: string): void {
		this.timer?.refresh();
		this.unfinished.set(module.id, { module, last: what });
	}

	private giveUp(): void {
		const lines = [`No test reported anything for ${this.silenceMs / 1_000} s: the run is ended.`];
		if (this.unfinished.size === 0) lines.push("Every file that started has ended.");
		for (const { module, last } of this.unfinished.values()) {
			lines.push(`${module.project.name} ${module.relativeModuleId} has not ended. Last: ${last}`);
			for (const test of module.children.allTests("failed")) {
				const errors = test.result().errors ?? [];
				lines.push(`  failed: "${test.fullName}": ${errors.map((e) => e.message).join("; ")}`);
			}
		}
		console.error(lines.join("\n"));
		process.exit(1);
	}
}
