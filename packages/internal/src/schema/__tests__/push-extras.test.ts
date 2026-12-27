/**
 * 附加项(ADR-0016):@全体 / 弹幕词云 / AI 总结是同一种东西 —— 挂在某把主特性下面、与
 * 本体分开发的一条消息。四把键一视同仁住在 `features.extras` 与订阅的 `extraTargets` 上。
 *
 * 0.x 的老形状 —— 第一代(wordcloud / liveSummary 各是一把特性键)、
 * 第二代(`liveEndExtras` 小对象 + 订阅上的 `atAll` / `atAllDefaults`)—— **不在这里认**:它们只在开新代时
 * 由迁移器改写一次(`apps/server/src/migration/features.ts`,用例在 `apps/server/src/migration/__tests__/`),
 * 活 schema 只认新形状。文件末尾那一组钉住这一点。
 */

import { describe, expect, it } from "vite-plus/test";
import { EXTRA_KEYS, FEATURE_KEYS, PUSH_EXTRAS } from "../../features";
import { FeatureFlagsPartialSchema, FeatureFlagsSchema } from "../common";
import { makeDefaultGlobalSettings } from "../globals";
import { resolve } from "../resolve";
import {
	makeEmptySubscription,
	type Subscription,
	SubscriptionRoutingSchema,
	SubscriptionSchema,
} from "../subscriptions";

const T1 = "10000000-0000-4000-8000-000000000001";
const T2 = "10000000-0000-4000-8000-000000000002";
const T3 = "10000000-0000-4000-8000-000000000003";

const SUB_BASE: Subscription = makeEmptySubscription({
	id: "11111111-1111-4111-8111-111111111111",
	identity: { sourceKey: "bilibili", externalId: "12345" },
});

const NEW_KEYS = [
	"post",
	"liveStart",
	"liveStreaming",
	"liveEnd",
	"membership",
	"superchat",
	"viewerChat",
	"viewerEnter",
	"profileName",
	"profileAvatar",
	"profileBio",
	"fanClubName",
	"liveTitle",
	"liveArea",
	"liveCover",
] as const;

/**
 * 第一代 features(9 个平铺布尔)的一份基线 —— 只拿来喂「活 schema 不再认老形状」那一组。特性键写 1.0 的名字:
 * 这一组要钉的是第一代的**形状**(顶层平铺的词云 / 总结、没有 `extras`),不该因为特性键没改名先红。
 */
const LEGACY_FLAGS = {
	post: true,
	liveStart: true,
	liveStreaming: false,
	liveEnd: false,
	membership: false,
	superchat: false,
	wordcloud: false,
	liveSummary: false,
	viewerChat: false,
	viewerEnter: false,
};

describe("推送特性与附加项", () => {
	it("旧路由只有跟随目标继承新增项，全局默认关且逐条覆盖不补值", () => {
		const old = Object.fromEntries(
			NEW_KEYS.slice(0, 8).map((k) => [k, k === "post" ? [T1, T2] : [T1]]),
		);
		const routes = SubscriptionRoutingSchema.parse(old);
		const defaults = makeDefaultGlobalSettings().defaults.features;
		const flags = FeatureFlagsSchema.parse({ ...LEGACY_FLAGS, extras: defaults.extras });
		for (const k of NEW_KEYS.slice(8)) {
			expect(routes[k]).toEqual([T1]);
			expect(flags[k]).toBe(false);
		}
		expect(SubscriptionRoutingSchema.parse({ ...routes, profileName: [] }).profileName).toEqual([]);
		expect(FeatureFlagsPartialSchema.parse({ post: true })).toEqual({ post: true });
	});

	it("旧订阅中单独开关过附加项的目标不继承变更提醒，即使原有路由全部选中", () => {
		const routing = Object.fromEntries(NEW_KEYS.slice(0, 8).map((key) => [key, [T1, T2, T3]]));
		const sub = SubscriptionSchema.parse({
			...SUB_BASE,
			routing,
			extraTargets: { atAllPost: { [T2]: false }, liveSummary: { [T3]: true } },
		});
		for (const key of NEW_KEYS.slice(8)) expect(sub.routing[key]).toEqual([T1]);
		expect(sub.routing.post).toEqual([T1, T2, T3]);
		expect(sub.extraTargets.atAllPost).toEqual({ [T2]: false });
		expect(sub.extraTargets.liveSummary).toEqual({ [T3]: true });
	});

	it("暂停前的变更项按选择去重，恢复后不保留空目标表或空对象", () => {
		const parse = (pausedChanges: unknown) =>
			SubscriptionSchema.parse({ ...SUB_BASE, pausedChanges }).pausedChanges;
		expect(parse({ defaults: ["liveArea", "liveArea"], targets: {} })).toEqual({
			defaults: ["liveArea"],
		});
		expect(parse({ targets: {} })).toBeUndefined();
		for (const pausedChanges of [
			{ defaults: ["post"] },
			{ defaults: Array(8).fill("liveArea") },
			{ targets: { [T1]: [] } },
			{ targets: { invalid: ["liveTitle"] } },
		]) {
			expect(SubscriptionSchema.safeParse({ ...SUB_BASE, pausedChanges }).success).toBe(false);
		}
	});

	it("FEATURE_KEYS 不再含 wordcloud / liveSummary", () => {
		expect([...FEATURE_KEYS]).toEqual([...NEW_KEYS]);
	});

	it("全局特性开关的 schema 是从 FEATURE_KEYS 摊出来的:键 = 特性键 + extras,不另手写一份", () => {
		expect(Object.keys(FeatureFlagsSchema.shape)).toEqual([...FEATURE_KEYS, "extras"]);
	});

	it("makeEmptySubscription 的 routing 正好所有特性键", () => {
		expect(Object.keys(SUB_BASE.routing).sort()).toEqual([...NEW_KEYS].sort());
	});

	it("makeEmptySubscription 的 extraTargets 正好这 4 把键,每把一张空表", () => {
		expect(SUB_BASE.extraTargets).toEqual({
			atAllPost: {},
			atAllLiveStart: {},
			wordcloud: {},
			liveSummary: {},
		});
	});

	it("每把附加项都挂在一把真的主特性下", () => {
		for (const k of EXTRA_KEYS) {
			expect(FEATURE_KEYS).toContain(PUSH_EXTRAS[k].feature);
		}
	});

	it("出厂默认:下播开着,附加项照注册表(作品 @全体 关、开播 @全体 开、词云 / 总结开)", () => {
		expect(makeDefaultGlobalSettings().defaults.features).toEqual({
			post: true,
			liveStart: true,
			liveStreaming: false,
			liveEnd: true,
			membership: false,
			superchat: false,
			viewerChat: false,
			viewerEnter: false,
			profileName: false,
			profileAvatar: false,
			profileBio: false,
			fanClubName: false,
			liveTitle: false,
			liveArea: false,
			liveCover: false,
			extras: {
				atAllPost: false,
				atAllLiveStart: true,
				wordcloud: true,
				liveSummary: true,
			},
		});
	});
});

