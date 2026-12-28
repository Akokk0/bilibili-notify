/**
 * **直播装配**(ADR-0019 决策 65 / 67):一张直播卡从出卡到交出去的那一段 —— 出卡 → 按版式
 * 把卡片 / 文案 / 链接分组 → 交给绑到这条订阅上的发送。
 *
 * 中立:吃中立的直播卡输入({@link LiveCardInput}),不认 uid、不认来源自己的数据形状。
 * 推送这头(`live-push.ts`)拿场次详情与订阅资料拼输入、把「按这条订阅推」绑成发送,再调它。
 *
 * **什么时候推不在这里**(计时器、断流接续、串行闸):归场次(`live-sessions.ts`)与推送这头(`live-push.ts`),决策 67。
 */

import type { CardSkinChoice, ImageRenderer, LiveCardInput } from "@bilibili-notify/image";
import {
	assembleMessageGroups,
	isBlockVisible,
	type Logger,
	type MessageKindLayout,
	type MessageLayoutSegment,
} from "@bilibili-notify/internal";
import { logText } from "../i18n/index.js";
import type { LivePushAnchor, LivePushKind } from "./live-types";

/** 直播卡的四种推送:开播 / 周期「正在直播」/ 重启补报(卡与文字同「正在直播」)/ 下播。 */
export type LiveNotifyPushKind =
	| typeof LivePushKind.LiveStart
	| typeof LivePushKind.LiveStreaming
	| typeof LivePushKind.CatchUp
	| typeof LivePushKind.LiveEnd;

/** 特别关注的两种文字推送:特别弹幕 / 特别进场(没有卡,只有一句文字)。 */
export type LiveTextPushKind = typeof LivePushKind.ViewerChat | typeof LivePushKind.ViewerEnter;

/**
 * 绑到这条订阅上的发送。装配只交「推什么」:按版式分好的消息组(至少一组;一组是一条消息,
 * 由中立的图片 / 文字段组成)与推送类型。推给谁、翻成哪个平台的消息、同一次推送里还带不带
 * 附加项,都归绑定的那一方。
 */
export type LiveNotifySend = (
	groups: MessageLayoutSegment[][],
	type:
		| LiveNotifyPushKind
		| LiveTextPushKind
		| typeof LivePushKind.Superchat
		| typeof LivePushKind.Membership,
	/** 本体之后的附加项锚点(下播的词云、总结);没有就不带。 */
	extras?: readonly LivePushAnchor[],
) => Promise<void>;

/**
 * 皮肤两格(`cardSkin` / `cardSkinKnobs`)来自 {@link CardSkinChoice}:`cardSkin` 是这张卡用哪套皮肤
 * (ADR-0014),不给 = 内置默认;`cardSkinKnobs` 是这条订阅自己那层旋钮覆盖(按皮肤 id 分,ADR-0014
 * 决策 17 的 🔗),不给 = 全跟全局。
 */
export interface LiveNotifyParams extends CardSkinChoice {
	/** 卡上画什么。 */
	input: LiveCardInput;
	/** 文字部件(模板已经渲染好的文案)。 */
	text: string;
	/** 链接部件(裸链接)。没有就空串。 */
	link: string;
	/** 这条订阅折好的消息版式(直播那一份)。 */
	layout: MessageKindLayout;
	/** 这一张卡的自定义封面(资产 id,已轮好);不给 = 卡吃来源自己的封面。 */
	liveCover?: string;
	pushKind: LiveNotifyPushKind;
	/** 本体之后的附加项锚点;没有就不带。 */
	extras?: readonly LivePushAnchor[];
	/** 日志里怎么称呼这条订阅(比如 `uid=…`、`sub=…`)。 */
	label: string;
}

export interface LiveNotifyDeps {
	/** 出卡的渲染器。null / 不给 = 不出卡(关了出图、渲染服务没起来),只发文字。 */
	renderer?: Pick<ImageRenderer, "generateLiveCard"> | null;
	send: LiveNotifySend;
	logger: Logger;
}

/**
 * 出卡 → 分组 → 发送。出卡失败降级为只发文字;所有部件都藏起来或缺席就整条不发。
 * 发送途中的失败原样往外抛,由调用方决定怎么办。
 */
export async function pushLiveNotify(
	params: LiveNotifyParams,
	deps: LiveNotifyDeps,
): Promise<void> {
	const { layout } = params;
	// 版式里 card 块隐藏 → 连图片渲染都跳过(白渲染更亏)。
	const wantCard = isBlockVisible(layout, "card");

	let card: Buffer | undefined;
	if (deps.renderer && wantCard) {
		try {
			card = await deps.renderer.generateLiveCard(params.input, {
				// 没有自定义封面就不带这一格(卡吃来源自己的封面);皮肤 id 与旋钮覆盖恒要带上。
				...(params.liveCover === undefined ? {} : { liveCoverImage: params.liveCover }),
				sourceKey: params.sourceKey,
				cardSkin: params.cardSkin,
				cardSkinKnobs: params.cardSkinKnobs,
			});
		} catch (e) {
			deps.logger.error(
				logText("log.live.cardGenerationFailed"),
				{
					event: "live.card_generation_failed",
					kind: "live",
					label: params.label,
					pushKind: params.pushKind,
				},
				e,
			);
		}
	}

	// 隐藏的块由 `assembleMessageGroups` 自己剔掉,这里照值交。
	const groups = assembleMessageGroups(layout, { card, text: params.text, link: params.link });
	if (groups.length === 0) {
		deps.logger.debug(logText("log.live.layoutEmpty"), {
			event: "live.layout_empty",
			label: params.label,
			pushKind: params.pushKind,
		});
		return;
	}
	if (params.extras === undefined) await deps.send(groups, params.pushKind);
	else await deps.send(groups, params.pushKind, params.extras);
}
