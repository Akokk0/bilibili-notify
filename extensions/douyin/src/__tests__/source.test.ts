import type {
	ExtensionContext,
	ExtensionSourceContext,
	SourceSubscriptionView,
} from "@bilibili-notify/extension";
import { fail, ok } from "@bilibili-notify/extension";
import { expect, it, vi } from "vite-plus/test";
import { createDouyinSource } from "../source";

const secUid = "MS4wLjABAAAAalice";
const user = {
	sec_uid: secUid,
	unique_id: "alice_42",
	nickname: "小鱼",
	avatar_thumb: { url_list: ["https://images.example/u.jpg"] },
};
const signal = new AbortController().signal;

function fixture() {
	const result = (data: unknown): ReturnType<import("../source").DouyinSourceClient["posts"]> =>
		Promise.resolve(ok({ data }));
	let account = new AbortController();
	const switchAccount = () => {
		account.abort();
		account = new AbortController();
	};
	const client = {
		sessionSignal: () => account.signal,
		profile: vi.fn((_id: string, _signal: AbortSignal) => result({ user })),
		account: vi.fn((_name: string, _signal: AbortSignal) => result({ user_info: user })),
		search: vi.fn((_name: string, _signal: AbortSignal) => result({ user_list: [] })),
		posts: vi.fn((_id: string, _cursor: string, _signal: AbortSignal) =>
			result({ aweme_list: [], has_more: 0 }),
		),
		room: vi.fn((_webRid: string, _roomId: string, _signal: AbortSignal) =>
			result({ data: { data: [] } }),
		),
		roomPreview: vi.fn((_roomId: string, _signal: AbortSignal) => result({})),
		openLiveSocket: () => fail("unavailable", "no socket in this fixture"),
		expand: vi.fn(async (url: URL, _signal: AbortSignal) => ok({ url })),
	};
	let tick: () => void | Promise<void> = () => {};
	let changed: () => void = () => {};
	const setSubs = (views: SourceSubscriptionView[]) => {
		subs = views;
		changed();
	};
	let subs: SourceSubscriptionView[] = [
		{ externalId: secUid, features: new Set(["post"]), monitorsLive: false },
	];
	const context = {
		signal,
		subscriptions: () => subs,
		onSubscriptionsChanged: (fn: () => void) => {
			changed = fn;
			return {
				dispose() {
					changed = () => {};
				},
			};
		},
		onDispose: vi.fn(),
		reportProfile: vi.fn(),
		reportPost: vi.fn(),
		reportLive: vi.fn(),
		reportProblem: vi.fn(),
		resolveProblem: vi.fn(),
	};
	const host = {
		setTimeout(fn: () => void, ms: number) {
			const timer = setTimeout(fn, ms);
			return { dispose: () => clearTimeout(timer) };
		},
		setInterval(fn: () => void) {
			tick = fn;
			return {
				dispose() {
					tick = () => {};
				},
			};
		},
		signal,
		i18n: { t: (key: string, values?: { account: string }) => values?.account ?? key },
		fetchImage: vi.fn<ExtensionContext["fetchImage"]>(async () => ok({ ref: "image:avatar" })),
	};
	const source = createDouyinSource(host as unknown as ExtensionContext, client);
	return {
		source,
		switchAccount,
		host,
		client,
		result,
		context,
		setSubs,
		tick: () => tick(),
		start: async () => {
			await source.start(context as unknown as ExtensionSourceContext);
			await tick();
		},
	};
}

it("resolves an account and a shared homepage to the same verified author", async () => {
	const { source, client } = fixture();
	const byAccount = await source.searchCreators("alice_42", signal);
	const byPage = await source.searchCreators(
		`抖音主页 https://www.douyin.com/user/${secUid}`,
		signal,
	);
	expect(byAccount).toMatchObject({
		ok: true,
		candidates: [{ externalId: secUid, name: "小鱼", avatar: "image:avatar" }],
	});
	expect(byPage).toEqual(byAccount);
	expect(client.profile).toHaveBeenCalledWith(secUid, expect.any(AbortSignal));
});

it("checks short-link destinations and limits distinct, distinguishable nickname candidates", async () => {
	const { source, client, result } = fixture();
	client.expand.mockResolvedValue(
		ok({ url: new URL(`https://www.douyin.com.evil.example/user/${secUid}`) }),
	);
	expect(await source.searchCreators("1.23 分享 https://v.douyin.com/abc/", signal)).toMatchObject({
		ok: false,
		code: "invalid",
	});
	expect(client.expand).toHaveBeenCalledTimes(1);
	expect(client.profile).not.toHaveBeenCalled();
	const second = { ...user, sec_uid: "second", unique_id: "fish_b" };
	const rows = [
		user,
		user,
		second,
		...Array.from({ length: 10 }, (_, i) => ({ ...user, sec_uid: `other${i}` })),
	];
	client.search.mockImplementation(() =>
		result({ user_list: rows.map((user_info) => ({ user_info })) }),
	);
	const found = await source.searchCreators("小鱼", signal);
	expect(found.ok && found.candidates).toHaveLength(10);
	expect(found.ok && found.candidates.slice(0, 2)).toMatchObject([
		{ externalId: secUid, displayId: "alice_42" },
		{ externalId: "second", displayId: "fish_b" },
	]);
	expect(found.ok && found.candidates[0]?.bio).toBeUndefined();
	expect(client.account).not.toHaveBeenCalled();
});

