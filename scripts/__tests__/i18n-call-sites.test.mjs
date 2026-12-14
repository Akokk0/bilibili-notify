import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { placeholdersOf, stemOf } from "../../packages/internal/src/i18n.ts";
import {
	importsOf,
	listSources,
	parseSource,
	resolveSpecifier,
	stripExt,
	ts,
} from "../source-scan.mjs";

/**
 * 调用处对译文(ADR-0037 决策 1、6):两道检查一趟走完。
 *
 * ① 取字的值对得上译文 —— 类型只把键推成 string,推不出占位符,所以 `t("键", { 名字 })` 里传的参数名
 *   得与简体中文那句译文的占位符一一对上(带数量的句子另外必须给 `count`);
 * ② 取字的时机 —— 出字那一刻才读当前语言(决策 1),加载文件或构造对象时取字会把语言冻在那一刻:
 *   - `top-level`:加载时就跑 —— 模块顶层、静态字段 / 静态块、装饰器与计算属性名(类或对象定义时求值)、
 *     顶层立刻执行的回调(立即执行函数,`.map` / `.flatMap` / `.filter` / `.forEach` / `.reduce` / `.some` /
 *     `.every` / `.find*` / `.sort` 等数组方法的回调,`Array.from` 的回调)。读 `i18n.state().locale|voice`
 *     (数字与时间的写法)同样算。Hono 路由、`bus.on`、定时器的回调不在这份名单上,照旧算延后执行;
 *   - `eager`:类的实例字段初始化(`label = t(…)`),构造时就跑,长期运行的对象构造一次就把文字冻住,
 *     改成 getter 或用的时候再取;
 *   - `unsubscribed`(只查面板):组件或 hook(离调用最近的函数名是大写开头或 use 开头)里直接调 `i18n.t`
 *     不会订阅,切语言后不重画(决策 6),用 `const t = useT()`;事件回调、普通函数里调 `i18n.t` 是对的。
 *   `useT()` 放在组件的哪一层(条件里、普通函数里、回调里),交给 Biome 的 `useHookAtTopLevel`
 *   (react 域,`biome.json` 里开着,对 `.tsx` 实测会报);这里只查它不在模块顶层。
 *
 * 范围:服务端与面板的源码(不含测试),各端对各端的 zh-CN 译文(平实版与女仆层合起来;两端的字典垫着
 * 包字典,所以包字典的句子也算);另有第三家「包」:各包与 contract 的 `src` 里 `packageText(…)` 的调用,
 * 对包字典(ADR-0037 决策 6 下 10-28 的 🔗)。包里引入包字典入口别的名字(交取字口的那几样)一律认不出 ——
 * 取字口只由两端交,两端各在建 store 的文件里交一次(`packageBindingsOf` 那条钉着)。
 * Q6（4-25）精确例外:面板真实具名 UiTextProvider 的 t 属性接本地 useT 结果;UI texts 入口内
 * React 具名 createContext 创建且被真实 Provider/useUiText 共同使用的 const context 默认函数;
 * UI 内从该 texts 入口具名引入的 useUiText（含别名）接成的函数只认 ui.* 键。例外只认节点与绑定,
 * 不豁免整份文件;其他传值、工厂、context 与任何遮蔽继续红。
 * 5-99:包语言读取只认无参数直接调用并核对惰性；两端绑定须同时交当前语言读取函数。卡片目录只追五个真实常量到具名工厂，工厂参数仅在getter内直接取字，键/占位符照常核；原文只许在固定简中模型桥的精确表达式读取，别的引用和遮蔽继续红。
 * 全程走语法树,不建类型检查器:注释里、字符串里的 `t("x")` 天生不是调用节点。
 *
 * 认得哪些写法(其余一律红,见下):
 * - 服务端:`import { t }` / `import { t as 别名 }` 的调用 `t("键", { … })`,以及 `import { i18n }` 的 `i18n.t("键", { … })`;
 * - 面板:`const t = useT()`(任意本地名,直接以标识符接住 `useT()` 的结果)的调用,以及 `i18n.t(…)`;
 * - 键是字面量(`"x"` 或不带替换的反引号串);值是对象字面量(属性名取标识符 / 字符串 / 数字,含简写);
 * - `i18n.set(…)`、`i18n.subscribe(…)`、`i18n.state().locale`、`i18n.state().voice` 不是取字,放行。
 *
 * **认不出的写法一律红**(放过它们,守卫会随写法漂移悄悄退化成空转):键不是字面量、值是变量或带展开、
 * `t` 当值传递或赋给别人、`import *` / default / 转出 / 动态引入译文入口、引入入口里别的名字、
 * `useT()` 不是直接接成 `const x = useT()`、本地另有同名的声明遮住了 `t`(语法树分不出作用域:把本地变量
 * 改名,或写成 `import { t as tr }` / `const tx = useT()`;面板第 4 期照惯用写法 `const t = useT()` 会和
 * `.filter((t) => …)` 一类的循环变量成片相撞,要提前留意)。
 * 确要放行的写进 `ALLOWLIST`(文件 → `{ count, reason }`),开张时为空;`count` 是该文件里认不出的写法的
 * 实数,必须正好相等 —— 多了是新漏,少了是名单过期。
 *
 * 接受的代价:`sort` / `map` 等名字也会命中非数组对象(查询构造器的 `.sort(fn)`、迭代器助手
 * `it.values().map(fn)`),一样判成立即执行,仓里没有;顶层 async 立即执行函数里 `await` 之后的取字也判
 * top-level,仓里没有这种启动写法。
 *
 * 没认的少见写法:`(function () {…}).call(null)`、`Object.groupBy`、`String.replace` 的回调。
 *
 * 已知的漏:两端的源码直接引入 `packageText` 不在任何一家的范围里(两端该用自己的 `t`);
 * 模块顶层调用本文件里一个取字的函数(`const HELP = buildHelp()`)语法上看不出,没有调用图;
 * 构造器里 `this.x = t(…)` 不判;`t` 当参数传进别处再调,也看不出;别处直接 `createI18n` 另起一个 store、
 * `apps/desktop/src` 不在范围里。
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** 有源码目录的包,加上 contract:第三家「包」的范围。 */
const PACKAGE_ROOTS = [
	...readdirSync(join(REPO_ROOT, "packages"))
		.map((name) => `packages/${name}/src`)
		.filter((dir) => existsSync(join(REPO_ROOT, dir))),
	"apps/contract/src",
].sort();

/** 包字典的目录;两端的字典垫着它(`layeredOnPackages`)。 */
const PACKAGE_LOCALE_DIR = "packages/internal/src/texts/locales";

/** 两端各自的译文入口,加上包这一家。`minCalls`:至少扫到几处调用(扫空了比没有还糟);面板从 3b-43 提交 6 起有 2 处(拓展详情页的译文问题标题、装包后的跳过语言文件),3b-31 提交 4 又加了链接预览回复形式的 3 档标签,共 5 处,下限收到 5。 */
export const ENDS = {
	bilibili: {
		root: "apps/server/src/bilibili",
		store: "apps/server/src/bilibili/i18n",
		localeDir: "apps/server/src/bilibili/locales",
		valueNames: ["t", "logText"],
		minCalls: 1,
		fallbackDirs: [PACKAGE_LOCALE_DIR, "apps/server/src/i18n/locales"],
	},
	migration: {
		root: "apps/server/src/migration",
		store: "apps/server/src/migration/i18n",
		localeDir: "apps/server/src/migration/locales",
		valueNames: ["t"],
		minCalls: 1,
		fallbackDirs: [PACKAGE_LOCALE_DIR, "apps/server/src/i18n/locales"],
	},
	server: {
		root: "apps/server/src",
		store: "apps/server/src/i18n/index",
		localeDir: "apps/server/src/i18n/locales",
		valueNames: ["t", "logText", "i18n"],
		minCalls: 1,
		layeredOnPackages: true,
	},
	web: {
		root: "apps/web/src",
		store: "apps/web/src/i18n/index",
		localeDir: "apps/web/src/i18n/locales",
		valueNames: ["useT", "logText", "i18n", "useTextOptions"],
		minCalls: 5,
		// 面板的组件里取字要订阅(useT),直接调 i18n.t 不会在切语言后重画
		react: true,
		layeredOnPackages: true,
	},
	packages: {
		roots: PACKAGE_ROOTS,
		store: "packages/internal/src/texts/index",
		// 别的包按包名引入,internal 自己按相对路径引入
		specifiers: ["@bilibili-notify/internal/texts"],
		localeDir: PACKAGE_LOCALE_DIR,
		valueNames: ["packageText", "packageLocale"],
		// 4-56 收的样例:指令前缀与别名的三句校验报错
		minCalls: 3,
	},
};

/** 一家的源码目录。 */
const rootsOf = (end) => end.roots ?? [end.root];

/**
 * 认不出的写法的放行名单:文件 → `{ count, reason }`。开张时为空。
 * `count` 是这个文件里认不出的写法的实数,必须正好相等:多了是新漏,少了是名单过期。
 * 只放行 `unrecognised`,键不在译文里、参数对不上、加载时取字这些从不放行。
 */
export const ALLOWLIST = {};

/** 把 zh-CN 的平实版与女仆层读成「句 → { 占位符, 是否带数量 }」。 */
export function sentencesOf(plain, maid = {}) {
	const sentences = new Map();
	for (const layer of [plain, maid]) {
		for (const [key, text] of Object.entries(layer)) {
			const stem = stemOf(key);
			const sentence = sentences.get(stem) ?? { placeholders: new Set(), plural: false };
			for (const name of placeholdersOf(text)) sentence.placeholders.add(name);
			if (key !== stem) sentence.plural = true;
			sentences.set(stem, sentence);
		}
	}
	return sentences;
}

const readJson = (path) => JSON.parse(readFileSync(join(REPO_ROOT, path), "utf8"));

function loadSentences(end) {
	const layer = (dir, file) => readJson(`${dir}/${file}`);
	const under = end.layeredOnPackages ? PACKAGE_LOCALE_DIR : undefined;
	const extra = end.fallbackDirs ?? [];
	return sentencesOf(
		{
			...Object.assign({}, ...extra.map((dir) => layer(dir, "zh-CN.json"))),
			...(under && layer(under, "zh-CN.json")),
			...layer(end.localeDir, "zh-CN.json"),
		},
		{
			...Object.assign({}, ...extra.map((dir) => layer(dir, "zh-CN.maid.json"))),
			...(under && layer(under, "zh-CN.maid.json")),
			...layer(end.localeDir, "zh-CN.maid.json"),
		},
	);
}

const unwrap = (node) => {
	let current = node;
	while (
		ts.isParenthesizedExpression(current) ||
		ts.isAsExpression(current) ||
		ts.isSatisfiesExpression(current) ||
		ts.isNonNullExpression(current)
	) {
		current = current.expression;
	}
	return current;
};

const literalKey = (node) =>
	node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
		? node.text
		: undefined;

/** 对象字面量的属性名;任何一项认不出(展开、计算属性、方法)就回 undefined。 */
function propertyNames(object) {
	const names = [];
	for (const property of object.properties) {
		if (ts.isShorthandPropertyAssignment(property)) {
			names.push(property.name.text);
		} else if (ts.isPropertyAssignment(property)) {
			const name = property.name;
			if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
				names.push(name.text);
			} else return undefined;
		} else return undefined;
	}
	return names;
}

