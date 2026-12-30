import type { CommentaryCallOverride } from "@bilibili-notify/ai";
import type { CardSkinChoice } from "@bilibili-notify/image";
import {
	aiWritingNeeded,
	type EffectiveSubscription,
	featureTargets,
	type GlobalSettings,
	type MessageKindLayout,
	type PostTemplates,
	resolve,
	resolveCreatorMemoryEnabled,
	resolveTemplates,
	type Subscription,
} from "@bilibili-notify/internal";
import { textSettingsOf } from "@bilibili-notify/internal/i18n";
import { templateDefaultsFor } from "@bilibili-notify/internal/texts/builtin";
import { builtinPersonasOf, resolveAiOverride } from "../runtime/ai-config.js";
import type { PostFilterRules } from "./post-filter.js";

/**
 * 这条订阅**折好的**作品设置(订阅覆盖与全局已折成一层,每条作品现折)。
 * 模板、图集、出图、AI 各格都是定值:全局那几格的兜底在折的那一头做完,这里不再有「留空继承」。
 *
 * 皮肤两格来自 {@link CardSkinChoice}:`cardSkin` 是这条订阅生效的卡片皮肤 id(ADR-0014),undefined =
 * 内置默认皮肤;`cardSkinKnobs` 是这条订阅自己那层**皮肤旋钮覆盖**,按皮肤 id 分(ADR-0014 决策 17 的 🔗)。
 * 旋钮不折全局值:渲染器出图时与它 config 里的全局那份逐枚合并,所以快照不会把全局冻住。
 */
export interface PostSettings extends CardSkinChoice {
	/** 过滤规则(折好的 `ContentFilters`，同步 8 格 + 可选 Jev 语义过滤两格)。 */
	filter: PostFilterRules & {
		semanticEnabled?: boolean;
		semanticRules?: readonly string[];
	};
	/** 消息版式的作品切片(块顺序 / 显隐 / 分条符 + 分隔符):文本模板以 url='' 渲染,链接独立成部件。 */
	messageLayout: MessageKindLayout;
	/** 是否出图片卡片。`false` 时不调渲染器,推送降级为纯文字。 */
	cardEnabled: boolean;
	/** 作品卡片正文最大行数：`0` = 不限制，正整数 = 自定义上限，缺省 = 出厂默认。 */
	postMaxLines?: number;
	/**
	 * 要不要生成 AI 点评。`false` 时不调 `CommentaryProvider.comment()`,推送只用模板文字。
	 * 折好的结果:AI 总开关开着,且「写正文」(`ai.writing.post`)默认开、或某个现存目标的例外开
	 * (ADR-0032:没有任何目标会用到点评就不花这次调用)。
	 */
	aiEnabled: boolean;
	/** 这位创作者是否开启记忆与近期点评参考（已折完全局 + 单订阅覆盖）。 */
	aiMemoryEnabled?: boolean;
	/** 点评时允不允许联网搜索:搜索按次付费,自动路径必须主人亲手点亮;装配只把它翻成 override.webSearch。 */
	aiWebSearch: boolean;
	/** Per-UP AI 覆盖;undefined 时用生成器的全局配置。 */
	aiOverride?: CommentaryCallOverride;
	/** 非视频作品的推送文本模板,变量 `{name}` `{postNoun}`;链接是版式的独立部件,不是模板变量。 */
	template: string;
	/** 视频作品的推送文本模板,变量同上。 */
	videoTemplate: string;
	/**
	 * 图集推送。enabled=false 时不附图集;mergeForward=true 时多图走合并转发(单图永远不走:一张图包成
	 * 「聊天记录」卡片没有意义)。
	 */
	imageGroup: { enabled: boolean; mergeForward: boolean };
}