it("reports only the verified profile, preserving a missing follower count", async () => {
	const { source, client, result } = fixture();
	const identity = { sourceKey: "douyin", externalId: secUid };
	const profile = await source.fetchProfile(identity, signal);
	expect(profile).toEqual({
		ok: true,
		name: "小鱼",
		displayId: "alice_42",
		avatar: "image:avatar",
	});
	client.profile.mockImplementation(() => result({ user: { ...user, sec_uid: "unexpected" } }));
	expect(await source.fetchProfile(identity, signal)).toMatchObject({ ok: false });
});

const work = (id: string, sec: number, extra: Record<string, unknown> = {}) => ({
	aweme_id: id,
	create_time: sec,
	desc: `作品 ${id}`,
	author: user,
	video: { cover: { url_list: ["https://images.example/cover"] }, duration: 2300 },
	...extra,
});

it("reports a separate video title alongside the original caption and topics", async () => {
	const { start, tick, client, context, result } = fixture();
	await start();
	const video = work("201", 200, {
		item_title: "联赛回顾",
		preview_title: "简短预览",
		desc: "精彩片段 #决赛",
		text_extra: [{ type: 1, start: 5, end: 8, hashtag_name: "决赛" }],
	});
	client.posts.mockImplementationOnce(() => result({ aweme_list: [video], has_more: 0 }));
	await tick();
	const { post } = context.reportPost.mock.calls[0][1];
	expect(post).toMatchObject({
		video: { title: "联赛回顾", durationSec: 2, cover: "image:avatar" },
		text: "精彩片段 #决赛",
		richText: [
			{ kind: "text", text: "精彩片段 " },
			{ kind: "topic", text: "#决赛", name: "决赛" },
		],
	});
	expect(post).not.toHaveProperty("title");
});

it("reports positive play counts without treating unavailable video metrics as zero views", async () => {
	const { start, tick, client, context, result } = fixture();
	await start();
	const videos = [2005, 0, -1, "1万+", undefined].map((play_count, i) =>
		work(String(201 + i), 200, { statistics: { play_count, digg_count: 0 } }),
	);
	client.posts.mockImplementationOnce(() => result({ aweme_list: videos, has_more: 0 }));
	await tick();
	const posts = context.reportPost.mock.calls.map(([, report]) => report.post);
	expect(posts.map((post) => post.video.views)).toEqual([
		2005,
		undefined,
		undefined,
		undefined,
		undefined,
	]);
	expect(posts[0].stats).toEqual({ likes: 0 });
});

it("leaves long, multiline, partial and unverified captions in the body", async () => {
	const { start, tick, client, context, result } = fixture();
	await start();
	const topic = { type: 1, hashtag_name: "新作" };
	const videos = ["长".repeat(60), "标题\n正文", "含 #未验证"].map((prefix, i) =>
		work(String(210 + i), 200, {
			desc: prefix + " #新作",
			text_extra: [{ ...topic, start: prefix.length + 1, end: prefix.length + 4 }],
		}),
	);
	videos.push(
		work("213", 200, { desc: "看看 #新作 还有正文", text_extra: [{ ...topic, start: 3, end: 6 }] }),
		work("214", 200, { desc: "看看 #新作" }),
	);
	client.posts.mockImplementationOnce(() => result({ aweme_list: videos, has_more: 0 }));
	await tick();
	expect(context.reportPost.mock.calls.map(([, { post }]) => post.text)).toEqual(
		videos.map((video) => video.desc),
	);
	for (const [, { post }] of context.reportPost.mock.calls)
		expect(post.video).not.toHaveProperty("title");
});

const shortDescription = "听说蜂医要去航天帮兄弟们出气! #三角洲行动 #洲宝来整活";
it.each([{}, { preview_title: shortDescription }, { item_title: shortDescription }])(
	"uses a short opening line as the video title when only verified topics follow %#",
	async (titleFields) => {
		const { start, tick, client, context, result } = fixture();
		await start();
		const video = work("201", 200, {
			...titleFields,
			desc: shortDescription,
			text_extra: [
				{ type: 1, start: 16, end: 22, hashtag_name: "三角洲行动" },
				{ type: 1, start: 23, end: 29, hashtag_name: "洲宝来整活" },
			],
		});
		client.posts.mockImplementationOnce(() => result({ aweme_list: [video], has_more: 0 }));
		await tick();
		expect(context.reportPost.mock.calls[0][1].post).toMatchObject({
			video: { title: "听说蜂医要去航天帮兄弟们出气!" },
			text: "#三角洲行动 #洲宝来整活",
			richText: [
				{ kind: "topic", text: "#三角洲行动", name: "三角洲行动" },
				{ kind: "text", text: " " },
				{ kind: "topic", text: "#洲宝来整活", name: "洲宝来整活" },
			],
		});
	},
);

