import {
	type CreatorProfileReport,
	type ExtensionContext,
	fail,
	ok,
	type Result,
	type SourceDef,
} from "@bilibili-notify/extension";
import type { Account } from "./account";
import { id, image, mediaUrl, row, str } from "./client";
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
	return {
		async searchCreators(query, caller) {
			const signal = AbortSignal.any([caller, account.signal()]);
			let uid = id(query);
			if (!uid) {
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