/** 这些数组方法的回调在调用的那一刻就跑完,不算延后执行。 */
const EAGER_CALLBACK_METHODS = new Set([
	"map",
	"flatMap",
	"filter",
	"forEach",
	"reduce",
	"reduceRight",
	"some",
	"every",
	"find",
	"findIndex",
	"findLast",
	"findLastIndex",
	"sort",
	"toSorted",
]);

const skipParens = (node) => {
	let current = node;
	while (current.parent && ts.isParenthesizedExpression(current.parent)) current = current.parent;
	return current;
};

/** 这个函数是不是「被立刻调用」:立即执行函数的被调者,或数组方法 / Array.from 的回调。 */
function runsImmediately(fn) {
	const outer = skipParens(fn);
	const call = outer.parent;
	if (call === undefined || !ts.isCallExpression(call)) return false;
	if (call.expression === outer) return true; // (() => …)()
	const callee = call.expression;
	if (!ts.isPropertyAccessExpression(callee)) return false;
	// 只有第 0 个参数是回调:`reduce(cb, 初始值)` 的初始值函数不会被调
	if (EAGER_CALLBACK_METHODS.has(callee.name.text)) return call.arguments[0] === outer;
	return (
		callee.name.text === "from" &&
		ts.isIdentifier(callee.expression) &&
		callee.expression.text === "Array" &&
		call.arguments[1] === outer
	);
}

/**
 * 这个节点什么时候执行:
 * - `undefined`:延后(在函数体里,调用时才跑);
 * - `"top-level"`:加载文件时就跑(模块顶层、静态字段 / 静态块、顶层立刻执行的回调、
 *   装饰器与计算属性名 —— 它们在类或对象定义时求值);
 * - `"eager"`:类的实例字段初始化,构造时就跑,长期运行的对象构造一次就把文字冻住。
 */
function whenRuns(node) {
	let child = node;
	let current = node.parent;
	while (current !== undefined) {
		if (ts.isDecorator(current) || ts.isComputedPropertyName(current)) {
			// 跳过它所属的整个成员:装饰器和计算属性名不在成员的函数体里
			child = current.parent;
			// 参数装饰器:所属的是参数,再往上跳过拥有这个参数的函数(类定义时求值)
			if (ts.isParameter(child)) child = child.parent;
			current = child.parent;
			continue;
		}
		if (ts.isFunctionLike(current)) {
			if (!runsImmediately(current)) return undefined;
		} else if (
			ts.isParameter(current) &&
			current.initializer === child &&
			ts.isConstructorDeclaration(current.parent) &&
			ts.isParameterPropertyDeclaration(current, current.parent)
		) {
			// `constructor(private label = t(…))`:和实例字段同类,构造时就跑
			return "eager";
		} else if (
			ts.isPropertyDeclaration(current) &&
			!(ts.getCombinedModifierFlags(current) & ts.ModifierFlags.Static) &&
			current.initializer === child
		) {
			return "eager";
		}
		child = current;
		current = current.parent;
	}
	return "top-level";
}

/** 离这个节点最近的函数有没有一个「组件或 hook」的名字(大写开头,或 use 加大写 / 数字开头)。 */
function insideComponentOrHook(node) {
	const enclosingFunction = (from) => {
		let current = from;
		while (current !== undefined && !ts.isFunctionLike(current)) current = current.parent;
		return current;
	};
	// useMemo(() => …) 的回调在渲染里就跑,和 JSX 里 items.map(…) 的回调一样,往外找真正的组件
	const isUseMemoCallback = (fn) => {
		const outer = skipParens(fn);
		const call = outer.parent;
		if (call === undefined || !ts.isCallExpression(call) || call.arguments[0] !== outer) {
			return false;
		}
		const callee = call.expression;
		return (
			(ts.isIdentifier(callee) && callee.text === "useMemo") ||
			(ts.isPropertyAccessExpression(callee) && callee.name.text === "useMemo")
		);
	};
	let fn = enclosingFunction(node.parent);
	while (fn !== undefined && (runsImmediately(fn) || isUseMemoCallback(fn))) {
		fn = enclosingFunction(fn.parent);
	}
	if (fn === undefined) return false;
	// 匿名的 `export default function () {…}` 也当组件
	if (
		ts.isFunctionDeclaration(fn) &&
		fn.name === undefined &&
		(ts.getCombinedModifierFlags(fn) & ts.ModifierFlags.Default) !== 0
	) {
		return true;
	}
	let name = fn.name !== undefined && ts.isIdentifier(fn.name) ? fn.name.text : undefined;
	if (name === undefined) {
		// `const A = () => …` / `const A = memo(() => …)`
		let holder = fn.parent;
		while (
			holder !== undefined &&
			(ts.isParenthesizedExpression(holder) || ts.isCallExpression(holder))
		) {
			holder = holder.parent;
		}
		if (holder !== undefined && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) {
			name = holder.name.text;
		}
	}
	return name !== undefined && /^(use[A-Z0-9]|[A-Z])/.test(name);
}

const lineOf = (source, node) =>
	source.ast.getLineAndCharacterOfPosition(node.getStart(source.ast)).line + 1;

const isStorePath = (file, specifier, end) => {
	if (end.specifiers?.includes(specifier)) return true;
	const resolved = resolveSpecifier(file, specifier);
	if (resolved === undefined) return false;
	const bare = stripExt(resolved.replace(/\/+$/, ""));
	return bare === end.store || `${bare}/index` === end.store;
};

/** 一个源文件 export 出来的名字。 */
export function exportedNames(source) {
	const names = new Set();
	const exported = (node) =>
		ts.canHaveModifiers(node) &&
		(ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
	for (const statement of source.ast.statements) {
		if (ts.isVariableStatement(statement) && exported(statement)) {
			for (const declaration of statement.declarationList.declarations) {
				if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
			}
		} else if (ts.isFunctionDeclaration(statement) && exported(statement) && statement.name) {
			names.add(statement.name.text);
		} else if (
			ts.isExportDeclaration(statement) &&
			statement.moduleSpecifier === undefined &&
			statement.exportClause !== undefined &&
			ts.isNamedExports(statement.exportClause)
		) {
			for (const element of statement.exportClause.elements) names.add(element.name.text);
		}
	}
	return names;
}

/**
 * 建 store 的文件里,模块顶层的 `bindPackageText(i18n.t, () => i18n.state().locale)` 有几处(两端各要正好一处:
 * 忘了交,包里的话永远是简体中文,别的全绿)。
 */
export function packageBindingsOf(source) {
	return source.ast.statements.filter((statement) => {
		if (!ts.isExpressionStatement(statement)) return false;
		const call = unwrap(statement.expression);
		if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return false;
		if (call.expression.text !== "bindPackageText" || call.arguments.length !== 2) return false;
		const arg = unwrap(call.arguments[0]);
		const reader = unwrap(call.arguments[1]);
		if (
			!ts.isArrowFunction(reader) ||
			reader.parameters.length !== 0 ||
			reader.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)
		)
			return false;
		const locale = unwrap(reader.body);
		if (!ts.isPropertyAccessExpression(locale) || locale.name.text !== "locale") return false;
		const state = unwrap(locale.expression);
		if (
			!ts.isCallExpression(state) ||
			state.arguments.length !== 0 ||
			!ts.isPropertyAccessExpression(state.expression) ||
			state.expression.name.text !== "state" ||
			!ts.isIdentifier(state.expression.expression) ||
			state.expression.expression.text !== "i18n"
		)
			return false;
		return (
			ts.isPropertyAccessExpression(arg) &&
			ts.isIdentifier(arg.expression) &&
			arg.expression.text === "i18n" &&
			arg.name.text === "t"
		);
	}).length;
}

/**
 * 放行名单与扫描结果对账,回问题清单(空 = 干净)。名单项 `{ count, reason }`:这个文件里
 * 认不出的写法正好 `count` 处才放行 —— 多了是新漏,少了是名单过期;别的问题码不放行。
 */
export function applyAllowlist(files, allowlist) {
	const problems = [];
	for (const [file, entry] of Object.entries(allowlist)) {
		if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
			problems.push(`放行名单 ${file} 没写理由`);
		}
		if (!Number.isInteger(entry.count) || entry.count < 1) {
			problems.push(`放行名单 ${file} 的数目要是正整数`);
		}
		if (!(files[file] ?? []).some((finding) => finding.code === "unrecognised")) {
			problems.push(`放行名单 ${file} 过期:已经没有认不出的写法,删掉这一项`);
		}
	}
	for (const [file, findings] of Object.entries(files)) {
		const unrecognised = findings.filter((finding) => finding.code === "unrecognised");
		const allowed = allowlist[file]?.count ?? 0;
		const line = (finding) => `${file}:${finding.line} [${finding.code}] ${finding.detail}`;
		for (const finding of findings) {
			if (finding.code !== "unrecognised") problems.push(line(finding));
		}
		if (allowed === 0) {
			for (const finding of unrecognised) problems.push(line(finding));
		} else if (unrecognised.length > allowed) {
			problems.push(
				`${file} 认不出的写法多了 ${unrecognised.length - allowed} 处(放行 ${allowed} 处,现有 ${unrecognised.length} 处)`,
			);
			for (const finding of unrecognised) problems.push(line(finding));
		} else if (unrecognised.length < allowed) {
			problems.push(
				`放行名单 ${file} 过期:放行 ${allowed} 处,只剩 ${unrecognised.length} 处,把数目改小`,
			);
		}
	}
	return problems;
}

