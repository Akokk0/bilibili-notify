import {
	type CreatorCandidate,
	type CreatorProfileReport,
	type ExtensionContext,
	fail,
	ok,
	type Result,
	type SourceDef,
} from "@bilibili-notify/extension";
import type { Account } from "./account";
import { id, image, mediaUrl, type Row, row, str } from "./client";
import { count, expand } from "./share";

export function creators(
	ctx: ExtensionContext,
	account: Account,
): Pick<SourceDef, "searchCreators" | "fetchProfile"> {
	const invalid = () => fail("invalid", ctx.i18n.t("profile.input"));
	async function profile(uid: string, signal: AbortSignal): Promise<Result<CreatorProfileReport>> {
		if (!uid) return invalid();
		const read = await account.query(
			{ op: "v1/user/otherinfo", query: { target_user_id: uid } },
			signal,
		);
		if (!read.ok) return read;
		const info = row(read.data.basic_info);
		const given = info.user_id ?? read.data.user_id;
		const name = str(info.nickname);
		if (!name || (given !== undefined && id(given) !== uid))
			return fail("unavailable", ctx.i18n.t("request.unavailable"));
		const avatar = await image(ctx, mediaUrl(info.imageb) || mediaUrl(info.images), signal);
		if (signal.aborted) return fail("indeterminate", ctx.i18n.t("request.cancelled"));
		const stats = read.data.interactions;
		const followers = Array.isArray(stats)
			? count(row(stats.find((v) => row(v).type === "fans")).count)
			: undefined;
		return ok({
			name,
			...(str(info.red_id) && { displayId: str(info.red_id) }),
			...(typeof info.desc === "string" && { bio: info.desc }),
			...(avatar && { avatar }),
			...(followers !== undefined && { followers }),
		});
	}
	async function search(
		keyword: string,
		signal: AbortSignal,
	): Promise<Result<{ candidates: CreatorCandidate[] }>> {
		const read = await account.query({ op: "v1/search/usersearch", keyword }, signal);
		if (!read.ok) return read;
		const { users } = read.data;
		if (!Array.isArray(users)) return fail("unavailable", ctx.i18n.t("request.unavailable"));
		const matches: (CreatorCandidate & { imageUrl: string | undefined })[] = [];
		const target = keyword.toLowerCase();
		const priority = (user: Row) => Number(str(user.red_id).toLowerCase() === target);
		// 先在整页里找小红书号精确匹配项，再按订阅来源契约去重、取前十位。
		const seen = new Set<string>();
		for (const user of users.map(row).sort((a, b) => priority(b) - priority(a))) {
			const externalId = id(user.id ?? user.user_id),
				name = str(user.name) || str(user.nickname);
			if (!externalId || !name || name.length > 128 || seen.has(externalId)) continue;
			seen.add(externalId);
			const displayId = str(user.red_id),
				followers = count(user.fans);
			matches.push({
				externalId,
				name,
				...(displayId && displayId.length <= 256 && { displayId }),
				...(followers !== undefined && { followers }),
				imageUrl: mediaUrl(user.image) || mediaUrl(user.avatar),
			});
			if (matches.length === 10) break;
		}
		const candidates: CreatorCandidate[] = [];
		for (let i = 0; i < matches.length && !signal.aborted; i += 3) {
			const batch = await Promise.all(
				matches.slice(i, i + 3).map(async ({ imageUrl, ...candidate }) => {
					const avatar = await image(ctx, imageUrl, signal);
					return avatar ? { ...candidate, avatar } : candidate;
				}),
			);
			candidates.push(...batch);
		}
		if (signal.aborted) return fail("indeterminate", ctx.i18n.t("request.cancelled"));
		return ok({ candidates });
	}
	return {
		async searchCreators(input, caller) {
			const query = input.trim();
			const signal = AbortSignal.any([caller, account.signal()]);
			let uid = id(query);
			if (!uid) {
				if (!query.includes("://")) {
					const keyword = query.replace(/^(?:小红书号|小紅書號|rednote\s*id)\s*[:：]\s*/i, "");
					return keyword ? search(keyword, signal) : invalid();
				}
				const share = await expand(ctx, query, signal);
				if (!share.ok) return share.code === "invalid" ? invalid() : share;
				uid = id(/^\/user\/profile\/([a-f0-9]{24})\/?$/i.exec(share.url.pathname)?.[1]);
			}
			const found = await profile(uid, signal);
			if (!found.ok) return found;
			const { ok: _ok, ...candidate } = found;
			return ok({ candidates: [{ externalId: uid, ...candidate }] });
		},
		fetchProfile(identity, caller) {
			return profile(id(identity.externalId), AbortSignal.any([caller, account.signal()]));
		},
	};
}
