import type {
	Connection,
	Disposable,
	ImageRef,
	Logger,
	ServiceContext,
} from "@bilibili-notify/internal";
import { fail, ok } from "@bilibili-notify/internal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { fakeAdapterContext } from "../../__tests__/support/adapter-ctx.js";
import { snapshotFor } from "../../__tests__/support/connection-snapshot.js";
import { fixedLocale } from "../../__tests__/support/fixed-locale.js";
import { createOnebotAdapter } from "../onebot.js";
import { createQQOfficialAdapter, createQQSessionRegistry } from "../qq-official.js";

const REF_A = `${"a".repeat(64)}.png` as ImageRef;
const REF_B = `${"b".repeat(64)}.png` as ImageRef;
const REF_C = `${"c".repeat(64)}.png` as ImageRef;

function makeLogger(): Logger {
	return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

function makeServiceCtx(): ServiceContext {
	return {
		logger: makeLogger(),
		setTimeout(fn, ms): Disposable {
			const h = setTimeout(fn, ms);
			return { dispose: () => clearTimeout(h) };
		},
		setInterval(fn, ms): Disposable {
			const h = setInterval(fn, ms);
			return { dispose: () => clearInterval(h) };
		},
		onDispose() {},
		signal: new AbortController().signal,
		track: () => {},
	};
}

function obConnection(): Connection {
	return {
		id: "ob1",
		name: "OneBot",
		adapterKey: "onebot",
		platform: "onebot",
		platformSnapshot: snapshotFor("onebot"),
		enabled: true,
		settings: { transport: "http", baseUrl: "http://127.0.0.1:5700", timeoutMs: 3000 },
	} as unknown as Connection;
}

function qqConnection(over: Record<string, unknown> = {}): Connection {
	return {
		id: "qq1",
		name: "QQ Official",
		adapterKey: "qq-official",
		platform: "qq-official",
		platformSnapshot: snapshotFor("qq-official"),
		enabled: true,
		settings: {
			appId: "APPID",
			appSecret: "SECRET",
			sandbox: false,
			botType: "public",
			...over,
		},
	} as unknown as Connection;
}

describe("fetchDestinationAvatar", () => {
	let fetchMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("OneBot 群聊抓 p.qlogo.cn 头像并缓存、并发去重", async () => {
		const fake = fakeAdapterContext([]);
		let resolveFetch!: (val: { ok: true; ref: ImageRef }) => void;
		const fetchImage = vi.fn(
			() =>
				new Promise<{ ok: true; ref: ImageRef }>((resolve) => {
					resolveFetch = resolve;
				}),
		);
		const ctx = { ...fake.ctx, fetchImage };
		const ad = createOnebotAdapter({ logger: makeLogger(), serviceCtx: makeServiceCtx() });
		ad.start(ctx);

		const sig = new AbortController().signal;
		const p1 = ad.fetchDestinationAvatar?.(
			obConnection(),
			{ kind: "session", scope: "group", address: "123456" },
			sig,
		);
		const p2 = ad.fetchDestinationAvatar?.(
			obConnection(),
			{ kind: "session", scope: "group", address: "123456" },
			sig,
		);
		await Promise.resolve();
		expect(fetchImage).toHaveBeenCalledTimes(1);
		expect(fetchImage).toHaveBeenCalledWith(
			"https://p.qlogo.cn/gh/123456/123456/100/",
			expect.objectContaining({ signal: ctx.signal }),
		);
		resolveFetch(ok({ ref: REF_A }));
		expect(await p1).toEqual({ ok: true, avatar: REF_A });
		expect(await p2).toEqual({ ok: true, avatar: REF_A });

		// 二次读取命中缓存
		expect(
			await ad.fetchDestinationAvatar?.(
				obConnection(),
				{ kind: "session", scope: "group", address: "123456" },
				sig,
			),
		).toEqual({ ok: true, avatar: REF_A });
		expect(fetchImage).toHaveBeenCalledTimes(1);

		ad.stop();
	});

	it("OneBot 私聊抓 q1.qlogo.cn 头像", async () => {
		const fake = fakeAdapterContext([]);
		const fetchImage = vi.fn(async () => ok({ ref: REF_B }));
		const ad = createOnebotAdapter({ logger: makeLogger(), serviceCtx: makeServiceCtx() });
		ad.start({ ...fake.ctx, fetchImage });

		const res = await ad.fetchDestinationAvatar?.(
			obConnection(),
			{ kind: "session", scope: "private", address: "654321" },
			new AbortController().signal,
		);
		expect(fetchImage).toHaveBeenCalledWith(
			"https://q1.qlogo.cn/g?b=qq&nk=654321&s=100",
			expect.anything(),
		);
		expect(res).toEqual({ ok: true, avatar: REF_B });
		ad.stop();
	});

	it("OneBot 非法地址或抓图失败优雅返回无头像", async () => {
		const fake = fakeAdapterContext([]);
		const fetchImage = vi.fn(async () => fail("unavailable", "boom"));
		const ad = createOnebotAdapter({ logger: makeLogger(), serviceCtx: makeServiceCtx() });
		ad.start({ ...fake.ctx, fetchImage });

		const bad = await ad.fetchDestinationAvatar?.(
			obConnection(),
			{ kind: "session", scope: "group", address: "not-a-number" },
			new AbortController().signal,
		);
		expect(bad).toEqual({ ok: true });
		expect(fetchImage).not.toHaveBeenCalled();

		const failedFetch = await ad.fetchDestinationAvatar?.(
			obConnection(),
			{ kind: "session", scope: "group", address: "987654" },
			new AbortController().signal,
		);
		expect(failedFetch).toEqual({ ok: true });
		expect(fetchImage).toHaveBeenCalledTimes(1);
		ad.stop();
	});

	it("QQ 官方私聊抓 qqapp 头像并缓存，失败回退无头像", async () => {
		const fake = fakeAdapterContext([]);
		const fetchImage = vi
			.fn()
			.mockResolvedValueOnce(ok({ ref: REF_A }))
			.mockResolvedValueOnce(fail("not_found", "404"));
		const ad = createQQOfficialAdapter({
			logger: makeLogger(),
			serviceCtx: makeServiceCtx(),
			registry: createQQSessionRegistry(),
			locale: fixedLocale(),
		});
		ad.start({ ...fake.ctx, fetchImage });

		const sig = new AbortController().signal;
		const hit1 = await ad.fetchDestinationAvatar?.(
			qqConnection(),
			{ kind: "session", scope: "private", address: "OPENID_1" },
			sig,
		);
		const hit2 = await ad.fetchDestinationAvatar?.(
			qqConnection(),
			{ kind: "session", scope: "private", address: "OPENID_1" },
			sig,
		);
		expect(hit1).toEqual({ ok: true, avatar: REF_A });
		expect(hit2).toEqual({ ok: true, avatar: REF_A });
		expect(fetchImage).toHaveBeenCalledTimes(1);
		expect(fetchImage).toHaveBeenCalledWith(
			"https://q.qlogo.cn/qqapp/APPID/OPENID_1/100",
			expect.anything(),
		);

		const miss = await ad.fetchDestinationAvatar?.(
			qqConnection(),
			{ kind: "session", scope: "private", address: "OPENID_2" },
			sig,
		);
		expect(miss).toEqual({ ok: true });
		ad.stop();
	});

	it("QQ 官方群聊不请求网络或抓图，直接回无头像", async () => {
		const fake = fakeAdapterContext([]);
		const fetchImage = vi.fn();
		const ad = createQQOfficialAdapter({
			logger: makeLogger(),
			serviceCtx: makeServiceCtx(),
			registry: createQQSessionRegistry(),
			locale: fixedLocale(),
		});
		ad.start({ ...fake.ctx, fetchImage });

		const res = await ad.fetchDestinationAvatar?.(
			qqConnection(),
			{ kind: "session", scope: "group", address: "GROUP_OPENID" },
			new AbortController().signal,
		);
		expect(res).toEqual({ ok: true });
		expect(fetchImage).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
		ad.stop();
	});

	it("QQ 官方频道按 parentAddress 读频道图标，缺图标或缺 parentAddress 时回无头像", async () => {
		fetchMock.mockImplementation(async (target: URL) => {
			const url = String(target);
			if (url.includes("getAppAccessToken"))
				return new Response(JSON.stringify({ access_token: "TKN", expires_in: 7200 }), {
					status: 200,
				});
			if (url.endsWith("/users/@me/guilds"))
				return new Response(
					JSON.stringify([
						{ id: "g1", name: "频道一", icon: "https://cdn.example.com/guild1.png" },
						{ id: "g2", name: "频道二" },
					]),
					{ status: 200 },
				);
			return new Response(null, { status: 404 });
		});
		const fake = fakeAdapterContext([]);
		const fetchImage = vi.fn(async () => ok({ ref: REF_C }));
		const ad = createQQOfficialAdapter({
			logger: makeLogger(),
			serviceCtx: makeServiceCtx(),
			registry: createQQSessionRegistry(),
			locale: fixedLocale(),
		});
		ad.start({ ...fake.ctx, fetchImage });

		const sig = new AbortController().signal;
		const missingParent = await ad.fetchDestinationAvatar?.(
			qqConnection(),
			{ kind: "session", scope: "channel", address: "ch1" },
			sig,
		);
		expect(missingParent).toEqual({ ok: true });
		expect(fetchMock).not.toHaveBeenCalled();

		const guildHit = await ad.fetchDestinationAvatar?.(
			qqConnection(),
			{ kind: "session", scope: "channel", address: "ch1", parentAddress: "g1" },
			sig,
		);
		expect(guildHit).toEqual({ ok: true, avatar: REF_C });
		expect(fetchImage).toHaveBeenCalledWith(
			"https://cdn.example.com/guild1.png",
			expect.anything(),
		);

		const noIcon = await ad.fetchDestinationAvatar?.(
			qqConnection(),
			{ kind: "session", scope: "channel", address: "ch2", parentAddress: "g2" },
			sig,
		);
		expect(noIcon).toEqual({ ok: true });
		ad.stop();
	});

	it("stop() 清空缓存并让后续请求返回 unavailable", async () => {
		const fake = fakeAdapterContext([]);
		const fetchImage = vi.fn(async () => ok({ ref: REF_A }));

		const ob = createOnebotAdapter({ logger: makeLogger(), serviceCtx: makeServiceCtx() });
		ob.start({ ...fake.ctx, fetchImage });
		expect(
			await ob.fetchDestinationAvatar?.(
				obConnection(),
				{ kind: "session", scope: "group", address: "123" },
				new AbortController().signal,
			),
		).toEqual({ ok: true, avatar: REF_A });
		ob.stop();
		expect(
			await ob.fetchDestinationAvatar?.(
				obConnection(),
				{ kind: "session", scope: "group", address: "123" },
				new AbortController().signal,
			),
		).toMatchObject({ ok: false, code: "unavailable" });

		const qq = createQQOfficialAdapter({
			logger: makeLogger(),
			serviceCtx: makeServiceCtx(),
			registry: createQQSessionRegistry(),
			locale: fixedLocale(),
		});
		qq.start({ ...fake.ctx, fetchImage });
		expect(
			await qq.fetchDestinationAvatar?.(
				qqConnection(),
				{ kind: "session", scope: "private", address: "U1" },
				new AbortController().signal,
			),
		).toEqual({ ok: true, avatar: REF_A });
		qq.stop();
		expect(
			await qq.fetchDestinationAvatar?.(
				qqConnection(),
				{ kind: "session", scope: "private", address: "U1" },
				new AbortController().signal,
			),
		).toMatchObject({ ok: false, code: "unavailable" });
	});

	it("瞬时失败与未中止异常不写负缓存，永久缺失结果（not_found）才写负缓存", async () => {
		const fake = fakeAdapterContext([]);
		const fetchImage = vi
			.fn()
			.mockResolvedValueOnce(fail("unavailable", "transient 503"))
			.mockResolvedValueOnce(fail("timeout", "transient timeout"))
			.mockResolvedValueOnce(fail("rate_limited", "429"))
			.mockRejectedValueOnce(new Error("socket reset"))
			.mockResolvedValueOnce(ok({ ref: REF_C }));
		const ad = createOnebotAdapter({ logger: makeLogger(), serviceCtx: makeServiceCtx() });
		ad.start({ ...fake.ctx, fetchImage });

		const sig = new AbortController().signal;
		for (let i = 0; i < 4; i++) {
			expect(
				await ad.fetchDestinationAvatar?.(
					obConnection(),
					{ kind: "session", scope: "group", address: "555666" },
					sig,
				),
			).toEqual({ ok: true });
		}
		expect(
			await ad.fetchDestinationAvatar?.(
				obConnection(),
				{ kind: "session", scope: "group", address: "555666" },
				sig,
			),
		).toEqual({ ok: true, avatar: REF_C });
		expect(fetchImage).toHaveBeenCalledTimes(5);

		// 确定性缺失 (not_found) 应进入负缓存，短时间内不重复打远端
		const fetchNotFound = vi.fn().mockResolvedValueOnce(fail("not_found", "404"));
		ad.stop();
		const ad2 = createOnebotAdapter({ logger: makeLogger(), serviceCtx: makeServiceCtx() });
		ad2.start({ ...fake.ctx, fetchImage: fetchNotFound });
		expect(
			await ad2.fetchDestinationAvatar?.(
				obConnection(),
				{ kind: "session", scope: "group", address: "777888" },
				sig,
			),
		).toEqual({ ok: true });
		expect(
			await ad2.fetchDestinationAvatar?.(
				obConnection(),
				{ kind: "session", scope: "group", address: "777888" },
				sig,
			),
		).toEqual({ ok: true });
		expect(fetchNotFound).toHaveBeenCalledTimes(1);
		ad2.stop();
	});
});