// Q6 的例外按节点证明绑定,不豁免文件。原有同名声明一律红的规则不放宽。
const UI_TEXT_ENTRY = "packages/ui/src/texts";
const functionOf = (node) => {
	let current = node.parent;
	while (current && !ts.isFunctionLike(current)) current = current.parent;
	return current;
};
function namedImports(source, specifier, imported) {
	const names = new Set();
	for (const statement of source.ast.statements) {
		if (!ts.isImportDeclaration(statement) || literalKey(statement.moduleSpecifier) !== specifier)
			continue;
		const clause = statement.importClause,
			bindings = clause?.namedBindings;
		if (!clause || clause.isTypeOnly || !bindings || !ts.isNamedImports(bindings)) continue;
		for (const e of bindings.elements)
			if (!e.isTypeOnly && (e.propertyName ?? e.name).text === imported) names.add(e.name.text);
	}
	return names;
}
function localDeclarations(ast, name) {
	const found = [];
	const visit = (node) => {
		if (ts.isIdentifier(node) && node.text === name) {
			const p = node.parent;
			if (
				(ts.isVariableDeclaration(p) ||
					ts.isParameter(p) ||
					ts.isBindingElement(p) ||
					ts.isFunctionDeclaration(p) ||
					ts.isFunctionExpression(p) ||
					ts.isClassDeclaration(p) ||
					ts.isClassExpression(p)) &&
				p.name === node
			)
				found.push(node);
		}
		ts.forEachChild(node, visit);
	};
	visit(ast);
	return found;
}
function defaultUiTextNodes(source, packageNames) {
	const accepted = new Set();
	if (stripExt(source.path) !== UI_TEXT_ENTRY) return accepted;
	const { ast } = source;
	const contexts = namedImports(source, "react", "createContext"),
		readers = namedImports(source, "react", "useContext");
	const exportedFunction = (name) =>
		ast.statements.find(
			(s) =>
				ts.isFunctionDeclaration(s) &&
				s.name?.text === name &&
				ts.getCombinedModifierFlags(s) & ts.ModifierFlags.Export,
		);
	const provider = exportedFunction("UiTextProvider"),
		hook = exportedFunction("useUiText");
	if (
		!provider ||
		!hook ||
		localDeclarations(ast, "UiTextProvider").length !== 1 ||
		localDeclarations(ast, "useUiText").length !== 1
	)
		return accepted;
	for (const statement of ast.statements) {
		if (
			!ts.isVariableStatement(statement) ||
			!(statement.declarationList.flags & ts.NodeFlags.Const)
		)
			continue;
		for (const declaration of statement.declarationList.declarations) {
			if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
			const call = unwrap(declaration.initializer),
				name = declaration.name.text;
			if (
				!ts.isCallExpression(call) ||
				!ts.isIdentifier(call.expression) ||
				!contexts.has(call.expression.text) ||
				localDeclarations(ast, call.expression.text).length ||
				call.arguments.length !== 1
			)
				continue;
			const fallback = call.arguments[0];
			if (
				!ts.isIdentifier(fallback) ||
				!packageNames.has(fallback.text) ||
				localDeclarations(ast, fallback.text).length ||
				localDeclarations(ast, name).length !== 1
			)
				continue;
			const parameter = provider.parameters[0];
			if (!parameter || !ts.isObjectBindingPattern(parameter.name)) continue;
			const binding = (key) =>
				parameter.name.elements.find(
					(e) =>
						!e.dotDotDotToken &&
						(e.propertyName ?? e.name).getText(ast) === key &&
						ts.isIdentifier(e.name),
				)?.name;
			const translator = binding("t"),
				children = binding("children");
			if (
				!translator ||
				!children ||
				localDeclarations(ast, translator.text).length !== 1 ||
				localDeclarations(ast, children.text).length !== 1
			)
				continue;
			const ret = provider.body?.statements.find(ts.isReturnStatement)?.expression;
			if (
				!ret ||
				!ts.isJsxElement(ret) ||
				ret.openingElement.tagName.getText(ast) !== name ||
				ret.closingElement.tagName.getText(ast) !== name
			)
				continue;
			const value = ret.openingElement.attributes.properties.find(
				(a) => ts.isJsxAttribute(a) && a.name.getText(ast) === "value",
			)?.initializer;
			if (
				!value ||
				!ts.isJsxExpression(value) ||
				value.expression?.getText(ast) !== translator.text
			)
				continue;
			if (
				!ret.children.some(
					(c) => ts.isJsxExpression(c) && c.expression?.getText(ast) === children.text,
				)
			)
				continue;
			const read = hook.body?.statements.find(ts.isReturnStatement)?.expression;
			if (
				!read ||
				!ts.isCallExpression(read) ||
				!ts.isIdentifier(read.expression) ||
				!readers.has(read.expression.text) ||
				localDeclarations(ast, read.expression.text).length ||
				read.arguments.length !== 1 ||
				read.arguments[0].getText(ast) !== name
			)
				continue;
			accepted.add(fallback);
		}
	}
	return accepted;
}

// The shared skin catalog factories return lazy getters. Follow only their real
// top-level exports, and keep checking every translator call inside those getters.
function skinCatalogNodes(source) {
	const result = {
		arguments: new Set(),
		parameters: new Map(),
		dictionaries: new Set(),
		dictionaryReads: new Set(),
	};
	const dashboard = stripExt(source.path) === "apps/contract/src/skin-hooks";
	if (!dashboard && stripExt(source.path) !== "packages/internal/src/card-skin") return result;
	const textsPath = dashboard ? "@bilibili-notify/internal/texts" : "./texts/index";
	const translatePath = dashboard ? "@bilibili-notify/internal/i18n" : "./i18n";
	const { ast } = source;
	const translators = namedImports(source, textsPath, "packageText");
	const constants = new Map();
	for (const statement of ast.statements) {
		if (
			!ts.isVariableStatement(statement) ||
			!(statement.declarationList.flags & ts.NodeFlags.Const)
		)
			continue;
		for (const declaration of statement.declarationList.declarations) {
			if (
				ts.isIdentifier(declaration.name) &&
				declaration.initializer &&
				localDeclarations(ast, declaration.name.text).length === 1
			)
				constants.set(declaration.name.text, declaration);
		}
	}
	// Field labels use a third callback argument which f stores behind a getter.
	// Prove that helper instead of assuming every arrow passed to a function is lazy.
	const field = !dashboard && constants.get("f");
	const fieldArrow = field && unwrap(field.initializer);
	if (
		fieldArrow &&
		ts.isArrowFunction(fieldArrow) &&
		fieldArrow.parameters.length === 3 &&
		!fieldArrow.modifiers?.length &&
		fieldArrow.parameters.every(
			(parameter) =>
				ts.isIdentifier(parameter.name) && !parameter.initializer && !parameter.dotDotDotToken,
		)
	) {
		const object = unwrap(fieldArrow.body);
		if (ts.isObjectLiteralExpression(object) && object.properties.length === 3) {
			const [path, type, getter] = object.properties;
			const returned =
				ts.isGetAccessor(getter) &&
				getter.name.getText(ast) === "label" &&
				getter.parameters.length === 0 &&
				getter.body?.statements.length === 1 &&
				ts.isReturnStatement(getter.body.statements[0])
					? getter.body.statements[0].expression
					: undefined;
			if (
				ts.isShorthandPropertyAssignment(path) &&
				path.name.text === fieldArrow.parameters[0].name.text &&
				ts.isShorthandPropertyAssignment(type) &&
				type.name.text === fieldArrow.parameters[1].name.text &&
				returned &&
				ts.isCallExpression(returned) &&
				ts.isIdentifier(returned.expression) &&
				returned.expression.text === fieldArrow.parameters[2].name.text &&
				returned.arguments.length === 0
			)
				result.fieldLabelFactory = "f";
		}
	}

	const factories = dashboard
		? [["SKIN_CSS_HOOK_NOTES", "createSkinHookNotes"]]
		: [
				["CARD_KIND_NAMES", "createCardKindNames"],
				["CARD_SKIN_FIELDS", "createCardSkinFields"],
				["CARD_SKIN_FRAME_HOOKS", "createCardSkinFrameHooks"],
				["CARD_SKIN_VARIABLES", "createCardSkinVariables"],
				["CARD_SKIN_BUILTIN_BLOCKS", "createCardSkinBuiltinBlocks"],
			];
	for (const [name, factoryName] of factories) {
		const declaration = constants.get(name);
		const factory = ast.statements.find(
			(node) => ts.isFunctionDeclaration(node) && node.name?.text === factoryName,
		);
		if (
			!declaration ||
			!factory ||
			localDeclarations(ast, factoryName).length !== 1 ||
			factory.parameters.length !== 1
		)
			continue;
		const parameter = factory.parameters[0];
		if (
			!ts.isIdentifier(parameter.name) ||
			parameter.initializer ||
			parameter.dotDotDotToken ||
			translators.has(parameter.name.text)
		)
			continue;
		const call = unwrap(declaration.initializer);
		if (
			!ts.isCallExpression(call) ||
			!ts.isIdentifier(call.expression) ||
			call.expression.text !== factoryName ||
			call.arguments.length !== 1
		)
			continue;
		const argument = unwrap(call.arguments[0]);
		if (
			!ts.isIdentifier(argument) ||
			!translators.has(argument.text) ||
			localDeclarations(ast, argument.text).length !== 0
		)
			continue;
		result.arguments.add(argument);
		result.parameters.set(parameter.name, factory);
	}
	// Model metadata has a separate, fixed-Chinese translator. This proof permits
	// only the dictionary read in that exact bridge; other raw dictionary reads fail.
	const bridge = constants.get("modelText");
	const arrow = bridge && unwrap(bridge.initializer);
	if (
		!arrow ||
		!ts.isArrowFunction(arrow) ||
		arrow.parameters.length !== 2 ||
		arrow.modifiers?.length
	)
		return result;
	const [key, values] = arrow.parameters;
	if (
		![key, values].every(
			(parameter) =>
				ts.isIdentifier(parameter.name) && !parameter.initializer && !parameter.dotDotDotToken,
		)
	)
		return result;
	const call = unwrap(arrow.body);
	const translateNames = namedImports(source, translatePath, "translate");
	if (
		!ts.isCallExpression(call) ||
		!ts.isIdentifier(call.expression) ||
		!translateNames.has(call.expression.text) ||
		localDeclarations(ast, call.expression.text).length !== 0 ||
		call.arguments.length !== 4
	)
		return result;
	const [plain, locale, keyArg, valuesArg] = call.arguments;
	if (
		!ts.isPropertyAccessExpression(plain) ||
		plain.name.text !== "plain" ||
		!ts.isElementAccessExpression(plain.expression) ||
		literalKey(plain.expression.argumentExpression) !== "zh-CN" ||
		literalKey(locale) !== "zh-CN" ||
		!ts.isIdentifier(keyArg) ||
		keyArg.text !== key.name.text ||
		!ts.isIdentifier(valuesArg) ||
		valuesArg.text !== values.name.text
	)
		return result;
	const dictionary = plain.expression.expression;
	if (
		!ts.isIdentifier(dictionary) ||
		!namedImports(source, textsPath, "PACKAGE_DICTS").has(dictionary.text) ||
		localDeclarations(ast, dictionary.text).length !== 0
	)
		return result;
	result.dictionaries.add(dictionary.text);
	result.dictionaryReads.add(dictionary);
	return result;
}

/**
 * 分析一份源码。回 `{ findings, calls }`:
 * findings 的 code:`unrecognised`(认不出的写法)、`unknown-key`(键不在译文里)、
 * `values`(参数名对不上占位符)、`top-level`(模块顶层取字)。calls 是认得的取字调用数。
 */
