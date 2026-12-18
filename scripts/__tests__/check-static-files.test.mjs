import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vite-plus/test";

const script = fileURLToPath(new URL("../check-static-files.mjs", import.meta.url));

function fixture({ onTestFinished }) {
	const cwd = mkdtempSync(join(tmpdir(), "bn-static-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	return {
		write: (name, content) => writeFileSync(join(cwd, name), content),
		git: (...args) => execFileSync("git", args, { cwd }),
		check: (...args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" }),
	};
}

it("按对象检查解码后的 JSON 键，指向重复键的起点", (context) => {
	const { write, check } = fixture(context);
	write("nested.json", '{"key":1,"obj":[{"key":2,\n"\\u006bey":3}]}');
	const result = check("nested.json");
	expect(result.status).toBe(1);
	expect(result.stderr.trim().split("\n")).toEqual([
		expect.stringMatching(/^nested.json:2:1: .*key/),
	]);
});

it("普通 JSON 仍按运行时的严格语法解析", (context) => {
	const { write, check } = fixture(context);
	write("data.json", '{"a": 1,}');
	const result = check("data.json");
	expect(result.status).toBe(1);
	expect(result.stderr).toMatch(/data.json:1:\d+:/);
});

it("拦截同一块内重复的属性、同名变量与静态拼写错误", (context) => {
	const { write, check } = fixture(context);
	write(
		"app.css",
		".a {\n  color: blue;\n  COLOR: red;\n  --ink: red; --ink: blue;\n  colro: var(--ink);\n  display: flxe;\n}",
	);
	const result = check("app.css");
	expect(result.status).toBe(1);
	expect(result.stderr).toMatch(/app.css:3:3: .*color/i);
	expect(result.stderr).toMatch(/app.css:4:\d+: .*--ink/);
	expect(result.stderr).toMatch(/app.css:5:3: .*colro/);
	expect(result.stderr).toMatch(/app.css:6:3: .*display/);
});

it("保留合法回退、不同作用域、大小写敏感变量、Tailwind 和 TS 配置语法", (context) => {
	const { write, check } = fixture(context);
	write(
		"app.css",
		[
			"@theme { --ink: red; --Ink: blue; }",
			"@property --size { syntax: '<length>'; inherits: false; initial-value: 1px; }",
			".a { @apply px-4; display: -webkit-box; display: flex; color: var(--ink); }",
			".b { color: black; /* fallback */ color: oklch(0 0 0); }",
		].join("\n"),
	);
	write("tsconfig.json", '{// config\n "nested": {"key":1}, "key":2,}');
	const result = check("app.css", "tsconfig.json");
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
});

it("全量只查项目文件，提交时只读指定文件的暂存内容", (context) => {
	const { write, check, git } = fixture(context);
	git("init", "--quiet");
	write("one.json", '{"ok":true}');
	write("two.json", '{"x":1,"x":2}');
	git("add", "one.json", "two.json");
	write("one.json", '{"x":0,"x":1}');
	write("local.json", '{"key":1,"key":2}');
	write(".gitignore", "local.json\n");
	expect(check("--staged", "one.json").status).toBe(0);
	expect(check("--staged", "two.json").stderr).toContain("two.json:1:");
	const all = check();
	expect(all.stderr).toContain("one.json:1:");
	expect(all.stderr).toContain("two.json:1:");
	expect(all.stderr).not.toContain("local.json");
});
