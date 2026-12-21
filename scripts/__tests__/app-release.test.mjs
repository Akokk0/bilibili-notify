import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { expect, it } from "vite-plus/test";

const { parse } = createRequire(new URL("../../apps/server/package.json", import.meta.url))("yaml");
const workflow = (name) =>
	parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8"));
const app = workflow("npm-release");
const root = fileURLToPath(new URL("../..", import.meta.url));

// 仅覆盖发行选择用到的布尔条件。Actions 的依赖失败、权限及 YAML 语法另行校验。
function enabled(job, ref, options = {}, event = "workflow_dispatch") {
	const inputs = Object.fromEntries(
		Object.entries(app.on.workflow_dispatch.inputs).map(([key, spec]) => [key, spec.default]),
	);
	const github = { ref, event_name: event };
	return Boolean(
		runInNewContext(job.if ?? "true", {
			github,
			inputs: event === "push" ? {} : { ...inputs, ...options },
			startsWith: (value, prefix) => value.startsWith(prefix),
		}),
	);
}

it("推送本体标签只跑门禁和应用内更新，耗时构建须手动勾选", () => {
	expect(app.on.push.tags).toEqual(["v*"]);
	const runs = Object.keys(app.jobs).filter((id) =>
		enabled(app.jobs[id], "refs/tags/v1.2.3", {}, "push"),
	);
	expect(runs).toEqual(["gate", "update"]);
	expect(app.jobs.update.needs).toEqual(["gate"]);
	for (const [product, job] of [
		["docker", "docker"],
		["desktop", "desktop"],
		["npm", "build"],
	]) {
		expect(app.on.workflow_dispatch.inputs[product]).toMatchObject({
			type: "boolean",
			default: false,
		});
		for (const id of ["docker", "desktop", "build"]) {
			expect(enabled(app.jobs[id], "refs/tags/v1.2.3", { dry_run: false, [product]: true })).toBe(
				id === job,
			);
		}
	}
});