export function analyzeFile(source, end, sentences) {
	const findings = [];
	const literalCalls = [];
	const report = (code, node, detail) =>
		findings.push({ code, line: lineOf(source, node), detail });
	const { ast, path } = source;
	const catalog =
		end === ENDS.packages ? skinCatalogNodes(source) : skinCatalogNodes({ path: "", ast });

	// 1. 入口的引入:只认具名的值引入,别的形式都认不出
	// 入口导出的名字 → 本地名的集合(同一个名字可以引入多次:`import { t as tr, t }`)
	const localsOf = {
		t: new Set(),
		logText: new Set(),
		i18n: new Set(),
		useT: new Set(),
		useTextOptions: new Set(),
		packageText: new Set(),
		packageLocale: new Set(),
	};
	const uiHooks = new Set();
	if (end === ENDS.packages && path.startsWith("packages/ui/src/")) {
		for (const statement of ast.statements) {
			if (!ts.isImportDeclaration(statement)) continue;
			const specifier = literalKey(statement.moduleSpecifier),
				clause = statement.importClause,
				bindings = clause?.namedBindings;
			if (
				!specifier ||
				stripExt(resolveSpecifier(path, specifier) ?? "") !== UI_TEXT_ENTRY ||
				!clause ||
				clause.isTypeOnly ||
				!bindings ||
				!ts.isNamedImports(bindings)
			)
				continue;
			for (const element of bindings.elements)
				if (!element.isTypeOnly && (element.propertyName ?? element.name).text === "useUiText")
					uiHooks.add(element.name.text);
		}
	}
	const providers =
		end === ENDS.web ? namedImports(source, "@bilibili-notify/ui", "UiTextProvider") : new Set();
	for (const statement of ast.statements) {
		if (ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined) {
			const specifier = literalKey(statement.moduleSpecifier);
			if (specifier !== undefined && isStorePath(path, specifier, end)) {
				report("unrecognised", statement, "转出译文入口,下游的取字就追不到了");
			}
			continue;
		}
		if (!ts.isImportDeclaration(statement)) continue;
		const specifier = literalKey(statement.moduleSpecifier);
		if (specifier === undefined || !isStorePath(path, specifier, end)) continue;
		const clause = statement.importClause;
		if (clause === undefined || clause.isTypeOnly) continue;
		if (clause.name !== undefined) {
			report("unrecognised", statement, "default 引入译文入口");
		}
		const bindings = clause.namedBindings;
		if (bindings === undefined) continue;
		if (ts.isNamespaceImport(bindings)) {
			report("unrecognised", statement, "import * 引入译文入口,追不到用了哪个名字");
			continue;
		}
		for (const element of bindings.elements) {
			if (element.isTypeOnly) continue;
			const imported = (element.propertyName ?? element.name).text;
			if (end.valueNames.includes(imported)) localsOf[imported].add(element.name.text);
			else if (imported === "PACKAGE_DICTS" && catalog.dictionaries.has(element.name.text)) {
				/* Only the proven fixed-Chinese model bridge. */
			} else
				report(
					"unrecognised",
					element,
					`从译文入口引入了 ${imported}(取字只认 ${end.valueNames.join(" / ")})`,
				);
		}
	}
	// 动态引入与 require 也追不到
	for (const ref of importsOf(source)) {
		if ((ref.kind === "dynamic" || ref.kind === "require") && !ref.typeOnly) {
			if (isStorePath(path, ref.specifier, end)) {
				findings.push({ code: "unrecognised", line: ref.line, detail: "动态引入译文入口" });
			}
		}
	}

	const i18nNames = localsOf.i18n;
	const useTNames = new Set([...localsOf.useT, ...uiHooks]);
	const uiTextNames = new Set();
	const translatorDeclarations = new Map();
	const defaultNodes = defaultUiTextNodes(source, localsOf.packageText);
	// 包里的 packageText 与两端的 t 是同一种:只认直接调用
	const tNames = new Set([...localsOf.t, ...localsOf.logText, ...localsOf.packageText]);

	// 2. 面板:`const x = useT()` 接住的名字就是取字函数
	const okDeclarations = new Set();
	const catalogAliases = new Set();
	for (const parameter of catalog.parameters.keys()) {
		tNames.add(parameter.text);
		catalogAliases.add(parameter.text);
		okDeclarations.add(parameter);
	}
	const isUseTCall = (node) => {
		const call = unwrap(node);
		return (
			ts.isCallExpression(call) &&
			ts.isIdentifier(call.expression) &&
			useTNames.has(call.expression.text) &&
			call.arguments.length === 0
		);
	};
	const collectDeclarations = (node) => {
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.initializer !== undefined &&
			isUseTCall(node.initializer)
		) {
			tNames.add(node.name.text);
			translatorDeclarations.set(node.name.text, node);
			if (uiHooks.has(unwrap(node.initializer).expression.text)) uiTextNames.add(node.name.text);
			okDeclarations.add(node.name);
		}
		ts.forEachChild(node, collectDeclarations);
	};
	collectDeclarations(ast);

	const tracked = new Set([
		...tNames,
		...i18nNames,
		...useTNames,
		...localsOf.packageLocale,
		...catalog.dictionaries,
	]);
	if (tracked.size === 0) return { findings, calls: 0, literalCalls };

	let calls = 0;
	// 取字(以及读语言 / 口吻)的时机:加载时、构造时都会把语言冻住(决策 1)
	const checkTiming = (node) => {
		const when = whenRuns(node);
		if (when === "top-level") {
			report("top-level", node, "加载文件时取字:语言会冻在加载那一刻,要在函数里调");
		} else if (when === "eager") {
			report("eager", node, "实例字段初始化时取字:构造一次就把文字冻住,改成 getter,或用的时候再取");
		}
	};
	const checkCall = (call) => {
		calls += 1;
		checkTiming(call);
		if (
			end.react &&
			ts.isPropertyAccessExpression(call.expression) &&
			insideComponentOrHook(call)
		) {
			report(
				"unsubscribed",
				call,
				"组件或 hook 里直接调 i18n.t 不会订阅,切语言后不重画:用 const t = useT()",
			);
		}
		const [keyNode, valuesNode, ...rest] = call.arguments;
		const key = literalKey(keyNode && unwrap(keyNode));
		if (key === undefined) {
			report("unrecognised", call, "键不是字面量");
			return;
		}
		literalCalls.push(key);
		const sentence =
			uiTextNames.has(call.expression.getText(ast)) && !key.startsWith("ui.")
				? undefined
				: sentences.get(key);
		if (sentence === undefined) {
			report("unknown-key", call, `译文里没有「${key}」这一句`);
			return;
		}
		const expected = new Set(sentence.placeholders);
		if (sentence.plural) expected.add("count");
		if (rest.length > 0) report("values", call, `「${key}」多传了参数`);
		let given = [];
		if (valuesNode !== undefined) {
			const object = unwrap(valuesNode);
			if (!ts.isObjectLiteralExpression(object)) {
				report("unrecognised", call, `「${key}」的值不是对象字面量`);
				return;
			}
			given = propertyNames(object);
			if (given === undefined) {
				report("unrecognised", call, `「${key}」的值里有展开、计算属性或方法`);
				return;
			}
		}
		for (const name of expected) {
			if (!given.includes(name)) report("values", call, `「${key}」缺参数 ${name}`);
		}
		for (const name of given) {
			if (!expected.has(name))
				report("values", call, `「${key}」多传了 ${name},译文里没有这个占位符`);
		}
	};

	const isProviderValue = (id) => {
		const jsx = id.parent,
			attribute = jsx?.parent,
			opening = attribute?.parent?.parent;
		if (
			!jsx ||
			!ts.isJsxExpression(jsx) ||
			jsx.expression !== id ||
			!attribute ||
			!ts.isJsxAttribute(attribute) ||
			attribute.name.getText(ast) !== "t" ||
			!opening ||
			!(ts.isJsxOpeningElement(opening) || ts.isJsxSelfClosingElement(opening)) ||
			!ts.isIdentifier(opening.tagName)
		)
			return false;
		const providerName = opening.tagName.text,
			declaration = translatorDeclarations.get(id.text);
		return (
			providers.has(providerName) &&
			localDeclarations(ast, providerName).length === 0 &&
			declaration &&
			localsOf.useT.has(unwrap(declaration.initializer).expression.text) &&
			localDeclarations(ast, id.text).length === 1 &&
			functionOf(declaration) === functionOf(id)
		);
	};
	// 3. 逐个标识符判角色
	const visit = (node) => {
		if (
			ts.isIdentifier(node) &&
			providers.has(node.text) &&
			localDeclarations(ast, node.text).includes(node)
		)
			report("unrecognised", node, "UiTextProvider 的真实导入被遮蔽");
		if (ts.isIdentifier(node) && tracked.has(node.text)) classify(node);
		ts.forEachChild(node, visit);
	};
	const isDeclarationName = (id) => {
		const p = id.parent;
		return (
			((ts.isParameter(p) ||
				ts.isVariableDeclaration(p) ||
				ts.isBindingElement(p) ||
				ts.isFunctionDeclaration(p) ||
				ts.isFunctionExpression(p) ||
				ts.isClassDeclaration(p) ||
				ts.isClassExpression(p) ||
				ts.isEnumDeclaration(p)) &&
				p.name === id) ||
			ts.isImportClause(p) ||
			ts.isNamespaceImport(p)
		);
	};
	const classify = (id) => {
		const p = id.parent;
		// 不是引用的位置:成员名、键名、引入的说明符、类型位置
		if (ts.isPropertyAccessExpression(p) && p.name === id) return;
		if (
			(ts.isPropertyAssignment(p) ||
				ts.isPropertyDeclaration(p) ||
				ts.isMethodDeclaration(p) ||
				ts.isGetAccessor(p) ||
				ts.isSetAccessor(p) ||
				ts.isPropertySignature(p) ||
				ts.isMethodSignature(p) ||
				ts.isEnumMember(p)) &&
			p.name === id
		) {
			return;
		}
		if (ts.isImportSpecifier(p) || (ts.isBindingElement(p) && p.propertyName === id)) return;
		if (ts.isJsxAttribute(p) && p.name === id) return;
		if (ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p)) return;
		if (isDeclarationName(id)) {
			if (!okDeclarations.has(id)) {
				report(
					"unrecognised",
					id,
					`${id.text} 被别的声明占用了(语法树分不出作用域):把本地变量改名,或把取字的名字换掉(import { t as tr } / const tx = useT())`,
				);
			}
			return;
		}
		const name = id.text;
		if (catalog.dictionaries.has(name)) {
			if (!catalog.dictionaryReads.has(id))
				report("unrecognised", id, "包字典原文只允许固定中文模型桥的精确读取");
			return;
		}
		if (tNames.has(name)) {
			if (catalog.arguments.has(id)) return;
			if (catalogAliases.has(name)) {
				const owners = [...catalog.parameters]
					.filter(([parameter]) => parameter.text === name)
					.map(([, owner]) => owner);
				let parent = id.parent;
				while (parent && !owners.includes(parent)) parent = parent.parent;
				if (!parent) {
					report("unrecognised", id, "目录取字参数离开了已核对的工厂");
					return;
				}
				const fn = functionOf(id);
				const ownerCall = fn?.parent;
				const deferredField =
					catalog.fieldLabelFactory &&
					fn &&
					ts.isArrowFunction(fn) &&
					fn.parameters.length === 0 &&
					!fn.modifiers?.length &&
					ts.isCallExpression(ownerCall) &&
					ts.isIdentifier(ownerCall.expression) &&
					ownerCall.expression.text === catalog.fieldLabelFactory &&
					ownerCall.arguments.length === 3 &&
					ownerCall.arguments[2] === fn;
				if (
					ts.isCallExpression(p) &&
					p.expression === id &&
					!ts.isGetAccessor(fn) &&
					!deferredField
				)
					report("eager", id, "目录文字必须在getter读取时生成，不在工厂构造时生成");
			}
			if (defaultNodes.has(id) || isProviderValue(id)) return;
			if (ts.isCallExpression(p) && p.expression === id) checkCall(p);
			else report("unrecognised", id, `${name} 被当值用(传递、赋值或取成员),只认直接调用`);
			return;
		}
		if (useTNames.has(name)) {
			if (ts.isCallExpression(p) && p.expression === id && isUseTCall(p)) {
				// 已经由声明收集认过,这里只查时机;hook 放在组件的哪一层交给 Biome 的 useHookAtTopLevel
				const owner = p.parent;
				if (ts.isVariableDeclaration(owner) && ts.isIdentifier(owner.name)) {
					checkTiming(p);
					return;
				}
			}
			report("unrecognised", id, "useT() 要直接接成 const x = useT()");
			return;
		}
		if (localsOf.packageLocale.has(name)) {
			if (ts.isCallExpression(p) && p.expression === id && p.arguments.length === 0) checkTiming(p);
			else report("unrecognised", id, "packageLocale 只认无参数直接调用");
			return;
		}
		if (i18nNames.has(name)) {
			if (!ts.isPropertyAccessExpression(p) || p.expression !== id) {
				report(
					"unrecognised",
					id,
					"i18n 被当值用,只认 i18n.t(…) / i18n.set / i18n.subscribe / i18n.state().locale|voice",
				);
				return;
			}
			const member = p.name.text;
			if (member === "t") {
				if (ts.isCallExpression(p.parent) && p.parent.expression === p) checkCall(p.parent);
				else report("unrecognised", p, "i18n.t 被当值用,只认直接调用");
			} else if (member === "set" || member === "subscribe") {
				// 不是取字
			} else if (member === "state") {
				const call = p.parent;
				const after = call.parent;
				const readsLocaleOrVoice =
					ts.isCallExpression(call) &&
					call.expression === p &&
					ts.isPropertyAccessExpression(after) &&
					after.expression === call &&
					["locale", "voice"].includes(after.name.text);
				if (!readsLocaleOrVoice) {
					report("unrecognised", p, "i18n.state() 只认 .locale / .voice,取字请走 t");
				} else {
					// 数字与时间的写法也是出字那一刻才读(决策 1);面板组件里读了也不会订阅
					checkTiming(p);
					if (end.react && insideComponentOrHook(p)) {
						report(
							"unsubscribed",
							p,
							"组件或 hook 里直接读 i18n.state() 不会订阅,切语言后不重画:用 useT() 取到的 t",
						);
					}
				}
			} else {
				report("unrecognised", p, `i18n.${member} 不认识`);
			}
		}
	};
	visit(ast);
	// 当前语法守卫遇到遮蔽或其他认不出的入口写法时，整份文件不提供例外读者证据。
	return { findings, calls, literalCalls: findings.length === 0 ? literalCalls : [] };
}

