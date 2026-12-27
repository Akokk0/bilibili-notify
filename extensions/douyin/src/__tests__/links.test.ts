import type { ExtensionContext, FetchOptions, SourceDef } from "@bilibili-notify/extension";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { activate } from "../index";
import { testCookieSession } from "./support/cookie-session";

type Reply = { body?: unknown; status?: number; headers?: Record<string, string> };
function setup(
	respond: (u: URL) => Reply | Promise<Reply>,
	visitorCookie?: string,
	savedCookies?: string,
) {
	let source!: SourceDef;
	const calls: URL[] = [];
	const requestHeaders: Headers[] = [];
	const fetchedImages: string[] = [];
	const secrets = new Map<string, string>();
	if (savedCookies) secrets.set("login.cookies", savedCookies);
	const ctx = {
		createCookieSession(snapshot?: string) {
			const jar = testCookieSession(snapshot);
			if (visitorCookie) jar.ingest("https://www.douyin.com/", visitorCookie);
			return jar;
		},
		i18n: { t: (k: string) => k },
		signal: new AbortController().signal,
		secrets: {
			get: (key: string) => secrets.get(key),
			async set(key: string, value: string) {
				secrets.set(key, value);
				return { ok: true };
			},
			async delete(key: string) {
				secrets.delete(key);
				return { ok: true };
			},
		},
		onDispose: vi.fn(),
		settings: () => ({ get: () => ({ ok: true, settings: {} }) }),
		registerSource: (s: SourceDef) => {
			source = s;
		},
		redact: vi.fn(),
		fetchImage: async (url: string) => {
			fetchedImages.push(url);
			return { ok: true, ref: "image:ref" };
		},
		http: {
			fetch: async (input: URL | string, options: FetchOptions) => {
				const u = new URL(input);
				calls.push(u);
				requestHeaders.push(new Headers(options.headers));
				expect(options.bare).toBe(true);
				expect(options.maxRedirects).toBe(0);
				if (u.hostname === "v.douyin.com")
					expect(new Headers(options.headers).has("cookie")).toBe(false);
				const r = await respond(u),
					status = r.status ?? 200,
					body = r.body ?? null;
				return {
					ok: true,
					status,
					isSuccess: status >= 200 && status < 300,
					headers: new Headers(r.headers),
					text: () => JSON.stringify(body),
					json: () => ({ ok: true, value: body }),
				};
			},
		},
	};
	activate(ctx as unknown as ExtensionContext);
	if (!source.auth || !source.resolveLink || !source.fetchProfile)
		throw new Error("Missing Douyin source operations");
	return {
		source: {
			...source,
			auth: source.auth,
			resolveLink: source.resolveLink,
			fetchProfile: source.fetchProfile,
		},
		calls,
		requestHeaders,
		fetchedImages,
		ctx,
	};
}
const direct = "https://www.douyin.com/video/7386678901234567890";
const detail = {
	aweme_id: "7386678901234567890",
	create_time: 1700000000,
	desc: "a public video",
	author: { sec_uid: "MS4wLjABAAAAabc", nickname: "Alice" },
	video: { duration: 2000 },
};
it("continues a rotated data session after the source is reloaded", async () => {
	const saved = testCookieSession();
	saved.ingest("https://www.douyin.com/", "sessionid=synthetic-session; Path=/; Secure");
	const respond = (url: URL): Reply =>
		url.pathname === "/passport/account/info/v2/"
			? {
					body: {
						message: "success",
						data: { is_visitor_account: false, name: "Tester", user_id_str: "42" },
					},
				}
			: {
					body: { status_code: 0, user_list: [] },
					headers: {
						"set-cookie": "UIFID=synthetic-renewed; Domain=douyin.com; Path=/; Secure",
						"x-ms-token": "synthetic-rotated",
					},
				};
	const first = setup(respond, undefined, saved.snapshot());
	await vi.waitFor(() => expect(first.source.auth.state().status).toBe("logged-in"));
	expect(await first.source.searchCreators("小鱼", new AbortController().signal)).toMatchObject({
		ok: true,
	});
	const next = setup(respond, undefined, first.ctx.secrets.get("login.cookies"));
	await vi.waitFor(() => expect(next.source.auth.state().status).toBe("logged-in"));
	expect(await next.source.searchCreators("小鱼", new AbortController().signal)).toMatchObject({
		ok: true,
	});
	const index = next.calls.findIndex((url) => url.pathname.includes("discover/search"));
	expect(next.requestHeaders[index]?.get("cookie")).toContain("msToken=synthetic-rotated");
	expect(next.requestHeaders[index]?.get("cookie")).toContain("UIFID=synthetic-renewed");
});
it("reports a cookie save failure and retries it on the next data response", async () => {
	const saved = testCookieSession();
	saved.ingest("https://www.douyin.com/", "sessionid=synthetic-session; Path=/; Secure");
	let dataRequests = 0;
	const respond = (url: URL): Reply => {
		if (url.pathname === "/passport/account/info/v2/")
			return {
				body: {
					message: "success",
					data: { is_visitor_account: false, name: "Tester", user_id_str: "42" },
				},
			};
		return {
			body: { status_code: 0, user_list: [] },
			...(++dataRequests === 1 && { headers: { "x-ms-token": "synthetic-pending" } }),
		};
	};
	const f = setup(respond, undefined, saved.snapshot());
	await vi.waitFor(() => expect(f.source.auth.state().status).toBe("logged-in"));
	const persist = f.ctx.secrets.set;
	f.ctx.secrets.set = async () => ({
		ok: false,
		code: "unavailable",
		message: "Synthetic disk error",
	});
	expect(await f.source.searchCreators("小鱼", new AbortController().signal)).toMatchObject({
		ok: false,
		code: "unavailable",
		message: "auth.saveFailed",
	});
	f.ctx.secrets.set = persist;
	expect(await f.source.searchCreators("小鱼", new AbortController().signal)).toMatchObject({
		ok: true,
	});
	const reloaded = setup(respond, undefined, f.ctx.secrets.get("login.cookies"));
	await vi.waitFor(() => expect(reloaded.source.auth.state().status).toBe("logged-in"));
	await reloaded.source.searchCreators("小鱼", new AbortController().signal);
	expect(reloaded.requestHeaders.at(-1)?.get("cookie")).toContain("msToken=synthetic-pending");
});
it("keeps renewed credentials when an older data request reports logout", async () => {
	const saved = testCookieSession();
	saved.ingest(
		"https://www.douyin.com/",
		"sessionid=synthetic-session; Domain=douyin.com; Path=/; Secure",
	);
	const oldSearch = deferred<Reply>();
	const f = setup(
		(url) => {
			if (url.pathname === "/passport/account/info/v2/")
				return {
					body: {
						message: "success",
						data: { is_visitor_account: false, name: "Tester", user_id_str: "42" },
					},
				};
			if (url.pathname.includes("discover/search")) return oldSearch.promise;
			return {
				body: { status_code: 0, user: detail.author },
				headers: { "set-cookie": "sessionid=synthetic-renewed; Domain=douyin.com; Path=/; Secure" },
			};
		},
		undefined,
		saved.snapshot(),
	);
	await vi.waitFor(() => expect(f.source.auth.state().status).toBe("logged-in"));
	const pending = f.source.searchCreators("小鱼", new AbortController().signal);
	expect(
		await f.source.fetchProfile(
			{ sourceKey: "douyin", externalId: detail.author.sec_uid },
			new AbortController().signal,
		),
	).toMatchObject({ ok: true });
	oldSearch.resolve({ status: 401, body: { status_msg: "用户未登录" } });
	expect(await pending).toMatchObject({ ok: false, code: "unauthorized" });
	expect(f.source.auth.state().status).toBe("logged-in");
	expect(f.ctx.secrets.get("login.cookies")).toBeDefined();
});
it("uses the search endpoint's token-only policy for nickname candidates", async () => {
	// Amagi f33c1a8, endpoints/search.ts:115 declares only msToken for this endpoint.
	const { source, calls } = setup(() => ({
		body: {
			status_code: 0,
			user_list: [{ user_info: { sec_uid: "MS4wLjABAAAAfish", nickname: "小鱼" } }],
		},
	}));
	expect(await source.searchCreators("小鱼", new AbortController().signal)).toMatchObject({
		ok: true,
		candidates: [{ externalId: "MS4wLjABAAAAfish", name: "小鱼" }],
	});
	expect(calls).toHaveLength(1);
	const request = calls[0];
	if (!request) throw new Error("Missing source request");
	expect(request.pathname).toBe("/aweme/v1/web/discover/search/");
	expect(request.searchParams.get("keyword")).toBe("小鱼");
	for (const key of ["a_bogus", "X-Bogus", "x-secsdk-web-signature"])
		expect(request.searchParams.has(key)).toBe(false);
});
it("uses a fresh search request token while keeping the server cookie", async () => {
	let previous = "";
	const { source, requestHeaders } = setup((url) => {
		const token = url.searchParams.get("msToken") ?? "";
		if (!/^[A-Za-z0-9_-]{184}==$/.test(token) || token === previous)
			return { headers: { "bdturing-verify": JSON.stringify({ subtype: "semantic_reasoning" }) } };
		previous = token;
		return {
			body: {
				status_code: 0,
				user_list: [{ user_info: { sec_uid: "MS4wLjABAAAAfish", nickname: "小鱼" } }],
			},
		};
	}, "msToken=synthetic-cookie-token; Domain=douyin.com; Path=/; Secure");
	for (let index = 0; index < 2; index++) {
		expect(await source.searchCreators("小鱼", new AbortController().signal)).toMatchObject({
			ok: true,
			candidates: [{ externalId: "MS4wLjABAAAAfish" }],
		});
		expect(requestHeaders[index]?.get("cookie")).toContain("msToken=synthetic-cookie-token");
	}
});
it("searches from the user results page with the browser capability envelope", async () => {
	const { source, calls, requestHeaders } = setup(() => ({
		body: {
			status_code: 0,
			user_list: [{ user_info: { sec_uid: "MS4wLjABAAAAfish", nickname: "小鱼" } }],
		},
	}));
	expect(await source.searchCreators("小鱼", new AbortController().signal)).toMatchObject({
		ok: true,
		candidates: [{ externalId: "MS4wLjABAAAAfish" }],
	});
	const request = calls[0];
	if (!request) throw new Error("Missing search request");
	// Protocol envelope cross-checked against the HTTP search acceptance, not
	// inferred from a successful fixture response or the implementation's map.
	expect(Object.fromEntries(request.searchParams)).toMatchObject({
		aid: "6383",
		device_platform: "webapp",
		channel: "channel_pc_web",
		keyword: "小鱼",
		disable_rs: "0",
		is_filter_search: "0",
		need_filter_settings: "1",
		query_correct_type: "1",
		version_code: "170400",
		version_name: "17.4.0",
		support_h265: "0",
		support_dash: "1",
		browser_online: "true",
		engine_name: "Blink",
		platform: "PC",
	});
	expect(requestHeaders[0]?.get("referer")).toBe(
		"https://www.douyin.com/search/%E5%B0%8F%E9%B1%BC?type=user",
	);
	expect(requestHeaders[0]?.get("sec-fetch-site")).toBe("same-origin");
});
it.each(["UIFID", "uifid_temp"])(
	"binds %s before the protected detail signature without adding unrelated parameters",
	async (name) => {
		const { source, calls, requestHeaders } = setup(
			() => ({ body: { status_code: 0, aweme_detail: detail } }),
			`${name}=synthetic-visitor; Path=/; Secure`,
		);
		expect(await source.resolveLink(direct, new AbortController().signal)).toMatchObject({
			ok: true,
		});
		const url = calls[0];
		if (!url) throw new Error("Missing detail request");
		expect(url.searchParams.get("uifid")).toBe("synthetic-visitor");
		expect(requestHeaders[0]?.get("uifid")).toBe("synthetic-visitor");
		const keys = [...url.searchParams.keys()];
		expect(keys).toEqual(["aid", "aweme_id", "uifid", "timestamp", "x-secsdk-web-signature"]);
		expect(keys.indexOf("uifid")).toBeLessThan(keys.indexOf("timestamp"));
		expect(keys.indexOf("timestamp")).toBeLessThan(keys.indexOf("x-secsdk-web-signature"));
	},
);
it("resolves a protected video using its business fields and SDK signature", async () => {
	// Real HTTP A/B: the same account can read a detail with this endpoint policy;
	// attaching the general API environment/A-Bogus prompts verification instead.
	const allowed = new Set(["aid", "aweme_id", "uifid", "timestamp", "x-secsdk-web-signature"]);
	const { source, requestHeaders } = setup(
		(url) =>
			[...url.searchParams.keys()].some((key) => !allowed.has(key))
				? { headers: { "bdturing-verify": JSON.stringify({ subtype: "slide" }) } }
				: { body: { status_code: 0, aweme_detail: detail } },
		"UIFID=synthetic-visitor; Domain=douyin.com; Path=/; Secure",
	);
	expect(await source.resolveLink(direct, new AbortController().signal)).toMatchObject({
		ok: true,
		postId: detail.aweme_id,
		post: { creator: { name: "Alice" } },
	});
	expect(requestHeaders[0]?.get("sec-fetch-site")).toBe("same-origin");
});
it("keeps the application identity and public content when resolving a photo post", async () => {
	const photo = {
		...detail,
		desc: "一段图文\n#回顾",
		text_extra: [
			{ type: 1, start: 5, end: 8, hashtag_name: "回顾" },
			{ type: 1, start: 0, end: 4, hashtag_name: "坏范围" },
		],
		statistics: { digg_count: 0, comment_count: -1, collect_count: 201 },
		images: [{ url_list: ["https://images.example/photo.jpg"] }],
	};
	const { source, fetchedImages } = setup(
		(url) =>
			url.searchParams.get("aid") === "6383"
				? { body: { status_code: 0, aweme_detail: photo } }
				: {
						body: {
							status_code: 0,
							aweme_detail: null,
							filter_detail: { filter_reason: "images_base" },
						},
					},
		"UIFID=synthetic-visitor; Domain=douyin.com; Path=/; Secure",
	);
	const signal = new AbortController().signal;
	const resolved = await source.resolveLink(direct.replace("/video/", "/note/"), signal);
	expect(resolved).toMatchObject({
		ok: true,
		postId: photo.aweme_id,
		post: {
			text: photo.desc,
			richText: [
				{ kind: "text", text: "一段图文\n" },
				{ kind: "topic", text: "#回顾", name: "回顾" },
			],
			stats: { likes: 0, saves: 201 },
		},
	});
	if (!resolved.ok) throw new Error("Expected photo resolveLink success");
	expect(fetchedImages).toEqual([]);
	expect(resolved.post.images).toBeUndefined();
	expect(resolved.post.creator.avatar).toBeUndefined();
	expect(typeof resolved.prepareForCard).toBe("function");

	const prepared = await resolved.prepareForCard?.(signal);
	expect(prepared).toMatchObject({
		ok: true,
		postId: photo.aweme_id,
		post: {
			images: ["image:ref"],
		},
	});
	expect(fetchedImages).toEqual(["https://images.example/photo.jpg"]);
});

