import {
	fail,
	type FeatureKey,
	type Identity,
	type ImageRef,
	type Json,
	type KeyValueStore,
	ok,
	type Result,
} from "@bilibili-notify/internal";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { deferred } from "../../__tests__/support/track-context.js";
import { LOOKUP_TIMEOUT_MS } from "../../integrations/lookup-timeout.js";
import { makeLogger } from "../../subscriptions/__tests__/fixtures.js";
import { type Api, RiskControlError } from "../api/index.js";
import { createProfileFetcher, type ProfileFetcherDeps } from "../profile.js";

const UID = "42";
const IDENTITY: Identity = { sourceKey: "bilibili", externalId: UID };
const AVATAR_REF = `${"a".repeat(64)}.webp` as ImageRef;
const AVATAR_URL = "https://i0.hdslb.com/bfs/face/a.jpg";
const CARD = {
	mid: UID,
	name: "阿甲",
	face: AVATAR_URL,
	sign: "简介",
	fans: 123,
	attention: 0,
	level_info: { current_level: 1 },
	official: { role: 0, title: "", type: -1 },
	vip: {
		type: 0,
		status: 0,
		vipStatus: 0,
		label: { text: "", img_label_uri_hans_static: "" },
	},
};

function setup() {
	let now = 1_000;
	const fetchUserCard = vi.fn<Api["fetchUserCard"]>(async () =>
		ok({
			data: {
				card: CARD,
				space: { s_img: "", l_img: "" },
				like_num: 0,
			},
		}),
	);
	const values = new Map<string, Json>();
	const state: Pick<KeyValueStore, "get" | "set" | "delete"> = {
		get<T extends Json>(key: string): T | undefined {
			return values.get(key) as T | undefined;
		},
		set: vi.fn(async (key: string, value: Json): Promise<Result> => {
			values.set(key, value);
			return ok();
		}),
		delete: vi.fn(async (key: string): Promise<Result> => {
			values.delete(key);
			return ok();
		}),
	};
	const fetchImage = vi.fn<ProfileFetcherDeps["images"]["fetchImage"]>(async () =>
		ok({ ref: AVATAR_REF }),
	);
	const problems = { reportRisk: vi.fn(), resolveRisk: vi.fn() };
	const logger = makeLogger();
	const roster = new Set([UID]);
	const features = new Set<FeatureKey>();
	const fetchUpDetails = vi.fn<Api["fetchUpDetails"]>();
	const refreshRoomProfile = vi.fn<ProfileFetcherDeps["refreshRoomProfile"]>(async () => ok());
	const fetcher = createProfileFetcher({
		signal: new AbortController().signal,
		refreshRoomProfile,
		api: { fetchUserCard, fetchUpDetails },
		problems,
		state,
		images: { fetchImage },
		logger,
		subscriptions: () => [...roster].map((externalId) => ({ externalId, features })),
		now: () => now,
		setTimeout: (fn, ms) => {
			const timer = setTimeout(() => {
				now += ms;
				fn();
			}, ms);
			return { dispose: () => clearTimeout(timer) };
		},
	});
	return {
		features,
		fetchUpDetails,
		refreshRoomProfile,
		fetcher,
		fetchUserCard,
		fetchImage,
		problems,
		logger,
		roster,
		values,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe("createProfileFetcher", () => {
	it("从用户卡拉出名字、头像引用、简介和粉丝数", async () => {
		const h = setup();

		const result = await h.fetcher.fetchProfile(IDENTITY, new AbortController().signal);

		expect(result).toEqual(ok({ name: "阿甲", avatar: AVATAR_REF, bio: "简介", followers: 123 }));
		expect(h.fetchUserCard).toHaveBeenCalledWith(UID, expect.any(AbortSignal));
	});

	it("显式空签名用于清除旧值，无效粉丝数仍省略", async () => {
		const h = setup();
		h.fetchUserCard.mockResolvedValueOnce(
			ok({
				data: {
					card: { ...CARD, sign: "", fans: -1 },
					space: { s_img: "", l_img: "" },
					like_num: 0,
				},
			}),
		);

		const result = await h.fetcher.fetchProfile(IDENTITY, new AbortController().signal);

		expect(result).toEqual(ok({ name: "阿甲", avatar: AVATAR_REF, bio: "" }));
	});

	it("卡片名字为空时回 unavailable", async () => {
		const h = setup();
		h.fetchUserCard.mockResolvedValueOnce(
			ok({
				data: {
					card: { ...CARD, name: "", face: AVATAR_URL, sign: "", fans: 1 },
					space: { s_img: "", l_img: "" },
					like_num: 0,
				},
			}),
		);

		const result = await h.fetcher.fetchProfile(IDENTITY, new AbortController().signal);

		expect(result).toMatchObject({ ok: false, code: "unavailable" });
	});

	it("查无此人原样交回 not_found", async () => {
		const h = setup();
		const missing = fail("not_found", "查无此人", { upstreamCode: -404 });
		h.fetchUserCard.mockResolvedValueOnce(missing);

		const result = await h.fetcher.fetchProfile(IDENTITY, new AbortController().signal);

		expect(result).toBe(missing);
	});

	it("撞风控后 5 分钟内不出网;窗口过了再试,成功后清风控", async () => {
		const h = setup();
		h.fetchUserCard.mockResolvedValueOnce(fail("rate_limited", "风控", { upstreamCode: -352 }));
		const signal = new AbortController().signal;

		expect(await h.fetcher.fetchProfile(IDENTITY, signal)).toMatchObject({
			ok: false,
			code: "rate_limited",
		});
		expect(h.problems.reportRisk).toHaveBeenCalledWith("profile", { notify: false });

		h.advance(5 * 60_000 - 1);
		expect(await h.fetcher.fetchProfile(IDENTITY, signal)).toMatchObject({
			ok: false,
			code: "rate_limited",
		});
		expect(h.fetchUserCard).toHaveBeenCalledTimes(1);

		h.advance(1);
		expect(await h.fetcher.fetchProfile(IDENTITY, signal)).toMatchObject({ ok: true });
		expect(h.fetchUserCard).toHaveBeenCalledTimes(2);
		expect(h.problems.resolveRisk).toHaveBeenCalledWith("profile");
	});

	it("头像地址没变且状态里有引用:不抓图,直接交状态里的引用", async () => {
		const h = setup();
		h.values.set("profile:42", { avatarUrl: AVATAR_URL, avatar: AVATAR_REF });

		const result = await h.fetcher.fetchProfile(IDENTITY, new AbortController().signal);

		expect(result).toMatchObject({ ok: true, avatar: AVATAR_REF });
		expect(h.fetchImage).not.toHaveBeenCalled();
	});

	it("粉丝牌查询撞 HTTP 412 时仍交用户卡和旧牌名，随后整轮退避且不清掉风控", async () => {
		vi.useFakeTimers();
		const h = setup();
		h.features.add("fanClubName");
		h.values.set("profile:42", { fanClubName: "甲牌" });
		h.fetchUpDetails.mockRejectedValueOnce(new RiskControlError("HTTP 412"));
		const signal = new AbortController().signal;
		const first = h.fetcher.fetchProfile(IDENTITY, signal);
		await vi.advanceTimersByTimeAsync(200);
		expect(await first).toMatchObject({
			ok: true,
			name: "阿甲",
			fanClubName: "甲牌",
			fanClubNameFromCache: true,
		});
		expect(h.problems.reportRisk).toHaveBeenCalledWith("profile", { notify: false });
		expect(h.problems.resolveRisk).not.toHaveBeenCalled();
		h.advance(5 * 60_000 - 1);
		expect(await h.fetcher.fetchProfile({ ...IDENTITY, externalId: "43" }, signal)).toEqual(
			fail("rate_limited", "HTTP 412"),
		);
		expect(h.fetchUserCard).toHaveBeenCalledTimes(1);
	});

	it("粉丝牌业务风控码和原话用于后续退避", async () => {
		vi.useFakeTimers();
		const h = setup();
		h.features.add("fanClubName");
		h.fetchUpDetails.mockResolvedValueOnce({
			code: -509,
			message: "请求太频繁",
			data: {},
		} as Awaited<ReturnType<Api["fetchUpDetails"]>>);
		const signal = new AbortController().signal;
		const first = h.fetcher.fetchProfile(IDENTITY, signal);
		await vi.advanceTimersByTimeAsync(200);
		expect(await first).toMatchObject({ ok: true, name: "阿甲" });
		h.advance(200);
		expect(await h.fetcher.fetchProfile({ ...IDENTITY, externalId: "43" }, signal)).toEqual(
			fail("rate_limited", "请求太频繁", { upstreamCode: -509 }),
		);
	});

	it("头像地址变了:抓新图并换掉状态里的两格", async () => {
		const h = setup();
		const oldRef = `${"b".repeat(64)}.webp` as ImageRef;
		h.values.set("profile:42", {
			avatarUrl: "https://i0.hdslb.com/bfs/face/old.jpg",
			avatar: oldRef,
		});
		const newRef = `${"c".repeat(64)}.webp` as ImageRef;
		h.fetchImage.mockResolvedValueOnce(ok({ ref: newRef }));

		const result = await h.fetcher.fetchProfile(IDENTITY, new AbortController().signal);

		expect(result).toMatchObject({ ok: true, avatar: newRef });
		expect(h.values.get("profile:42")).toEqual({ avatarUrl: AVATAR_URL, avatar: newRef });
	});

	it("抓不到头像时名字照交、结果不带 avatar", async () => {
		const h = setup();
		h.fetchImage.mockResolvedValueOnce(fail("unavailable", "图床不通"));

		const result = await h.fetcher.fetchProfile(IDENTITY, new AbortController().signal);

		expect(result).toMatchObject({ ok: true, name: "阿甲" });
		expect(result).not.toHaveProperty("avatar");
	});

	it("开启头像提醒时新图抓取失败只交版本，保留旧缓存，之后换 CDN 和签名仍识别为同一版", async () => {
		const h = setup();
		h.features.add("profileAvatar");
		const cached = { avatar: AVATAR_REF, avatarUrl: "https://i0.hdslb.com/bfs/face/old.jpg" };
		h.values.set("profile:42", cached);
		h.fetchImage.mockResolvedValueOnce(fail("unavailable", "图床不通"));
		const signal = new AbortController().signal;

		const failed = await h.fetcher.fetchProfile(IDENTITY, signal);
		expect(failed).toMatchObject({
			ok: true,
			avatarRevision: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		expect(failed).not.toHaveProperty("avatar");
		expect(h.values.get("profile:42")).toEqual(cached);

		h.advance(200);
		const face = "https://i2.hdslb.com/bfs/face/a.jpg?token=secret#hash";
		h.fetchUserCard.mockResolvedValueOnce(
			ok({
				data: { card: { ...CARD, face }, space: { s_img: "", l_img: "" }, like_num: 0 },
			}),
		);
		const nextRef = `${"c".repeat(64)}.webp` as ImageRef;
		h.fetchImage.mockResolvedValueOnce(ok({ ref: nextRef }));
		const recovered = await h.fetcher.fetchProfile(IDENTITY, signal);
		expect(recovered).toMatchObject({
			ok: true,
			avatar: nextRef,
			avatarRevision: failed.ok && failed.avatarRevision,
		});
		expect(h.values.get("profile:42")).toEqual({ avatar: nextRef, avatarUrl: face });
	});

	it("用户卡耗去大部分时限时跳过附加查询，头像也在宿主超时前收手", async () => {
		vi.useFakeTimers();
		const h = setup();
		h.features.add("liveTitle").add("fanClubName").add("profileAvatar");
		const pending = deferred<Result<{ ref: ImageRef }>>();
		h.fetchImage.mockReturnValueOnce(pending.promise);
		const card = deferred<Awaited<ReturnType<Api["fetchUserCard"]>>>();
		h.fetchUserCard.mockReturnValueOnce(card.promise);
		const received = vi.fn();
		void h.fetcher.fetchProfile(IDENTITY, new AbortController().signal).then(received);
		await vi.advanceTimersByTimeAsync(13_500);
		h.advance(13_500);
		card.resolve(ok({ data: { card: CARD, space: { s_img: "", l_img: "" }, like_num: 0 } }));
		await vi.advanceTimersByTimeAsync(1_499);
		expect(received).toHaveBeenCalledWith(
			expect.objectContaining({ ok: true, name: "阿甲", avatarRevision: expect.any(String) }),
		);
		expect(h.refreshRoomProfile).not.toHaveBeenCalled();
		expect(h.fetchUpDetails).not.toHaveBeenCalled();
		expect(h.fetchImage.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
		pending.resolve(ok({ ref: AVATAR_REF }));
		await vi.advanceTimersByTimeAsync(0);
		expect(h.values.get("profile:42")).not.toHaveProperty("avatar");
	});

	it("名单外的人照交资料,但不抓头像、也不写状态", async () => {
		const h = setup();
		h.roster.delete(UID);

		const result = await h.fetcher.fetchProfile(IDENTITY, new AbortController().signal);

		expect(result).toEqual(ok({ name: "阿甲", bio: "简介", followers: 123 }));
		expect(h.fetchImage).not.toHaveBeenCalled();
		expect(h.values.has("profile:42")).toBe(false);
	});

	it("状态里记了粉丝牌名时一并交回", async () => {
		const h = setup();
		h.values.set("profile:42", { fanClubName: "甲牌" });

		const result = await h.fetcher.fetchProfile(IDENTITY, new AbortController().signal);

		expect(result).toMatchObject({ ok: true, fanClubName: "甲牌" });
		expect(h.fetchUpDetails).not.toHaveBeenCalled();
	});

	it("三项房间资料共用一次刷新，失败不影响用户卡，关闭后不再请求", async () => {
		vi.useFakeTimers();
		const h = setup();
		h.features.add("liveTitle").add("liveArea").add("liveCover");
		h.refreshRoomProfile.mockRejectedValueOnce(new Error("timeout"));
		const signal = new AbortController().signal;
		const request = h.fetcher.fetchProfile(IDENTITY, signal);
		await vi.advanceTimersByTimeAsync(200);
		expect(await request).toMatchObject({ ok: true, name: "阿甲" });
		expect(h.refreshRoomProfile).toHaveBeenCalledWith(
			UID,
			expect.any(AbortSignal),
			expect.any(AbortSignal),
		);
		h.features.clear();
		h.advance(200);
		await h.fetcher.fetchProfile(IDENTITY, signal);
		expect(h.refreshRoomProfile).toHaveBeenCalledTimes(1);
		expect(h.fetchUpDetails).not.toHaveBeenCalled();
	});
	it("用户卡临时失败仍查房间，触发风控后停止请求", async () => {
		vi.useFakeTimers();
		const h = setup();
		h.features.add("liveTitle");
		h.fetchUserCard
			.mockRejectedValueOnce(new Error("timeout"))
			.mockResolvedValueOnce(fail("rate_limited", "stop"));
		const signal = new AbortController().signal;
		const request = h.fetcher.fetchProfile(IDENTITY, signal);
		await vi.advanceTimersByTimeAsync(200);
		expect(await request).toMatchObject({ ok: false, code: "unavailable" });
		expect(h.refreshRoomProfile).toHaveBeenCalledTimes(1);
		h.advance(200);
		expect(await h.fetcher.fetchProfile(IDENTITY, signal)).toMatchObject({
			ok: false,
			code: "rate_limited",
		});
		expect(h.refreshRoomProfile).toHaveBeenCalledTimes(1);
	});
	it("房间资料风控时跳过粉丝牌、保留有效用户卡，后续用户共用退避", async () => {
		vi.useFakeTimers();
		const h = setup();
		h.features.add("liveTitle").add("fanClubName");
		const limited = fail("rate_limited", "风控", { upstreamCode: -799 });
		h.refreshRoomProfile.mockResolvedValueOnce(limited);
		const signal = new AbortController().signal;
		const first = h.fetcher.fetchProfile(IDENTITY, signal);
		await vi.advanceTimersByTimeAsync(400);
		expect(await first).toMatchObject({ ok: true, name: "阿甲" });
		expect(h.fetchUpDetails).not.toHaveBeenCalled();
		expect(h.problems.reportRisk).toHaveBeenCalledWith("profile", { notify: false });
		expect(h.problems.resolveRisk).not.toHaveBeenCalled();
		expect(await h.fetcher.fetchProfile({ ...IDENTITY, externalId: "43" }, signal)).toEqual(
			limited,
		);
	});
	it("房间和粉丝牌都无响应时中止两次查询，在宿主超时前交用户卡和旧牌名", async () => {
		vi.useFakeTimers();
		const h = setup();
		h.features.add("liveTitle").add("fanClubName");
		h.values.set("profile:42", { fanClubName: "甲牌" });
		const room = deferred<Result>();
		const fan = deferred<Awaited<ReturnType<Api["fetchUpDetails"]>>>();
		h.refreshRoomProfile.mockReturnValueOnce(room.promise);
		h.fetchUpDetails.mockReturnValueOnce(fan.promise);
		const host = new AbortController();
		const received = vi.fn();
		void h.fetcher.fetchProfile(IDENTITY, host.signal).then(received);
		await vi.advanceTimersByTimeAsync(LOOKUP_TIMEOUT_MS - 1);
		expect(received).toHaveBeenCalledWith(
			expect.objectContaining({ ok: true, name: "阿甲", fanClubName: "甲牌" }),
		);
		expect(h.refreshRoomProfile.mock.calls[0]?.[1].aborted).toBe(true);
		expect(h.fetchUpDetails.mock.calls[0]?.[1]?.aborted).toBe(true);
		expect(host.signal.aborted).toBe(false);
		expect(vi.getTimerCount()).toBe(0);

		room.resolve(fail("rate_limited", "迟到的风控"));
		fan.reject(new RiskControlError("HTTP 412"));
		await vi.advanceTimersByTimeAsync(0);
		expect(h.problems.reportRisk).not.toHaveBeenCalled();
	});
	it("仅开粉丝牌名时按 UID 刷新，查询失败或空值不清掉已有名称", async () => {
		vi.useFakeTimers();
		const h = setup();
		h.features.add("fanClubName");
		const response = (medal_name: string) =>
			({ code: 0, data: { medal_name } }) as Awaited<ReturnType<Api["fetchUpDetails"]>>;
		h.fetchUpDetails
			.mockResolvedValueOnce(response("甲牌"))
			.mockResolvedValueOnce(response("乙牌"))
			.mockRejectedValueOnce(new Error("timeout"))
			.mockResolvedValueOnce(response(""));
		for (const name of ["甲牌", "乙牌", "乙牌", "乙牌"]) {
			h.advance(200);
			const result = h.fetcher.fetchProfile(IDENTITY, new AbortController().signal);
			await vi.advanceTimersByTimeAsync(200);
			expect(await result).toMatchObject({ ok: true, name: "阿甲", fanClubName: name });
		}
		expect(h.fetchUpDetails).toHaveBeenCalledTimes(4);
		expect(h.fetchUpDetails).toHaveBeenCalledWith(UID, expect.any(AbortSignal));
	});

	it("两次出网不足 200ms 时先等;等待期间 signal 中止就不出网", async () => {
		vi.useFakeTimers();
		const h = setup();
		await h.fetcher.fetchProfile(IDENTITY, new AbortController().signal);

		const controller = new AbortController();
		const second = h.fetcher.fetchProfile(IDENTITY, controller.signal);
		await Promise.resolve();
		expect(h.fetchUserCard).toHaveBeenCalledTimes(1);

		controller.abort();
		await expect(second).resolves.toMatchObject({ ok: false, code: "unavailable" });
		await vi.advanceTimersByTimeAsync(200);
		expect(h.fetchUserCard).toHaveBeenCalledTimes(1);

		const third = h.fetcher.fetchProfile(IDENTITY, new AbortController().signal);
		await vi.advanceTimersByTimeAsync(200);
		await expect(third).resolves.toMatchObject({ ok: true });
		expect(h.fetchUserCard).toHaveBeenCalledTimes(2);
	});

	it("取卡拉请求抛错时回 unavailable、原话进 message,并记 warn", async () => {
		const h = setup();
		h.fetchUserCard.mockRejectedValueOnce(new Error("connect refused"));

		const result = await h.fetcher.fetchProfile(IDENTITY, new AbortController().signal);

		expect(result).toEqual(fail("unavailable", "connect refused"));
		expect(h.logger.warn).toHaveBeenCalled();
	});
});