// ---------------------------------------------------------------------------
// 判据的样例
// ---------------------------------------------------------------------------

const SENTENCES = sentencesOf({
	"a.plain": "没有占位符",
	"a.greet": "你好 {name}",
	"a.pair": "{left} 和 {right}",
	"a.item#other": "{count} 件",
	"a.moved#other": "{up} 发了 {count} 条",
});

const SERVER_FILE = "apps/server/src/runtime/sample.ts";
const SERVER_IMPORT = 'import { t } from "../i18n/index.js";\n';
const WEB_FILE = "apps/web/src/pages/Sample.tsx";
const WEB_IMPORT = 'import { useT } from "../i18n/index";\n';

const serverOf = (body, imports = SERVER_IMPORT) =>
	analyzeFile(parseSource(SERVER_FILE, imports + body), ENDS.server, SENTENCES);
const webOf = (body, imports = WEB_IMPORT) =>
	analyzeFile(parseSource(WEB_FILE, imports + body), ENDS.web, SENTENCES);
const codes = (result) => result.findings.map((finding) => finding.code);

describe("B站日志取字入口", () => {
	it("本地logText及别名也核对实际调用、键与使用时机", () => {
		const analyze = (body) =>
			analyzeFile(
				parseSource(
					"apps/server/src/bilibili/auth/fixture.ts",
					`import { logText as say } from "../i18n.js";\n${body}`,
				),
				ENDS.bilibili,
				SENTENCES,
			);
		const valid = analyze('export function run() { return say("a.greet", { name: "x" }); }');
		expect(valid.calls).toBe(1);
		expect(valid.findings).toEqual([]);
		expect(codes(analyze('export const run = () => say("a.nope");'))).toContain("unknown-key");
		expect(codes(analyze('export const frozen = say("a.plain");'))).toContain("top-level");
	});
});

describe("宿主日志取字入口", () => {
	it("具名logText及别名沿用键、占位符和使用时机的严格核对", () => {
		const imports = 'import { logText as say } from "../i18n/index.js";\n';
		expect(
			serverOf('export function run() { return say("a.greet", { name: "x" }); }', imports).findings,
		).toEqual([]);
		expect(codes(serverOf('export const run = () => say("a.nope");', imports))).toContain(
			"unknown-key",
		);
		expect(
			codes(serverOf('export const run = () => say("a.greet", { wrong: "x" });', imports)),
		).toContain("values");
		expect(codes(serverOf('export const frozen = say("a.plain");', imports))).toContain(
			"top-level",
		);
		expect(
			codes(serverOf('export function run(say: any) { return say("a.plain"); }', imports)),
		).toContain("unrecognised");
	});
	it("面板的控制台logText也按实际读者、键与输出时机核对", () => {
		const imports = 'import { logText as say } from "../i18n/index";\n';
		expect(webOf('export function run() { return say("a.plain"); }', imports).findings).toEqual([]);
		expect(codes(webOf('export function run() { return say("a.nope"); }', imports))).toContain(
			"unknown-key",
		);
		expect(codes(webOf('export const frozen = say("a.plain");', imports))).toContain("top-level");
	});
});

describe("统计例外的真实取字读者", () => {
	const key = "sourceUi.pages.Stats.plainPosts";
	const sentences = sentencesOf({ [key]: "动态" });
	const file = "apps/web/src/pages/Stats.tsx";
	it("统计例外缺读者、Rules复用和伪装取字都拒绝", () => {
		const stats = parseSource(
			file,
			WEB_IMPORT +
				`export function View() { const tx = useT(); return [tx("${key}"), tx("sourceUi.pages.Stats.Stats.22"), tx("sourceUi.pages.Stats.subtitle.38")]; }`,
		);
		const csv = parseSource(
			"apps/web/src/pages/stats/csv.ts",
			`import { i18n } from "../../i18n"; export function csv() { return i18n.t("${key}"); }`,
		);
		const words = sentencesOf({
			[key]: "动态",
			"sourceUi.pages.Stats.Stats.22": "动态",
			"sourceUi.pages.Stats.subtitle.38": "动态",
		});
		expect(auditStatReaders([stats, csv], words)).toEqual([]);
		expect(auditStatReaders([stats], words)).not.toEqual([]);
		expect(
			auditStatReaders(
				[
					stats,
					csv,
					parseSource(
						"apps/web/src/pages/Rules.tsx",
						`${WEB_IMPORT}export function Rules() { const tx = useT(); return tx("${key}"); }`,
					),
				],
				words,
			),
		).not.toEqual([]);
		expect(
			auditStatReaders(
				[parseSource(file, stats.text.replace("../i18n/index", "./fake")), csv],
				words,
			),
		).not.toEqual([]);
	});

	it("只记录真实入口的字面量调用，假导入和遮蔽不提供读者证据", () => {
		const body = `export function View() { const tx = useT(); return tx("${key}"); }`;
		expect(
			analyzeFile(parseSource(file, WEB_IMPORT + body), ENDS.web, sentences).literalCalls,
		).toEqual([key]);
		expect(
			analyzeFile(parseSource(file, `import { useT } from "./fake";\n${body}`), ENDS.web, sentences)
				.literalCalls,
		).toEqual([]);
		expect(
			analyzeFile(
				parseSource(
					file,
					`${WEB_IMPORT}export function View() { const tx = useT(); function inner(tx) { return tx("${key}"); } }`,
				),
				ENDS.web,
				sentences,
			).literalCalls,
		).toEqual([]);
	});
});

describe("调用处守卫的判据(样例):干净的写法", () => {
	it("服务端:t 的字面量键加对得上的值,多种写法都认", () => {
		const result = serverOf(`
export function f(name: string) {
	t("a.plain");
	t("a.greet", { name });
	t("a.greet", { name: "x" });
	t("a.greet", { "name": 1 });
	t(\`a.pair\`, { left: 1, right: 2 });
	t("a.item", { count: 3 });
	t("a.moved", { up: "x", count: 1 });
	t("a.greet", { name } as const);
	return t("a.plain");
}
`);
		expect(result.findings).toEqual([]);
		expect(result.calls).toBe(9);
	});

	it("服务端:带数量的句子,count 不在译文占位符里也必须给", () => {
		// a.item#other 的文本里有 {count};换一句不写 {count} 的带数量句子
		const sentences = sentencesOf({ "n#other": "一些", "n#one": "一个" });
		const result = analyzeFile(
			parseSource(SERVER_FILE, `${SERVER_IMPORT}export const f = () => t("n");`),
			ENDS.server,
			sentences,
		);
		expect(codes(result)).toEqual(["values"]);
		const ok = analyzeFile(
			parseSource(SERVER_FILE, `${SERVER_IMPORT}export const f = () => t("n", { count: 2 });`),
			ENDS.server,
			sentences,
		);
		expect(ok.findings).toEqual([]);
	});

	it("服务端:别名与 i18n.t;i18n.set / subscribe / state().locale 放行", () => {
		const result = serverOf(
			`
export function f() {
	say("a.plain");
	i18n.t("a.greet", { name: "x" });
	i18n.set({ locale: "en" });
	i18n.subscribe(() => {});
	return i18n.state().locale;
}
`,
			'import { t as say, i18n } from "../i18n/index.js";\n',
		);
		expect(result.findings).toEqual([]);
		expect(result.calls).toBe(2);
	});

	it("面板设置可以读取订阅式语言元数据，仍拒绝字典直取与未订阅的快照", () => {
		const meta = webOf(
			'import { useTextOptions } from "../i18n/index"; export function View() { const options = useTextOptions(); return options.locale; }',
		);
		expect(meta.findings).toEqual([]);
		expect(meta.literalCalls).toEqual([]);
		expect(
			codes(
				webOf('import { DICTS } from "../i18n/index"; export function View() { return DICTS; }'),
			),
		).toContain("unrecognised");
		expect(
			codes(
				webOf(
					'import { i18n } from "../i18n/index"; export function View() { return i18n.state().locale; }',
				),
			),
		).toContain("unsubscribed");
	});

	it("面板:const t = useT() 之后的调用;不同组件各自接 t 也行", () => {
		const result = webOf(`
export function A() {
	const t = useT();
	return t("a.greet", { name: "x" });
}
export function B() {
	const tt = useT();
	return tt("a.plain");
}
`);
		expect(result.findings).toEqual([]);
		expect(result.calls).toBe(2);
	});

	it("注释与字符串里的 t(…) 不是调用", () => {
		const result = serverOf(`
// t("a.greet") 没传 name
/* t("nope") */
export const s = 't("a.greet")';
export const u = \`t("a.greet")\`;
`);
		expect(result).toEqual({ findings: [], calls: 0, literalCalls: [] });
	});

	it("不引入译文入口的文件不管:本地的 t 是别的东西", () => {
		const result = analyzeFile(
			parseSource(SERVER_FILE, "export const f = (t: (k: string) => string) => t(`x`);"),
			ENDS.server,
			SENTENCES,
		);
		expect(result).toEqual({ findings: [], calls: 0, literalCalls: [] });
	});

	it("只引入类型的不算", () => {
		const result = serverOf(
			"export type K = ServerTextKey;",
			'import type { ServerTextKey } from "../i18n/index.js";\n',
		);
		expect(result).toEqual({ findings: [], calls: 0, literalCalls: [] });
		const inline = serverOf(
			"export type K = ServerTextKey;",
			'import { type ServerTextKey } from "../i18n/index.js";\n',
		);
		expect(inline).toEqual({ findings: [], calls: 0, literalCalls: [] });
	});
});