describe("resolve():附加项是嵌套合并", () => {
	it("per-UP 只关词云 → 总结仍继承全局,下播开关也继承", () => {
		const globals = makeDefaultGlobalSettings();
		const sub: Subscription = {
			...SUB_BASE,
			overrides: { features: { extras: { wordcloud: false } } },
		};
		const eff = resolve(sub, globals.defaults);
		expect(eff.features.liveEnd).toBe(true);
		expect(eff.features.extras).toEqual({
			atAllPost: false,
			atAllLiveStart: true,
			wordcloud: false,
			liveSummary: true,
		});
	});

	it("没覆盖时附加项就是全局那份", () => {
		const globals = makeDefaultGlobalSettings();
		globals.defaults.features.extras = {
			atAllPost: true,
			atAllLiveStart: false,
			wordcloud: false,
			liveSummary: false,
		};
		expect(resolve(SUB_BASE, globals.defaults).features.extras).toEqual({
			atAllPost: true,
			atAllLiveStart: false,
			wordcloud: false,
			liveSummary: false,
		});
	});
});

describe("活 schema 不再认老形状(那是迁移器的事)", () => {
	// schema 上没有 preprocess:喂老形状进来得到的是「不认」或「剥掉老键」,而不是「悄悄帮你迁」。
	// 谁把老数据的兜底加回 schema,这几条就红 —— 那会让同一份迁移逻辑在 schema 和迁移器里各住一份。

	it("第一代全局 features(顶层 wordcloud / liveSummary、没有 extras)→ 拒收", () => {
		expect(FeatureFlagsSchema.safeParse({ ...LEGACY_FLAGS, wordcloud: true }).success).toBe(false);
	});

	it("第一代 routing:词云 / 总结的目标不会并进下播,老键被剥掉、liveEnd 只剩它自己那份", () => {
		const parsed = SubscriptionRoutingSchema.parse({
			post: [],
			liveStart: [],
			liveStreaming: [],
			liveEnd: [T1],
			membership: [],
			superchat: [],
			wordcloud: [T2],
			liveSummary: [T3],
			viewerChat: [],
			viewerEnter: [],
		});
		expect(parsed.liveEnd).toEqual([T1]);
		expect(Object.keys(parsed).sort()).toEqual([...NEW_KEYS].sort());
	});

	it("per-UP 覆盖里的第一代键不会被搬进 extras:wordcloud 被剥掉,liveEnd 不被改写", () => {
		expect(FeatureFlagsPartialSchema.parse({ liveEnd: false, wordcloud: true })).toEqual({
			liveEnd: false,
		});
	});

	it("订阅上的 atAll / atAllDefaults 不会并进 extraTargets / overrides:老键被剥掉,extraTargets 留空表", () => {
		const { extraTargets: _gone, ...base } = SUB_BASE;
		const parsed = SubscriptionSchema.parse({
			...base,
			routing: { ...SUB_BASE.routing, liveStart: [T1] },
			// 0.x 第二代的老键,故意还是 0.x 的名字:这一条钉的是「老形状不被认」。
			atAllDefaults: { dynamic: true, live: false },
			atAll: { live: { [T1]: true } },
		});
		expect(parsed.extraTargets.atAllLiveStart).toEqual({});
		expect(parsed.overrides.features).toBeUndefined();
		expect(parsed).not.toHaveProperty("atAll");
		expect(parsed).not.toHaveProperty("atAllDefaults");
	});
});
