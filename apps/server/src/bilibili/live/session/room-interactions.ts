import type { LiveInteractionReport } from "@bilibili-notify/internal";
import { logText, t as serverText } from "../../i18n.js";
import { membershipEventFromLiveEvent } from "../membership-event.js";
import { superchatEventFromLiveEvent } from "../superchat-event.js";
import type { RoomConnection, RoomEvent } from "./room-connection.js";
import type { RoomContext } from "./room-context.js";

type InteractionEvent = Extract<
	RoomEvent,
	{ kind: "danmu" | "user-action" | "superchat" | "guard-buy" }
>;

/** 同一直播间的互动流。只在会话等待权限时暂存，放行时保持入队顺序。 */
export class RoomInteractions {
	private upName = "";
	private generation = 0;
	private queued?: LiveInteractionReport[];

	constructor(
		private readonly ctx: RoomContext,
		private readonly room: { externalId: string; roomId: string },
		private readonly connection: Pick<RoomConnection, "alive">,
	) {}

	async refreshProfile(): Promise<void> {
		const up = await this.ctx.fetchUpProfile(this.room.externalId);
		if (up.name && !this.upName) this.upName = up.name;
	}

	onEvent(event: InteractionEvent): void | Promise<void> {
		if (!this.connection.alive) return;
		switch (event.kind) {
			case "danmu":
				this.reportInteraction({
					kind: "viewerChat",
					viewer: { id: String(event.user.uid), name: event.user.name },
					text: event.content,
				});
				return;
			case "superchat":
			case "guard-buy":
				return this.onPaidInteraction(event);
			case "user-action":
				this.reportInteraction({
					kind: "viewerEnter",
					viewer: { id: String(event.user.uid), name: event.user.name },
				});
		}
	}

	hold(): void {
		this.queued ??= [];
	}

	flush(): void {
		const reports = this.queued;
		if (!reports) return;
		this.queued = undefined;
		for (const report of reports) {
			if (!this.connection.alive) return;
			this.ctx.source.reportLiveInteraction(this.room.externalId, report);
		}
	}

	/** 本场结束后，尚未返回主播资料的付费互动也不能进入下一场。 */
	end(): void {
		this.generation++;
		this.queued = undefined;
	}

	private reportInteraction(report: LiveInteractionReport): void {
		if (!this.connection.alive) return;
		// 不按条数截断，避免密集弹幕挤掉后来的付费提醒和统计。
		if (this.queued) this.queued.push(report);
		else this.ctx.source.reportLiveInteraction(this.room.externalId, report);
	}

	private async onPaidInteraction(
		event: Extract<InteractionEvent, { kind: "superchat" | "guard-buy" }>,
	): Promise<void> {
		if (!this.upName) {
			const generation = this.generation;
			await this.refreshProfile();
			if (generation !== this.generation || !this.connection.alive) return;
		}
		if (event.kind === "superchat") this.onSuperchat(event);
		else this.onMembership(event);
	}

	private onSuperchat(event: Extract<InteractionEvent, { kind: "superchat" }>): void {
		if (event.user.avatarUrl) {
			this.ctx.rememberSuperchatAvatar(String(event.user.uid), event.user.avatarUrl);
		}
		const translated = superchatEventFromLiveEvent(event, "");
		const { subscriptionId: _subscriptionId, ...report } = translated;
		this.reportInteraction({
			kind: "superchat",
			...report,
			fallbackText: serverText("bilibili.live.session.room-session.text.2", {
				value0: this.upName,
				value1: report.viewer.name,
				value2: report.text,
				value3: report.amount,
			}),
		});
	}

	private onMembership(event: Extract<InteractionEvent, { kind: "guard-buy" }>): void {
		const translated = membershipEventFromLiveEvent(event, "");
		if (!translated) {
			this.ctx.logger.warn(logText("log.bilibili.live.unknownMembership"), {
				roomId: this.room.roomId,
				guardLevel: event.guardLevel,
			});
			return;
		}
		const { subscriptionId: _subscriptionId, ...report } = translated;
		this.reportInteraction({
			kind: "membership",
			...report,
			fallbackText: serverText("bilibili.live.session.room-session.text.3", {
				value0: this.upName,
				value1: report.viewer.name,
				value2: report.tier.name,
			}),
		});
	}
}
