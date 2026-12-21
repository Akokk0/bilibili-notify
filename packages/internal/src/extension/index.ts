/**
 * 拓展契约里 ctx、handler 那一层的本体。
 *
 * 只放类型:门(`@bilibili-notify/extension`)逐个转出给拓展,宿主从
 * `@bilibili-notify/internal/extension` 取。根入口不转它 —— 这里从核心域模型推导出的窄面。
 */

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { ZodType } from "zod";
import type { TextValues } from "../i18n";
import type { Identity } from "../identity";
import type { ImageRef } from "../image-ref";
import type {
	LiveDetails,
	LiveInteractionReport,
	LiveSignalReport,
	LiveStatusResult,
} from "../live";
import type { Disposable, IntegrationContext, Logger, SettingsReader } from "../platform";
import type {
	PostReport as CorePostReport,
	RichTextSegment as CoreRichTextSegment,
	Creator,
	Post,
} from "../post";
import type { PlatformAdapter } from "../push-source";
import type { FailureCode, Result } from "../result";
import type {
	SourceContext as CoreSourceContext,
	CreatorCandidate,
	CreatorProfileReport,
	SourceAuth,
	SourceHealth,
	SourceSubscriptionView,
} from "../source";
import type { ExtensionView } from "./wire";

/** 由来源提供官网的固定地址、资源域名和页面标记，不接收脚本或浏览器端点。 */
export interface BrowserLoginOptions {
	readonly url: string;
	readonly resourceDomains: readonly string[];
	readonly qrSelector: string;
	readonly verificationSelector?: string;
	/** Only these exact HTTPS origins may supply a child verification frame. */
	readonly verificationOrigins?: readonly string[];
	readonly openSelector?: string;
	readonly sms?: {
		/** 扫码后官网要求补填绑定手机号时，指定可编辑的手机号输入框。 */
		readonly phone?: string;
		readonly input: string;
		readonly send: string;
		readonly submit: string;
		readonly error?: string;
	};
	readonly successSelector: string;
	/** 交互扫码时若列表非空，宿主忽略 successSelector，等出码后本站新增或更新任一指定 Cookie 再触发核验。 */
	readonly sessionCookieNames?: readonly string[];
	/** 从出码起计，默认 60 秒，最长 180 秒。 */
	readonly qrLifetimeMs?: number;
	readonly errorPaths?: readonly string[];
	readonly errorCodeParam?: string;
}

/** API 1/12。仅宿主与发起扫码的面板之间传递官网画面和操作。 */
export interface InteractiveLoginOptions extends Pick<
	BrowserLoginOptions,
	| "url"
	| "resourceDomains"
	| "openSelector"
	| "verificationSelector"
	| "verificationOrigins"
	| "errorPaths"
	| "errorCodeParam"
> {
	/** 优先展示验证区域，其次是登录框。匹配不到时显示本站视口。 */
	readonly dialogSelector?: string;
	/** 自动模式下首帧前建立基线，任一登录标记变化即停止交互。手动模式下至少须有一个标记才能核验。 */
	readonly sessionCookieNames: readonly string[];
	/** API 1/13。提供此项时只在用户点检查后核验。此处不保存会话，等 completion 成功后再保存。 */
	readonly checkSession?: (cookieSnapshot: string, signal: AbortSignal) => Promise<Result>;
}

type Simplify<T> = { [K in keyof T]: T[K] } & {};

/**
 * 拓展交给宿主的 HTTP 处理函数。
 *
 * 是**标准 fetch 形状**而不是一个 Hono 子应用:拓展包旁边没有 node_modules,它 import
 * 不到 hono。`Request` / `Response` 是运行时自带的。
 */
export type ExtensionFetchHandler = (req: Request) => Response | Promise<Response>;

/** 一条落到某个拓展名下的 WS upgrade。 */
export interface ExtensionUpgrade {
	/** 原样的请求 —— `ws` 的 `handleUpgrade` 吃的就是这三样。 */
	req: IncomingMessage;
	socket: Duplex;
	head: Buffer;
	/**
	 * 去掉 `/ext/<id>` 之后那一段(至少是 `/`)。
	 *
	 * 单给一格而**不改 `req.url`**:`upgrade` 事件上还挂着别的监听器(面板那条 `/ws`),
	 * 改掉它等于在别人脚下换地板。
	 */
	path: string;
}