it("baselines silently, skips old pinned posts and reports complete pages oldest first, once each", async () => {
	const { start, client, tick, context, result } = fixture();
	const old = work("100", 100);
	client.posts.mockImplementationOnce(() => result({ aweme_list: [old], has_more: 0 }));
	await start();
	expect(context.reportPost).not.toHaveBeenCalled();
	const pinned = work("50", 50, { is_top: 1 });
	const noteText = "📸 百校联赛\n赛点回顾\n#洲同学报到 #三角洲行动";
	const note = work("201", 200, {
		desc: noteText,
		text_extra: [
			{ type: 1, start: 12, end: 18, hashtag_name: "洲同学报到" },
			{ type: 1, start: 19, end: 25, hashtag_name: "三角洲行动" },
		],
		statistics: { digg_count: 1507, comment_count: 974, share_count: 69, collect_count: 201 },
		images: Array.from({ length: 17 }, () => ({ url_list: ["https://images.example/album"] })),
	});
	const latest = work("202", 200);
	const page = { aweme_list: [pinned, latest], has_more: 1, max_cursor: 42 };
	client.posts
		.mockImplementationOnce(() => result(page))
		.mockImplementationOnce(async () => fail("unavailable", "page blocked"));
	await tick();
	expect(context.reportPost).not.toHaveBeenCalled();
	client.posts
		.mockImplementationOnce(() => result(page))
		.mockImplementationOnce(() => result({ aweme_list: [latest, note, old], has_more: 0 }));
	await tick();
	expect(context.reportPost.mock.calls.map((call) => call[1].postId)).toEqual(["201", "202"]);
	expect(context.reportPost.mock.calls[0][1]).toMatchObject({
		url: "https://www.douyin.com/note/201",
		post: {
			publishedAt: "1970-01-01T00:03:20.000Z",
			text: noteText,
			richText: [
				{ kind: "text", text: "📸 百校联赛\n赛点回顾\n" },
				{ kind: "topic", text: "#洲同学报到", name: "洲同学报到" },
				{ kind: "text", text: " " },
				{ kind: "topic", text: "#三角洲行动", name: "三角洲行动" },
			],
			stats: { likes: 1507, comments: 974, shares: 69, saves: 201 },
			images: Array.from({ length: 17 }, () => "image:avatar"),
		},
	});
	expect(context.reportPost.mock.calls[1][1]).toMatchObject({
		url: "https://www.douyin.com/video/202",
		post: { video: { cover: "image:avatar" } },
	});
	client.posts.mockImplementationOnce(() =>
		result({ aweme_list: [latest, note, old], has_more: 0 }),
	);
	await tick();
	expect(context.reportPost).toHaveBeenCalledTimes(2);
});

it("aborts an in-flight author on removal and creates a fresh baseline after resubscription or restart", async () => {
	const { source, start, tick, client, setSubs, context, result } = fixture();
	const sub: SourceSubscriptionView = {
		externalId: secUid,
		features: new Set(["post"]),
		monitorsLive: false,
	};
	await start();
	let release!: (value: Awaited<ReturnType<typeof result>>) => void;
	let observed!: AbortSignal;
	client.posts.mockImplementationOnce((_id, _cursor, signal) => {
		observed = signal;
		return new Promise((done) => {
			release = done;
		});
	});
	const inFlight = tick();
	await vi.waitFor(() => expect(observed).toBeDefined());
	setSubs([]);
	expect(observed.aborted).toBe(true);
	release(await result({ aweme_list: [work("123", 200)], has_more: 0 }));
	await inFlight;
	expect(context.reportPost).not.toHaveBeenCalled();
	client.posts.mockImplementation(() => result({ aweme_list: [work("456", 400)], has_more: 0 }));
	setSubs([sub]);
	await tick();
	await source.stop();
	await start();
	expect(context.reportPost).not.toHaveBeenCalled();
	await source.stop();
});
it("requires a progressing cursor, retaining the last complete watermark after a looping page", async () => {
	const { start, tick, client, context, result } = fixture();
	await start();
	client.posts.mockImplementationOnce(() =>
		result({ aweme_list: [work("2", 2)], has_more: 1, max_cursor: 0 }),
	);
	await tick();
	expect(context.reportPost).not.toHaveBeenCalled();
	expect(context.reportProblem).toHaveBeenCalledWith(
		expect.objectContaining({ code: "douyin_posts", externalId: secUid }),
	);
	client.posts.mockImplementationOnce(() =>
		result({ aweme_list: [work("1", 1), work("2", 2)], has_more: 0 }),
	);
	await tick();
	expect(context.reportPost.mock.calls.map((call) => call[1].postId)).toEqual(["1", "2"]);
});

it("observes a live session once, retains it through uncertainty and distinguishes start, periodic verification and end", async () => {
	const { source, start, tick, client, setSubs, context, result } = fixture();
	const roomId = "7490000000000000001",
		webRid = "4387654";
	let liveStatus: number | undefined = 1;
	const online = () => ({
		...user,
		live_status: liveStatus,
		room_data: JSON.stringify({ owner: { web_rid: webRid } }),
		room_id_str: roomId,
	});
	client.profile.mockImplementation(() => result({ user: online() }));
	client.room.mockImplementation(() =>
		result({
			data: { data: [{ id_str: roomId, status: 2, title: "晚间直播", create_time: 1700000000 }] },
		}),
	);
	const identity = { sourceKey: "douyin", externalId: secUid };
	setSubs([
		{
			externalId: secUid,
			features: new Set(["liveStart", "liveEnd", "liveStreaming"]),
			monitorsLive: true,
		},
	]);
	await start();
	expect(context.reportLive.mock.calls.map((call) => call[1].kind)).toEqual(["status"]);
	expect(context.reportLive.mock.calls[0][1]).toMatchObject({
		isLive: true,
		details: { url: `https://live.douyin.com/${webRid}` },
	});
	expect(context.reportProblem).toHaveBeenCalledWith({
		externalId: secUid,
		code: "douyin_live_socket",
		message: "live.socketUnavailable",
		warning: true,
		notify: false,
	});
	expect(client.profile).toHaveBeenCalledTimes(1);
	expect(await source.fetchLiveStatus(identity, signal)).toMatchObject({
		ok: true,
		kind: "live",
		details: { title: "晚间直播" },
	});
	await tick();
	liveStatus = undefined;
	await tick();
	expect(await source.fetchLiveStatus(identity, signal)).toMatchObject({ ok: false });
	liveStatus = 1;
	client.room.mockImplementationOnce(async () =>
		fail("rate_limited", "challenge", { upstreamCode: "douyin.cooldown" }),
	);
	await tick();
	await tick();
	expect(context.reportLive).toHaveBeenCalledTimes(1);
	liveStatus = 0;
	await tick();
	await tick();
	expect(await source.fetchLiveStatus(identity, signal)).toEqual({ ok: true, kind: "offline" });
	liveStatus = 1;
	await tick();
	expect(context.reportLive.mock.calls.map((call) => call[1].kind)).toEqual([
		"status",
		"end",
		"start",
	]);
	await source.stop();
	await start();
	expect(context.reportLive.mock.calls.map((call) => call[1].kind)).toEqual([
		"status",
		"end",
		"start",
		"status",
	]);
	expect(client.posts).not.toHaveBeenCalled();
});

