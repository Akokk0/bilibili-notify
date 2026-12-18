import type {
	Disposable,
	LiveDetails,
	LiveInteractionReport,
	LiveSession,
	LiveSessionInteractions,
} from "@bilibili-notify/internal";

const iso = (ms: number): string => new Date(ms).toISOString();

interface SessionInteractionsState {
	viewerChatCount: number;
	viewerChatSenders: Set<string>;
	giftCount: number;
	superchatCount: number;
	superchatTotals: Map<string, number>;
	membershipCounts: Map<string, Map<string, number>>;
}

/** 内部计数没收到的那一种不出现;整场一条都没记过时整格不出现。 */
function projectInteractions(
	interactions: SessionInteractionsState | undefined,
): LiveSessionInteractions | undefined {
	if (interactions === undefined) return undefined;
	const projected: LiveSessionInteractions = {
		...(interactions.viewerChatCount === 0
			? {}
			: {
					viewerChatCount: interactions.viewerChatCount,
					viewerChatSenderCount: interactions.viewerChatSenders.size,
				}),
		...(interactions.giftCount > 0 && { giftCount: interactions.giftCount }),
		...(interactions.superchatCount === 0
			? {}
			: {
					superchatCount: interactions.superchatCount,
					...(interactions.superchatTotals.size === 0
						? {}
						: { superchatTotals: Object.fromEntries(interactions.superchatTotals) }),
				}),
		...(interactions.membershipCounts.size === 0
			? {}
			: {
					membershipCounts: Object.fromEntries(
						[...interactions.membershipCounts].map(([program, tiers]) => [
							program,
							Object.fromEntries(tiers),
						]),
					),
				}),
	};
	return Object.keys(projected).length === 0 ? undefined : projected;
}

/** 仅属于一场的可变状态。对外只交付纯数据，观众标识和计时器都留在场内。 */
export class LiveSessionState {
	// 明确确认权限时才递增。即使值没变，也要挡住更早发出的相反判定。
	accessRevision = 0;
	private interactions?: SessionInteractionsState;
	private peakTotalViewers?: number;
	// 来源在断流接续后可能报另一个时刻。分场看它，时长和统计始终按第一次开播算。
	sourceStartedAt?: number;
	pendingEnd?: {
		origin: "signal" | "poll";
		endedAt: number;
		startedAt?: number;
		details?: LiveDetails;
		handle: Disposable;
	};

	constructor(
		readonly subscriptionId: string,
		readonly sourceKey: string,
		public startedAt: number | undefined,
		readonly detectedAt: number,
		private readonly followersAtStart: number | undefined,
		public lastDetails: LiveDetails | undefined,
	) {
		this.sourceStartedAt = startedAt;
	}

	/** 同场重建在播行时只沿用已知的观看限制。显式的 false 是解锁，新场不继承。 */
	withKnownAccess(details: LiveDetails): LiveDetails {
		const known = this.lastDetails?.isRestricted;
		return details.isRestricted === undefined && known !== undefined
			? { ...details, isRestricted: known }
			: details;
	}

	/** 这一份信号带的累计观看记到这一场上:只留最大的。 */
	noteViewers(details: LiveDetails | undefined): void {
		const total = details?.totalViewers;
		if (total === undefined) return;
		if (this.peakTotalViewers === undefined || total > this.peakTotalViewers) {
			this.peakTotalViewers = total;
		}
	}

	noteInteraction(report: LiveInteractionReport): void {
		if (report.kind === "viewerEnter") return;
		this.interactions ??= {
			viewerChatCount: 0,
			viewerChatSenders: new Set(),
			giftCount: 0,
			superchatCount: 0,
			superchatTotals: new Map(),
			membershipCounts: new Map(),
		};
		const interactions = this.interactions;
		switch (report.kind) {
			case "viewerChat":
				interactions.viewerChatCount += 1;
				interactions.viewerChatSenders.add(report.viewer.id);
				return;
			case "gift":
				if (Number.isSafeInteger(report.count) && report.count > 0) {
					const count = interactions.giftCount + report.count;
					if (Number.isSafeInteger(count)) interactions.giftCount = count;
				}
				return;
			case "superchat":
				interactions.superchatCount += 1;
				if (Number.isFinite(report.amount)) {
					interactions.superchatTotals.set(
						report.currency,
						(interactions.superchatTotals.get(report.currency) ?? 0) + report.amount,
					);
				}
				return;
			case "membership": {
				const count = report.gift?.count;
				const added = typeof count === "number" && Number.isInteger(count) && count > 0 ? count : 1;
				let tiers = interactions.membershipCounts.get(report.program);
				if (tiers === undefined) {
					tiers = new Map();
					interactions.membershipCounts.set(report.program, tiers);
				}
				tiers.set(report.tier.key, (tiers.get(report.tier.key) ?? 0) + added);
				return;
			}
		}
	}

	snapshot(): LiveSession {
		const pendingEnd = this.pendingEnd;
		const interactions = projectInteractions(this.interactions);
		return {
			subscriptionId: this.subscriptionId,
			sourceKey: this.sourceKey,
			...(this.startedAt === undefined ? {} : { startedAt: iso(this.startedAt) }),
			detectedAt: iso(this.detectedAt),
			...(this.followersAtStart === undefined ? {} : { followersAtStart: this.followersAtStart }),
			...(this.peakTotalViewers === undefined ? {} : { peakTotalViewers: this.peakTotalViewers }),
			...(interactions === undefined ? {} : { interactions }),
			...(this.lastDetails === undefined ? {} : { lastDetails: this.lastDetails }),
			...(pendingEnd === undefined
				? {}
				: {
						pendingEnd: {
							endedAt: iso(pendingEnd.endedAt),
							...(pendingEnd.startedAt === undefined
								? {}
								: { startedAt: iso(pendingEnd.startedAt) }),
							...(pendingEnd.details === undefined ? {} : { details: pendingEnd.details }),
						},
					}),
		};
	}
}