export type ExtensionUpgradeHandler = (upgrade: ExtensionUpgrade) => void;

/**
 * 平台适配器交给宿主的整个定义:行为与自己的设置 schema 一起登记。
 *
 * 描述(外观与连接配置项)是静态数据,写在清单的 `contributes.push` 里(ADR-0019 决策 16),宿主读清单拿;
 * 代码里别再交一份 —— 两份声明会打架,宿主注册那一刻就会抛。`adapterKey` 由宿主按拓展 id 填。
 *
 * `settingsSchema` 是连接设置的校验:宿主拿它解连接,解不出的那条只隔离、不交给适配器;注册那一刻还拿它
 * 与清单里的连接配置项逐格对表(键、类型、默认值),对不上直接抛(ADR-0019 决策 17)。
 *
 * `listAddressCandidates` 与 `connectionAuth` 不对拓展开放(ADR-0024 决策 11),类型里排除,宿主运行时也会摘掉。
 */
export type PlatformAdapterDef = Simplify<
	Pick<
		PlatformAdapter,
		| "probe"
		| "start"
		| "stop"
		| "isAvailable"
		| "send"
		| "createTestPayload"
		| "capabilities"
		| "probeCapabilities"
		| "settingsSchema"
		| "listConnectionCandidates"
	>
>;

/** 注册完一个平台适配器之后拿到的把手。 */
export interface PlatformAdapterHandle {
	/** 注销适配器;幂等,调用后不再接收消息,也不再发送。 */
	dispose(): void;
}

/**
 * 从核心 `Creator` 只挑拓展能交的 `name` / `avatar`,并把两者都放宽为可缺;`isPremium` 不开放。
 * 没有带的那一样由宿主按订阅资料补。
 */
export type SubscriptionCreator = Simplify<
	Pick<Creator, "avatar"> & {
		/** 1–128 字。 */
		name?: Creator["name"];
	}
>;

/**
 * 从核心 `RichTextSegment` 只挑当前开放的五个 `kind`;以后核心加片段种类,拓展这边不会跟着开放。
 */
export type ExtensionRichTextSegment = Extract<
	CoreRichTextSegment,
	{ kind: "text" | "mention" | "topic" | "link" | "emoji" }
>;

/**
 * 从核心 `RichText` 的片段类型推导,保留五个开放片段组成的可变数组;片段的 `text` 拼起来必须等于正文 `text`。
 */
export type ExtensionRichText = ExtensionRichTextSegment[];

type PostCardAttachment = Extract<NonNullable<Post["attachment"]>, { kind: "card" }>;

/**
 * 从核心 `PostReport` / `Post` 推导作品上报:只挑拓展开放的格,并覆盖图库引用、可缺作者与可缺视频格。
 * 附卡只开放带标题、文本行及可选图库封面与按钮的卡片。`publishedAt` 是带时区的 ISO 8601 时刻。
 */
export type ExtensionPostReport = Simplify<
	Pick<CorePostReport, "postId" | "url"> & {
		post: Simplify<
			Pick<Post, "publishedAt" | "label" | "title" | "text" | "topic" | "stats"> & {
				/** 出卡优先用这里的创作者;缺的格由订阅资料补。 */
				creator?: SubscriptionCreator;
				/** 正文片段;给了就要与 `text` 对得上。 */
				richText?: ExtensionRichText;
				/** 作品图,图库引用。 */
				images?: ImageRef[];
				attachment?: Simplify<
					Pick<PostCardAttachment, "kind" | "title" | "button"> & {
						cover?: ImageRef;
						lines?: { text: string }[];
					}
				>;
				video?: Simplify<
					Pick<NonNullable<Post["video"]>, "durationSec" | "views"> & {
						cover?: ImageRef;
						title?: string;
						description?: string;
					}
				>;
			}
		>;
	}
>;

/** 群聊作品无须先有订阅，作者名随作品返回。postId 是长短链接共用的规范作品 ID。 */
export type ExtensionLinkPreview = Simplify<
	Omit<ExtensionPostReport, "post"> & {
		post: Simplify<
			Omit<ExtensionPostReport["post"], "creator"> & {
				creator: Simplify<SubscriptionCreator & Required<Pick<SubscriptionCreator, "name">>>;
			}
		>;
	}
>;