it("distinguishes paid and subscriber broadcasts from ordinary and ambiguous rooms", async () => {
	const { source, client, result } = fixture();
	const identity = { sourceKey: "douyin", externalId: secUid };
	client.profile.mockImplementation(() =>
		result({
			user: { ...user, live_status: 1, room_id_str: "89", room_data: { owner: { web_rid: "12" } } },
		}),
	);
	async function access(paid_live_data: unknown, secret_room: unknown = 0) {
		client.room.mockImplementationOnce(() =>
			result({
				data: { data: [{ id_str: "89", status: 2, paid_live_data, basis: { secret_room } }] },
			}),
		);
		const status = await source.fetchLiveStatus(identity, signal);
		if (!status.ok || status.kind !== "live") throw new Error("Expected a live room");
		return status.details.isRestricted;
	}
	expect(await access({ paid_type: 1, view_right: 1 })).toBe(true);
	expect(
		await access({ paid_type: 0, privilege_info_map: { "101": { paid_live_type: "101" } } }),
	).toBe(true);
	expect(await access({ paid_type: 0, privilege_info_map: {}, view_right: 0 })).toBe(false);
	expect(
		await access({ paid_type: 0, privilege_info_map: { "101": { paid_live_type: 0 } } }),
	).toBeUndefined();
	expect(await access({ paid_type: 0, privilege_info_map: {} }, 1)).toBeUndefined();
	expect(await access({ paid_type: 2 })).toBeUndefined();
	expect(await access({ paid_type: 0 })).toBeUndefined();
	expect(await access(undefined)).toBeUndefined();
});

it("reports access changes without extra starts, retains known access and resets it for the next room", async () => {
	const { source, start, tick, client, setSubs, context, result } = fixture();
	setSubs([
		{ externalId: secUid, features: new Set(["liveStart", "liveEnd"]), monitorsLive: true },
	]);
	let roomId = "89";
	let paid: unknown;
	client.profile.mockImplementation(() =>
		result({
			user: {
				...user,
				live_status: 1,
				room_id_str: roomId,
				room_data: { owner: { web_rid: "12" } },
			},
		}),
	);
	client.room.mockImplementation(() =>
		result({
			data: {
				data: [{ id_str: roomId, status: 2, paid_live_data: paid, basis: { secret_room: 0 } }],
			},
		}),
	);
	await start();
	paid = { paid_type: "1" };
	await tick();
	paid = undefined;
	expect(
		await source.fetchLiveStatus({ sourceKey: "douyin", externalId: secUid }, signal),
	).toMatchObject({ details: { isRestricted: true } });
	paid = { paid_type: 0, privilege_info_map: {} };
	await tick();
	await tick();
	paid = { paid_type: 1 };
	await tick();
	paid = undefined;
	roomId = "90";
	await tick();
	expect(
		context.reportLive.mock.calls.map(([, report]) => [report.kind, report.details.isRestricted]),
	).toEqual([
		["status", undefined],
		["status", true],
		["status", false],
		["status", true],
		["end", true],
		["start", undefined],
	]);
	await source.stop();
});

it("uses only the public poster while the room is known to be restricted", async () => {
	const { source, start, tick, client, host, setSubs, context, result } = fixture();
	setSubs([
		{ externalId: secUid, features: new Set(["liveStart", "liveEnd"]), monitorsLive: true },
	]);
	const poster = "https://images.example/public";
	const frame = "https://images.example/frame";
	const room = {
		id_str: "89",
		status: 2,
		cover: { url_list: [poster] },
		screenshot_sover: { url_list: [frame] },
	};
	client.profile.mockImplementation(() =>
		result({
			user: {
				...user,
				live_status: 1,
				room_id_str: room.id_str,
				room_data: { owner: { web_rid: "12" } },
			},
		}),
	);
	client.room
		.mockImplementationOnce(() =>
			result({ data: { data: [{ ...room, paid_live_data: { paid_type: 1 } }] } }),
		)
		.mockImplementation(() => result({ data: { data: [room] } }));
	host.fetchImage.mockImplementation(async (url) => ok({ ref: url }));
	await start();
	await tick();
	expect(context.reportLive.mock.calls[0][1]).toMatchObject({
		details: { cover: poster, isRestricted: true },
	});
	expect(
		await source.fetchLiveStatus({ sourceKey: "douyin", externalId: secUid }, signal),
	).toMatchObject({ details: { cover: poster, isRestricted: true } });
	expect(host.fetchImage.mock.calls.map(([url]) => url)).not.toContain(frame);
	expect(client.roomPreview).not.toHaveBeenCalled();
	await source.stop();
});

