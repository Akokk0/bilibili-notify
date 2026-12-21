/**
 * `/api/cards/skins` 的 wire 测试(ADR-0014 决策 2 / 5 / 17)。
 *
 * 这一层自己要钉住的只有四件(验 / 洗 / 落盘归 store 与 package,那边各有自己的测试):
 *
 * ① **`:id` 进不了磁盘路径**:每条带 `:id` 的路先过 `CardSkinIdSchema`,大小写 / 点 / 斜杠
 *    一律 400 —— dashboard 皮肤那次审计(2026-08-19)`DELETE /%2e%2e%2f…` 删掉过整个目录。
 * ② **内置那份改不了删不了**(决策 5),而且报的是 `conflict`(409)不是 `not_found`:它明明列得出来。
 * ③ **还有人在用就不许删**(`conflict`,并在 `message` 里说清是谁)。删掉正在用的那套,出图会静默
 *    回落默认皮肤,主人看到的只是「皮肤突然没了」。
 *
 * 失败只有一种形状(ADR-0026):`{ code, message, issues? }`。一句话的原因只有 `message`;一串装包门
 * 意见 `message` 一句概括、逐条进 `issues`。码由店里的 `CardSkinPackageError` 自带,路由不嗅文案。
 * ④ **启用指针写的是配置**,不是店里的某个文件 —— `PUT /active` 落到 `patchGlobals`。
 *
 * 全程在 `mkdtemp` 的临时目录里跑,一个字节都不碰真实 dataDir。
 */

/* oxlint-disable typescript/no-explicit-any -- 断言 JSON 响应体,不为测试再造一遍 wire 类型 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CardSkinFallback } from "@bilibili-notify/contract";
import {
	DEFAULT_CARD_SKIN,
	DEFAULT_CARD_SKIN_ID,
	type MembershipTier,
} from "@bilibili-notify/internal";
import { strToU8, unzipSync, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CARD_SKIN_MANIFEST_FILE } from "../../card-skins/package.js";
import { CardSkinStore } from "../../card-skins/store.js";
import type { ConfigStore } from "../../config/store.js";
import { i18n } from "../../i18n/index.js";
import { createCardsSkinsRoute } from "../cards-skins.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function manifest(extra?: Record<string, unknown>): Record<string, unknown> {
	return {
		schemaVersion: 2,
		dataVersion: 2,
		name: "测试卡片皮肤",
		cards: {
			live: {
				width: 600,
				blocks: [
					{ id: "cover", kind: "builtin", builtin: "cover", grid: { row: 1, column: 1, span: 12 } },
				],
			},
		},
		...extra,
	};
}

function pack(
	m: Record<string, unknown> = manifest(),
	assets: Record<string, Uint8Array> = {},
): Uint8Array {
	return zipSync({ [CARD_SKIN_MANIFEST_FILE]: strToU8(JSON.stringify(m)), ...assets });
}

/** 夹具的简写:B 站订阅写 uid,拓展来源的订阅写外部 id;喂给路由前都换成订阅的 `identity`。 */
type SubStub = { cardSkin?: string } & (
	| { uid: string }
	| { kind: "extension"; externalId: string }
);

let dir: string;
let store: CardSkinStore;
let app: ReturnType<typeof createCardsSkinsRoute>;
let patchGlobals: ReturnType<typeof vi.fn>;
/** 面板上「全局在用哪套」的活值 —— patchGlobals 写它,GET / 读它。 */
let active: string;
/** 各套皮肤拧过的旋钮,按皮肤 id 分层(globals.defaults.cardSkinKnobs 的活值)。 */
let knobs: Record<string, Record<string, unknown>>;
let subs: SubStub[];
let groupSkin: string | undefined;
/** 出图回落的账本(真实的那一份由 index.ts 建,这里直接摆一份现成的)。 */
let fallbacks: CardSkinFallback[];
/** 会员卡示例用的那一档(真实的由会员档位读口给,这里直接摆一档)。 */
let sampleTier: MembershipTier | undefined;

function mount(): void {
	patchGlobals = vi.fn(async (patch: any) => {
		if (patch.defaults.cardSkin !== undefined) active = patch.defaults.cardSkin;
		for (const [id, ov] of Object.entries(patch.defaults.cardSkinKnobs ?? {})) {
			knobs[id] = ov as Record<string, unknown>;
		}
	});
	const config = {
		getGlobals: () => ({ defaults: { cardSkin: active, cardSkinKnobs: knobs } }),
		getSubscriptionGroups: () =>
			groupSkin ? [{ name: "楚河", overrides: { cardSkin: groupSkin } }] : [],
		getSubscriptions: () =>
			subs.map((s) => ({
				identity:
					"uid" in s
						? { sourceKey: "bilibili", externalId: s.uid }
						: { sourceKey: "douyin", externalId: s.externalId },
				overrides: s.cardSkin === undefined ? {} : { cardSkin: s.cardSkin },
			})),
		patchGlobals,
	} as unknown as ConfigStore;
	app = createCardsSkinsRoute({
		store,
		config,
		fallbacks: () => fallbacks,
		clearFallbacks: () => {
			fallbacks = [];
		},
		membershipTier: () => sampleTier,
	});
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "bn-card-skin-route-"));
	store = new CardSkinStore({ dir });
	active = DEFAULT_CARD_SKIN_ID;
	knobs = {};
	subs = [];
	groupSkin = undefined;
	fallbacks = [];
	sampleTier = {
		key: "probe",
		name: "探针甲档",
		rank: 1,
		color: "#123456",
		announcement: "{tier}",
	};
	mount();
});