/**
 * 契约小号 8 起，`SourceDef.resolveLink` 可附加 `prepareForCard` 延迟抓图：
 * 仅当宿主确认要渲染图片卡时调用，返回补齐图片引用的 {@link ExtensionLinkPreview}。
 */
export type ExtensionResolvedLinkPreview = Simplify<
	ExtensionLinkPreview & {
		prepareForCard?: (signal: AbortSignal) => Promise<Result<ExtensionLinkPreview>>;
	}
>;

/**
 * 从核心 `LiveDetails` 推导直播详情:只挑拓展开放的格,并把作者换成可缺的 {@link SubscriptionCreator}、
 * 封面换成图库引用。
 */
export type ExtensionLiveDetails = Simplify<
	Pick<
		LiveDetails,
		| "title"
		| "category"
		| "url"
		| "currentViewers"
		| "totalViewers"
		| "heatScore"
		| "vipViewers"
		| "likes"
		| "description"
		| "isRestricted"
	> & {
		creator?: SubscriptionCreator;
		cover?: ImageRef;
	}
>;

/**
 * 从核心 `LiveSignalReport` 的三种 `kind` 分支推导,并把 `details` 换成拓展版;
 * 下播支额外放宽 `endedAt` 为可缺(不交时宿主取到达那一刻)。来源推送式上报的一场直播变化;
 * 时刻都是带时区的 ISO 8601。
 */
export type ExtensionLiveSignalReport = Simplify<
	| (Pick<Extract<LiveSignalReport, { kind: "start" }>, "kind" | "startedAt"> & {
			details: ExtensionLiveDetails;
	  })
	| (Pick<Extract<LiveSignalReport, { kind: "status" }>, "kind" | "isLive" | "startedAt"> & {
			details: ExtensionLiveDetails;
	  })
	| (Pick<Extract<LiveSignalReport, { kind: "end" }>, "kind" | "startedAt"> & {
			endedAt?: Extract<LiveSignalReport, { kind: "end" }>["endedAt"];
			details?: ExtensionLiveDetails;
	  })
>;

/**
 * 从核心 `LiveStatusResult` 的三个分支推导,并把在播详情换成拓展版、失败码收紧成标准 `FailureCode`;
 * 离线条整支取核心形状。来源拉取式直播状态;失败回标准结果形状,不抛。
 */
export type ExtensionLiveStatusResult = Simplify<
	| (Pick<Extract<LiveStatusResult, { kind: "live" }>, "ok" | "kind" | "startedAt"> & {
			details: ExtensionLiveDetails;
	  })
	| Extract<LiveStatusResult, { kind: "offline" }>
	| (Pick<Extract<LiveStatusResult, { ok: false }>, "ok" | "message"> & {
			code: FailureCode;
	  })
>;

/** 契约小号 7 开放弹幕与礼物件数，小号 9 开放观众进场。 */
export type ExtensionLiveInteractionReport = Simplify<
	Extract<LiveInteractionReport, { kind: "viewerChat" | "viewerEnter" | "gift" }>
>;

/** 按白名单从核心来源上下文开放成员，所有上报由宿主核对后送入对应的订阅。 */
export type ExtensionSourceContext = Simplify<
	Pick<
		CoreSourceContext,
		| "timezone"
		| "onTimezoneChanged"
		| "onSubscriptionsChanged"
		| "reportProfile"
		| "reportProblem"
		| "resolveProblem"
		| "logger"
		| "signal"
		| "onDispose"
		| "state"
		| "secrets"
		| "redact"
		| "settings"
		| "http"
		| "fetchImage"
		| "storeImage"
	> & {
		/** 只交付公开的名单字段，宿主内部的请求策略不随名单传出。 */
		subscriptions(): readonly SourceSubscriptionView[];
		/** 交一条作品。没有返回值;图和时刻按拓展契约交。 */
		reportPost(externalId: string, report: ExtensionPostReport): void;
		/** 交一条直播信号。没有返回值;`status` 不触发推送。 */
		reportLive(externalId: string, report: ExtensionLiveSignalReport): void;
		/** 清单要求 apiRevision >= 7 时可用。弹幕须声明 viewerChat，礼物须声明 liveEnd，观众进场须 apiRevision >= 9 并声明 viewerEnter。 */
		reportLiveInteraction?(externalId: string, report: ExtensionLiveInteractionReport): void;
	}
>;

