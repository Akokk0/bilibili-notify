import {
	type ExtensionContext,
	type ExtensionPostReport,
	type ExtensionSourceContext,
	fail,
	ok,
	type Result,
} from "@bilibili-notify/extension";
import type { Account } from "./account";
import { id, row, str } from "./client";
import { type Note, readNote, renderNote, timestamp } from "./notes";

interface Baseline {
	time: number;
	// A pin can move above the boundary. Remember which items were already on the page,
	// and which ones actually marked the start of the chronological list.
	seen: Set<string>;
	regular: Set<string>;
	boundaryIds: Set<string>;
}
interface Watch {
	life: AbortController;
	baseline?: Baseline;
}

async function scan(
	ctx: ExtensionContext,
	account: Account,
	author: string,
	previous: Baseline | undefined,
	signal: AbortSignal,
): Promise<Result<{ baseline: Baseline; reports: ExtensionPostReport[] }>> {
	const incomplete = () => fail("unavailable", ctx.i18n.t("feed.incomplete"));
	let cursor = "";
	const visited = new Set<string>();
	const seen = new Set<string>();
	const regular = new Set<string>();
	let time = previous?.time ?? 0;
	const boundaryIds = new Set(previous?.boundaryIds);
	const notes: Note[] = [];
	let reached = false;
	for (let page = 0; page < 10; page++) {
		if (visited.has(cursor)) return incomplete();
		visited.add(cursor);
		const read = await account.query(
			{
				op: "v1/user_posted",
				query: {
					user_id: author,
					num: "30",
					cursor,
					image_formats: "jpg,webp,avif",
					xsec_token: "",
					xsec_source: "",
				},
			},
			signal,
		);
		if (!read.ok) return read;
		const { notes: list, has_more: more } = read.data;
		if (!Array.isArray(list) || typeof more !== "boolean" || (more && !list.length))
			return incomplete();
		for (const raw of list) {
			const item = row(raw);
			const noteId = id(item.note_id);
			const uid = row(item.user).user_id;
			if (!noteId || (uid !== undefined && id(uid) !== author)) return incomplete();
			if (seen.has(noteId)) continue;
			seen.add(noteId);
			const pin = row(item.interact_info).sticky ?? item.is_pinned ?? item.is_top;
			const pinned = pin === true || pin === 1;
			// On first observation only the leading regular note and pins need a timestamp.
			const head = !regular.size && !pinned;
			if (!pinned) regular.add(noteId);
			if (!previous && !head && !pinned) continue;
			if (previous?.seen.has(noteId) || previous?.boundaryIds.has(noteId)) {
				if (!pinned && previous.regular.has(noteId)) reached = true;
				continue;
			}
			const listed = timestamp(item.time);
			if (listed && previous && listed < previous.time) {
				if (!pinned) reached = true;
				continue;
			}
			let published = listed;
			if (previous || !published) {
				const detail = await readNote(
					ctx,
					account,
					{ noteId, token: str(item.xsec_token), source: "pc_user", author },
					signal,
				);
				if (!detail.ok) return detail;
				published = detail.note.time;
				if (previous) {
					if (published >= previous.time) notes.push(detail.note);
					else if (!pinned) reached = true;
				}
			}
			if (published > time) {
				time = published;
				boundaryIds.clear();
			}
			if (published === time) boundaryIds.add(noteId);
		}
		if (!more || reached || (!previous && regular.size > 0)) {
			const reports: ExtensionPostReport[] = [];
			for (const note of notes.sort(
				(a, b) => a.time - b.time || a.entry.noteId.localeCompare(b.entry.noteId),
			)) {
				const report = await renderNote(ctx, note, signal, true);
				if (!report.ok) return report;
				const { postId, url, post } = report;
				reports.push({ postId, url, post });
			}
			// The list often omits timestamps. Any item in the initial snapshot can
			// share the newest timestamp, even after being hidden and restored.
			if (!previous) for (const noteId of seen) boundaryIds.add(noteId);
			return ok({ baseline: { time, seen, regular, boundaryIds }, reports });
		}
		cursor = str(read.data.cursor);
		if (!cursor || !/^[\w.~-]{1,512}={0,2}$/.test(cursor)) return incomplete();
	}
	return incomplete();
}

export function watchFeed(ctx: ExtensionContext, source: ExtensionSourceContext, account: Account) {
	const life = new AbortController();
	const watches = new Map<string, Watch>();
	const code = "xiaohongshu_notes";
	let uid = account.uid();
	let running = false;
	let pending = false;
	async function check() {
		const session = account.signal();
		for (const [externalId, watch] of [...watches]) {
			if (life.signal.aborted || source.signal.aborted || session.aborted || !uid) return;
			const signal = AbortSignal.any([life.signal, source.signal, session, watch.life.signal]);
			if (signal.aborted) continue;
			const update = await scan(ctx, account, externalId, watch.baseline, signal);
			if (signal.aborted) continue;
			if (!update.ok) {
				source.reportProblem({ code, externalId, message: update.message });
				if (update.code === "rate_limited") return;
				continue;
			}
			for (const report of update.reports) {
				if (signal.aborted) return;
				source.reportPost(externalId, report);
			}
			watch.baseline = update.baseline;
			source.resolveProblem({ code, externalId });
		}
	}
	async function tick() {
		if (!uid || life.signal.aborted || source.signal.aborted) return;
		if (running) {
			pending = true;
			return;
		}
		running = true;
		try {
			do {
				pending = false;
				await check();
			} while (pending && !life.signal.aborted);
		} finally {
			running = false;
		}
	}
	function reconcile() {
		const wanted = new Set(
			source
				.subscriptions()
				.filter((sub) => sub.features.has("post"))
				.map((s) => s.externalId),
		);
		for (const [externalId, watch] of watches) {
			if (wanted.has(externalId)) continue;
			watch.life.abort();
			watches.delete(externalId);
			source.resolveProblem({ code, externalId, notify: false });
		}
		let added = false;
		for (const externalId of wanted) {
			if (!id(externalId) || watches.has(externalId)) continue;
			watches.set(externalId, { life: new AbortController() });
			added = true;
		}
		if (added) void tick();
	}
	const changes = source.onSubscriptionsChanged(reconcile);
	const login = account.auth.onChange(() => {
		if (uid === account.uid()) return;
		uid = account.uid();
		for (const watch of watches.values()) delete watch.baseline;
		if (uid) void tick();
	});
	const timer = ctx.setInterval(tick, 10 * 60 * 1000);
	reconcile();
	return () => {
		life.abort();
		changes.dispose();
		login.dispose();
		timer.dispose();
	};
}