it("keeps a title in the video block only once and preserves topic positions in the remaining text", async () => {
	const video = {
		...detail,
		item_title: "  🏆联赛  ",
		desc: "🏆联赛\n精彩片段 #决赛",
		text_extra: [{ type: 1, start: 9, end: 12, hashtag_name: "决赛" }],
	};
	const { source } = setup(() => ({ body: { status_code: 0, aweme_detail: video } }));
	const signal = new AbortController().signal;
	const resolved = await source.resolveLink(direct, signal);
	if (!resolved.ok) throw new Error("Expected video resolveLink success");
	const expected = {
		video: { title: "🏆联赛" },
		text: "精彩片段 #决赛",
		richText: [
			{ kind: "text", text: "精彩片段 " },
			{ kind: "topic", text: "#决赛", name: "决赛" },
		],
	};
	expect(resolved.post).toMatchObject(expected);
	expect(await resolved.prepareForCard?.(signal)).toMatchObject({ ok: true, post: expected });
});

it("reports a photo post's item title even when the body only repeats that title", async () => {
	const photo = {
		...detail,
		item_title: "周末相册",
		desc: "周末相册",
		images: [{ url_list: ["https://images.example/photo.jpg"] }],
	};
	const { source } = setup(() => ({ body: { status_code: 0, aweme_detail: photo } }));
	const resolved = await source.resolveLink(
		direct.replace("/video/", "/note/"),
		new AbortController().signal,
	);
	if (!resolved.ok) throw new Error("Expected photo resolveLink success");
	expect(resolved.post).toMatchObject({ title: "周末相册", text: "" });
	expect(resolved.post).not.toHaveProperty("video");
});