/** 注册完一个订阅源之后拿到的唯一把手:注销这个来源。 */
export interface SourceHandle {
	/** 注销来源;幂等,调用后来源不再上报。 */
	dispose(): void;
}

/**
 * 订阅源代码那一半。清单负责外观与能力声明;这里的成员按表拿,未开放的成员即使给了也不认。
 */
export interface SourceDef {
	/** 清单声明 contributes.linkResolver 时必交。只接收命中的单条网址，来源停用时取消。 */
	resolveLink?(url: string, signal: AbortSignal): Promise<Result<ExtensionResolvedLinkPreview>>;
	/** System account login. Requires manifest apiRevision >= 1. */
	readonly auth?: SourceAuth;
	/**
	 * 启动来源。拿到名单与约定的上报口;这里可以同步返回,也可以回 Promise。
	 * `stop()` 之后不许再上报。
	 */
	start(ctx: ExtensionSourceContext): void | Promise<void>;
	/** 停下来源。宿主先叫它,再中止 `ctx.signal` 并跑收尾钩子。 */
	stop(): void | Promise<void>;
	/**
	 * 搜人:输入可以是链接、id 或名字,原样交进来。最多回 10 个候选;
	 * 查无此人是成功的空数组,失败回结果形状、不抛。`signal` 中止后应尽快收手。
	 */
	searchCreators(
		query: string,
		signal: AbortSignal,
	): Promise<Result<{ candidates: CreatorCandidate[] }>>;
	/**
	 * 取一个人的资料。可选;不实现就靠 `ctx.reportProfile` 主动上报。
	 * 失败回结果形状、不抛,`signal` 中止后应尽快收手。
	 */
	fetchProfile?(identity: Identity, signal: AbortSignal): Promise<Result<CreatorProfileReport>>;
	/**
	 * 此刻这个人在不在播,时刻按带时区的 ISO 8601 交。声明了周期直播必须实现它,否则拓展装不上。
	 * 不实现就只靠 `ctx.reportLive` 推送式上报。
	 */
	fetchLiveStatus?(identity: Identity, signal: AbortSignal): Promise<ExtensionLiveStatusResult>;
	/** 此刻的健康状况,同步、不出网。不交就不占状态行。 */
	health?(): SourceHealth;
}

/**
 * 拓展取自己包里译文的口(`ctx.i18n`,ADR-0037 决策 14)。译文放在包里的 `locales/<语言码>.json`,
 * 宿主在读目录时读好;拓展没带译文也照样有这一格,`t` 回键本身。
 *
 * 语言整台一种、由主人在面板上选;取字时读当前那一种,所以**别把 `t` 的结果存起来用**。
 * 口吻不交给拓展:这里只有平实一层,没有女仆层。
 */
export interface ExtensionI18n {
	/**
	 * 当前语言,**现读**。是 `string` 而不是一个固定的语言码表:宿主以后加了新语言,不该在类型上
	 * 就把旧拓展挡在外面。
	 */
	locale(): string;
	/**
	 * 按键取字。占位符写 `{名字}`,从 `values` 里填;`values.count` 是数字时按当前语言挑单复数类别
	 * (译文里写成 `键#one` / `键#other` …)。
	 *
	 * 回落链固定:当前语言 → 简中 → 英文 → 键本身,**按句**回落 —— 当前语言缺哪一句,只那一句落到后面。
	 * 缺键回键本身(露出来好查),不抛。
	 */
	t(key: string, values?: TextValues): string;
	/**
	 * 当前语言**真的换了**时叫(只换了口吻不叫)。换了语言以后 `t` 取到的就是新语言。
	 * 视图是现取的,宿主已经替每个在跑的拓展喊过一次「面板数据变了」,面板会自己重取 ——
	 * 拓展**不用自己再喊** `statusChanged()`;只有自己缓存了译文算出来的东西时,才在这里重算。
	 * 卸载时自动摘掉。
	 */
	onChange(fn: () => void): Disposable;
}