it("does not clear a newer paid flag when an earlier public snapshot finishes downloading", async () => {
	const { source, start, tick, client, host, setSubs, context, result } = fixture();
	setSubs([
		{ externalId: secUid, features: new Set(["liveStart", "liveEnd"]), monitorsLive: true },
	]);
	const room = { id_str: "89", status: 2, basis: { secret_room: 0 } };
	client.profile.mockImplementation(() =>
		result({
			user: {
				...user,
				live_status: 1,
				room_id_str: room.id_str,
				room_data: { owner: { web_rid: "12" } },
			},
		}),
	);
	client.room.mockImplementation(() =>
		result({ data: { data: [{ ...room, paid_live_data: { paid_type: 1 } }] } }),
	);
	await start();
	let release!: () => void;
	let started!: () => void;
	const reading = new Promise<void>((resolve) => {
		started = resolve;
	});
	const waiting = new Promise<void>((resolve) => {
		release = resolve;
	});
	client.room.mockImplementationOnce(() =>
		result({
			data: {
				data: [
					{
						...room,
						screenshot_sover: { url_list: ["https://images.example/old"] },
						paid_live_data: { paid_type: 0, privilege_info_map: {} },
					},
				],
			},
		}),
	);
	host.fetchImage.mockImplementation(async (url) => {
		if (url === "https://images.example/old") {
			started();
			await waiting;
		}
		return ok({ ref: url });
	});
	const pending = source.fetchLiveStatus({ sourceKey: "douyin", externalId: secUid }, signal);
	await reading;
	await tick();
	release();
	expect(await pending).toMatchObject({ details: { isRestricted: true } });
	expect(context.reportLive.mock.calls.map(([, report]) => report.kind)).toEqual(["status"]);
	await source.stop();
});

it("accepts decimal status strings and exact room IDs from the embedded room without losing precision", async () => {
	const { source, client, result } = fixture();
	const identity = { sourceKey: "douyin", externalId: secUid };
	const roomId = "7490000000000000001";
	client.profile.mockImplementationOnce(() =>
		result({
			user: {
				...user,
				live_status: "1",
				room_data: JSON.stringify({ id_str: roomId, owner: { web_rid: 4387654, sec_uid: secUid } }),
			},
		}),
	);
	client.room.mockImplementationOnce(() =>
		result({ data: { data: [{ id_str: roomId, status: "2", owner: { sec_uid: secUid } }] } }),
	);
	expect(await source.fetchLiveStatus(identity, signal)).toMatchObject({
		ok: true,
		kind: "live",
		details: { url: "https://live.douyin.com/4387654" },
	});
	expect(client.room).toHaveBeenCalledWith("4387654", roomId, expect.any(AbortSignal));
	client.profile.mockImplementationOnce(() => result({ user: { ...user, live_status: "0" } }));
	expect(await source.fetchLiveStatus(identity, signal)).toEqual({ ok: true, kind: "offline" });
});

it("does not reopen a live issue when an older room check finishes after a confirmed end", async () => {
	const { source, start, tick, client, setSubs, context, result } = fixture();
	setSubs([{ externalId: secUid, features: new Set(["liveEnd"]), monitorsLive: true }]);
	client.profile.mockImplementation(() =>
		result({
			user: { ...user, live_status: 1, room_id_str: "89", room_data: { owner: { web_rid: "12" } } },
		}),
	);
	client.room.mockImplementationOnce(() =>
		result({ data: { data: [{ id_str: "89", status: 2 }] } }),
	);
	await start();
	context.reportProblem.mockClear();
	let release!: (reply: Awaited<ReturnType<typeof result>>) => void;
	client.room.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				release = resolve;
			}),
	);
	const poll = tick();
	await vi.waitFor(() => expect(client.room).toHaveBeenCalledTimes(2));
	client.profile.mockImplementationOnce(() => result({ user: { ...user, live_status: 0 } }));
	expect(await source.fetchLiveStatus({ sourceKey: "douyin", externalId: secUid }, signal)).toEqual(
		{ ok: true, kind: "offline" },
	);
	release(await result({ data: { data: [] } }));
	await poll;
	expect(context.reportProblem).not.toHaveBeenCalled();
	expect(context.reportLive.mock.calls.map(([, change]) => change.kind)).toEqual(["status", "end"]);
});

it("uses a confirmed end even when another request refreshed access in the same room", async () => {
	const { source, start, tick, client, setSubs, context, result } = fixture();
	const roomId = "7490000000000000001";
	const roomReply = (status: number, title: string, paid_type?: number) =>
		result({
			data: {
				data: [
					{ id_str: roomId, status, title, start_time: 1700000000, paid_live_data: { paid_type } },
				],
			},
		});
	client.profile.mockImplementation(() =>
		result({
			user: {
				...user,
				live_status: 1,
				room_id_str: roomId,
				room_data: { owner: { web_rid: "4387654" } },
			},
		}),
	);
	client.room.mockImplementation(() => roomReply(2, "开播"));
	setSubs([{ externalId: secUid, features: new Set(["liveEnd"]), monitorsLive: true }]);
	await start();

	type RoomReply = Awaited<ReturnType<typeof result>>;
	let refresh!: (reply: RoomReply) => void;
	let ended!: (reply: RoomReply) => void;
	client.room
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					refresh = resolve;
				}),
		)
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					ended = resolve;
				}),
		);
	const poll = tick();
	await vi.waitFor(() => expect(client.room).toHaveBeenCalledTimes(2));
	const status = source.fetchLiveStatus({ sourceKey: "douyin", externalId: secUid }, signal);
	await vi.waitFor(() => expect(client.room).toHaveBeenCalledTimes(3));
	refresh(await roomReply(2, "更新标题", 1));
	await poll;
	ended(await roomReply(4, "下播"));

	expect(await status).toEqual({ ok: true, kind: "offline" });
	expect(context.reportLive.mock.calls.map((call) => call[1].kind)).toEqual([
		"status",
		"status",
		"end",
	]);
	expect(context.reportLive.mock.lastCall?.[1].details.isRestricted).toBe(true);
	await source.stop();
});

