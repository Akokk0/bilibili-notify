// Oxfmt 负责文件语法和排版，补查合并时易被静默覆盖的键和声明。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, matchesGlob } from "node:path";
import * as css from "css-tree";
import ts from "typescript";
import { readStagedAll } from "./check-local-paths.mjs";
import { ignored } from "./check-paths.mjs";

function report(path, line, column, message) {
	console.error(`${path}:${line}:${column}: ${message}`);
	process.exitCode = 1;
}

function checkJson(path, content) {
	// TypeScript 配置允许注释和尾逗号，其他 JSON 按运行时的规则解析。
	if (!/^tsconfig(?:\..+)?\.json$/i.test(basename(path))) {
		try {
			JSON.parse(content);
		} catch (error) {
			const [, line, column] = /line (\d+) column (\d+)/.exec(error.message) ?? [];
			return report(path, line ?? 1, column ?? 1, error.message);
		}
	}
	const source = ts.parseJsonText(path, content);
	for (const diagnostic of source.parseDiagnostics) {
		const { line, character } = source.getLineAndCharacterOfPosition(diagnostic.start);
		report(
			path,
			line + 1,
			character + 1,
			ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
		);
	}
	function visit(node) {
		if (ts.isObjectLiteralExpression(node)) {
			const keys = new Set();
			for (const property of node.properties) {
				if (!ts.isPropertyAssignment(property)) continue;
				const key = property.name.text;
				if (keys.has(key)) {
					const { line, character } = source.getLineAndCharacterOfPosition(
						property.name.getStart(source),
					);
					report(path, line + 1, character + 1, `重复的 JSON 键 ${key}`);
				}
				keys.add(key);
			}
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
}

function checkCss(path, content) {
	const ast = css.parse(content, {
		positions: true,
		onParseError: (err) => report(path, err.line, err.column, err.message),
	});
	css.walk(ast, {
		visit: "Block",
		enter(block) {
			const seen = new Map();
			for (const node of block.children) {
				if (node.type !== "Declaration") continue;
				const custom = node.property.startsWith("--");
				const name = custom ? node.property : node.property.toLowerCase();
				const { line, column, offset } = node.loc.start;
				const previous = seen.get(name);
				if (previous) {
					// 浏览器前缀回退自动识别，其他兼容写法在两条声明间标注 /* fallback */。
					const prefix = /^-(webkit|moz|ms|o)-/.test(css.generate(previous.value));
					const fallback = /\/\*\s*fallback\s*\*\//i.test(
						content.slice(previous.loc.end.offset, offset),
					);
					if (!prefix && !fallback) report(path, line, column, `重复的 CSS 声明 ${name}`);
				}
				seen.set(name, node);
				// @property、@font-face 内是描述符。自定义变量和运行时的值交给消费方。
				if (custom || this.atrule?.block === block || name.startsWith("-")) continue;
				if (!css.lexer.getProperty(name)) {
					report(path, line, column, `未知的 CSS 属性 ${name}`);
				} else if (
					!css.find(node.value, (part) => part.type === "Function" && part.name === "var") &&
					!css.lexer.matchProperty(name, node.value).matched
				) {
					report(path, line, column, `无效的 CSS 属性值 ${name}: ${css.generate(node.value)}`);
				}
			}
		},
	});
}

const args = process.argv.slice(2);
const staged = args[0] === "--staged";
if (staged) args.shift();
const inputs =
	staged || args.length
		? args
		: execFileSync(
				"git",
				["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*.json", "*.css"],
				{ encoding: "utf8" },
			)
				.split("\0")
				.filter(existsSync);
const paths = inputs.filter(
	(p) => /\.(css|json)$/.test(p) && !ignored.some((glob) => matchesGlob(p, glob)),
);
const files = staged
	? readStagedAll(paths)
	: paths.map((path) => ({ path, content: readFileSync(path, "utf8") }));
for (const { path, content } of files) {
	if (path.endsWith(".json")) checkJson(path, content);
	else checkCss(path, content);
}