/**
 * 交给拓展的那面 —— **第一版刻意很窄**(ADR-0012 决策 13)。
 *
 * 窄面加宽容易,反过来不行;而我们手上只有一个真实用例(桥接),凭空设计「宿主应该提供
 * 什么」就是在猜。⛔ **`bus` 永远不在这里** —— `MessageBus` 是全仓唯一事件通道,给出去
 * 就等于允许写第二条通道之间的转发器(CLAUDE.md 那条硬约束:会自喂死循环爆栈)。
 *
 * 🔴 拓展的**一切副作用都得从这里过**:裸 `setInterval`、裸挂端点都是禁止的。这是
 * 「卸载得干净」的唯一承重条件 —— 留一条旁路,卸载就不干净,而不干净的卸载比要求重启
 * 更难 debug(面板写着「已停用」,定时器还在跑)。
 */
export interface ExtensionContext extends IntegrationContext {
	/** API 1/12。首帧就绪后返回，不向拓展提供画面、按键或浏览器句柄。 */
	beginInteractiveLogin(
		options: InteractiveLoginOptions,
		signal: AbortSignal,
		request: import("../source").BrowserLoginRequest,
	): Promise<Result<{ completion: Promise<Result<{ cookieSnapshot: string }>> }>>;
	/** API 1/10。带 request 时宿主独占展示二维码与验证区。completion 的会话由来源核验后存入 secrets。 */
	beginBrowserLogin(
		options: BrowserLoginOptions,
		signal: AbortSignal,
		request?: import("../source").BrowserLoginRequest,
	): Promise<
		Result<{
			qr: { dataUrl: string; expiresAt: string };
			completion: Promise<Result<{ cookieSnapshot: string }>>;
		}>
	>;
	/** 独立的内存登录会话。快照包含凭据，只经 secrets 显式保存；坏快照抛 TypeError。 */
	createCookieSession(snapshot?: string): {
		header(url: string): string;
		ingest(url: string, line: string): void;
		snapshot(): string;
	};
	/** 它自己的 id —— 同时是挂载点、装载目录与记账键那一段。 */
	readonly id: string;
	/** 宿主**当前**的契约档位(它认的区间的上沿)。拓展自己也可能要按它分叉。 */
	readonly hostApiVersion: number;
	/**
	 * 独立端自己的版本号(载荷版本)。**与契约版本是两件事** —— 那个决定「加不加载」,
	 * 这个是拿去报给对家看的(桥在 `welcome` 帧里把它告诉插件)。
	 */
	readonly hostVersion: string;
	/**
	 * 行的标签就是拓展的 id(面板日志页按它筛),正文里不用也不会再带 id。日志等级跟日志设置里它自己的那一格
	 * (`logging.levels.<id>`),没写就跟总等级。
	 */
	readonly logger: Logger;
	/** 自己包里的译文与当前语言,见 {@link ExtensionI18n}。只挂拓展的上下文,不在 `IntegrationContext` 上。 */
	readonly i18n: ExtensionI18n;
	// 继承自 IntegrationContext、这里不重写的:`signal`(拓展停用时中止)、`state` / `secrets`(与推送源
	// `start(ctx)` 里拿到的是同一对)、`onDispose`(卸载时要跑的收摊钩子,后注册的先跑)、
	// `reportProblem` / `resolveProblem`(报的人是自己的 id,停用时宿主替它清)。
	/** 可回收定时器。卸载时宿主统一清,拓展自己漏了也不会留下幽灵。 */
	setTimeout(fn: () => void, ms: number): Disposable;
	setInterval(fn: () => void, ms: number): Disposable;
	/**
	 * 申请一条 HTTP 总入口,回宿主分配的前缀(`/ext/<自己的 id>`)。
	 *
	 * **拓展不该知道自己挂在哪**(决策 12):handler 收到的路径已经剥掉前缀,要拼绝对
	 * 地址时才用这个返回值。一个拓展只有一条总入口,再申请一次会抛。
	 */
	mount(handler: ExtensionFetchHandler): string;
	/**
	 * 注册这个拓展的平台适配器 —— 一个拓展只有一个(决策 28),再注册一次会抛。
	 *
	 * 清单得开 `contributes.push`,否则抛。`def.start(ctx)` 拿到与核心平台适配器同一套的上下文
	 * ({@link PlatformAdapterContext}),自己的连接与入站都从那里取;交回的把手只管注销。
	 *
	 * **分发键由宿主按拓展 id 填**:自报的话,一个拓展可以声明 `"onebot"` 把内置那条连接的推送整个截走,
	 * 归属是宿主的判断。描述写在清单的 `contributes.push` 里。停用 / 卸载时宿主替它撤登记
	 * (先叫 `stop()`,再中止 `ctx.signal`);把手的 `dispose()` 幂等。
	 */
	registerPlatformAdapter(def: PlatformAdapterDef): PlatformAdapterHandle;
	/**
	 * 注册这个拓展的订阅源(当前契约形状)—— 一个拓展就是一个平台,**只许登一次**,再登会抛。
	 *
	 * 清单得开了 `contributes.subscription`,否则抛。`def.start(ctx)` 拿到与核心来源同一套的上下文
	 * ({@link ExtensionSourceContext}),三种上报都在 `ctx` 上;交回的把手只管注销。
	 *
	 * 🔴 登记是**异步**的:这里同步交回把手,宿主在后台等 `start` 落定;`start` 抛了,这一次加载就失败
	 * (原因进拓展列表),与推送源的 `start` 抛了同一个结局。停用 / 卸载时宿主替它撤登记
	 * (先叫 `stop()`,再中止 `ctx.signal`);把手的 `dispose()` 幂等。
	 */
	registerSource(def: SourceDef): SourceHandle;
	/**
	 * 认领 `/ext/<id>` 底下的 WS upgrade。
	 *
	 * 交给它的是**原样的三样原料**(`req` / `socket` / `head`)加一段剥掉前缀的路径:
	 * 握手、鉴权、帧上限、心跳全归拓展 —— 那些是协议语义(决策 26)。宿主只回答
	 * 「这条 upgrade 归谁」。
	 */
	onUpgrade(handler: ExtensionUpgradeHandler): void;
	/**
	 * 交给面板看的「视图」(ADR-0019 决策 20 / 39)—— **当前契约**。宿主在 `/api/ext/<id>/status`
	 * 下发:走 `/api/*` 才吃得到 dashboard 会话鉴权,而 `/ext/<id>/*` 是**刻意**在鉴权外的。
	 * **现取**,不缓存:面板每问一次,宿主叫一次这个回调。
	 *
	 * 🔴 回调要**同步**交回视图。交回 Promise(`async` 回调就是这样)宿主当场报错 —— 那一口画成
	 * 一条「publishView 的回调要同步交回视图」的提示,不会静默变成一份空视图;要等的东西自己先算好
	 * 存着,变了喊一声 {@link statusChanged}。
	 *
	 * 宿主先校验再画,不合规矩的**按块 / 按项**降级(决策 40):页上坏一块只换掉那一块,列表坏一项
	 * 那张卡写「状态未知」,摘要坏了就不画 —— 每一处都点名哪儿、为什么,日志里也记一行。
	 */
	publishView(fn: () => ExtensionView): void;
	/**
	 * 交上去的那份数据**变了**,喊一声。`publishView` 是现取的,盲点在「什么时候该再取」:
	 * 桥那头刚握完手,面板上那张卡还灰着,得切一下页才刷新。宿主把这一声推到面板(WS
	 * `state` 频道),面板当场重取 `/api/ext/<id>/status` 与 bot 名单。什么算「变了」由
	 * 拓展自己定 —— 桥:一条接入连上 / 断开。
	 *
	 * 放心连喊:宿主**按拓展合并**,一个短窗口(四分之一秒)里的连喊只推一次,落在窗口的尾沿 —— 最后
	 * 那一喊之后一定还有一次,面板重取到的是它之后的样子。拓展不用自己攒。
	 */
	statusChanged(): void;
	/**
	 * 自己的持久设置 —— 主人在面板上给**这个拓展**填的那些(桥的接入名单就住这儿),落盘在
	 * `config/settings/extensions/<id>.json`,**形状归拓展自己那份 zod**,宿主只保证存得住。交一份
	 * zod 进来,拿回一个现读的 {@link SettingsReader}(与内置集成读自己的设置是同一个口)。
	 * 可以叫多次,每次都是同一份数据的一个视图。(签名继承自 `IntegrationContext.settings`,这里同签名重写
	 * 只为写拓展专属的说明;推送源 `start(ctx).settings` 与它是同一份实现。)
	 *
	 * 与连接是两回事:连接是「一个 bot」,是宿主认识、推送目标能挂上去的东西;设置是拓展
	 * 为了拿到那些 bot 而需要主人填的东西(token、对家的名字……),宿主一格都不认识。
	 * ⛔ **没有写口** —— 配置的写路径在这仓里只有面板那一条(决策 30 同一条纪律)。
	 *
	 * `get()` 回 `Result<{ settings }>`、**不抛**:
	 * - 没设过:拿空对象过这份 zod。过得了是成功并带默认值,过不了回 `not_configured`(拓展照跑,
	 *   等主人填);
	 * - 带异步规则、交进来那一刻判不完:回 `unavailable`,等一拍再读;
	 * - **跑着时**存着的那份被旁路写坏(恢复备份、手改文件):回 `invalid`、带原因,并叫一次 `onChange`
	 *   —— 宿主随后把拓展收掉(ADR-0019 决策 36)。这一拍里别把 `invalid` 当成空设置:桥的做法是记着
	 *   上一份好的名单。
	 *
	 * 当前拓展的这份 zod 要与清单里的 `settings.fields` 对得上(键、类型、默认值),对不上
	 * 当场抛 —— 面板照清单画表单、宿主照 zod 解,两份漂开就是「填了存不进去」。清单声明了设置项的
	 * 当前契约**必须在 `activate` 里交**(ADR-0019 决策 35):面板写进来的值要再过它这一道,不交按加载失败算。
	 *
	 * 🔴 **只有 `activate` 期间**存着的那份过不了这份 zod 会当场抛(ADR-0019 决策 36)—— 别接住了接着
	 * 往下起:宿主认的是它自己记下的那一笔,接住了也照样不起,面板上是「设置读不了」,主人改对了宿主会
	 * 再起它一次。
	 */
	settings<T>(schema: ZodType<T>): SettingsReader<T>;
	/**
	 * 接面板上的一个「调拓展」按钮(ADR-0019 决策 22 / 42)。`name` 必须在清单的 `actions`(一串动作名)
	 * 里声明过 —— 清单是面板能按哪些钮的全集,没声明的注册当场抛;同一个名字接两次也抛。
	 *
	 * 面板经 `POST /api/ext/<id>/actions/<name>` 调(走面板会话鉴权)。抛出来的错**原话**给到面板;
	 * 30 秒没回按超时算。界面该跟着变的话,自己叫一声 `statusChanged()`。卸载时自动摘掉。
	 *
	 * 🔴 `signal` 在两种时候中止,handler 要听它、手上的请求 / 轮询接着它停:
	 * - **超时**(`reason` 是 `TimeoutError`):宿主已经回了面板一句「超时」,再接着跑下去,做完的事主人
	 *   看不见(扫码登录会在背后多存下一份账号);
	 * - **拓展停用 / 收摊**(`AbortError`):在 `onDispose` 的钩子跑之前就中止了,钩子里可以等它们收尾。
	 *
	 * 同一个动作在跑时再按,宿主直接回面板「还在跑」(409),不排队、不并发 —— 「在跑」算到 handler
	 * 真的回来为止:超时叫停了却不停的,照样挡着下一发。不同的动作互不相干。
	 */
	onAction(name: string, handler: (signal: AbortSignal) => void | Promise<void>): void;
}