afterEach(async () => {
	i18n.set({ locale: "zh-CN", voice: "maid" });
	await rm(dir, { recursive: true, force: true });
});

/** 装一套皮肤进去,回它的 id(走的就是路由自己那条路)。 */
async function install(
	m: Record<string, unknown> = manifest(),
	assets?: Record<string, Uint8Array>,
) {
	const form = new FormData();
	form.append("file", new File([pack(m, assets ?? {})], "skin.zip", { type: "application/zip" }));
	const res = await app.request("/", { method: "POST", body: form });
	expect(res.status).toBe(201);
	return ((await res.json()) as any).id as string;
}

it.each([
	[
		"en",
		{
			file: "Missing skin package file (multipart field: file).",
			id: "Skin IDs may contain only lowercase letters, digits and hyphens.",
			missing: "Card skin not found.",
			builtin:
				"The built-in default skin cannot be deleted. Use Duplicate first if you want to modify it.",
			active: "id must be a skin ID.",
			used: "This skin is still in use (Global default, Original author overrides it). Select another skin before deleting this one.",
		},
	],
	[
		"ja",
		{
			file: "スキンパッケージのファイルがありません（multipartのfileフィールド）。",
			id: "スキンIDには小文字の英字、数字、ハイフンのみ使用できます。",
			missing: "カードスキンが見つかりません。",
			builtin: "内蔵の既定スキンは削除できません。変更する場合は、先に「複製」を使用してください。",
			active: "idにはスキンIDを指定してください。",
			used: "このスキンは使用中です（全体の既定値、Original authorが個別に指定）。別のスキンに変更してから削除してください。",
		},
	],
	[
		"zh-TW",
		{
			file: "缺少卡片外觀套件檔案（multipart 欄位 file）。",
			id: "卡片外觀 ID 只能包含小寫英文字母、數字及連字號。",
			missing: "找不到卡片外觀。",
			builtin: "無法刪除內建預設外觀；若要修改，請先使用「複製一份」。",
			active: "id 必須是卡片外觀 ID。",
			used: "這套卡片外觀仍在使用中（全域預設值、Original author 個別指定），請先換用其他外觀再刪除。",
		},
	],
] as const)("%s:导入与删除保护提示本地化,引用人和原皮肤不变", async (locale, text) => {
	i18n.set({ locale, voice: "plain" });
	const id = await install(manifest({ name: "Original skin 原文" }));
	active = id;
	subs = [{ uid: "Original author", cardSkin: id }];
	const original = structuredClone(store.get(id));
	for (const [request, status, code, message] of [
		[
			() => app.request("/import-preview", { method: "POST", body: new FormData() }),
			400,
			"invalid",
			text.file,
		],
		[() => app.request("/Bad.Id"), 400, "invalid", text.id],
		[() => app.request("/missing"), 404, "not_found", text.missing],
		[
			() => app.request(`/${DEFAULT_CARD_SKIN_ID}`, { method: "DELETE" }),
			409,
			"conflict",
			text.builtin,
		],
		[
			() =>
				app.request("/active", {
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ id: null }),
				}),
			400,
			"invalid",
			text.active,
		],
		[() => app.request(`/${id}`, { method: "DELETE" }), 409, "conflict", text.used],
	] as const) {
		const response = await request();
		expect(response.status).toBe(status);
		expect(await response.json()).toEqual({ code, message });
	}
	expect(store.get(id)).toEqual(original);
	expect(store.has(DEFAULT_CARD_SKIN_ID)).toBe(true);
	expect(active).toBe(id);
	expect(patchGlobals).not.toHaveBeenCalled();
});

