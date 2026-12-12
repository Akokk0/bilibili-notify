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
