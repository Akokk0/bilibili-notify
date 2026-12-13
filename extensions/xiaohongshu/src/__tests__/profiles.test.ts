import { ok } from "@bilibili-notify/extension";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { host } from "./host";
import { avatar, login, owner, ref, signIn, success } from "./login";

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});
const live = new AbortController().signal;
it("普通博主 ID 和主页链接仍精确查询，非主页链接不会当作搜索词", async () => {
	const app = host((url, opt) => {
		if (url.pathname.endsWith("/usersearch"))
			return success({ users: [{ id: owner, name: "不应出现" }] });
		if (url.pathname.endsWith("/otherinfo") && url.searchParams.get("target_user_id") === owner)
			return success({ basic_info: { nickname: "小青", red_id: "Qing123" } });
		return login(url, opt);
	});
	try {
		await signIn(app);
		for (const input of [owner, `https://www.xiaohongshu.com/user/profile/${owner}`]) {
			expect(await app.source.searchCreators(input, live)).toEqual(
				ok({ candidates: [{ externalId: owner, name: "小青", displayId: "Qing123" }] }),
			);
		}
		for (const input of [
			"   ",
			"https://example.org/a",
			"https://www.xiaohongshu.com/explore/abc",
			"ftp://example.org/a",
		]) {
			expect(await app.source.searchCreators(input, live)).toMatchObject({
				ok: false,
				code: "invalid",
			});
		}
	} finally {
		app.dispose();
	}
});
it("省略没有可用身份的结果，保留另一种资料格式的有效候选", async () => {
	const app = host(
		(url, opt) =>
			url.pathname.endsWith("/usersearch")
				? success({
						users: [
							{ name: "小青", red_id: "no-id" },
							{ name: "过".repeat(129), id: "a".repeat(24) },
							{ user_id: owner, nickname: "小青", avatar, red_id: "Qing123", fans: "1.6万" },
						],
					})
				: login(url, opt),
		undefined,
		async () => ok({ ref }),
	);
	try {
		await signIn(app);
		expect(await app.source.searchCreators("小青", live)).toEqual(
			ok({
				candidates: [
					{ externalId: owner, name: "小青", displayId: "Qing123", followers: 16000, avatar: ref },
				],
			}),
		);
	} finally {
		app.dispose();
	}
});
it("搜索头像下载中取消，不把已过时的候选交给面板", async () => {
	const controller = new AbortController();
	const picture = "https://sns-avatar-qc.xhscdn.com/candidate.jpg";
	const app = host(
		(url, opt) =>
			url.pathname.endsWith("/usersearch")
				? success({ users: [{ id: owner, name: "小青", image: picture }] })
				: login(url, opt),
		undefined,
		async (url) => {
			if (String(url) === picture) controller.abort();
			return ok({ ref });
		},
	);
	try {
		await signIn(app);
		expect(await app.source.searchCreators("小青", controller.signal)).toMatchObject({
			ok: false,
			code: "indeterminate",
		});
	} finally {
		app.dispose();
	}
});
it("区分没有找到博主、搜索失败和访问受限，受限后沿用来源冷却时间", async () => {
	const app = host((url, opt) => {
		if (!url.pathname.endsWith("/usersearch")) return login(url, opt);
		switch (JSON.parse(String(opt.body)).search_user_request.keyword) {
			case "无匹配":
				return success({ users: [] });
			case "平台拒绝":
				return { body: { success: false, code: 123456, msg: "internal" } };
			case "搜索失败":
				return success({ users: [], result: { success: false, code: -1 } });
			case "访问受限":
				return { status: 461 };
			default:
				return success({ users: [{ id: owner, name: "小青" }] });
		}
	});
	try {
		await signIn(app);
		const search = (query: string) => app.source.searchCreators(query, live);
		expect(await search("无匹配")).toEqual(ok({ candidates: [] }));
		expect(await search("搜索失败")).toMatchObject({
			ok: false,
			code: "unknown",
			upstreamCode: -1,
		});
		expect(await search("平台拒绝")).toMatchObject({
			ok: false,
			code: "unknown",
			upstreamCode: 123456,
		});
		expect(await search("访问受限")).toMatchObject({ ok: false, code: "rate_limited" });
		expect(await search("小青")).toMatchObject({ ok: false, code: "rate_limited" });
	} finally {
		app.dispose();
	}
});
it("复制小红书号或 RedNote ID 时保留前导零，结果用内部 ID 订阅", async () => {
	const app = host((url, opt) => {
		if (!url.pathname.endsWith("/usersearch")) return login(url, opt);
		const query = JSON.parse(String(opt.body)).search_user_request.keyword;
		return success({
			users: query === "00123456" ? [{ id: owner, name: "小青", red_id: "00123456" }] : [],
		});
	});
	try {
		await signIn(app);
		for (const input of ["00123456", "小红书号：00123456", "RedNote ID: 00123456"]) {
			expect(await app.source.searchCreators(input, live)).toEqual(
				ok({ candidates: [{ externalId: owner, name: "小青", displayId: "00123456" }] }),
			);
		}
	} finally {
		app.dispose();
	}
});
it("小红书号匹配优先于同名博主，去重并排好序后再截取十位候选", async () => {
	const users = Array.from({ length: 12 }, (_, index) => ({
		id: index.toString(16).padStart(24, "1"),
		name: index === 0 ? "red123" : `博主${index}`,
		red_id: `other${index}`,
		image: avatar,
	}));
	const exact = { id: owner, name: "小青", red_id: "Red123", image: avatar };
	const app = host((url, opt) =>
		url.pathname.endsWith("/usersearch")
			? success({ users: [{ id: "bad", name: "bad" }, users[0], ...users, exact] })
			: login(url, opt),
	);
	try {
		await signIn(app);
		const result = await app.source.searchCreators("red123", live);
		if (!result.ok) throw Error(result.message);
		expect(result.candidates.map((c) => c.externalId)).toEqual([
			owner,
			...users.slice(0, 9).map((u) => u.id),
		]);
		expect(result.candidates[0]).toEqual({ externalId: owner, name: "小青", displayId: "Red123" });
	} finally {
		app.dispose();
	}
});
it("昵称搜索保留同名博主的独立身份，使用登录会话和搜索结果里的资料", async () => {
	const other = "7".repeat(24);
	const app = host(
		(url, options) => {
			if (url.pathname !== "/api/sns/web/v1/search/usersearch") return login(url, options);
			const { search_user_request: q } = JSON.parse(String(options.body));
			if (
				url.hostname !== "edith.xiaohongshu.com" ||
				options.method !== "POST" ||
				!new Headers(options.headers).get("cookie")?.includes("web_session=session-fixture") ||
				q.keyword !== "小青" ||
				q.biz_type !== "web_search_user" ||
				q.page !== 1 ||
				q.page_size !== 15 ||
				!q.search_id ||
				!q.request_id
			)
				throw Error("unexpected search");
			return {
				body: {
					code: 1000,
					success: true,
					data: {
						result: { success: true, code: 1000 },
						users: [
							{ id: owner, name: "小青", red_id: "Qing123", image: avatar, fans: "1.2万" },
							{ id: other, name: "小青", red_id: "123456789", fans: "0" },
						],
					},
				},
			};
		},
		undefined,
		async () => ok({ ref }),
	);
	try {
		await signIn(app);
		expect(await app.source.searchCreators("  小青  ", live)).toEqual(
			ok({
				candidates: [
					{ externalId: owner, name: "小青", displayId: "Qing123", avatar: ref, followers: 12000 },
					{ externalId: other, name: "小青", displayId: "123456789", followers: 0 },
				],
			}),
		);
	} finally {
		app.dispose();
	}
});
it("resolves a profile share and a stable ID to the same creator without confusing likes with followers", async () => {
	const short = vi.fn();
	const app = host(
		(url, opt) => {
			if (url.hostname === "xhslink.com") {
				short(new Headers(opt.headers).get("cookie"), opt.maxRedirects, opt.bare);
				return {
					status: 302,
					headers: {
						location: `https://www.xiaohongshu.com/user/profile/${owner}?xsec_token=test`,
					},
				};
			}
			if (url.pathname.endsWith("/otherinfo")) {
				if (url.searchParams.get("target_user_id") !== owner) throw Error();
				return success({
					basic_info: { nickname: "小青", red_id: "Qing123", desc: "一行简介", imageb: avatar },
					interactions: [
						{ type: "interaction", count: "9万" },
						{ type: "fans", count: "1.2万" },
					],
				});
			}
			return login(url, opt);
		},
		undefined,
		async () => ok({ ref }),
	);
	await signIn(app);
	const profile = {
		name: "小青",
		displayId: "Qing123",
		bio: "一行简介",
		avatar: ref,
		followers: 12000,
	};
	expect(
		await app.source.searchCreators(
			"我在小红书分享了主页 http://xhslink.com/m/abcdef ，快来看",
			live,
		),
	).toEqual(ok({ candidates: [{ externalId: owner, ...profile }] }));
	expect(short).toHaveBeenCalledWith(null, 0, true);
	expect(
		await app.source.fetchProfile?.({ sourceKey: "xiaohongshu", externalId: owner }, live),
	).toEqual(ok(profile));
	app.dispose();
});
it("rejects mismatched users and stops short links at a non-platform redirect", async () => {
	const app = host((url, opt) => {
		if (url.hostname === "xhslink.com")
			return {
				status: 302,
				headers: { location: `https://www.xiaohongshu.com.example.org/user/profile/${owner}` },
			};
		if (url.pathname.endsWith("/otherinfo"))
			return success({ basic_info: { user_id: "b".repeat(24), nickname: "别人" } });
		return login(url, opt);
	});
	await signIn(app);
	expect((await app.source.searchCreators(owner, live)).ok).toBe(false);
	app.fetch.mockClear();
	expect((await app.source.searchCreators("https://xhslink.com/m/abc", live)).ok).toBe(false);
	expect(app.fetch).toHaveBeenCalledTimes(1);
	app.dispose();
});