describe("GET / —— 皮肤库列表", () => {
	it("内置元信息四语现取，自制与已复制的清单保持原文", async () => {
		i18n.set({ locale: "zh-CN", voice: "plain" });
		const id = await install(
			manifest({
				name: "Original skin 原文",
				description: "Original description {name}",
				knobs: [
					{
						key: "glass-blur",
						label: "Original knob 原文",
						type: "number",
						default: 10,
						min: 0,
						max: 40,
					},
				],
			}),
		);
		const original = await (await app.request(`/${id}`)).json();
		const duplicate = await app.request(`/${DEFAULT_CARD_SKIN_ID}/duplicate`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "Original copy 原文" }),
		});
		expect(duplicate.status).toBe(201);
		const copyId = ((await duplicate.json()) as any).id;
		const copied = await (await app.request(`/${copyId}`)).json();
		for (const [locale, name, labels] of [
			[
				"zh-CN",
				"默认",
				["背景渐变起色", "背景渐变止色", "玻璃白纱", "玻璃模糊", "字体", "卡片背景图"],
			],
			[
				"en",
				"Default",
				[
					"Gradient start color",
					"Gradient end color",
					"Glass white overlay",
					"Glass blur",
					"Font",
					"Card background image",
				],
			],
			[
				"ja",
				"標準",
				[
					"背景グラデーションの開始色",
					"背景グラデーションの終了色",
					"ガラスの白いオーバーレイ",
					"ガラスのぼかし",
					"フォント",
					"カードの背景画像",
				],
			],
			[
				"zh-TW",
				"預設",
				["背景漸層起始色", "背景漸層結束色", "玻璃白色遮罩", "玻璃模糊", "字型", "卡片背景圖片"],
			],
		] as const) {
			i18n.set({ locale, voice: "plain" });
			const listed = (await (await app.request("/")).json()) as any;
			const builtin = listed.skins.find((skin: any) => skin.builtin);
			expect(builtin.name).toBe(name);
			expect(builtin.knobs.map((knob: any) => knob.label)).toEqual(labels);
			const read = (await (await app.request(`/${DEFAULT_CARD_SKIN_ID}`)).json()) as any;
			expect(read.manifest.name).toBe(name);
			expect(read.manifest.knobs.map((knob: any) => knob.label)).toEqual(labels);
			expect(listed.skins.find((skin: any) => skin.id === id)).toMatchObject({
				name: "Original skin 原文",
				description: "Original description {name}",
				knobs: [{ key: "glass-blur", label: "Original knob 原文" }],
			});
			expect(await (await app.request(`/${id}`)).json()).toEqual(original);
			expect(await (await app.request(`/${copyId}`)).json()).toEqual(copied);
		}
		expect(patchGlobals).not.toHaveBeenCalled();
	});

	it("ZIP 预览不写入，使用与安装相同的检查，同名安装仍保留原件", async () => {
		const form = () => {
			const data = new FormData();
			data.set("file", new File([pack(manifest(), {})], "skin.zip", { type: "application/zip" }));
			return data;
		};
		const before = store.list().length;
		const response = await app.request("/import-preview", { method: "POST", body: form() });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			ok: true,
			name: manifest().name,
			conflict: false,
		});
		expect(store.list()).toHaveLength(before);
		await install();
		expect(
			await (await app.request("/import-preview", { method: "POST", body: form() })).json(),
		).toMatchObject({ conflict: true });
		await install();
		expect(store.list()).toHaveLength(before + 2);
		expect(active).toBe(DEFAULT_CARD_SKIN_ID);
		for (const path of ["/import-preview", "/"]) {
			const data = new FormData();
			data.set("file", new File([pack({ ...manifest(), schemaVersion: 99 }, {})], "broken.zip"));
			expect((await app.request(path, { method: "POST", body: data })).status).toBe(400);
		}
		expect(store.list()).toHaveLength(before + 2);
	});
	it("内置那份在首位且标着 builtin;active 跟着配置走", async () => {
		const id = await install();
		active = id;
		const body = (await (await app.request("/")).json()) as any;
		expect(body.skins[0]).toMatchObject({ id: DEFAULT_CARD_SKIN_ID, builtin: true, name: "默认" });
		expect(body.skins.map((s: any) => s.id)).toContain(id);
		expect(body.skins.find((s: any) => s.id === id).builtin).toBe(false);
		expect(body.active).toBe(id);
	});

	// ADR-0014 决策 19:出图回落必须**可见**。仓里没有现成的面板告警通道,所以它随皮肤库
	// 列表一起下发 —— 掉了这一口,用户换的皮肤没生效而面板上一个字都不说。
	it("出图回落过的记录跟着列表一起下发", async () => {
		expect(((await (await app.request("/")).json()) as any).fallbacks).toEqual([]);

		fallbacks = [
			{ skinId: "k1abc-deadbeef", kind: "live", reason: "渲染失败(boom)", at: 1700, count: 3 },
		];
		// 验红:把路由里那句 `fallbacks: deps.fallbacks?.() ?? []` 删掉,这条红。
		expect(((await (await app.request("/")).json()) as any).fallbacks).toEqual(fallbacks);
	});
});