it("uses the upstream preview title when item_title is blank and leaves the hashtags as rich text", async () => {
	const video = {
		...detail,
		item_title: " ",
		preview_title: "抢先看",
		desc: "抢先看 #新作",
		text_extra: [{ type: 1, start: 4, end: 7, hashtag_name: "新作" }],
	};
	const { source } = setup(() => ({ body: { status_code: 0, aweme_detail: video } }));
	expect(await source.resolveLink(direct, new AbortController().signal)).toMatchObject({
		ok: true,
		post: {
			video: { title: "抢先看" },
			text: "#新作",
			richText: [{ kind: "topic", text: "#新作", name: "新作" }],
		},
	});
});

it("uses caption and its own topic range when no description is available", async () => {
	const video = {
		...detail,
		desc: "",
		caption: "周末 #旅行",
		text_extra: [
			{ type: 1, start: 10, end: 13, caption_start: 3, caption_end: 6, hashtag_name: "旅行" },
		],
	};
	const { source } = setup(() => ({ body: { status_code: 0, aweme_detail: video } }));
	expect(await source.resolveLink(direct, new AbortController().signal)).toMatchObject({
		ok: true,
		post: {
			text: "周末 #旅行",
			richText: [
				{ kind: "text", text: "周末 " },
				{ kind: "topic", text: "#旅行", name: "旅行" },
			],
		},
	});
});

