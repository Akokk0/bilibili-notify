import {
	IMAGE_REF_PATTERN,
	type KeyValueStore,
	type ServiceContext,
} from "@bilibili-notify/internal";
import { z } from "zod";
import type { ImageWriter } from "../../images/image-store.js";
import { logText } from "../i18n.js";
import type { BiliAccount } from "./login-state.js";

const ACCOUNT_KEY = "auth.account";
const savedAccount = z.object({
	uid: z.number().int().positive(),
	name: z.string().trim().min(1),
	avatar: z.object({ url: z.string().min(1), ref: z.string().regex(IMAGE_REF_PATTERN) }).optional(),
});

/** 只留最后一个账号的显示资料。头像地址仅用于比对，下载地址必须来自本次登录。 */
export class AccountCache {
	private cached?: z.infer<typeof savedAccount>;
	private dirty = false;

	constructor(
		private readonly state: KeyValueStore,
		private readonly images: Pick<ImageWriter, "keep">,
		private readonly host: ServiceContext,
	) {}

	async load(): Promise<void> {
		const raw = this.state.get(ACCOUNT_KEY);
		if (raw === undefined) return;
		// Read old development snapshots once, then rewrite only after verifying the account.
		const legacy = raw !== null && typeof raw === "object" && "mid" in raw && !("uid" in raw);
		const parsed = savedAccount.safeParse(legacy ? { ...raw, uid: raw.mid } : raw);
		if (legacy) this.dirty = true;
		if (!parsed.success) {
			this.dirty = true;
			return;
		}
		this.cached = parsed.data;
		if (!this.cached.avatar) return;
		try {
			if (await this.images.keep(this.cached.avatar.ref)) return;
		} catch (error) {
			this.host.logger.warn(logText("log.bilibili.auth.avatarRestoreFailed"), { error });
		}
		if (this.cached !== parsed.data) return;
		delete this.cached.avatar;
		this.dirty = true;
	}

	get(uid: number): BiliAccount | undefined {
		return this.cached?.uid === uid ? { ...this.cached, avatarUrl: "" } : undefined;
	}

	/** 先换内存，写盘按集成存储的队列顺序落地。写失败留到下一次确认时重试。 */
	save(account: BiliAccount | undefined): void {
		const prev = this.cached;
		if (
			!this.dirty &&
			prev?.uid === account?.uid &&
			prev?.name === account?.name &&
			prev?.avatar?.ref === account?.avatar?.ref &&
			prev?.avatar?.url === account?.avatar?.url
		)
			return;

		const next = account && {
			uid: account.uid,
			name: account.name,
			...(account.avatar && { avatar: account.avatar }),
		};
		this.cached = next;
		this.dirty = false;
		const write = next ? this.state.set(ACCOUNT_KEY, next) : this.state.delete(ACCOUNT_KEY);
		this.host.track(
			write.then((result) => {
				if (result.ok) return;
				this.dirty = true;
				this.host.logger.warn(logText("log.bilibili.auth.accountCacheWriteFailed"), {
					code: result.code,
					operation: next ? "set" : "delete",
				});
			}),
		);
	}
}