it("uses fresh live frames, falls back to the poster and ends with the last verified room image", async () => {
	const { source, client, host, result, setSubs, start, tick, context } = fixture();
	const identity = { sourceKey: "douyin", externalId: secUid };
	const poster = "https://images.example/poster.jpg";
	const shot = "https://images.example/frame.jpg";
	const dynamic = "https://images.example/dynamic.webp";
	const profile = {
		...user,
		live_status: 0,
		room_id_str: "123",
		room_data: { id_str: "123", owner: { web_rid: "42" }, dynamic_cover: { url_list: [dynamic] } },
	};
	const room = {
		id_str: "123",
		status: 2,
		start_time: 1700000000000,
		game_data: { game_tag_info: { game_tag_name: "三角洲行动" } },
		cover: { url_list: [poster] },
		screenshot_sover: { url_list: [shot] },
	};
	client.profile.mockImplementation(() => result({ user: profile }));
	client.room.mockImplementation(() => result({ data: { data: [room] } }));
	let frame = 1;
	host.fetchImage.mockImplementation(async (url) => {
		if (url === shot)
			return frame > 0 ? ok({ ref: "shot:" + frame }) : fail("unavailable", "expired");
		return ok({ ref: url === dynamic ? "dynamic" : "poster" });
	});
	setSubs([
		{
			externalId: secUid,
			features: new Set(["liveStart", "liveStreaming", "liveEnd"]),
			monitorsLive: true,
		},
	]);
	await start();
	profile.live_status = 1;
	await tick();
	expect(client.roomPreview).not.toHaveBeenCalled();
	expect(context.reportLive.mock.lastCall?.[1]).toMatchObject({
		kind: "start",
		startedAt: "2023-11-14T22:13:20.000Z",
		details: { cover: "shot:1" },
	});
	const refresh = () => source.fetchLiveStatus(identity, signal);
	frame = 0;
	expect(await refresh()).toMatchObject({ details: { cover: "dynamic" } });
	profile.room_data.id_str = "999";
	client.roomPreview.mockImplementationOnce(() =>
		result({
			data: {
				room: {
					id_str: "123",
					status: 2,
					screenshot_sover: { url_list: [dynamic] },
				},
			},
		}),
	);
	expect(await refresh()).toMatchObject({ details: { cover: "dynamic" } });
	expect(await refresh()).toMatchObject({ details: { cover: "poster" } });
	frame = 2;
	expect(await refresh()).toMatchObject({ details: { cover: "shot:2" } });
	profile.live_status = 0;
	await tick();
	expect(context.reportLive.mock.calls.map(([, event]) => event.kind)).toEqual([
		"status",
		"start",
		"end",
	]);
	expect(context.reportLive.mock.lastCall?.[1]).toMatchObject({
		kind: "end",
		details: { cover: "shot:2" },
	});
	await source.stop();
});

it("fills missing game data independently and prefers a same-room screenshot over a dynamic cover", async () => {
	const { source, client, host, result } = fixture();
	const identity = { sourceKey: "douyin", externalId: secUid };
	const room = { id_str: "123", status: 2, start_time: 1700000000 };
	const shot = { url_list: ["https://images.example/shot"] };
	client.profile.mockImplementation(() =>
		result({
			user: {
				...user,
				live_status: 1,
				room_id_str: room.id_str,
				room_data: { owner: { web_rid: "42" } },
			},
		}),
	);
	client.roomPreview.mockImplementation(() =>
		result({
			data: {
				room: {
					...room,
					screenshot_sover: shot,
					game_data: { game_tag_info: { game_tag_name: "三角洲行动" } },
				},
			},
		}),
	);
	host.fetchImage.mockImplementation(async (url) => ok({ ref: url }));
	for (const fields of [
		{ screenshot_sover: shot },
		{ dynamic_cover: { url_list: ["https://images.example/dynamic"] } },
	]) {
		client.room.mockImplementationOnce(() => result({ data: { data: [{ ...room, ...fields }] } }));
		expect(await source.fetchLiveStatus(identity, signal)).toMatchObject({
			details: { category: "三角洲行动", cover: shot.url_list[0] },
		});
	}
});

it("ignores stale live room metadata and skips optional requests near the host deadline", async () => {
	const { source, client, result } = fixture();
	const identity = { sourceKey: "douyin", externalId: secUid };
	const now = vi.spyOn(Date, "now").mockReturnValue(1700000100000);
	try {
		client.profile.mockImplementation(() => {
			now.mockReturnValue(1700000113600);
			return result({
				user: {
					...user,
					live_status: 1,
					room_id_str: "123",
					room_data: { owner: { web_rid: "42" }, id: 122, status: 4, start_time: 1700000000 },
				},
			});
		});
		client.room.mockImplementation(() =>
			result({ data: { data: [{ id_str: "123", status: 2 }] } }),
		);
		expect(await source.fetchLiveStatus(identity, signal)).toStrictEqual({
			ok: true,
			kind: "live",
			details: { url: "https://live.douyin.com/42" },
		});
		expect(client.roomPreview).not.toHaveBeenCalled();
	} finally {
		now.mockRestore();
	}
});