it("keeps the top-level video duration if the nested duration is missing", async () => {
	const video = { ...detail, duration: 5300, video: {} };
	const { source } = setup(() => ({ body: { status_code: 0, aweme_detail: video } }));
	const resolved = await source.resolveLink(direct, new AbortController().signal);
	if (!resolved.ok) throw new Error("Expected video resolveLink success");
	expect(resolved.post.video).toEqual({ durationSec: 5 });
	expect(resolved.post.text).toBe(detail.desc);
});

it("defers video avatar and cover fetching until prepareForCard", async () => {
	const videoDetail = {
		...detail,
		author: {
			...detail.author,
			avatar_thumb: { url_list: ["https://images.example/avatar.jpg"] },
		},
		video: {
			duration: 2000,
			cover: { url_list: ["https://images.example/cover.jpg"] },
		},
	};
	const { source, fetchedImages, ctx } = setup(() => ({
		body: { status_code: 0, aweme_detail: videoDetail },
	}));
	ctx.fetchImage = async (url: string) => {
		fetchedImages.push(url);
		return { ok: true, ref: url.includes("avatar") ? "image:avatar" : "image:cover" };
	};
	const signal = new AbortController().signal;
	const resolved = await source.resolveLink(direct, signal);
	if (!resolved.ok) throw new Error("Expected video resolveLink success");
	expect(fetchedImages).toEqual([]);
	expect(resolved.post.creator).toEqual({ name: "Alice" });
	expect(resolved.post.video).toEqual({ durationSec: 2 });

	const prepared = await resolved.prepareForCard?.(signal);
	expect(fetchedImages).toEqual([
		"https://images.example/avatar.jpg",
		"https://images.example/cover.jpg",
	]);
	expect(prepared).toMatchObject({
		ok: true,
		postId: videoDetail.aweme_id,
		post: {
			creator: { name: "Alice", avatar: "image:avatar" },
			video: { cover: "image:cover", durationSec: 2 },
		},
	});
});

