import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { BaseSequencer } from "vite-plus/test/node";

// 安装可能在公共夹具里。只比对工程路径，分片时无需同步读取每个测试的源码。
const offlineSuites = [
	"scripts/__tests__/bn-cli-package.test.mjs",
	"scripts/__tests__/create-extension-package.test.mjs",
	"scripts/__tests__/extension-project-release.test.mjs",
	"scripts/__tests__/extension-sdk-package.test.mjs",
];

export class PackageTestSequencer extends BaseSequencer {
	async shard(files) {
		const selected = await super.shard(files);
		const cacheScript = process.env.BN_PACKAGE_TEST_CACHE_SCRIPT;
		if (!cacheScript) return selected;
		const { root } = this.ctx.config;
		const offline = new Set(offlineSuites.map((path) => resolve(root, path)));
		if (selected.some(({ moduleId }) => offline.has(resolve(root, moduleId)))) {
			execFileSync("bash", [cacheScript], {
				cwd: root,
				stdio: "inherit",
			});
		}
		return selected;
	}

	async sort(files) {
		const sorted = await super.sort(files);
		if (!this.ctx.config.shard) return sorted;
		const root = this.ctx.config.root;
		const releaseTest = resolve(root, "scripts/__tests__/extension-project-release.test.mjs");
		const index = sorted.findIndex(({ moduleId }) => resolve(root, moduleId) === releaseTest);
		if (index > 0) {
			const [release] = sorted.splice(index, 1);
			sorted.unshift(release);
		}
		return sorted;
	}
}