/**
 * 开发入口拿到的上下文:就是这个拓展 `activate` 时那份 `ExtensionContext`,外加 `mountUrl()`。
 *
 * 开发入口的约定:
 * - 包里固定文件名 `devtools.mjs` —— 名字由宿主定,清单只写 `"devtools": {}` 开口、不带路径
 *   (ADR-0012 决策 35);
 * - 导出 `devtools(ctx: ExtensionDevtoolsContext): DevtoolsProvider`,**同步**交回;模块顶层不存状态;
 * - 只在开发版加载;拓展停用 / 卸载 / 重载时宿主撤掉它的场景(`ctx.signal` 中止);
 * - 场景 id 写不带前缀的,宿主加 `<拓展 id>.`;参数这一版只收 `text` / `number` / `enum`,
 *   别的种类整包拒;`run` 回结果,只用自己的 ctx 做事。
 */
export interface ExtensionDevtoolsContext extends ExtensionContext {
	/**
	 * 自己那条总入口在本机回环上的完整地址(形如 `http://127.0.0.1:<端口>/ext/<自己的 id>`);
	 * HTTP 还没起来时回 `undefined`,每次现取。开发入口拿它连回自己的端点 —— `ctx.mount()`
	 * 只许主入口申请一次,回的也只是前缀。
	 */
	mountUrl(): string | undefined;
}