it("resolves an unsubscribed video through an anonymous share redirect and signed detail request", async () => {
	const { source, calls } = setup((u) =>
		u.hostname === "v.douyin.com"
			? { status: 302, headers: { Location: direct } }
			: { body: { status_code: 0, aweme_detail: detail } },
	);
	const res = await source.resolveLink("https://v.douyin.com/abc/", new AbortController().signal);
	expect(res).toMatchObject({
		ok: true,
		postId: detail.aweme_id,
		url: direct,
		post: { creator: { name: "Alice" }, text: "a public video" },
	});
	expect(calls).toHaveLength(2);
	expect(calls[1].searchParams.get("a_bogus")).toBeTruthy();
});
it("shares short-link Retry-After with other links until recovery", async () => {
	vi.useFakeTimers();
	try {
		const url = "https://v.douyin.com/abc/";
		const signal = new AbortController().signal;
		let limited = true;
		const { source, calls } = setup((u): Reply =>
			limited
				? { status: 429, headers: { "retry-after": "90" } }
				: u.hostname === "v.douyin.com"
					? { status: 302, headers: { Location: direct } }
					: { body: { status_code: 0, aweme_detail: detail } },
		);
		expect(await source.resolveLink(url, signal)).toMatchObject({ code: "rate_limited" });
		limited = false;
		vi.advanceTimersByTime(89000);
		expect(await source.resolveLink(direct, signal)).toMatchObject({ code: "rate_limited" });
		expect(await source.resolveLink(url, signal)).toMatchObject({ code: "rate_limited" });
		expect(calls).toHaveLength(1);
		vi.advanceTimersByTime(1000);
		expect(await source.resolveLink(url, signal)).toMatchObject({ ok: true });
	} finally {
		vi.useRealTimers();
	}
});
it("returns a retryable timeout for HTTP 408 from the short-link endpoint", async () => {
	let timedOut = true;
	const { source } = setup((u): Reply =>
		timedOut
			? { status: 408 }
			: u.hostname === "v.douyin.com"
				? { status: 302, headers: { Location: direct } }
				: { body: { status_code: 0, aweme_detail: detail } },
	);
	const url = "https://v.douyin.com/abc/";
	const signal = new AbortController().signal;
	expect(await source.resolveLink(url, signal)).toMatchObject({ ok: false, code: "timeout" });
	timedOut = false;
	expect(await source.resolveLink(url, signal)).toMatchObject({
		ok: true,
		postId: detail.aweme_id,
	});
});
it("classifies a temporary short-link failure as unavailable", async () => {
	const { source } = setup(() => ({ status: 503 }));
	expect(
		await source.resolveLink("https://v.douyin.com/abc/", new AbortController().signal),
	).toMatchObject({ code: "unavailable" });
});

