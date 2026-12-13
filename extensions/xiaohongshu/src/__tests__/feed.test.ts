import { type ExtensionSourceContext, ok, type SourceDef } from "@bilibili-notify/extension";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { host } from "./host";
import { login, ref, signIn } from "./login";
import { creator, detail, first, moment, page, second, third } from "./notes";

const period = 10 * 60 * 1000;
beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});
function watch(source: SourceDef) {
	let ids = [creator];
	let changed = () => {};
	const context = {
		signal: new AbortController().signal,
		subscriptions: () => ids.map((externalId) => ({ externalId, features: new Set(["post"]) })),
		onSubscriptionsChanged(fn: () => void) {
			changed = fn;
			return { dispose() {} };
		},
		onDispose: vi.fn(),
		reportPost: vi.fn(),
		reportProblem: vi.fn(),
		resolveProblem: vi.fn(),
	};
	void source.start(context as unknown as ExtensionSourceContext);
	return {
		...context,
		remove() {
			ids = [];
			changed();
		},
	};
}
it("baselines without pushing, ignores edits and older pins, emits two new posts at the same time in order", async () => {
	const old = "611000001100000000000111";
	let notes = page([first]);
	const app = host(
		(url, opt) => {
			if (url.pathname.endsWith("/user_posted")) {
				if (url.searchParams.get("user_id") !== creator) throw Error();
				return notes;
			}
			if (url.pathname.endsWith("/feed")) {
				const { source_note_id: id, xsec_token } = JSON.parse(String(opt.body));
				if (xsec_token !== `${id}=`) throw Error("missing note token");
				return detail(id, moment + (id === old ? -1000 : id === first ? 0 : 1000), {
					last_update_time: moment + 9999,
				});
			}
			return login(url, opt);
		},
		undefined,
		async () => ok({ ref }),
	);
	const sub = watch(app.source);
	expect(app.fetch).not.toHaveBeenCalled();
	await signIn(app);
	expect(sub.reportPost).not.toHaveBeenCalled();
	notes = page([old, third, second, first], false, "", [old]);
	await vi.advanceTimersByTimeAsync(period);
	expect(sub.reportPost.mock.calls.map(([, r]) => r.postId)).toEqual([second, third]);
	expect(sub.reportPost).toHaveBeenCalledWith(
		creator,
		expect.objectContaining({
			post: expect.objectContaining({ title: "周末出游", images: [ref, ref] }),
		}),
	);
	notes = page([third, second, first, old]);
	await vi.advanceTimersByTimeAsync(period);
	expect(sub.reportPost).toHaveBeenCalledTimes(2);
	sub.remove();
	const calls = app.fetch.mock.calls.length;
	await vi.advanceTimersByTimeAsync(period);
	expect(app.fetch).toHaveBeenCalledTimes(calls);
	app.dispose();
});
it("keeps the previous position on truncated pagination and detail failure, then recovers without duplicates", async () => {
	let phase = 0;
	const app = host((url, opt) => {
		if (url.pathname.endsWith("/user_posted")) {
			if (!phase) return page([first]);
			if (!url.searchParams.get("cursor")) return page([third], true, "next");
			if (phase === 1) return page([second], true, "next");
			return page([second, first]);
		}
		if (url.pathname.endsWith("/feed")) {
			const noteId = JSON.parse(String(opt.body)).source_note_id;
			if (noteId === second && phase === 2) return { status: 503 };
			return detail(noteId, moment + (noteId === first ? 0 : noteId === second ? 1000 : 2000));
		}
		return login(url, opt);
	});
	await signIn(app);
	const sub = watch(app.source);
	await vi.advanceTimersByTimeAsync(0);
	for (phase = 1; phase <= 2; phase++) {
		await vi.advanceTimersByTimeAsync(period);
		expect(sub.reportProblem).toHaveBeenCalled();
		expect(sub.reportPost).not.toHaveBeenCalled();
	}
	await vi.advanceTimersByTimeAsync(period * 2);
	expect(sub.reportPost.mock.calls.map(([, r]) => r.postId)).toEqual([second, third]);
	expect(sub.resolveProblem).toHaveBeenCalledWith(expect.objectContaining({ externalId: creator }));
	await app.source.stop();
	const calls = app.fetch.mock.calls.length;
	await vi.advanceTimersByTimeAsync(period);
	expect(app.fetch).toHaveBeenCalledTimes(calls);
	app.dispose();
});

it("does not republish a baseline note that vanishes and returns with the same timestamp as the head", async () => {
	let notes = page([first, second]);
	const app = host((url, opt) => {
		if (url.pathname.endsWith("/user_posted")) return notes;
		if (url.pathname.endsWith("/feed")) return detail(JSON.parse(String(opt.body)).source_note_id);
		return login(url, opt);
	});
	await signIn(app);
	const sub = watch(app.source);
	await vi.advanceTimersByTimeAsync(0);
	notes = page([first]);
	await vi.advanceTimersByTimeAsync(period);
	notes = page([third, first, second]);
	await vi.advanceTimersByTimeAsync(period);
	expect(sub.reportPost.mock.calls.map(([, r]) => r.postId)).toEqual([third]);
	app.dispose();
});
it("stopping an in-flight check prevents a late note from reaching the host", async () => {
	let notes = page([first]);
	let finish!: () => void;
	const app = host(async (url, opt) => {
		if (url.pathname.endsWith("/user_posted")) return notes;
		if (url.pathname.endsWith("/feed")) {
			const note = JSON.parse(String(opt.body)).source_note_id;
			if (note === second)
				await new Promise<void>((done) => {
					finish = done;
				});
			return detail(note, moment + (note === second ? 1000 : 0));
		}
		return login(url, opt);
	});
	await signIn(app);
	const sub = watch(app.source);
	await vi.advanceTimersByTimeAsync(0);
	notes = page([second, first]);
	await vi.advanceTimersByTimeAsync(period);
	sub.remove();
	finish();
	await vi.advanceTimersByTimeAsync(0);
	expect(sub.reportPost).not.toHaveBeenCalled();
	expect(sub.reportProblem).not.toHaveBeenCalled();
	app.dispose();
});