describe("调用处守卫的判据(样例):参数与键", () => {
	it("参数名写错一个字母 → values(缺一个、多一个)", () => {
		const result = serverOf('export const f = () => t("a.greet", { nmae: "x" });');
		expect(codes(result)).toEqual(["values", "values"]);
	});

	it("少传一个 / 完全不传 / 多传一个 / 多传位置参数 → values", () => {
		expect(codes(serverOf('export const f = () => t("a.pair", { left: 1 });'))).toEqual(["values"]);
		expect(codes(serverOf('export const f = () => t("a.greet");'))).toEqual(["values"]);
		expect(codes(serverOf('export const f = () => t("a.plain", { extra: 1 });'))).toEqual([
			"values",
		]);
		expect(codes(serverOf('export const f = () => t("a.greet", { name: 1 }, 3);'))).toEqual([
			"values",
		]);
	});

	it("带数量的句子不给 count → values", () => {
		expect(codes(serverOf('export const f = () => t("a.item");'))).toEqual(["values"]);
		expect(codes(serverOf('export const f = () => t("a.moved", { up: "x" });'))).toEqual([
			"values",
		]);
	});

	it("键不在译文里(含写了 #类别 的键)→ unknown-key", () => {
		expect(codes(serverOf('export const f = () => t("a.nope");'))).toEqual(["unknown-key"]);
		expect(codes(serverOf('export const f = () => t("a.item#other", { count: 1 });'))).toEqual([
			"unknown-key",
		]);
	});
});

describe("调用处守卫的判据(样例):认不出的写法一律红", () => {
	const cases = {
		"键不是字面量(变量)": "export const f = (k: any) => t(k);",
		键是条件表达式: 'export const f = (c: boolean) => t(c ? "a.plain" : "a.greet");',
		// biome-ignore lint/suspicious/noTemplateCurlyInString: 样例源码里本来就要有模板串
		键是带替换的模板串: "export const f = (n: string) => t(`a.${n}`);",
		值是变量: 'export const f = (v: any) => t("a.greet", v);',
		值带展开: 'export const f = (v: any) => t("a.greet", { ...v });',
		值里有计算属性: 'export const f = (k: string) => t("a.greet", { [k]: 1 });',
		值里有方法: 'export const f = () => t("a.greet", { name() { return 1; } });',
		"t 赋给别人": "export const g = t;",
		"t 当参数传出去": "export const f = () => [1].map(t);",
		"t 取成员": 'export const f = () => t.call(null, "a.plain");',
		"本地同名参数遮住了 t": 'export const f = (t: any) => t("a.plain");',
		本地同名变量: "export function f() { const t = 1; return t; }",
		"i18n 当值传递": "export const f = () => use(i18n);",
		"i18n.t 当值用": "export const f = () => [1].map(i18n.t);",
		"i18n.state().t 绕开取字": 'export const f = () => i18n.state().t("a.plain");',
		"i18n 上不认识的成员": "export const f = () => i18n.dict;",
		"i18n 的 t 用下标取": 'export const f = () => i18n["t"]("a.plain");',
	};
	for (const [name, body] of Object.entries(cases)) {
		it(name, () => {
			const result = serverOf(body, 'import { t, i18n } from "../i18n/index.js";\n');
			expect(codes(result), name).toContain("unrecognised");
		});
	}

	it("import * / default / 转出 / 动态引入 / 引入入口里别的名字", () => {
		for (const imports of [
			'import * as texts from "../i18n/index.js";\n',
			'import texts from "../i18n/index.js";\n',
			'export { t } from "../i18n/index.js";\n',
			'import { DICTS } from "../i18n/index.js";\n',
			'import { t } from "../i18n";\nexport const lazy = () => import("../i18n/index.js");\n',
		]) {
			expect(codes(serverOf("export const x = 1;", imports)), imports).toContain("unrecognised");
		}
	});

	it("面板:useT() 不是直接接成 const;解构、直接调用、当参数", () => {
		for (const body of [
			"export function A() { const { t } = useT(); return t; }",
			'export function A() { return useT()("a.plain"); }',
			"export function A() { use(useT()); return 1; }",
			"export const h = useT;",
		]) {
			expect(codes(webOf(body)), body).toContain("unrecognised");
		}
	});

	it("面板:接住 useT() 的 t 被遮住 / 当值传", () => {
		expect(
			codes(webOf('export function A() { const t = useT(); return (t: any) => t("a.plain"); }')),
		).toContain("unrecognised");
		expect(codes(webOf("export function A() { const t = useT(); return use(t); }"))).toContain(
			"unrecognised",
		);
	});
});

describe("调用处守卫的判据(样例):模块顶层取字", () => {
	it("t(…) 在顶层 → top-level", () => {
		expect(codes(serverOf('export const text = t("a.plain");'))).toContain("top-level");
		expect(codes(serverOf('t("a.plain");'))).toContain("top-level");
	});

	it("const x = i18n.t(…) 放在顶层 → top-level", () => {
		const result = serverOf(
			'export const x = i18n.t("a.greet", { name: "x" });',
			'import { i18n } from "../i18n/index.js";\n',
		);
		expect(codes(result)).toEqual(["top-level"]);
	});

	it("顶层的模板串 / 对象 / 数组里取字,和静态类字段、静态块都算", () => {
		expect(codes(serverOf('export const o = { a: [t("a.plain")] };'))).toContain("top-level");
		expect(codes(serverOf('export class A { static x = t("a.plain"); }'))).toContain("top-level");
		expect(codes(serverOf('export class A { static { t("a.plain"); } }'))).toContain("top-level");
	});

	it("函数体里(声明、表达式、箭头、方法、构造器、非静态字段、默认参数)都是延后执行", () => {
		const result = serverOf(`
export function a() { return t("a.plain"); }
export const b = function () { return t("a.plain"); };
export const c = () => t("a.plain");
export const d = { m() { return t("a.plain"); } };
export class E {
	field = () => t("a.plain");
	constructor() { t("a.plain"); }
	get g() { return t("a.plain"); }
}
export function f(x = t("a.plain")) { return x; }
`);
		expect(result.findings).toEqual([]);
	});

	it("面板:useT() 本身在顶层也是错的", () => {
		expect(codes(webOf("const t = useT();\nexport const x = 1;"))).toContain("top-level");
	});
});