it("dev 已前移时按已发布的带注释标签补发，拒绝缺失的载荷、旁支和版本错配", () => {
	const dir = mkdtempSync(join(tmpdir(), "bn-products-"));
	const git = (...args) =>
		execFileSync(
			"git",
			[
				"-c",
				"user.name=test",
				"-c",
				"user.email=test@example.com",
				"-c",
				"commit.gpgsign=false",
				"-c",
				"tag.gpgsign=false",
				"-c",
				"core.hooksPath=/dev/null",
				...args,
			],
			{ cwd: dir, encoding: "utf8" },
		).trim();
	try {
		git("init", "-q", "-b", "dev");
		git("remote", "add", "origin", dir);
		git("commit", "--allow-empty", "-qm", "published");
		git("tag", "-a", "v1.2.3", "-m", "release");
		git("switch", "-qc", "other");
		git("commit", "--allow-empty", "-qm", "other");
		git("tag", "v1.2.4");
		git("switch", "-q", "dev");
		git("commit", "--allow-empty", "-qm", "later");
		writeFileSync(
			join(dir, "gh"),
			`#!/bin/sh
test "$1 $2" = "release view" || exit 1
echo "bilibili-notify-payload-\${3#v}.zip"
echo "$MANIFEST"
`,
			{ mode: 0o755 },
		);
		const check = (overrides = {}) =>
			spawnSync("bash", [join(root, ".github/scripts/npm-release/prepare-products.sh")], {
				cwd: dir,
				encoding: "utf8",
				env: {
					PATH: `${dir}:${process.env.PATH}`,
					GH_TOKEN: "fixture",
					GITHUB_SHA: git("rev-parse", "HEAD"),
					GITHUB_REF: "refs/heads/dev",
					GITHUB_OUTPUT: join(dir, "output"),
					VERSION: "1.2.3",
					DOCKER: "true",
					DESKTOP: "false",
					NPM: "false",
					MANIFEST: "manifest.sig.json",
					...overrides,
				},
			});
		const ok = check();
		expect(ok.status, ok.stdout + ok.stderr).toBe(0);
		expect(readFileSync(join(dir, "output"), "utf8")).toBe("tag=v1.2.3\n");
		expect(check({ DRY_RUN: "true", VERSION: "2.0.0" }).status).toBe(0);
		for (const overrides of [
			{ VERSION: "1.2.5" },
			{ VERSION: "1.2.4" },
			{ VERSION: "../dev" },
			{ MANIFEST: "" },
			{ DOCKER: "false" },
			{ GITHUB_REF: "refs/tags/v1.2.4" },
		])
			expect(check(overrides).status).not.toBe(0);
		git("switch", "-q", "--detach", "v1.2.3");
		expect(check({ GITHUB_REF: "refs/tags/v1.2.3", VERSION: "v1.2.3" }).status).toBe(0);
		expect(check({ GITHUB_REF: "refs/tags/v1.2.3", DRY_RUN: "true" }).status).not.toBe(0);
		git("update-ref", "refs/remotes/origin/v1.2.3", "HEAD");
		expect(check().status).not.toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("默认在 dev 预演载荷，按选择预演或在版本标签上补发，补发不改载荷", () => {
	const dev = "refs/heads/dev";
	const tag = "refs/tags/v1.2.3";
	const { gate, update, docker, desktop, build, publish } = app.jobs;
	const selected = { docker: true, npm: true, version: "1.2.3" };
	const real = { ...selected, dry_run: false };
	expect(enabled(gate, dev)).toBe(true);
	expect(enabled(update, dev)).toBe(true);
	expect(enabled(update, dev, selected)).toBe(false);
	expect(enabled(publish, dev, selected)).toBe(false);
	expect(enabled(gate, dev, real)).toBe(false);
	expect(enabled(gate, "refs/heads/main", real)).toBe(false);
	expect(enabled(gate, tag, real)).toBe(true);
	expect(enabled(update, tag, real)).toBe(false);
	expect([docker, desktop, build, publish].map((job) => enabled(job, tag, real))).toEqual([
		true,
		false,
		true,
		true,
	]);
	for (const [name, publisher] of [
		["image-release", "merge"],
		["desktop-release", "release"],
	]) {
		const jobs = workflow(name).jobs;
		expect(enabled(jobs.build, dev)).toBe(true);
		expect(enabled(jobs[publisher], dev)).toBe(false);
		expect(enabled(jobs.build, tag, real)).toBe(true);
		expect(enabled(jobs[publisher], tag, real)).toBe(true);
		expect(enabled(jobs[publisher], tag)).toBe(false);
		expect(enabled(jobs[publisher], dev, real)).toBe(false);
	}
});

it("dev 只向已核对的标签转交所选产物，标签运行不能再次转交", () => {
	const { products, dispatch, docker, desktop, build } = app.jobs;
	const inputs = { version: "1.2.3", dry_run: false, desktop: true };
	const dev = "refs/heads/dev";
	expect(enabled(products, dev, inputs)).toBe(true);
	expect(enabled(products, "refs/tags/v1.2.3", inputs)).toBe(true);
	expect(enabled(products, dev)).toBe(false);
	expect(enabled(products, "refs/heads/main", inputs)).toBe(true); // 明确报错，避免全跳过仍显示成功。
	expect(products.steps.at(-1).run).toBe("bash .github/scripts/npm-release/prepare-products.sh");
	for (const job of [docker, desktop, build]) {
		expect(job.needs).toEqual(["gate", "products"]);
	}
	expect(dispatch.needs).toEqual(["products"]);
	expect(enabled(dispatch, dev, inputs)).toBe(true);
	expect(enabled(dispatch, "refs/tags/v1.2.3", inputs)).toBe(false);
	expect(enabled(dispatch, "refs/heads/main", inputs)).toBe(false);
	expect(enabled(dispatch, dev, { ...inputs, dry_run: true })).toBe(false);
	const [step] = dispatch.steps;
	expect(step.env.TAG).toBe(`\${{ needs.products.outputs.tag }}`);
	const result = execFileSync("bash", ["-e", "-c", `gh() { printf '%s\\n' "$@"; }\n${step.run}`], {
		encoding: "utf8",
		env: {
			TAG: "v1.2.3",
			GITHUB_REPOSITORY: "owner/repo",
			DOCKER: "false",
			NPM: "false",
			DESKTOP: "true",
		},
	});
	expect(result.trim().split("\n")).toEqual(
		"workflow run npm-release.yml --repo owner/repo --ref v1.2.3 -f version=v1.2.3 -f dry_run=false -f docker=false -f desktop=true -f npm=false".split(
			" ",
		),
	);
});

it("补发写入前重新核对标签和载荷，桌面端只追加安装包", () => {
	const desktop = workflow("desktop-release").jobs.release;
	for (const job of [desktop, workflow("image-release").jobs.merge, app.jobs.publish]) {
		const check = job.steps.find((step) => step.run?.includes("assert-version-tag-compatible.sh"));
		expect(check?.env.REQUIRE_GITHUB_RELEASE).toBe("1");
		expect(check.env.GH_TOKEN).toBe(`\${{ github.token }}`);
	}
	expect(desktop.steps.some((step) => step.run?.includes("create-app-github-release"))).toBe(false);
	expect(desktop.steps.at(-1).run).toContain("gh release upload");
});

it("不同版本按序发布 Docker 清单，所有变体都传入实际版本", () => {
	const merge = workflow("image-release").jobs.merge;
	expect(merge.concurrency).toEqual({ group: "bn-docker-publish", queue: "max" });
	const variants = merge.steps.filter(
		(step) => step.uses === "./.github/actions/create-manifest-for-variant",
	);
	expect(variants).toHaveLength(4);
	for (const variant of variants)
		expect(variant.with.version).toBe(`\${{ steps.ver.outputs.value }}`);
	const steps = (name) =>
		parse(readFileSync(join(root, ".github/actions", name, "action.yml"), "utf8")).runs.steps;
	expect(steps("create-manifest-for-variant").at(-1).env.VERSION).toBe(`\${{ inputs.version }}`);
	const build = steps("build-push-image-digest").find((step) => step.id === "build");
	expect(build.with.outputs.split(",")).toContain("oci-mediatypes=true");
});

it("补发旧镜像保留版本与提交标签，不回退各仓库的浮动标签", () => {
	const dir = mkdtempSync(join(tmpdir(), "bn-digests-"));
	try {
		writeFileSync(join(dir, "amd64"), "sha256:abc");
		const run = (channel, version, current) => {
			const suffix = channel.endsWith("slim") ? "-slim" : "";
			const tags = [channel, `v${version}${suffix}`, `abc123${suffix}`].map(
				(tag) => `ghcr.io/owner/bn:${tag}`,
			);
			const result = spawnSync(
				"bash",
				[
					"-c",
					`
docker() {
  case "$3" in
    inspect)
      if [ "$CURRENT" = error ]; then echo "registry timed out" >&2; return 1; fi
      if [ "$CURRENT" = auth ]; then echo "credentials not found" >&2; return 1; fi
      if [ "$CURRENT" = missing ]; then echo "manifest unknown" >&2; return 1; fi
      printf '{"annotations":{"org.opencontainers.image.version":"%s"}}' "$CURRENT";;
    create) echo "$@";;
    *) return 2;;
  esac
}
source .github/scripts/image-release/create-manifest-list.sh`,
				],
				{
					cwd: root,
					encoding: "utf8",
					env: {
						...process.env,
						DIGESTS_DIR: dir,
						TAGS: tags.join("\n"),
						VERSION: version,
						IMAGE: "ghcr.io/owner/bn",
						CURRENT: current,
					},
				},
			);
			return { ...result, command: result.stdout.trim().split("\n").at(-1) };
		};
		const old = run("alpha-slim", "1.0.0-alpha.9", "1.0.0-alpha.10");
		expect(old.status, old.stderr).toBe(0);
		expect(old.command).not.toContain(":alpha-slim");
		expect(old.command).toContain(":v1.0.0-alpha.9-slim");
		expect(old.command).toContain(":abc123-slim");
		const next = run("latest", "1.10.0", "1.9.0");
		expect(next.command).toContain(":latest");
		expect(next.command).toContain("index:org.opencontainers.image.version=1.10.0");
		expect(run("slim", "1.0.0", "").command).toContain(":slim");
		expect(run("latest", "1.0.0", "missing").command).toContain(":latest");
		for (const invalid of ["error", "auth", "bad-version"]) {
			expect(run("alpha", "1.0.0-alpha.1", invalid).status, invalid).not.toBe(0);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
