import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let folder: string | undefined;

afterEach(() => {
	if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
	folder = undefined;
});

/** Run Vitest on one spec, with the reporter told to wait `silenceMs`. */
function run(silenceMs: number, spec: string) {
	// In the repository, where `vitest` is found.
	folder = mkdtempSync(join(root, "node_modules", ".silent-run-"));
	writeFileSync(join(folder, "one.spec.ts"), `import { expect, it } from "vitest";\n${spec}`);
	writeFileSync(
		join(folder, "other.spec.ts"),
		`import { it } from "vitest";\nit("ends", () => {});`,
	);
	writeFileSync(
		join(folder, "vitest.config.ts"),
		`import SilentRunReporter from ${JSON.stringify(join(root, "scripts", "vitest-silent-run.ts"))};
export default { test: {
	name: "sample",
	include: ["*.spec.ts"],
	exclude: [],
	reporters: ["default", new SilentRunReporter(${silenceMs})],
} };`,
	);
	return spawnSync(
		process.execPath,
		[join(root, "node_modules", "vitest", "vitest.mjs"), "run", "--root", folder],
		{ encoding: "utf8", timeout: 50_000 },
	);
}

// Mutation caught: without the reporter, this run never ends.
it("ends a run whose file goes quiet, naming it and what failed in it", () => {
	const { status, stderr } = run(
		4_000,
		`it("fails", () => expect(1, "one is not two").toBe(2));
it("goes quiet", async () => {
	await new Promise((resolve) => setTimeout(resolve, 500)); // the failure is reported first
	for (;;);
});`,
	);
	expect(stderr).toContain("No test reported anything for 4 s: the run is ended.");
	expect(stderr).toContain('sample one.spec.ts has not ended. Last: started "goes quiet"');
	expect(stderr).toContain('failed: "fails": one is not two');
	// Mutation caught: a file that ended still listed, as it was queued.
	expect(stderr.match(/has not ended/g)).toHaveLength(1);
	expect(status).toBe(1);
});

// Mutation caught: a limit on the run rather than on its silence.
it("lets a run go on that reports now and then", () => {
	const { status, stderr } = run(
		4_000,
		`for (const n of [1, 2, 3, 4])
	it("takes 1.5 s: " + n, () => new Promise((resolve) => setTimeout(resolve, 1_500)));`,
	);
	expect(stderr).not.toContain("No test reported anything");
	expect(status).toBe(0);
});