describe("调用处守卫的判据(样例):审查补的写法", () => {
	const I18N_IMPORT = 'import { i18n, t } from "../i18n/index.js";\n';

	it("同一个导出名引入两次(别名加原名、两条 import),每个本地名都追得到", () => {
		const aliasThenOriginal = serverOf(
			'export const top = tr("a.plain");\nexport const f = () => t("zzz");',
			'import { t as tr, t } from "../i18n/index.js";\n',
		);
		expect(codes(aliasThenOriginal)).toContain("top-level");
		expect(codes(aliasThenOriginal)).toContain("unknown-key");
		const twoImports = serverOf(
			'export const top = say("a.plain");\nexport const f = () => t("zzz");',
			'import { t } from "../i18n/index.js";\nimport { t as say } from "../i18n/index.js";\n',
		);
		expect(codes(twoImports)).toContain("top-level");
		expect(codes(twoImports)).toContain("unknown-key");
	});

	it("顶层读 i18n.state().locale / .voice 也算顶层取字;函数里读不算", () => {
		expect(
			codes(
				serverOf("export const fmt = new Intl.NumberFormat(i18n.state().locale);", I18N_IMPORT),
			),
		).toEqual(["top-level"]);
		expect(codes(serverOf("export const v = i18n.state().voice;", I18N_IMPORT))).toEqual([
			"top-level",
		]);
		expect(
			serverOf("export const f = () => new Intl.NumberFormat(i18n.state().locale);", I18N_IMPORT)
				.findings,
		).toEqual([]);
	});

	it("顶层立刻执行的回调:立即执行函数、数组方法的回调、Array.from 的回调,都算加载时取字", () => {
		for (const body of [
			'export const A = [1, 2].map((n) => ({ n, label: t("a.item", { count: n }) }));',
			'export const B = Object.fromEntries(["a"].map((k) => [k, t("a.plain")]));',
			'export const C = Array.from({ length: 2 }, () => t("a.plain"));',
			'export const D = (() => t("a.plain"))();',
			'export const E = (function () { return t("a.plain"); })();',
			'export const F = [1].reduce((acc) => acc + t("a.plain"), "");',
			'["a"].forEach(() => { t("a.plain"); });',
			'export const G = [1].flatMap(() => [t("a.plain")]);',
			'export const H = [1].filter(() => t("a.plain") === "x");',
			'export const I = [2, 1].toSorted(() => t("a.plain").length);',
		]) {
			expect(codes(serverOf(body)), body).toContain("top-level");
		}
	});

	it("路由、事件、定时器的回调不在名单上,照旧算延后执行", () => {
		const result = serverOf(`
declare const app: any;
declare const bus: any;
app.get("/", () => t("a.plain"));
bus.on("x", () => t("a.plain"));
setTimeout(() => t("a.plain"), 1);
export const lazy = () => [1].map(() => t("a.plain"));
`);
		expect(result.findings).toEqual([]);
	});

	it("实例字段的初始值里直接取字 → eager(构造时冻住);getter、方法、箭头字段不算", () => {
		const eager = serverOf('export class S { readonly label = t("a.plain"); }');
		expect(codes(eager)).toEqual(["eager"]);
		expect(eager.findings[0].detail).toContain("getter");
		const fine = serverOf(`
export class S {
	get label() { return t("a.plain"); }
	describe() { return t("a.plain"); }
	handler = () => t("a.plain");
}
`);
		expect(fine.findings).toEqual([]);
	});

	it("装饰器与计算属性名在定义时求值,算加载时取字", () => {
		for (const body of [
			'export class S { @dec(t("a.plain")) m() {} }',
			'export class S { @dec(t("a.plain")) f = 1 }',
			'export class S { [t("a.plain")]() {} }',
			'export class S { [t("a.plain")] = 1 }',
			'export const o = { [t("a.plain")]() {} };',
		]) {
			expect(codes(serverOf(body)), body).toContain("top-level");
		}
	});

	it("引入路径以斜杠结尾也追得到", () => {
		const result = serverOf('export const top = t("a.plain");', 'import { t } from "../i18n/";\n');
		expect(codes(result)).toEqual(["top-level"]);
	});

	it("本地变量遮住 t 的报错给出绕法", () => {
		const result = serverOf("export const f = (t: any) => t;", I18N_IMPORT);
		const shadow = result.findings.find((finding) => finding.code === "unrecognised");
		expect(shadow.detail).toContain("import { t as tr }");
		expect(shadow.detail).toContain("改名");
	});

	it("面板组件与 hook 里直接调 i18n.t 不会订阅 → unsubscribed;事件回调、普通函数里可以", () => {
		const web = (body) => webOf(body, 'import { i18n } from "../i18n/index";\n');
		for (const body of [
			'export function A() { return <p>{i18n.t("a.plain")}</p>; }',
			'export const B = () => <p>{i18n.t("a.plain")}</p>;',
			'export function useLabel() { return i18n.t("a.plain"); }',
			'export const C = memo(function C() { return i18n.t("a.plain"); });',
			'export const D = memo(() => i18n.t("a.plain"));',
		]) {
			expect(codes(web(body)), body).toContain("unsubscribed");
		}
		expect(
			web(`
export function A() {
	const handle = () => i18n.t("a.plain");
	return <button type="button" onClick={() => i18n.t("a.plain")} onBlur={handle} />;
}
export function helper() { return i18n.t("a.plain"); }
`).findings,
		).toEqual([]);
		// 服务端没有「组件」一说
		expect(
			serverOf('export function A() { return i18n.t("a.plain"); }', I18N_IMPORT).findings,
		).toEqual([]);
	});

	it("面板组件里:JSX 的 map 回调、useMemo 的回调、匿名默认导出的组件,和 i18n.state() 读取都算 unsubscribed", () => {
		const web = (body) => webOf(body, 'import { i18n } from "../i18n/index";\n');
		for (const body of [
			'export function List({ items }: { items: string[] }) { return <ul>{items.map((i) => <li key={i}>{i18n.t("a.plain")}</li>)}</ul>; }',
			'export function A() { const label = useMemo(() => i18n.t("a.plain"), []); return <p>{label}</p>; }',
			'export default function () { return <p>{i18n.t("a.plain")}</p>; }',
			"export function B() { const fmt = new Intl.NumberFormat(i18n.state().locale); return <p>{fmt.format(1)}</p>; }",
		]) {
			expect(codes(web(body)), body).toContain("unsubscribed");
		}
		// 组件里的事件回调、非立刻调用的函数仍然放行;非组件函数里读 state 放行
		expect(
			web(`
export function C() {
	const onClick = () => i18n.t("a.plain");
	return <button type="button" onClick={onClick} onBlur={() => i18n.t("a.plain")} />;
}
export function plain() { return new Intl.NumberFormat(i18n.state().locale); }
`).findings,
		).toEqual([]);
	});

	it("数组方法只有第 0 个参数是立刻调用的回调;reduce 的初始值函数不是", () => {
		expect(
			serverOf('export const A = [1].reduce((acc) => acc, () => t("a.plain"));').findings,
		).toEqual([]);
		expect(
			codes(serverOf('export const B = [1].reduce((acc) => acc + t("a.plain"), "");')),
		).toContain("top-level");
	});

	it("构造器的参数属性默认值 → eager;参数装饰器 → top-level;普通参数的默认值不算", () => {
		expect(
			codes(serverOf('export class S { constructor(private label = t("a.plain")) {} }')),
		).toEqual(["eager"]);
		expect(
			codes(serverOf('export class S { constructor(@dec(t("a.plain")) a: string) {} }')),
		).toContain("top-level");
		expect(
			serverOf('export class S { constructor(a = t("a.plain")) { this.a = a; } a: string; }')
				.findings,
		).toEqual([]);
	});

	it("exportedNames:认得 export const / function / 具名转出", () => {
		const names = exportedNames(
			parseSource(
				"x.ts",
				"export const t = 1; export function useT() {} const a = 1; export { a as i18n }; const hidden = 1;",
			),
		);
		expect([...names].sort()).toEqual(["i18n", "t", "useT"]);
	});

	describe("包:packageText 的调用", () => {
		const PKG_FILE = "packages/image/src/blocks/sample.tsx";
		const PKG_IMPORT = 'import { packageText } from "@bilibili-notify/internal/texts";\n';
		const pkgOf = (body, imports = PKG_IMPORT, file = PKG_FILE) =>
			analyzeFile(parseSource(file, imports + body), ENDS.packages, SENTENCES);

		it("card catalog factories retain key, placeholder, binding, and lazy-read checks", () => {
			const imports = 'import { packageText, type PackageTranslator } from "./texts/index";\n';
			const source = (expression = 'text("a.greet", { name: "x" })', getter = true) => `
function createCardKindNames(text: PackageTranslator) {
 return { ${getter ? "get live() { return " : "live: "}${expression}${getter ? "; }" : ""} };
}
export const CARD_KIND_NAMES = createCardKindNames(packageText);`;
			const analyze = (body, file = "packages/internal/src/card-skin.ts") =>
				pkgOf(body, imports, file);
			const valid = analyze(source());
			expect(valid.findings).toEqual([]);
			expect(valid.literalCalls).toEqual(["a.greet"]);
			expect(codes(analyze(source('text("a.nope")')))).toContain("unknown-key");
			expect(codes(analyze(source('text("a.greet")')))).toContain("values");
			expect(codes(analyze(source(undefined, false)))).toContain("eager");
			for (const body of [
				`${source()}\nexport const escape = packageText;`,
				source().replace("createCardKindNames(packageText)", "other(packageText)"),
				source().replace(
					"createCardKindNames(packageText)",
					"createCardKindNames(packageText, extra)",
				),
				source().replace(
					'return text("a.greet", { name: "x" })',
					'const text = other; return text("a.greet", { name: "x" })',
				),
				`${source()}\nfunction unrelated() { return text("a.greet", { name: "x" }); }`,
			])
				expect(codes(analyze(body)), body).toContain("unrecognised");
			expect(codes(analyze(source(), "packages/internal/src/other.ts"))).toContain("unrecognised");
		});

		it("checks the dashboard hook catalog without allowing other dictionary reads", () => {
			const file = "apps/contract/src/skin-hooks.ts";
			const text = readFileSync(join(REPO_ROOT, file), "utf8");
			const analyze = (body) =>
				analyzeFile(parseSource(file, body), ENDS.packages, loadSentences(ENDS.packages));
			const actual = analyze(text);
			expect(actual.findings).toEqual([]);
			expect(actual.literalCalls).toContain("contract.skin.1");
			expect(
				codes(analyze(text.replace('text("contract.skin.1")', 'text("contract.skin.missing")'))),
			).toContain("unknown-key");
			expect(
				codes(analyze(text.replace('PACKAGE_DICTS["zh-CN"]', 'PACKAGE_DICTS["en"]'))),
			).toContain("unrecognised");
			expect(codes(analyze(`${text}\nexport const raw = PACKAGE_DICTS["zh-CN"].plain;`))).toContain(
				"unrecognised",
			);
		});

		it("audits real catalog keys and permits raw dictionaries only in the fixed-Chinese model bridge", () => {
			const file = "packages/internal/src/card-skin.ts";
			const text = readFileSync(join(REPO_ROOT, file), "utf8");
			const analyze = (body) =>
				analyzeFile(parseSource(file, body), ENDS.packages, loadSentences(ENDS.packages));
			const actual = analyze(text);
			expect(actual.findings).toEqual([]);
			for (const key of ["internal.card-skin.1", "internal.card-skin.95", "internal.card-skin.179"])
				expect(actual.literalCalls).toContain(key);
			expect(text).toContain("return label();");
			expect(codes(analyze(text.replace("return label();", "return other();")))).toContain("eager");
			const bridge = 'translate(PACKAGE_DICTS["zh-CN"].plain, "zh-CN", key, values)';
			expect(text).toContain(bridge);
			for (const invalid of [
				text.replace(bridge, 'translate(PACKAGE_DICTS["en"].plain, "en", key, values)'),
				text.replace("const modelText: PackageTranslator =", "let modelText: PackageTranslator ="),
				`${text}\nexport const raw = PACKAGE_DICTS["zh-CN"].plain;`,
				text.replace(
					'import { translate } from "./i18n";',
					'import { other as translate } from "./i18n";',
				),
			])
				expect(codes(analyze(invalid))).toContain("unrecognised");
		});

		it("package locale reads remain lazy, direct, and unshadowed", () => {
			const imports =
				'import { packageLocale as currentLocale } from "@bilibili-notify/internal/texts";\n';
			expect(
				pkgOf("export function format() { return currentLocale(); }", imports).findings,
			).toEqual([]);
			expect(codes(pkgOf("export const frozen = currentLocale();", imports))).toContain(
				"top-level",
			);
			expect(
				codes(pkgOf("export class Formatter { locale = currentLocale(); }", imports)),
			).toContain("eager");
			for (const invalid of [
				'export function format() { return currentLocale("en"); }',
				"export function format() { return pass(currentLocale); }",
				"export function format(currentLocale) { return currentLocale(); }",
			])
				expect(codes(pkgOf(invalid, imports)), invalid).toContain("unrecognised");
		});

		it("经包名引入、经相对路径引入都追得到;函数里的调用干净,zod 报错包成函数也干净", () => {
			const viaName = pkgOf('export const f = () => packageText("a.greet", { name: "x" });');
			expect(viaName.findings).toEqual([]);
			expect(viaName.calls).toBe(1);
			const viaPath = pkgOf(
				'export const Rule = z.string().refine(ok, { error: () => packageText("a.plain") });',
				'import { packageText } from "../texts";\n',
				"packages/internal/src/schema/sample.ts",
			);
			expect(viaPath.findings).toEqual([]);
			expect(viaPath.calls).toBe(1);
		});

		it("顶层取字(zod 报错没包成函数)、键不在包字典里、参数对不上,照报", () => {
			expect(
				codes(pkgOf('export const Rule = z.string().min(1, packageText("a.plain"));')),
			).toEqual(["top-level"]);
			expect(codes(pkgOf('export const f = () => packageText("a.nope");'))).toEqual([
				"unknown-key",
			]);
			expect(codes(pkgOf('export const f = () => packageText("a.greet");'))).toEqual(["values"]);
		});

		it("包里引入交取字口的那几样是认不出的写法:取字口只由两端交", () => {
			expect(
				codes(
					pkgOf(
						"export {};",
						'import { bindPackageText } from "@bilibili-notify/internal/texts";\n',
					),
				),
			).toEqual(["unrecognised"]);
		});
	});

	it("packageBindingsOf: requires a live locale reader next to the translator at module scope", () => {
		const count = (text) => packageBindingsOf(parseSource("apps/server/src/i18n/index.ts", text));
		const binding = "bindPackageText(i18n.t, () => i18n.state().locale);";
		expect(count(binding)).toBe(1);
		expect(count(`${binding} ${binding}`)).toBe(2);
		for (const invalid of [
			"bindPackageText(i18n.t);",
			`export function f() { ${binding} }`,
			"bindPackageText(t, () => i18n.state().locale);",
			'bindPackageText(i18n.t, () => "en");',
			"bindPackageText(i18n.t, () => other.state().locale);",
			"bindPackageText(i18n.t, () => i18n.state().voice);",
			"bindPackageText(i18n.t, i18n.state().locale);",
			"bindPackageText(i18n.t, (value) => i18n.state().locale);",
			"bindPackageText(i18n.t, async () => i18n.state().locale);",
			"bindPackageText(i18n.t, () => i18n.state().locale, extra);",
		])
			expect(count(invalid), invalid).toBe(0);
	});

	describe("放行名单:按文件的数目,正好相等", () => {
		const finding = (code) => ({ code, line: 1, detail: "d" });
		const unrecognised = Array.from({ length: 2 }, () => finding("unrecognised"));

		it("数目相等才放行;不在名单里的文件照报", () => {
			expect(
				applyAllowlist({ "a.ts": unrecognised }, { "a.ts": { count: 2, reason: "按码取字" } }),
			).toEqual([]);
			expect(applyAllowlist({ "a.ts": unrecognised }, {})).toHaveLength(2);
		});

		it("多了算新漏,少了算名单过期,文件没了或没有认不出的写法也算过期", () => {
			const entry = (count) => ({ "a.ts": { count, reason: "按码取字" } });
			expect(applyAllowlist({ "a.ts": unrecognised }, entry(1)).join()).toContain("多");
			expect(applyAllowlist({ "a.ts": unrecognised }, entry(3)).join()).toContain("过期");
			expect(applyAllowlist({}, entry(1)).join()).toContain("过期");
		});

		it("放行只管认不出的写法,别的问题照报;名单项必须有理由和正整数的数目", () => {
			expect(
				applyAllowlist(
					{ "a.ts": [...unrecognised, finding("values")] },
					{ "a.ts": { count: 2, reason: "按码取字" } },
				),
			).toHaveLength(1);
			expect(
				applyAllowlist({ "a.ts": unrecognised }, { "a.ts": { count: 2, reason: " " } }).join(),
			).toContain("理由");
			expect(
				applyAllowlist({ "a.ts": unrecognised }, { "a.ts": { count: 0, reason: "x" } }).join(),
			).toContain("数目");
		});
	});
});