it("fills the live card from the same room's profile when web enter omits the start and game", async () => {
	const { source, client, result } = fixture();
	const identity = { sourceKey: "douyin", externalId: secUid };
	const roomId = "7490000000000000001";
	const embedded = {
		owner: { web_rid: "4387654" },
		id_str: roomId,
		start_time: "1700000000",
		game_data: { game_tag_info: { is_game: 1, game_tag_name: "三角洲行动" } },
		introduction: "每天晚上开播",
		stats: { total_user_str: "12345" },
	};
	client.profile.mockImplementation(() =>
		result({
			user: { ...user, live_status: 1, room_id_str: roomId, room_data: JSON.stringify(embedded) },
		}),
	);
	const room = {
		id_str: roomId,
		status: 2,
		title: "今天上分",
		like_count: "3856",
		stats: { total_user: 0, total_user_str: "1万+" },
		room_view_stats: { display_type: 1, display_value: 207, is_hidden: false },
	};
	client.room.mockImplementation(() => result({ data: { data: [room] } }));
	expect(await source.fetchLiveStatus(identity, signal)).toMatchObject({
		kind: "live",
		startedAt: "2023-11-14T22:13:20.000Z",
		details: {
			title: "今天上分",
			description: "每天晚上开播",
			category: "三角洲行动",
			currentViewers: 207,
			totalViewers: 12345,
			likes: 3856,
		},
	});

	room.stats.total_user_str = "0";
	expect(await source.fetchLiveStatus(identity, signal)).toMatchObject({
		details: { totalViewers: 12345 },
	});
	room.stats.total_user_str = "1万+";
	embedded.id_str = "7490000000000000002";
	client.roomPreview.mockImplementation(() =>
		result({ data: { room: { ...embedded, status: 2 } } }),
	);
	expect(await source.fetchLiveStatus(identity, signal)).toStrictEqual({
		ok: true,
		kind: "live",
		details: {
			url: "https://live.douyin.com/4387654",
			title: "今天上分",
			currentViewers: 207,
			likes: 3856,
		},
	});
});

it.each([
	{
		room: { start_time: "1700000000", user_count: 27, stats: { total_user: 1250 } },
		subPartition: { partition: { title: "三角洲行动" } },
		details: { category: "三角洲行动", currentViewers: 27, totalViewers: 1250 },
		startedAt: "2023-11-14T22:13:20.000Z",
	},
	{
		room: {
			start_time: 0,
			create_time: 1700000000,
			stats: { user_count_str: "27", total_user_str: "0" },
		},
		subPartition: undefined,
		details: { category: "游戏", currentViewers: 27, totalViewers: 0 },
		startedAt: undefined,
	},
	{
		room: {
			user_count_str: "45w+",
			room_view_stats: { display_type: 1, display_value: 456_677, is_hidden: false },
			stats: { total_user_str: "10万+", user_count_str: "10万+" },
		},
		subPartition: undefined,
		details: { category: "游戏", currentViewers: 456_677 },
		startedAt: undefined,
	},
	{
		room: {
			room_view_stats: { display_type: 1, display_value: 456_677, is_hidden: true },
			stats: { total_user_str: "10万+" },
		},
		subPartition: undefined,
		details: { category: "游戏" },
		startedAt: undefined,
	},
	{
		room: {
			room_view_stats: { display_type: 2, display_value: 8124, is_hidden: false },
			stats: { total_user: 0, total_user_str: "8124" },
		},
		subPartition: undefined,
		details: { category: "游戏", totalViewers: 8124 },
		startedAt: undefined,
	},
])(
	"reports the room category, explicit start time and exact viewer counts %#",
	async ({ room, subPartition, details, startedAt }) => {
		const { source, client, result } = fixture();
		const roomId = "7490000000000000001";
		const webRid = "4387654";
		client.profile.mockImplementation(() =>
			result({
				user: {
					...user,
					live_status: 1,
					room_id_str: roomId,
					room_data: { owner: { web_rid: webRid } },
				},
			}),
		);
		client.room.mockImplementation(() =>
			result({
				data: {
					data: [{ id_str: roomId, status: 2, ...room }],
					partition_road_map: { partition: { title: "游戏" }, sub_partition: subPartition },
				},
			}),
		);
		expect(
			await source.fetchLiveStatus({ sourceKey: "douyin", externalId: secUid }, signal),
		).toStrictEqual({
			ok: true,
			kind: "live",
			...(startedAt && { startedAt }),
			details: { url: `https://live.douyin.com/${webRid}`, ...details },
		});
	},
);

it("stops requests before they can report, and does not infer a room's identity from a different session", async () => {
	const { source, start, tick, client, setSubs, context, result } = fixture();
	setSubs([{ externalId: secUid, features: new Set(["liveStart"]), monitorsLive: true }]);
	client.profile.mockImplementation(() =>
		result({
			user: { ...user, live_status: 1, room_id_str: "89", room_data: '{"owner":{"web_rid":"12"}}' },
		}),
	);
	client.room.mockImplementation(() => result({ data: { data: [{ id_str: "88", status: 2 }] } }));
	await start();
	expect(context.reportLive).not.toHaveBeenCalled();
	let observed!: AbortSignal;
	let release!: (value: Awaited<ReturnType<typeof result>>) => void;
	client.room.mockImplementationOnce((_web, _room, signal) => {
		observed = signal;
		return new Promise((done) => {
			release = done;
		});
	});
	const inFlight = tick();
	await vi.waitFor(() => expect(observed).toBeDefined());
	await source.stop();
	expect(observed.aborted).toBe(true);
	release(await result({ data: { data: [{ id_str: "89", status: 2 }] } }));
	await inFlight;
	expect(context.reportLive).not.toHaveBeenCalled();
});

