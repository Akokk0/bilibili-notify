import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 前端自身版本,注入概览页展示。release workflow 可用 env 覆盖源码占位版本。
const webPkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
	version: string;
};
const webVersion = process.env.BN_APP_VERSION || webPkg.version;

// 测试走 vitest 默认 node 环境 + 默认 include — 4 个 channel hook 的事件分发已拆
// 成纯 handler 函数,不渲染 React,无需 jsdom。
// 这里的 `vite` 经 pnpm-workspace.yaml 的作用域 override 解析到 Vite+ core;
// scripts/__tests__/vite-alias.test.mjs 钉住「每个前端的 vite 都是同一份 core」那条不变量。
// (hoisted 年代这里的 plugins 必须 `as PluginOption[]`:同一份 core 在磁盘上有多份
// 副本,TS 把它们当成两个身份而撑爆递归上限。isolated 布局下只有一份,断言撤了。)
export default defineConfig({
	// __WEB_VERSION__ 编译期替换为字面量;声明见 src/vite-env.d.ts。
	define: {
		__WEB_VERSION__: JSON.stringify(webVersion),
		"import.meta.env.BN_DEVELOPMENT_RUNTIME": JSON.stringify(
			process.env.BN_RUNTIME_PROFILE === "dev",
		),
	},
	plugins: [react(), tailwind()],
	build: {
		outDir: process.env.BN_RUNTIME_PROFILE === "dev" ? "dist-dev" : "dist",
		rolldownOptions: {
			output: {
				codeSplitting: {
					groups: [
						{
							// 同语言、同语气的面板和共享词典一起缓存。平实和女仆文案分包，切换仍同步。
							debugName: "locale-dictionaries",
							tags: ["$initial"],
							name(id) {
								const dictionary = /\/locales\/([^/.]+(?:\.maid)?)\.json$/.exec(id)?.[1];
								return dictionary ? `locale-${dictionary}` : null;
							},
						},
						// 仅归并首屏静态依赖，后续路由及其专用依赖仍由动态 import 加载。
						{ name: "vendor", test: /\/node_modules\//, tags: ["$initial"] },
						{ name: "dashboard", tags: ["$initial"] },
					],
				},
			},
		},
	},
	// dev:apps 不预构建核心包；面板直接消费工作区源码，避免旧 lib 缺导出导致白屏。
	// 子路径先匹配，保留 texts/builtin 等目录入口的正常解析。
	resolve: {
		alias: [
			{
				find: /^@bilibili-notify\/internal\/(.+)$/,
				replacement: `${fileURLToPath(new URL("../../packages/internal/src/", import.meta.url))}$1`,
			},
			{
				find: /^@bilibili-notify\/internal$/,
				replacement: fileURLToPath(
					new URL("../../packages/internal/src/index.ts", import.meta.url),
				),
			},
			{
				find: /^@bilibili-notify\/contract$/,
				replacement: fileURLToPath(new URL("../contract/src/index.ts", import.meta.url)),
			},
		],
	},
	server: {
		port: 5173,
		proxy: {
			"/api": {
				target: "http://127.0.0.1:8787",
				// http-proxy's default on ECONNREFUSED is 500 + plain-text "Internal
				// Server Error" — indistinguishable from a real server bug. Shape
				// it into 503 + JSON so the dashboard can render "backend down"
				// instead of "something exploded".
				configure(proxy) {
					proxy.on("error", (err, _req, res) => {
						if ("writeHead" in res && !res.headersSent) {
							res.writeHead(503, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									error: "backend_unreachable",
									message: `apps/server (127.0.0.1:8787) 未启动: ${err.message}`,
								}),
							);
						}
					});
				},
			},
			"/ws": { target: "ws://127.0.0.1:8787", ws: true },
			// 🔴 拓展的挂载点。**开发时不转它,面板印的那条地址就是假的** —— 拓展页把桥的接入
			// 地址算成 `ws://<当前页面 host>/ext/<id>`(生产同源,算得对),主人照抄下来会打到
			// Vite 自己身上,只得到一句「WebSocket was closed before the connection was
			// established」。`ws: true` 一条同时管那条长连接与取图口那些普通 HTTP。
			// 🔴 写成正则、带上斜杠:裸的 `"/ext"` 是前缀匹配,会把 SPA 自己的 `/extensions` 页也
			// 转给 server —— 停在拓展页时一次整页重载就是一句 `{"error":"not_found"}`。
			"^/ext/": { target: "http://127.0.0.1:8787", ws: true },
		},
	},
});
