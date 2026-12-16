// 测试 runtime 全部从 `vite-plus/test` import(vite-plus 0.2.x 把 vitest API 正式
// re-export),configDefaults 也走 vite-plus,故本仓测试代码对 vitest 零直接 import,
// package.json 也不声明 vitest —— vite-plus 精确锁定并自带一份;root 再声明一个不同
// 版本只会装出第二份(见 pnpm-workspace.yaml 的 lockstep 注释)。
// 历史:hoisted 布局年代顶层 vite 槽被 koishi 控制台的 vite 5 占着,root 直接声明 vitest
// 是让 pnpm 给它嵌套一份 vite 6 的锚点。koishi 与 hoisted 都已不在,锚点随之撤掉。
import { configDefaults, defineConfig } from "vite-plus";
import { ignored } from "./scripts/check-paths.mjs";
import { PackageTestSequencer } from "./scripts/package-test-sequencer.mjs";
import { redirectTestTmpDir } from "./scripts/test-tmpdir.mjs";

// 跑测试时把这次运行的临时目录指到专属目录(跑完整个删、被打断的下次清),见 scripts/test-tmpdir.mjs。
// 格式化和 lint 也读取本配置，只有 Vitest 需要切换临时目录。
if (process.env.VITEST) redirectTestTmpDir();

const uiFiles = ["apps/web/**", "apps/desktop/src/**", "packages/ui/**"];

export default defineConfig({
	fmt: {
		useTabs: true,
		tabWidth: 2,
		printWidth: 100,
		sortPackageJson: false,
		sortImports: {
			newlinesBetween: false,
			sortSideEffects: false,
			groups: ["builtin", "external", "internal", ["parent", "sibling", "index"], "unknown"],
		},
		// 沿用代码、JSON 和 CSS 的检查范围，避免改写说明文档、工作流和锁文件。
		ignorePatterns: [
			...ignored,
			"**/*.md",
			"**/*.mdx",
			"**/*.yml",
			"**/*.yaml",
			"**/*.html",
			"**/*.toml",
			"**/*.xml",
			"**/*.svg",
		],
	},
	lint: {
		ignorePatterns: ignored,
		plugins: ["typescript", "unicorn", "oxc", "react", "jsx-a11y"],
		categories: { correctness: "error" },
		rules: {
			"no-unused-vars": [
				"error",
				{
					argsIgnorePattern: "^_",
					varsIgnorePattern: "^_",
					caughtErrorsIgnorePattern: "^_",
					ignoreRestSiblings: true,
				},
			],
			"no-duplicate-imports": ["error", { allowSeparateTypeImports: true }],
			"no-template-curly-in-string": "error",
			"no-irregular-whitespace": ["error", { skipComments: true }],
			"no-fallthrough": "error",
			"no-case-declarations": "error",
			"no-prototype-builtins": "error",
			eqeqeq: ["error", "always", { null: "ignore" }],
			"typescript/no-explicit-any": "warn",
			"typescript/no-non-null-assertion": "warn",
			// 展开迭代器可用于隔离遍历和后续修改，不能统一改成直接迭代。
			"unicorn/no-useless-spread": "off",
			"unicorn/no-useless-fallback-in-spread": "off",
			// 用长度参数分配定长缓冲区和测试样本。
			"unicorn/no-new-array": "off",
		},
		overrides: [
			{
				// Hono JSX 在服务端只输出静态 HTML，没有 React 的列表重排。
				files: ["packages/image/**"],
				rules: { "react/jsx-key": "off" },
			},
			{
				files: uiFiles,
				rules: {
					"react/rules-of-hooks": "error",
					"react/exhaustive-deps": "error",
					"react/no-danger": "error",
					"jsx-a11y/no-autofocus": ["error", { ignoreNonDOM: true }],
					"react/no-array-index-key": "warn",
					// 本仓没有启用 React Compiler。保留 Hooks、JSX 和无障碍检查。
					"react/immutability": "off",
					"react/refs": "off",
					"react/set-state-in-effect": "off",
					"react/preserve-manual-memoization": "off",
					"react/purity": "off",
					// 自绘下拉框、浮层和 SVG 图标需要 role，不能直接换成原生标签。
					"jsx-a11y/prefer-tag-over-role": "off",
				},
			},
		],
	},
	test: {
		// worktree 放在 .claude/worktrees 内,会被 vp 的文件系统测试发现扫到(包含其它
		// 分支的整个包副本),从仓库根跑 `vp test` 会把那些副本也跑一遍。在 vitest 默认
		// 排除基础上追加 .claude,只跑当前分支自己的测试。.bn-design 是 gitignore 掉的本地设计
		// 原型,里面的测试依赖没装、CI 里也不存在,同样排除。
		exclude: [
			...configDefaults.exclude,
			"**/.claude/**",
			".bn-design/**",
			// 本地（含发版门禁）不启动浏览器。GitHub Actions 仍在装有 Chrome 时跑真机用例。
			...(process.env.GITHUB_ACTIONS === "true" ? [] : ["**/*.browser.test.*"]),
		],
		// 测试拦外网:连非本机地址直接报错,见 scripts/network-guard.mjs。
		setupFiles: ["./scripts/vitest-setup.mjs"],
		sequence: { sequencer: PackageTestSequencer },
	},
});