it("ignores unchanged subscription notifications and immediately checks only newly added authors", async () => {
	const { start, client, context, setSubs } = fixture();
	const first: SourceSubscriptionView = {
		externalId: secUid,
		features: new Set(["post"]),
		monitorsLive: false,
	};
	await start();
	setSubs([first]);
	await Promise.resolve();
	expect(client.profile).toHaveBeenCalledTimes(1);
	const extra = { ...first, externalId: "MS4wLjABAAAAsecond" };
	setSubs([first, extra]);
	await vi.waitFor(() => expect(client.posts).toHaveBeenCalledTimes(2));
	expect(client.profile.mock.calls.map((call) => call[0])).toEqual([secUid, extra.externalId]);
	expect(context.reportPost).not.toHaveBeenCalled();
});

it("distinguishes incomplete live data from a different room without reporting a false end", async () => {
	const { start, tick, client, context, setSubs, result } = fixture();
	setSubs([
		{ externalId: secUid, features: new Set(["liveStart", "liveEnd"]), monitorsLive: true },
	]);
	const profile = {
		...user,
		live_status: 1,
		room_id_str: "89",
		room_data: { owner: { web_rid: "12" } },
	};
	client.profile.mockImplementation(() => result({ user: profile }));
	client.room.mockImplementationOnce(() =>
		result({ data: { data: [{ id_str: "89", status: 2 }] } }),
	);
	await start();
	context.reportProblem.mockClear();
	client.profile.mockImplementationOnce(() => result({ user: { ...profile, room_data: "{" } }));
	await tick();
	await tick();
	for (const room of [
		{ id_str: "90", status: 2 },
		{ id_str: "89", status: 2, owner: { sec_uid: "other" } },
		{ id_str: "89", status: 99 },
	]) {
		client.room.mockImplementationOnce(() => result({ data: { data: [room] } }));
		await tick();
	}
	expect(context.reportProblem.mock.calls.map(([issue]) => issue.message)).toEqual([
		"error.liveReference",
		"error.liveRoomMissing",
		"error.liveMismatch",
		"error.liveMismatch",
		"error.liveRoomStatus",
	]);
	expect(context.reportLive).toHaveBeenCalledTimes(1);
});

it("records a failed periodic live check for its author and clears it only when that author recovers", async () => {
	const { source, start, client, context, result } = fixture();
	await start();
	const identity = { sourceKey: "douyin", externalId: secUid };
	const issue = { externalId: secUid, code: "douyin_live" };
	client.profile.mockImplementationOnce(() => result({ user: { ...user, live_status: null } }));
	expect(await source.fetchLiveStatus(identity, signal)).toMatchObject({ ok: false });
	expect(context.reportProblem).toHaveBeenCalledWith({ ...issue, message: "error.live" });
	client.profile.mockImplementationOnce(() =>
		result({ user: { ...user, sec_uid: "other", live_status: 0 } }),
	);
	await source.fetchLiveStatus({ ...identity, externalId: "other" }, signal);
	expect(context.resolveProblem).not.toHaveBeenCalledWith(issue);
	client.profile.mockImplementationOnce(() => result({ user: { ...user, live_status: 0 } }));
	await source.fetchLiveStatus(identity, signal);
	expect(context.resolveProblem).toHaveBeenCalledWith(issue);
});

it("never combines works from two accounts when the session changes during pagination", async () => {
	const { start, tick, client, context, result, switchAccount } = fixture();
	await start();
	const first = { aweme_list: [work("2", 2)], has_more: 1, max_cursor: 1 };
	let release!: (value: Awaited<ReturnType<typeof result>>) => void;
	let observed!: AbortSignal;
	client.posts
		.mockImplementationOnce(() => result(first))
		.mockImplementationOnce((_id, _cursor, signal) => {
			observed = signal;
			return new Promise((done) => {
				release = done;
			});
		});
	const old = tick();
	await vi.waitFor(() => expect(observed).toBeDefined());
	switchAccount();
	expect(observed.aborted).toBe(true);
	release(await result({ aweme_list: [work("1", 1)], has_more: 0 }));
	await old;
	expect(context.reportPost).not.toHaveBeenCalled();
	client.posts.mockImplementationOnce(() => result({ aweme_list: [work("4", 4)], has_more: 0 }));
	await tick();
	expect(context.reportPost.mock.calls.map((call) => call[1].postId)).toEqual(["4"]);
});

it("does not claim a complete checkpoint on a missing page even when two new posts share the baseline second", async () => {
	const { start, tick, client, context, result } = fixture();
	client.posts.mockImplementationOnce(() =>
		result({ aweme_list: [work("10", 100), work("1", 80)], has_more: 0 }),
	);
	await start();
	const first = { aweme_list: [work("30", 100), work("10", 100)], has_more: 1, max_cursor: "34" };
	client.posts
		.mockImplementationOnce(() => result(first))
		.mockImplementationOnce(() => result({ status_code: 0 }));
	await tick();
	expect(context.reportPost).not.toHaveBeenCalled();
	client.posts
		.mockImplementationOnce(() => result(first))
		.mockImplementationOnce(() =>
			result({ aweme_list: [work("20", 100), work("1", 80)], has_more: 0 }),
		);
	await tick();
	expect(context.reportPost.mock.calls.map((call) => call[1].postId)).toEqual(["20", "30"]);
});
