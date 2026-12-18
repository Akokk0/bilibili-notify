import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const { packageManager } = JSON.parse(await readFile(join(REPO, "package.json"), "utf8"));
export const { name: toolsName } = JSON.parse(
	await readFile(join(REPO, "tools/create-extension/package.json"), "utf8"),
);

export function run(command, args, cwd, env = {}, input) {
	try {
		return execFileSync(command, args, {
			cwd,
			encoding: "utf8",
			stdio: "pipe",
			input,
			timeout: 90_000,
			maxBuffer: 8 * 1024 * 1024,
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "Fixture",
				GIT_AUTHOR_EMAIL: "fixture@example.test",
				GIT_COMMITTER_NAME: "Fixture",
				GIT_COMMITTER_EMAIL: "fixture@example.test",
				...env,
			},
		});
	} catch (error) {
		throw new Error(
			`${command} ${args.join(" ")} failed:\n${error.stdout ?? ""}${error.stderr ?? ""}`,
			{ cause: error },
		);
	}
}

// 每个套件独立安装真实 tarball。向导、脚手架和发行命令都从临时工程执行。
export async function installCreator(root) {
	const sdk = join(root, "sdk.tgz");
	const tools = join(root, "tools.tgz");
	run("vp", ["pm", "pack", "--out", sdk, "--json"], join(REPO, "packages/extension"));
	run("vp", ["pm", "pack", "--out", tools, "--json"], join(REPO, "tools/create-extension"));
	const host = join(root, "host");
	await mkdir(host);
	await writeFile(
		join(host, "package.json"),
		JSON.stringify({
			private: true,
			packageManager,
			devDependencies: { [toolsName]: `file:${tools}` },
		}),
	);
	run("vp", ["install", "--offline", "--ignore-scripts", "--no-frozen-lockfile"], host);
	const localPackages = ["--sdk", `file:${sdk}`, "--tools", `file:${tools}`, "--offline"];
	function createProject(path, id, ...args) {
		run(
			"vp",
			[
				"exec",
				"create-bn-ext",
				path,
				"--id",
				id,
				"--repository",
				"Owner/Tools",
				...args,
				...localPackages,
			],
			host,
		);
	}
	return { host, tools, localPackages, createProject };
}