/**
 * 一条订阅(B 站或拓展)→ 作品装配吃的设置(ADR-0019 决策 65 / 66):订阅覆盖与全局折成一层。B 站与拓展作品
 * 都从这里拿,别抄第二份 —— 两份的话主人给某个抖音号换的文案模板 / 版式 / 皮肤,迟早有一格只有 B 站那头认。
 * 每条作品现折一次({@link makePostSettingsReader}),没有快照问题。
 *
 * 刻意只在**真有 per-UP 覆盖**时才生成的两格:`aiOverride`(没配就 undefined,生成器走全局配置)与
 * `cardSkinKnobs`(订阅自己那层原样给、不折全局,渲染器出图时与全局那份逐枚合并)。
 *
 * `aiWriting`:作品的 AI 正文有没有人用得上(`aiWritingNeeded` 对现存目标算好的布尔,由读口递进来 ——
 * 这里不碰目标表,仍是纯函数);`aiEnabled` 是它与 AI 总开关的与。
 * `eff` 给了就不再折一遍。
 */
export function postSettingsOf(
	sub: Subscription,
	globals: GlobalSettings,
	aiWriting: boolean,
	eff: EffectiveSubscription = resolve(sub, globals.defaults),
	postTemplates?: PostTemplates,
): PostSettings {
	const d = globals.defaults;
	// 文字模板设置里只存主人改过的:缺的此刻按当前语言取出厂,不写盘(换语言立即生效)。
	const templates = resolveTemplates(sub, d, {
		...templateDefaultsFor(textSettingsOf(globals).locale),
		...postTemplates,
	});
	return {
		filter: eff.filters,
		// per-UP 解析后的消息版式动态切片,恒有值(默认 = 复刻现状:卡片+文本+链接合并一条)。
		messageLayout: eff.messageLayout.post,
		cardEnabled: d.cards.enabled,
		...(eff.cards.postMaxLines === undefined ? {} : { postMaxLines: eff.cards.postMaxLines }),
		// per-UP 解析后的卡片皮肤 id(eff = per-UP 指了就是它,否则全局)。
		cardSkin: eff.cardSkin,
		cardSkinKnobs: sub.overrides.cardSkinKnobs,
		aiEnabled: globals.ai.enabled && aiWriting,
		aiMemoryEnabled: resolveCreatorMemoryEnabled(sub.overrides.ai, globals.ai),
		aiWebSearch: globals.ai.search.scenes.post,
		aiOverride: resolveAiOverride(sub, globals.ai, builtinPersonasOf(globals)),
		template: templates.post,
		videoTemplate: templates.postVideo,
		imageGroup: { enabled: eff.imageGroup.enabled, mergeForward: eff.imageGroup.mergeForward },
	};
}

export interface PostSettingsReader {
	/** 入队和异步阶段之间只检查订阅、作品开关和来源，不解析模板、版式与 AI 目标。 */
	isActive(subscriptionId: string): boolean;
	/** 排到这条作品时取一次完整设置，不可推送时返回 undefined。 */
	settings(subscriptionId: string): PostSettings | undefined;
}

export function makePostSettingsReader(deps: {
	subscription: (id: string) => Subscription | undefined;
	globals: () => GlobalSettings;
	/** 运行时随设置热更维护的默认作品开关，检查状态时无需深拷贝全局配置。 */
	defaultPostEnabled: () => boolean;
	/** 这条订阅的来源还在跑吗(问来源登记表:内置来源登着就在;拓展看它自己在不在跑)。 */
	sourceRunning: (sub: Subscription) => boolean;
	postTemplates: (sub: Subscription) => PostTemplates | undefined;
	/** 现存目标的 id:AI 正文的例外只数还在的目标,指向已删目标的例外不算开着。 */
	targetIds: () => Iterable<string>;
}): PostSettingsReader {
	function activeSubscription(id: string, defaultEnabled: boolean) {
		const sub = deps.subscription(id);
		if (!sub?.enabled) return;
		if (
			!(sub.overrides.features?.post ?? defaultEnabled) &&
			!featureTargets(sub, "post", true).length
		)
			return;
		if (!deps.sourceRunning(sub)) return;
		return sub;
	}
	return {
		isActive: (id) => activeSubscription(id, deps.defaultPostEnabled()) !== undefined,
		settings(id) {
			const globals = deps.globals();
			const sub = activeSubscription(id, globals.defaults.features.post);
			if (!sub) return;
			return postSettingsOf(
				sub,
				globals,
				aiWritingNeeded(globals.ai.writing.post, deps.targetIds()),
				resolve(sub, globals.defaults),
				deps.postTemplates(sub),
			);
		},
	};
}