it("never follows a share redirect to another domain", async () => {
	const { source, calls } = setup(() => ({
		status: 302,
		headers: { Location: "https://www.douyin.com.evil.invalid/x" },
	}));
	expect(
		(await source.resolveLink("https://v.douyin.com/abc/", new AbortController().signal)).ok,
	).toBe(false);
	expect(calls).toHaveLength(1);
});
it("shares an upstream rate limit between a group link and manual profile refresh", async () => {
	const { source, calls } = setup(() => ({ status: 429, headers: { "retry-after": "90" } })),
		s = new AbortController().signal;
	expect(await source.resolveLink(direct, s)).toMatchObject({ ok: false, code: "rate_limited" });
	expect(
		await source.fetchProfile({ sourceKey: "douyin", externalId: "MS4wLjABAAAAabc" }, s),
	).toMatchObject({ ok: false, code: "rate_limited" });
	expect(calls).toHaveLength(1);
});
it("recognizes a verification directive in the upstream data envelope, without treating it as a missing post", async () => {
	const { source } = setup(() => ({
		body: { status_code: 10000, data: { verify_center_decision_conf: '{"verify_hit":true}' } },
	}));
	expect(await source.resolveLink(direct, new AbortController().signal)).toMatchObject({
		ok: false,
		upstreamCode: "douyin.verify",
	});
});

