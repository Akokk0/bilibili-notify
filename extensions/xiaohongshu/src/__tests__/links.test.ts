import { type ExtensionContext, ok } from "@bilibili-notify/extension";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { host } from "./host";
import { avatar, login, ref, signIn } from "./login";
import { creator, detail, first, moment, photo, second, thumb } from "./notes";

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});
const caller = new AbortController().signal;
const url = `https://www.xiaohongshu.com/explore/${first}`;
it("resolves a note share without downloading images until the card is requested", async () => {
	const media = vi.fn<ExtensionContext["fetchImage"]>(async () => ok({ ref }));
	const app = host(
		(u, opt) => {
			if (u.hostname === "xhslink.com")
				return {
					status: 302,
					headers: { location: `${url}?xsec_token=n-1%3D&xsec_source=pc_share` },
				};
			if (!u.pathname.endsWith("/feed")) return login(u, opt);
			const body = JSON.parse(String(opt.body));
			if (
				body.source_note_id !== first ||
				body.xsec_token !== "n-1=" ||
				body.xsec_source !== "pc_share"
			)
				throw Error();
			return detail(first);
		},
		undefined,
		media,
	);
	await signIn(app);
	media.mockClear();
	const note = await app.source.resolveLink?.("https://xhslink.com/a/bb", caller);
	expect(note).toMatchObject({
		ok: true,
		postId: first,
		url,
		post: {
			creator: { name: "小山" },
			text: "登山\n#周末 一起走",
			title: "周末出游",
			publishedAt: new Date(moment).toISOString(),
			stats: { likes: 12000, comments: 30, saves: 0 },
		},
	});
	if (!note?.ok) throw Error();
	expect(note.post.stats).not.toHaveProperty("shares");
	expect(note.post.richText?.map((v) => v.text).join("")).toBe(note.post.text);
	expect(note.post.richText).toContainEqual({ kind: "topic", name: "周末", text: "#周末" });
	expect(media).not.toHaveBeenCalled();
	expect(await note.prepareForCard?.(caller)).toMatchObject({
		postId: first,
		post: { creator: { avatar: ref }, images: [ref, ref] },
	});
	expect(media.mock.calls.map(([url]) => url)).toEqual([avatar, thumb, photo]);
	app.dispose();
});
it("uses video cover and duration, checks the link and author, and cancels delayed downloads on logout", async () => {
	let reply = detail(first, moment, {
		type: "video",
		video: { media: { video: { duration: 32 } } },
	});
	const app = host(
		(u, opt) => (u.pathname.endsWith("/feed") ? reply : login(u, opt)),
		undefined,
		async () => ok({ ref }),
	);
	await signIn(app);
	const read = (path: string) =>
		app.source.resolveLink?.(`https://www.xiaohongshu.com${path}`, caller);
	const note = await read(`/discovery/item/${first}`);
	if (!note?.ok) throw Error("no note");
	const card = await note.prepareForCard?.(caller);
	expect(card).toMatchObject({
		post: { video: { cover: ref, title: "周末出游", durationSec: 32 } },
	});
	expect(note.post).not.toHaveProperty("title");
	expect(note.post).not.toHaveProperty("images");
	expect((await read(`/user/profile/${creator}`))?.ok).toBe(false);
	expect((await read(`/user/profile/${second}/${first}`))?.ok).toBe(false);
	reply = detail(second);
	expect((await read(`/explore/${first}`))?.ok).toBe(false);
	reply = detail(first, 0);
	expect((await read(`/explore/${first}`))?.ok).toBe(false);
	await app.auth.logout();
	expect((await note.prepareForCard?.(caller))?.ok).toBe(false);
	app.dispose();
});

it.each([
	[429, "rate_limited"],
	[503, "unavailable"],
] as const)("preserves HTTP %s when a short link cannot redirect", async (status, code) => {
	const app = host(() => ({ status }));
	expect(await app.source.resolveLink?.("https://xhslink.com/a/bb", caller)).toMatchObject({
		ok: false,
		code,
		upstreamCode: status,
	});
	app.dispose();
});