// ---------------------------------------------------------------------------
// 扫全仓
// ---------------------------------------------------------------------------

/** 各家的译文入口文件本身不扫(里面的 `export const t = i18n.t` 就是定义)。 */
const STORE_FILES = Object.values(ENDS).map((end) => `${end.store}.ts`);

/** 4-26 主人批准的统计叫法例外：文件集合必须恰好一致，不按前缀或函数名放行。 */
export const STAT_READERS = {
	"sourceUi.pages.Stats.Stats.22": ["apps/web/src/pages/Stats.tsx"],
	"sourceUi.pages.Stats.subtitle.38": ["apps/web/src/pages/Stats.tsx"],
	"sourceUi.pages.Stats.plainPosts": [
		"apps/web/src/pages/Stats.tsx",
		"apps/web/src/pages/stats/csv.ts",
	],
};

export function auditStatReaders(sources, sentences) {
	const readers = new Map(Object.keys(STAT_READERS).map((key) => [key, new Set()]));
	for (const source of sources) {
		const analysis = analyzeFile(source, ENDS.web, sentences);
		for (const key of analysis.literalCalls) readers.get(key)?.add(source.path);
	}
	return Object.entries(STAT_READERS).flatMap(([key, expected]) => {
		const actual = [...readers.get(key)].sort();
		return JSON.stringify(actual) === JSON.stringify([...expected].sort())
			? []
			: [`${key}:统计例外读者应为 ${expected.join(",")}，实为 ${actual.join(",")}`];
	});
}

/** 真去扫仓库:端 → { files: 文件 → findings, calls }。 */
export function scanRepo() {
	const result = {};
	for (const [name, end] of Object.entries(ENDS)) {
		const sentences = loadSentences(end);
		const files = {};
		let calls = 0;
		for (const file of listSources(rootsOf(end))) {
			if (STORE_FILES.includes(file)) continue;
			const analysis = analyzeFile(parseSource(file), end, sentences);
			calls += analysis.calls;
			if (analysis.findings.length > 0) files[file] = analysis.findings;
		}
		result[name] = { files, calls };
	}
	return result;
}

/** 放行名单里属于这一端的文件(按路径前缀分端)。 */
const allowlistOf = (name) =>
	Object.fromEntries(
		Object.entries(ALLOWLIST).filter(([file]) =>
			rootsOf(ENDS[name]).some((root) => file.startsWith(`${root}/`)),
		),
	);

describe("服务端、面板与各包的取字调用", () => {
	const scanned = scanRepo();

	it("三个统计例外的真实生产读者没有缺失或跨界复用", () => {
		expect(
			auditStatReaders(
				listSources([ENDS.web.root]).map((file) => parseSource(file)),
				loadSentences(ENDS.web),
			),
		).toEqual([]);
	});

	for (const [name, end] of Object.entries(ENDS)) {
		it(`${name}:译文入口在,并且导出了守卫要认的名字 ${end.valueNames.join(" / ")}`, () => {
			// 入口挪了位置或改了名,所有文件的 import 都对不上,守卫会恒绿
			const entry = `${end.store}.ts`;
			expect(existsSync(join(REPO_ROOT, entry)), `${entry} 不在了`).toBe(true);
			const exported = exportedNames(parseSource(entry));
			for (const valueName of end.valueNames) {
				expect(exported.has(valueName), `${entry} 没有导出 ${valueName}`).toBe(true);
			}
		});

		it(`${name}:没有取字问题(认不出的写法按放行名单的数目对账)`, () => {
			expect(applyAllowlist(scanned[name].files, allowlistOf(name))).toEqual([]);
		});

		if (end.minCalls === 0) {
			it(`${name}:眼下零调用,豁免「至少一处」;一旦开始取字就红,逼着把豁免删掉`, () => {
				expect(scanned[name].calls, `${name} 已经开始取字:把 ENDS.${name}.minCalls 改成 1`).toBe(0);
			});
		} else {
			it(`${name}:至少扫到 ${end.minCalls} 处调用(扫空了比没有还糟)`, () => {
				expect(scanned[name].calls).toBeGreaterThanOrEqual(end.minCalls);
			});
		}
	}

	it("放行名单里的文件都在某一端的范围里(写错路径的名单项不会静默失效)", () => {
		for (const file of Object.keys(ALLOWLIST)) {
			expect(
				Object.values(ENDS).some((end) => rootsOf(end).some((root) => file.startsWith(`${root}/`))),
				`${file} 不在任何一端的范围里`,
			).toBe(true);
		}
	});

	for (const [name, end] of Object.entries(ENDS)) {
		if (!end.layeredOnPackages) continue;
		it(`${name}:建 store 的文件里在模块顶层把取字口交给包,正好一次`, () => {
			// 忘了交,包里的话永远是简体中文,别的全绿
			expect(packageBindingsOf(parseSource(`${end.store}.ts`))).toBe(1);
		});
	}

	it("两端的译文都读得到、服务端的译文不是空的", () => {
		expect(loadSentences(ENDS.server).size).toBeGreaterThan(0);
		expect(() => loadSentences(ENDS.web)).not.toThrow();
	});
});

describe("Q6:精确识别 UI 翻译注入", () => {
	const providerImport = 'import { UiTextProvider as Texts } from "@bilibili-notify/ui";\n';
	const uiSentences = sentencesOf({
		"ui.plain": "普通",
		"ui.greet": "你好 {name}",
		"a.plain": "其他",
	});
	const uiOf = (body, imports = 'import { useUiText as useWords } from "./texts";\n') =>
		analyzeFile(
			parseSource("packages/ui/src/sample.tsx", imports + body),
			ENDS.packages,
			uiSentences,
		);
	const contextImports =
		'import { packageText as fallback } from "@bilibili-notify/internal/texts"; import { createContext as context, useContext as read } from "react";\n';
	const shared = `const Words = context(fallback);
 export function UiTextProvider({ t, children }: any) { return <Words value={t}>{children}</Words>; }
 export function useUiText() { return read(Words); }`;
	const contextOf = (body = shared, imports = contextImports, file = "packages/ui/src/texts.tsx") =>
		analyzeFile(parseSource(file, imports + body), ENDS.packages, uiSentences);
	it("Q6 Provider:真实具名别名导入的 t 注入才放行", () => {
		expect(
			webOf(
				"export function A() {const t = useT(); return <Texts t={t}>child</Texts>;}",
				WEB_IMPORT + providerImport,
			).findings,
		).toEqual([]);
		for (const body of [
			"export function A() {const t = useT(); return <Other t={t}/>;}",
			"export function A() {const t = useT(); return <Texts other={t}/>;}",
			"export function A() {const t = useT(); return consume(t);}",
			"export function A() {const t = useT(); const out=t; return <Texts t={out}/>;}",
			"export function A(Texts:any) {const t = useT(); return <Texts t={t}/>;}",
			"export function A() {const t = useT(); return (t:any)=><Texts t={t}/>;}",
		])
			expect(codes(webOf(body, WEB_IMPORT + providerImport)), body).toContain("unrecognised");
		expect(
			codes(
				webOf(
					"export function A() {const t=useT();return <Texts t={t}/>;}",
					`${WEB_IMPORT}import { UiTextProvider as Texts } from "other";`,
				),
			),
		).toContain("unrecognised");
	});
	it("Q6 context:只接受明确入口内 Provider/hook 共享的真实 React context", () => {
		expect(contextOf().findings).toEqual([]);
		expect(codes(contextOf(shared.replace("const Words", "let Words")))).toContain("unrecognised");
		expect(codes(contextOf(shared.replace("read(Words)", "read(Other)")))).toContain(
			"unrecognised",
		);
		expect(codes(contextOf(`${shared} const Other = context(fallback);`))).toContain(
			"unrecognised",
		);
		expect(
			codes(contextOf(shared, contextImports.replace('from "react"', 'from "other"'))),
		).toContain("unrecognised");
		expect(codes(contextOf(`${shared} function f(context:any) {return context;}`))).toContain(
			"unrecognised",
		);
		expect(codes(contextOf(`${shared} function f(Words:any) {return Words;}`))).toContain(
			"unrecognised",
		);
		expect(codes(contextOf(shared, contextImports, "packages/ui/src/other.tsx"))).toContain(
			"unrecognised",
		);
		expect(
			codes(contextOf(shared.replace("context(fallback)", 'context(fallback("ui.plain"))'))),
		).toContain("top-level");
		expect(codes(contextOf(`${shared} const text=fallback("ui.plain");`))).toContain("top-level");
	});
	it("Q6 hook:真实入口别名跟踪 ui 键、参数和时机", () => {
		const fine = uiOf(
			'export function A() {const say=useWords();return say("ui.greet",{name:"x"});}',
		);
		expect(fine.findings).toEqual([]);
		expect(fine.calls).toBe(1);
		expect(
			codes(uiOf('export function A(){const say=useWords();return say("ui.nope");}')),
		).toContain("unknown-key");
		expect(
			codes(uiOf('export function A(){const say=useWords();return say("a.plain");}')),
		).toContain("unknown-key");
		expect(
			codes(uiOf('export function A(){const say=useWords();return say("ui.greet",{wrong:1});}')),
		).toContain("values");
		expect(codes(uiOf('const say=useWords();const text=say("ui.plain");'))).toContain("top-level");
		expect(
			codes(uiOf('export function A(useWords:any){const say=useWords();return say("ui.plain");}')),
		).toContain("unrecognised");
		expect(
			codes(uiOf('export function A(){const say=useWords();return (say:any)=>say("ui.plain");}')),
		).toContain("unrecognised");
		expect(
			uiOf(
				'export function A(){const say=useWords();return say("ui.nope");}',
				'import { useUiText as useWords } from "./unrelated";',
			).calls,
		).toBe(0);
	});
});