it("does not return the previous account's preview after logout during image loading", async () => {
	let release!: () => void, started!: () => void;
	const waiting = new Promise<void>((r) => {
			release = r;
		}),
		loading = new Promise<void>((r) => {
			started = r;
		});
	const { source, ctx } = setup(() => ({
		body: {
			status_code: 0,
			aweme_detail: { ...detail, images: [{ url_list: ["https://img.example/sample.jpg"] }] },
		},
	}));
	ctx.fetchImage = async () => {
		started();
		await waiting;
		return { ok: true, ref: "image:ref" };
	};
	const signal = new AbortController().signal;
	const resolved = await source.resolveLink(direct, signal);
	if (!resolved.ok || !resolved.prepareForCard)
		throw new Error("Expected resolveLink with prepareForCard");
	const prepared = resolved.prepareForCard(signal);
	await loading;
	await source.auth.logout();
	release();
	expect(await prepared).toMatchObject({ ok: false, code: "indeterminate" });
});

it("stops prepareForCard cleanly when logged out before card preparation starts", async () => {
	const { source, fetchedImages } = setup(() => ({
		body: {
			status_code: 0,
			aweme_detail: { ...detail, images: [{ url_list: ["https://img.example/sample.jpg"] }] },
		},
	}));
	const signal = new AbortController().signal;
	const resolved = await source.resolveLink(direct, signal);
	if (!resolved.ok || !resolved.prepareForCard)
		throw new Error("Expected resolveLink with prepareForCard");
	await source.auth.logout();
	expect(await resolved.prepareForCard(signal)).toMatchObject({ ok: false, code: "indeterminate" });
	expect(fetchedImages).toEqual([]);
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
afterEach(() => vi.useRealTimers());
const viewProfile = { sourceKey: "douyin", externalId: detail.author.sec_uid };
const profileBody = { body: { status_code: 0, user: detail.author } };
const detailBody = { body: { status_code: 0, aweme_detail: detail } };
it.each([
	["verification", { headers: { "bdturing-verify": "captcha" } }, "unavailable", 300000],
	["signature", { status: 403, body: "ArgusSecurityPlugin sign error" }, "unsupported", 600000],
	["temporary", { status: 502 }, "unavailable", 30000],
	[
		"filtered",
		{ body: { status_code: 0, filter_detail: { filter_reason: "images_base" } } },
		"unavailable",
		30000,
	],
] as const)(
	"isolates a %s failure to the affected request and allows one recovery probe there",
	async (_label, fault, code, delay) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		const { promise, resolve } = deferred<Reply>();
		const probeSent = deferred<void>();
		let details = 0;
		const { source } = setup((url) => {
			if (url.pathname.includes("profile")) return profileBody;
			details++;
			if (details === 1) return fault;
			if (details === 2) {
				probeSent.resolve();
				return promise;
			}
			return detailBody;
		});
		const signal = new AbortController().signal;
		expect(await source.resolveLink(direct, signal)).toMatchObject({ ok: false, code });
		expect(await source.fetchProfile(viewProfile, signal)).toMatchObject({
			ok: true,
			name: "Alice",
		});
		expect(await source.resolveLink(direct, signal)).toMatchObject({ ok: false, code });
		vi.setSystemTime(start + delay);
		expect(await source.fetchProfile(viewProfile, signal)).toMatchObject({ ok: true });
		const probe = source.resolveLink(direct, signal);
		await probeSent.promise;
		expect(await source.resolveLink(direct, signal)).toMatchObject({ ok: false, code });
		expect(details).toBe(2);
		resolve(detailBody);
		expect(await probe).toMatchObject({ ok: true });
		expect(await source.resolveLink(direct, signal)).toMatchObject({ ok: true });
		expect(details).toBe(3);
	},
);

it("honors the longest concurrent Retry-After, permits one session-wide probe, and ignores a superseded 429", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	const epoch = Date.now();
	const profile1 = deferred<Reply>(),
		late = deferred<Reply>(),
		probe = deferred<Reply>();
	const seenProfile = deferred<void>(),
		seenLate = deferred<void>(),
		seenProbe = deferred<void>();
	let profiles = 0,
		details = 0;
	const { source, calls } = setup((url) => {
		if (url.pathname.includes("profile")) {
			if (++profiles === 1) {
				seenProfile.resolve();
				return profile1.promise;
			}
			if (profiles === 2) {
				seenProbe.resolve();
				return probe.promise;
			}
			return profileBody;
		}
		if (++details === 1) {
			seenLate.resolve();
			return late.promise;
		}
		if (details === 2) return { status: 429, headers: { "retry-after": "8" } };
		return detailBody;
	});
	const signal = new AbortController().signal;
	const stale = source.resolveLink(direct, signal);
	await seenLate.promise;
	const longer = source.fetchProfile(viewProfile, signal);
	await seenProfile.promise;
	expect(await source.resolveLink(direct, signal)).toMatchObject({ code: "rate_limited" });
	profile1.resolve({ status: 429, headers: { "retry-after": "20" } });
	expect(await longer).toMatchObject({ code: "rate_limited" });
	vi.setSystemTime(epoch + 8000);
	expect(await source.resolveLink(direct, signal)).toMatchObject({ code: "rate_limited" });
	expect(calls).toHaveLength(3);
	vi.setSystemTime(epoch + 20000);
	const checking = source.fetchProfile(viewProfile, signal);
	await seenProbe.promise;
	expect(await source.resolveLink(direct, signal)).toMatchObject({ code: "rate_limited" });
	probe.resolve(profileBody);
	expect(await checking).toMatchObject({ ok: true });
	late.resolve({ status: 429, headers: { "retry-after": "90" } });
	expect(await stale).toMatchObject({ code: "rate_limited" });
	expect(await source.resolveLink(direct, signal)).toMatchObject({ ok: true });
	expect(calls).toHaveLength(5);
});