describe("GET /:id —— 清单", () => {
	it("内置那份拿得到,资产清单是空的", async () => {
		const res = await app.request(`/${DEFAULT_CARD_SKIN_ID}`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as any;
		expect(body.manifest.name).toBe("默认");
		expect(body.assets).toEqual([]);
	});

	it("没这套 → not_found(404);id 形状不对 → invalid(400)(两种失败分得开)", async () => {
		const missing = await app.request("/nope-1234");
		expect(missing.status).toBe(404);
		expect(await missing.json()).toEqual({ code: "not_found", message: "卡片皮肤不存在" });
		// 大写字母不在 `CardSkinIdSchema` 的字符集里 —— 门口这一道拦下,不到 store。
		const badId = await app.request("/NOPE");
		expect(badId.status).toBe(400);
		expect(((await badId.json()) as any).code).toBe("invalid");
	});
});

describe("POST / —— 装包", () => {
	it("装得进去,回 id 与 warnings", async () => {
		const form = new FormData();
		form.append("file", new File([pack()], "skin.zip", { type: "application/zip" }));
		const res = await app.request("/", { method: "POST", body: form });
		expect(res.status).toBe(201);
		const body = (await res.json()) as any;
		expect(typeof body.id).toBe("string");
		expect(body.warnings).toEqual([]);
		expect(store.get(body.id)?.name).toBe("测试卡片皮肤");
	});

	it("形状不对的包 → invalid(400),message 概括、逐条原因进 issues", async () => {
		const form = new FormData();
		form.append(
			"file",
			new File([pack({ schemaVersion: 2 })], "skin.zip", { type: "application/zip" }),
		);
		const res = await app.request("/", { method: "POST", body: form });
		expect(res.status).toBe(400);
		const body = (await res.json()) as any;
		expect(body.code).toBe("invalid");
		expect(body.message).toContain("这个皮肤包没通过检查");
		expect(body.issues.length).toBeGreaterThan(1);
		expect(body.issues.every((i: any) => typeof i.message === "string")).toBe(true);
		// 旧壳(`ok` / `errors`)不再有。
		expect(body).not.toHaveProperty("ok");
		expect(body).not.toHaveProperty("errors");
	});

	// ㉔e:格式版本 1 的包(0.x 与 1.0 开发期做的)每扇门同一句话 —— 装包 / 编辑器保存(实时预览在下面预览那一组)。
	// 验红:把 `parseCardSkin` 开头按版本分流的那一步去掉,三条都改报 zod 的一串逐格原因,这条红。
	it("格式版本 1 的老包:装包、保存都只回「旧版本」那一句,什么都没落盘", async () => {
		const oldPack = manifest({ schemaVersion: 1, dataVersion: 1 });
		const form = new FormData();
		form.append("file", new File([pack(oldPack)], "skin.zip", { type: "application/zip" }));
		const installed = await app.request("/", { method: "POST", body: form });
		expect(installed.status).toBe(400);
		expect(((await installed.json()) as any).message).toContain(
			"这是旧版本的卡片皮肤，1.0 起卡片皮肤的格式变了，需要重新制作。",
		);

		const id = await install();
		const saved = await app.request(`/${id}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(oldPack),
		});
		expect(saved.status).toBe(400);
		expect(((await saved.json()) as any).message).toContain(
			"这是旧版本的卡片皮肤，1.0 起卡片皮肤的格式变了，需要重新制作。",
		);
		expect(store.list().map((s) => s.id)).toEqual([DEFAULT_CARD_SKIN_ID, id]);
	});

	it("不是 zip 的字节 → invalid(400),原因只有一句就只在 message 里", async () => {
		const form = new FormData();
		form.append("file", new File([strToU8("这不是 zip")], "skin.zip"));
		const res = await app.request("/", { method: "POST", body: form });
		expect(res.status).toBe(400);
		const body = (await res.json()) as any;
		expect(body.code).toBe("invalid");
		expect(body.message.length).toBeGreaterThan(0);
		expect(body).not.toHaveProperty("issues");
	});

	it("没带文件 → invalid(400)", async () => {
		const res = await app.request("/", { method: "POST", body: new FormData() });
		expect(res.status).toBe(400);
		expect(((await res.json()) as any).code).toBe("invalid");
	});
});

describe("POST /:id/duplicate —— 复制一份", () => {
	it("复制内置那份就是「要改先复制」的入口,名字可以自己起", async () => {
		const res = await app.request(`/${DEFAULT_CARD_SKIN_ID}/duplicate`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "我的皮肤" }),
		});
		expect(res.status).toBe(201);
		const { id } = (await res.json()) as any;
		expect(id).not.toBe(DEFAULT_CARD_SKIN_ID);
		expect(store.get(id)?.name).toBe("我的皮肤");
	});

	it("没这套 → 404", async () => {
		const res = await app.request("/nope-1234/duplicate", { method: "POST" });
		expect(res.status).toBe(404);
	});

	/**
	 * 2026-09-14 主人拍板:复制**连我拧好的设置一起**带走。旋钮覆盖按皮肤 id 存,副本是
	 * 新 id —— 不抄一份的话「复制一份再改」会先把人拧好的配色清零,等于让他重拧一遍。
	 */
	it("原皮肤拧过的旋钮跟着复制走,原来那套一个键都不动", async () => {
		knobs[DEFAULT_CARD_SKIN_ID] = { "gradient-start": "#ff0000" };
		const res = await app.request(`/${DEFAULT_CARD_SKIN_ID}/duplicate`, { method: "POST" });
		const { id } = (await res.json()) as any;

		expect(knobs[id]).toEqual({ "gradient-start": "#ff0000" });
		expect(knobs[DEFAULT_CARD_SKIN_ID]).toEqual({ "gradient-start": "#ff0000" });
		// 抄的是一份拷贝,不是同一个对象 —— 否则往后拧副本会连着改原皮肤。
		expect(knobs[id]).not.toBe(knobs[DEFAULT_CARD_SKIN_ID]);
	});

	it("原皮肤没拧过 → 不白写一层空覆盖", async () => {
		const res = await app.request(`/${DEFAULT_CARD_SKIN_ID}/duplicate`, { method: "POST" });
		const { id } = (await res.json()) as any;

		expect(knobs[id]).toBeUndefined();
		expect(patchGlobals).not.toHaveBeenCalled();
	});
});

/**
 * 编辑器的实时预览(ADR-0014 决策 22)。钉四条,各对应一个静默失败:
 *
 * ① **回的是 HTML 不是图** —— 走截图就等于没装 Chrome 编不了皮肤,而决策 22 的全部意义
 *    就在这儿;② **草稿过的是与保存同一道装包门** —— 两边各走各的,作者会看着一个能用的
 *    预览、存出一套被清洗器削过的皮肤;③ **装包拒了要把原因列出来**,不是回一张空白卡;
 *    ④ **回报真正用了哪个场景** —— 请求里那个名字可能是旧的,面板得知道自己落在了哪儿。
 */
describe("POST /:id/preview —— 编辑器的实时预览", () => {
	const draft = () => structuredClone(DEFAULT_CARD_SKIN) as Record<string, unknown>;

	async function preview(body: unknown, id = DEFAULT_CARD_SKIN_ID) {
		const res = await app.request(`/${id}/preview`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		return { res, json: (await res.json()) as any };
	}

	it.each([
		["live", "streaming", "点歌清单", "大家的来信"],
		["post", "pics", "沿海的最后一班车", "站台的灯"],
	] as const)(
		"长文示例沿用 %s 的场景和媒体，不影响标准预览",
		async (kind, scene, heading, detail) => {
			const args = { kind, scene, manifest: draft() };
			const long = await preview({ ...args, sample: "long" });
			expect(long.res.status).toBe(200);
			expect(long.json.scene).toBe(scene);
			expect(long.json.html).toContain(heading);
			expect(long.json.html).toContain(detail);
			expect(long.json.html).toContain(kind === "live" ? 'bn-hook="cover"' : 'bn-hook="photo"');
			const normal = await preview(args);
			expect(normal.json.html).not.toContain(detail);
		},
	);

	it("写了出血:回的宽度是**整张图**的宽,不是卡宽", async () => {
		// 面板拿这个数去定 iframe 的宽。回卡宽的话,出血那一圈会在编辑器里被切掉 ——
		// 而出血存在的全部意义就是让辉光在成品里看得见,预览再切一次等于原地复发。
		const d = draft();
		const cards = d.cards as Record<string, Record<string, unknown>>;
		cards.live = { ...cards.live, bleed: { size: 24, color: "#07091a" } };
		const { res, json } = await preview({ kind: "live", manifest: d });
		expect(res.status).toBe(200);
		expect(json.width).toBe((DEFAULT_CARD_SKIN.cards.live?.width ?? 0) + 48);
		expect(json.html).toContain('data-bn="bleed"');
	});

	it("回一整份 HTML,带卡宽与真正用上的场景", async () => {
		const { res, json } = await preview({ kind: "live", manifest: draft() });
		expect(res.status).toBe(200);
		expect(json.html).toContain("<html");
		expect(json.html).toContain('data-bn="frame"');
		expect(json.width).toBe(DEFAULT_CARD_SKIN.cards.live?.width);
		expect(json.scene).toBe("streaming");
		expect(json.warnings).toEqual([]);
	});

	/**
	 * 这条回的 HTML 是**塞进 iframe** 看的,所以按 iframe 收拾过:页面底透明(框量不到卡高
	 * 时退回固定视口,卡比它矮时露出来的那片默认白底不属于这张卡 —— 真出图按 boundingBox
	 * 裁,那片底不进图)。
	 *
	 * **文档不许把自己撑到视口高**(2026-09-17):面板量的是文档根的高度来定框高,根一旦
	 * `min-height:100vh`,量到的就是「卡高与视口取大」,短卡的框永远缩不回去。
	 *
	 * ⛔ 截图那条不开 —— JPEG 没有 alpha,透明会压成黑,圆角外多一圈黑边。
	 */
	it("按 iframe 收拾过:配色方案 + 页面底透明;文档不撑到视口高", async () => {
		const { json } = await preview({ kind: "live", manifest: draft() });
		// 验红:把路由里那句 `transparentPage: true` 去掉,前两条红。
		expect(json.html).toContain("background:transparent");
		expect(json.html).not.toMatch(/100vh/);
		// 少了这一句,透明那句白写:面板是暗色,而这份文档不声明就是 light,Chrome 对
		// 「配色方案与父不同」的文档强制画不透明 canvas —— 透明照样生效,画面上还是白。
		expect(json.html).toContain("color-scheme:light dark");
	});

	// 会员卡的示例档由宿主递进来的读口给(热读),路由自己不认识任何平台的档位表。
	// 验红:把路由里 `membershipTier: deps.membershipTier()` 换成固定的档,第二条红。
	it("会员卡预览:示例档取自宿主给的读口,每次现读", async () => {
		const a = await preview({ kind: "membership", manifest: draft() });
		expect(a.json.html).toContain("探针甲档");
		sampleTier = {
			key: "probe",
			name: "探针乙档",
			rank: 1,
			color: "#654321",
			announcement: "{tier}",
		};
		const b = await preview({ kind: "membership", manifest: draft() });
		expect(b.json.html).toContain("探针乙档");
		expect(b.json.html).not.toContain("探针甲档");
	});

	// 读口给不出档(没有来源声明会员档位)时,画会员卡是「依赖的东西现在不可用」:503 unavailable、说清原因,不是 500。
	// 别的卡种不受影响。验红:去掉路由里 `membershipTierUnavailable` 那道判断,第一条红(500)。
	it("会员卡预览:读口没有档 → 503 unavailable,说清原因;别的卡种照常出", async () => {
		sampleTier = undefined;
		const bad = await preview({ kind: "membership", manifest: draft() });
		expect(bad.res.status).toBe(503);
		expect(bad.json).toEqual({
			code: "unavailable",
			message: "没有在跑的来源声明会员档位，画不了会员卡示例",
		});
		const other = await preview({ kind: "live", manifest: draft() });
		expect(other.res.status).toBe(200);
	});

	it("认不出的场景名 → 回落到第一个,并且如实报出落在了哪儿", async () => {
		const { json } = await preview({ kind: "live", scene: "早就没有的名字", manifest: draft() });
		expect(json.scene).toBe("streaming");
	});

	it("换个场景 → 画出来的是另一张(否则那排按钮等于没接)", async () => {
		const a = await preview({ kind: "live", scene: "streaming", manifest: draft() });
		const b = await preview({ kind: "live", scene: "ended", manifest: draft() });
		expect(b.json.scene).toBe("ended");
		expect(b.json.html).not.toBe(a.json.html);
	});

	/**
	 * 预览显示的必须是「存下去之后长什么样」。草稿里写一条清洗器会削掉的 CSS,预览就该
	 * 跟着没有它 —— 而不是本地看着好好的、存完变样。
	 */
	it("草稿过的是与保存同一道装包门:被清洗的东西预览里也没有", async () => {
		const d = draft();
		(d.cards as any).live.css = '[data-bn="frame"]{background:url(https://evil.example/x.png)}';
		const { res, json } = await preview({ kind: "live", manifest: d });
		expect(res.status).toBe(200);
		expect(json.html).not.toContain("evil.example");
		// 削掉了什么要当场告诉作者,别让他以为自己写的那条生效了。
		expect(json.warnings.length).toBeGreaterThan(0);
	});

	it("装包拒了 → invalid(400) + 原因逐条进 issues,不是一张空白卡", async () => {
		const { res, json } = await preview({ kind: "live", manifest: { schemaVersion: 2 } });
		expect(res.status).toBe(400);
		expect(json.code).toBe("invalid");
		expect(json.message).toContain("没通过检查");
		expect(Array.isArray(json.issues)).toBe(true);
		expect(json.issues.length).toBeGreaterThan(0);
		expect(json).not.toHaveProperty("errors");
	});

	// 验红:去掉 `parseCardSkin` 按版本分流的那一步,message 变成 zod 的逐格原因,这条红。
	it("格式版本 1 的老草稿 → invalid(400),只回「旧版本」那一句", async () => {
		const { res, json } = await preview({
			kind: "live",
			manifest: manifest({ schemaVersion: 1, dataVersion: 1 }),
		});
		expect(res.status).toBe(400);
		expect(json.message).toContain(
			"这是旧版本的卡片皮肤，1.0 起卡片皮肤的格式变了，需要重新制作。",
		);
	});

	it("卡种不认识 / 请求体不成形 → invalid(400),zod 的逐格原因进 issues", async () => {
		const badKind = await preview({ kind: "nope", manifest: draft() });
		expect(badKind.res.status).toBe(400);
		expect(badKind.json.code).toBe("invalid");
		expect(badKind.json.issues.length).toBeGreaterThan(0);
		expect((await preview({ manifest: draft() })).res.status).toBe(400);
	});

	it("皮肤不存在 → not_found(404)", async () => {
		const { res, json } = await preview({ kind: "live", manifest: draft() }, "nope-1234");
		expect(res.status).toBe(404);
		expect(json.code).toBe("not_found");
	});
});

describe("DELETE /fallbacks —— 面板上那句「知道了」", () => {
	/**
	 * 路由注册顺序要紧:`/fallbacks` 得排在 `/:id` 前面,否则它会被当成一个皮肤 id
	 * (而且 `CardSkinIdSchema` 认不出它,主人点「知道了」收到的是一句「id 不合法」)。
	 */
	it("清空账本,列表那一趟跟着变空", async () => {
		fallbacks = [{ skinId: "x", kind: "live", reason: "渲染失败", at: 1, count: 2 }];
		const res = await app.request("/fallbacks", { method: "DELETE" });
		expect(res.status).toBe(200);
		expect(((await (await app.request("/")).json()) as any).fallbacks).toEqual([]);
	});

	it("没接账本时也不炸 —— 宿主可以不给这一口", async () => {
		const bare = createCardsSkinsRoute({
			store,
			config: {
				getGlobals: () => ({ defaults: { cardSkin: DEFAULT_CARD_SKIN_ID, cardSkinKnobs: {} } }),
				getSubscriptions: () => [],
			} as unknown as ConfigStore,
			membershipTier: () => sampleTier,
		});
		expect((await bare.request("/fallbacks", { method: "DELETE" })).status).toBe(200);
	});
});

describe("DELETE /:id —— 删一套", () => {
	it("聚合指定的卡片皮肤不能删除", async () => {
		groupSkin = await install();
		const res = await app.request("/" + groupSkin, { method: "DELETE" });
		expect(res.status).toBe(409);
		expect(await res.text()).toContain("楚河");
		expect(store.has(groupSkin)).toBe(true);
	});
	it("删得掉,盘上也没了", async () => {
		const id = await install();
		const res = await app.request(`/${id}`, { method: "DELETE" });
		expect(res.status).toBe(200);
		expect(store.has(id)).toBe(false);
	});

	it("内置那份删不掉 —— conflict(409)而不是 404(它明明列得出来)", async () => {
		const res = await app.request(`/${DEFAULT_CARD_SKIN_ID}`, { method: "DELETE" });
		expect(res.status).toBe(409);
		expect(((await res.json()) as any).code).toBe("conflict");
		expect(store.has(DEFAULT_CARD_SKIN_ID)).toBe(true);
	});

	it("全局正用着它 → conflict(409),并说清是全局在用", async () => {
		const id = await install();
		active = id;
		const res = await app.request(`/${id}`, { method: "DELETE" });
		expect(res.status).toBe(409);
		const body = (await res.json()) as any;
		expect(body.code).toBe("conflict");
		expect(body.message).toContain("全局默认");
		// 用家点名并进了 message,不再另占一格 `usedBy`。
		expect(body).not.toHaveProperty("usedBy");
		expect(store.has(id)).toBe(true);
	});

	it("某个 UP 单独指着它 → conflict(409),并只把这个 UP 的 uid 列出来(别名已退役,ADR-0021 决策 16)", async () => {
		const id = await install();
		subs = [{ uid: "111" }, { uid: "222", cardSkin: id }];
		const res = await app.request(`/${id}`, { method: "DELETE" });
		expect(res.status).toBe(409);
		const body = (await res.json()) as any;
		expect(body.code).toBe("conflict");
		expect(body.message).toContain("222");
		expect(body.message).not.toContain("111");
		expect(store.has(id)).toBe(true);
	});

	it("UP 一律用 uid 指认 —— 主人得认得出是哪一个", async () => {
		const id = await install();
		subs = [{ uid: "333", cardSkin: id }];
		const body = (await (await app.request(`/${id}`, { method: "DELETE" })).json()) as any;
		expect(body.message).toContain("333");
	});

	it("用家多了只点前三个名字,后面报个数 —— 一条错误不该变成一面墙", async () => {
		const id = await install();
		subs = ["11", "22", "33", "44", "55"].map((uid) => ({ uid, cardSkin: id }));
		const body = (await (await app.request(`/${id}`, { method: "DELETE" })).json()) as any;
		expect(body.message).toContain("11、22、33 等 5 处");
		expect(body.message).not.toContain("44");
	});

	it("拓展订阅单独指着它也算在用 —— 用它的外部 id 指认(ADR-0019 决策 47;别名已退役,ADR-0021 决策 16)", async () => {
		const id = await install();
		subs = [
			{ kind: "extension", externalId: "MS4wLjAB-sec", cardSkin: id },
			{ kind: "extension", externalId: "sec-2", cardSkin: id },
		];
		const res = await app.request(`/${id}`, { method: "DELETE" });
		expect(res.status).toBe(409);
		const body = (await res.json()) as any;
		expect(body.message).toContain("MS4wLjAB-sec、sec-2");
		expect(store.has(id)).toBe(true);
	});

	it("没这套 → not_found(404)", async () => {
		const res = await app.request("/nope-1234", { method: "DELETE" });
		expect(res.status).toBe(404);
		expect(((await res.json()) as any).code).toBe("not_found");
	});
});

describe("GET /:id/export —— 导出", () => {
	it("导出的包能原样装回来(往返闭环),文件名经过转义", async () => {
		const id = await install(manifest({ name: 'a"b;c' }));
		const res = await app.request(`/${id}/export`);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/zip");
		// 引号 / 分号整段 percent-encode 过,越不出 `filename*` 这个字段。
		const cd = res.headers.get("content-disposition") ?? "";
		expect(cd).toBe("attachment; filename*=UTF-8''a%22b%3Bc.zip");

		const zip = unzipSync(new Uint8Array(await res.arrayBuffer()));
		const back = JSON.parse(new TextDecoder().decode(zip[CARD_SKIN_MANIFEST_FILE]));
		expect(back.name).toBe('a"b;c');
	});

	it("没这套 → 404", async () => {
		expect((await app.request("/nope-1234/export")).status).toBe(404);
	});
});

describe("PUT /:id —— 编辑器保存", () => {
	it("存得下,回 warnings", async () => {
		const id = await install();
		const res = await app.request(`/${id}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(manifest({ name: "改过名" })),
		});
		expect(res.status).toBe(200);
		expect((await res.json()) as any).toEqual({ warnings: [] });
		expect(store.get(id)?.name).toBe("改过名");
	});

	it("内置那份存不了 → conflict(409)", async () => {
		const res = await app.request(`/${DEFAULT_CARD_SKIN_ID}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(manifest()),
		});
		expect(res.status).toBe(409);
		expect(((await res.json()) as any).code).toBe("conflict");
	});

	it("形状不对 → invalid(400) 并逐条带原因(issues)", async () => {
		const id = await install();
		const res = await app.request(`/${id}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ schemaVersion: 2 }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as any;
		expect(body.code).toBe("invalid");
		expect(body.issues.length).toBeGreaterThan(0);
		// 没存进去 —— 盘上还是装包时那份。
		expect(store.get(id)?.name).toBe("测试卡片皮肤");
	});

	it("请求体不是合法 JSON → invalid(400)", async () => {
		const id = await install();
		const res = await app.request(`/${id}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: "不是 JSON",
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ code: "invalid", message: "请求体不是合法的 JSON" });
	});
});

describe("GET /:id/assets/:name —— 资产回读", () => {
	it("读得到字节,content-type 按后缀给", async () => {
		const id = await install(manifest(), { "assets/bg.png": PNG });
		const res = await app.request(`/${id}/assets/bg.png`);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/png");
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
	});

	it("名字不在包里 → 404", async () => {
		const id = await install();
		expect((await app.request(`/${id}/assets/bg.png`)).status).toBe(404);
	});
});

describe("PUT /active —— 全局换皮肤", () => {
	it("落到 patchGlobals,不在店里另存一份", async () => {
		const id = await install();
		const res = await app.request("/active", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id }),
		});
		expect(res.status).toBe(200);
		expect(patchGlobals).toHaveBeenCalledWith({ defaults: { cardSkin: id } });
		expect(active).toBe(id);
	});

	it("换回内置那份也行", async () => {
		// 先离开默认 —— 起点就是默认的话,这条断言不管实现怎么坏都是绿的。
		active = await install();
		const res = await app.request("/active", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: DEFAULT_CARD_SKIN_ID }),
		});
		expect(res.status).toBe(200);
		expect(active).toBe(DEFAULT_CARD_SKIN_ID);
	});

	it("不存在的 id → 404,配置一个字节都不动", async () => {
		const res = await app.request("/active", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "nope-1234" }),
		});
		expect(res.status).toBe(404);
		expect(patchGlobals).not.toHaveBeenCalled();
	});

	it("id 不是文本 / 形状不对 → 400", async () => {
		const bad = async (body: unknown) =>
			(
				await app.request("/active", {
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				})
			).status;
		expect(await bad({})).toBe(400);
		expect(await bad({ id: 7 })).toBe(400);
		expect(await bad({ id: "NOPE" })).toBe(400);
		expect(patchGlobals).not.toHaveBeenCalled();
	});
});

/**
 * 资产的增 / 列 / 删。资产从前只能随 zip 装包进来 —— 编辑器里想给皮肤配一款自带字体,
 * 没有任何一条路把那个文件送进去。
 *
 * 路由这一层只钉「wire 对不对」(闸都在店里,那边已经钉过):传上去回的是**清单里该写的
 * 那个名字**(作者要照它写 `asset:assets/<文件>`)、拒了要 400 + 原因逐条、还被引用着要 409。
 */
describe("资产:POST /:id/assets · GET /:id/assets · DELETE /:id/assets/:name", () => {
	const TTF = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x00]);

	async function install(): Promise<string> {
		const fd = new FormData();
		fd.append("file", new File([pack()], "skin.zip", { type: "application/zip" }));
		const res = await app.request("/", { method: "POST", body: fd });
		return ((await res.json()) as { id: string }).id;
	}

	async function upload(id: string, filename: string, bytes = TTF) {
		const fd = new FormData();
		fd.append("file", new File([bytes], filename));
		const res = await app.request(`/${id}/assets`, { method: "POST", body: fd });
		return {
			res,
			json: (await res.json()) as { name?: string; code?: string; message?: string },
		};
	}

	it("传一份字体 → 201,回的是清单里该写的那个名字", async () => {
		const id = await install();
		const { res, json } = await upload(id, "Song.TTF");
		expect(res.status).toBe(201);
		expect(json.name).toBe("assets/song.ttf");

		const listed = await app.request(`/${id}/assets`);
		expect(((await listed.json()) as { assets: string[] }).assets).toContain("assets/song.ttf");
	});

	it("店里拒了 → invalid(400) + 说出为什么(不是一句「上传失败」)", async () => {
		const id = await install();
		const { res, json } = await upload(id, "evil.svg");
		expect(res.status).toBe(400);
		expect(json.code).toBe("invalid");
		expect(json.message).toContain("evil.svg");
	});

	it("同名再传 → conflict(409),不是 400:请求没错,是状态不许", async () => {
		const id = await install();
		await upload(id, "song.ttf");
		const { res, json } = await upload(id, "song.ttf");
		expect(res.status).toBe(409);
		expect(json.code).toBe("conflict");
		expect(json.message).toContain("song.ttf");
	});

	it("内置默认皮肤加不了资产 → conflict(409)", async () => {
		const { res, json } = await upload(DEFAULT_CARD_SKIN_ID, "song.ttf");
		expect(res.status).toBe(409);
		expect(json.code).toBe("conflict");
	});

	it("缺文件 → invalid(400)", async () => {
		const id = await install();
		const res = await app.request(`/${id}/assets`, { method: "POST", body: new FormData() });
		expect(res.status).toBe(400);
		expect(((await res.json()) as any).code).toBe("invalid");
	});

	it("删一份 → 真的没了", async () => {
		const id = await install();
		await upload(id, "song.ttf");
		const res = await app.request(`/${id}/assets/assets%2Fsong.ttf`, { method: "DELETE" });
		expect(res.status).toBe(200);
		const listed = await app.request(`/${id}/assets`);
		expect(((await listed.json()) as { assets: string[] }).assets).toEqual([]);
	});

	it("资产名不合法 → invalid(400);还被用着才是 conflict(409)(码由店里带,路由不嗅「还被用着」)", async () => {
		const id = await install();
		const res = await app.request(`/${id}/assets/nope.exe`, { method: "DELETE" });
		expect(res.status).toBe(400);
		expect(((await res.json()) as any).code).toBe("invalid");
	});

	it("清单还引用着 → conflict(409),并说出是谁在引用", async () => {
		const id = await install();
		await upload(id, "song.ttf");
		await app.request(`/${id}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				...manifest(),
				fonts: [{ family: "Song", asset: "asset:assets/song.ttf" }],
			}),
		});
		const res = await app.request(`/${id}/assets/assets%2Fsong.ttf`, { method: "DELETE" });
		expect(res.status).toBe(409);
		const body = (await res.json()) as any;
		expect(body.code).toBe("conflict");
		expect(body.message).toContain("Song");
	});

	it("皮肤 id 不合法 → 400;形状对但没这套 → 404(两者要分得开)", async () => {
		expect((await app.request("/NOPE/assets")).status).toBe(400);
		expect(
			(await app.request("/nope-1234/assets", { method: "POST", body: new FormData() })).status,
		).toBe(404);
	});
});

it("微调页只读取最后一轮工坊改动前的清单，导出的皮肤不带历史", async () => {
	const id = await install();
	const original = store.get(id);
	await store.save(id, { ...original, name: "第二版" }, Symbol());
	const response = await app.request(`/${id}`);
	expect(await response.json()).toMatchObject({
		manifest: { name: "第二版" },
		beforeWorkshop: original,
	});
	expect(
		JSON.parse(
			new TextDecoder().decode(unzipSync(await store.exportZip(id))[CARD_SKIN_MANIFEST_FILE]),
		),
	).toEqual(store.get(id));
	await store.remove(id);
	expect(store.beforeWorkshop(id)).toBeUndefined();
});