it("searches an English nickname when guest account lookup is challenged, preserving uncertainty on an empty search", async () => {
	let found = true;
	const { source, calls } = setup((url) =>
		url.pathname.includes("/user/info/")
			? {
					body: { status_code: 10000, data: { verify_center_decision_conf: { verify_hit: true } } },
				}
			: { body: { status_code: 0, user_list: found ? [{ user_info: detail.author }] : [] } },
	);
	const signal = new AbortController().signal;
	expect(await source.searchCreators("Alice", signal)).toMatchObject({
		ok: true,
		candidates: [{ name: "Alice", externalId: detail.author.sec_uid }],
	});
	found = false;
	expect(await source.searchCreators("Nobody", signal)).toMatchObject({
		ok: false,
		upstreamCode: "douyin.verify",
	});
	expect(calls.map((u) => u.pathname)).toEqual([
		"/web/api/v2/user/info/",
		"/aweme/v1/web/discover/search/",
		"/aweme/v1/web/discover/search/",
	]);
});
it.each(["rate-limit", "logout", "cancel"] as const)(
	"does not continue nickname search after %s during account lookup",
	async (mode) => {
		const started = deferred<void>(),
			reply = deferred<Reply>();
		const { source, calls } = setup(() => {
			started.resolve();
			return reply.promise;
		});
		const abort = new AbortController();
		const result = source.searchCreators("Alice", abort.signal);
		await started.promise;
		if (mode === "logout") await source.auth.logout();
		if (mode === "cancel") abort.abort();
		reply.resolve(
			mode === "rate-limit" ? { status: 429, headers: { "retry-after": "90" } } : { status: 503 },
		);
		expect(await result).toMatchObject({ ok: false });
		expect(calls).toHaveLength(1);
	},
);

it("distinguishes an explicitly private creator from a missing creator without echoing upstream text", async () => {
	const reply = { body: { status_code: 0, filter_detail: { filter_reason: "私密账号" } } };
	const { source, calls } = setup((url) =>
		url.pathname.includes("profile") && url.searchParams.get("sec_user_id") === "MS4wMissing"
			? { status: 404 }
			: reply,
	);
	const signal = new AbortController().signal;
	const hidden = {
		ok: false,
		code: "not_found",
		upstreamCode: "douyin.private",
		message: "api.private",
	};
	expect(
		await source.searchCreators(`https://www.douyin.com/user/${detail.author.sec_uid}`, signal),
	).toMatchObject(hidden);
	expect(await source.fetchProfile(viewProfile, signal)).toMatchObject(hidden);
	expect(await source.searchCreators("Alice", signal)).toMatchObject(hidden);
	expect(await source.searchCreators("MS4wMissing", signal)).toEqual({ ok: true, candidates: [] });
	expect(calls.map((u) => u.pathname)).not.toContain("/aweme/v1/web/discover/search/");
});
