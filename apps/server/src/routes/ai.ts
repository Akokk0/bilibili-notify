import { CommentaryGenerator, type ConversationMessage } from "@bilibili-notify/ai";
import type {
	AiChatMessageView,
	AiChatReplyResponse,
	AiConversationListResponse,
	AiConversationMetaResponse,
	AiConversationResponse,
	AiConversationView,
	AiTestPushResponse,
	AiToolTraceView,
	AiUsageResponse,
	CreatorMemoryDetailResponse,
	CreatorMemoryDetailView,
	CreatorMemoryItemResponse,
	CreatorMemoryListResponse,
	CreatorMemorySummaryView,
} from "@bilibili-notify/contract";
import {
	AI_TOOL_CREATOR_MEMORY_DELETE,
	AI_TOOL_CREATOR_MEMORY_GET,
	AI_TOOL_CREATOR_MEMORY_SAVE,
	AI_TOOL_CREATOR_MEMORY_UPDATE,
	AI_TOOL_LOAD_SKILL,
} from "@bilibili-notify/contract";
import {
	AI_MEMORY_ITEM_MAX_CHARS,
	type AiSettings,
	AiSettingsSchema,
	aiProfileAt,
	type CardKind,
	canSendModelImages,
	type Failure,
	fail,
	hasAnyCreatorMemoryEnabled,
	type Identity,
	type ImageRef,
	isDeepSeekFlash,
	issuesFromZod,
	JEV_MAX_RULES,
	type NotificationPayload,
	ok,
	type Result,
	resolveAIProfile,
	resolveChatThinkingLevel,
	resolveCreatorMemoryEnabled,
	resolveJevService,
	resolveSpeechService,
	type Subscription,
	type SubscriptionGroup,
	sameIdentity,
	sniffImageFormat,
	subscriptionIdentityOf,
} from "@bilibili-notify/internal";
import { type Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { Conversation, ConversationMeta } from "../ai/conversation-store.js";
import {
	type CreatorMemoryStore,
	groupMemoryIdentity,
	parseGroupMemoryIdentity,
} from "../ai/creator-memory-store.js";
import {
	AUDIO_LIMIT,
	DOCUMENT_LIMIT,
	recognizeFile,
	removeDocument,
	uploadDocument,
} from "../ai/deepseek-files.js";
import { evaluateJevRules, listJevModels } from "../ai/jev.js";
import { CREATOR_MEMORY_CHAT_GUIDANCE, createCreatorMemoryTools } from "../ai/memory-chat-tools.js";
import { promptNounsOf } from "../ai/prompt-nouns.js";
import { fetchSpeech } from "../ai/speech.js";
import { LOAD_SKILL_LABEL } from "../ai/tool-label-texts.js";
import {
	buildCardWorkshopSystem,
	CARD_WORKSHOP_MAX_TOOL_ROUNDS,
	createCardWorkshopTools,
	slimCardToolArgs,
} from "../card-skins/chat-tools.js";
import type { CardSkinStore } from "../card-skins/store.js";
import { manifestSourceDescriptor } from "../extensions/extension-source.js";
import { type ExtensionEntry, entryIdentity } from "../extensions/loader.js";
import { logText, t as serverText } from "../i18n/index.js";
import { type ImageStore, imageExtOf, isValidImageRef } from "../images/image-store.js";
import { createSkillChatTool, skillInstruction } from "../maid-skills/chat-tool.js";
import type { MaidSkillReader } from "../maid-skills/reader.js";
import type { MaidSkillEntry } from "../maid-skills/store.js";
import { builtinPersonasOf, toGeneratorConfig } from "../runtime/ai-config.js";
import type { AppRuntime } from "../runtime/bootstrap.js";
import {
	type ChatSkinImage,
	createSkinChatTools,
	SKIN_MODE_SYSTEM_PROMPT,
} from "../skins/chat-tool.js";
import type { SkinStore } from "../skins/store.js";
import { creatorAccountLabelOf, platformLabelOf } from "../subscriptions/platform-label.js";
import { maskedCellsFailure } from "./masked-cells.js";
import {
	errorBodyOf,
	pipelineNotReadyMessage,
	respondFailure,
	unhandledErrorMessage,
} from "./respond-failure.js";
import { testResultOfDelivery } from "./test-result.js";
import type { RouteDeps } from "./types.js";
import { uploadBodyLimit } from "./upload-limit.js";

/**
 * 智能女仆的「试一句」。
 *
 * 拿 AI 页**当前草稿**的人格(可能还没保存)当 system prompt,用户递一句话 / 一个问题,
 * 让她回一句 → 真实推到指定的 PushTarget → 顺带把回复文本带回页面,调人格时不必跑去
 * QQ 里翻。与 `/api/cards/test`(草稿样式 + 真实推送)同形。
 */
const TestPushRequestSchema = z.object({
	targetId: z.uuid(),
	message: z.string().min(1).max(500),
	/** AI 页的草稿配置 —— 未保存的人格改动就靠它进来。 */
	ai: AiSettingsSchema,
});

// AiTestPushResponse 在 @bilibili-notify/contract(web 同源消费)。

// ---- 失败的话 ---------------------------------------------------------------
//
// 这几句在好几处要说同一件事(请求前置、SSE 帧),抄多份总有一天只改了一边。码由使用处给:
// 「没配 / 没开」都是 `not_configured`(要主人去配,等是等不好的),「服务还没起」是 `unavailable`。

/** 智能女仆的开关没打开。 */
const aiDisabledMessage = () => serverText("service.routes.ai.text.1");
/**
 * 开关开着但实例是 null,只有一个原因:baseUrl / apiKey 没填齐。这时回「尚未启用」会把人支去翻开关 ——
 * 而开关明明是开的,于是变成一个查不出原因的死胡同。直接指向该填的那两栏。
 */
const aiKeyMissingMessage = () => serverText("service.routes.ai.text.2");
/** 会话不在了(被删 / 从没有过)。 */
const conversationGoneMessage = () => serverText("service.routes.ai.text.3");
/** 当前模型无法接收聊天图片。 */
const visionNotSetMessage = () => serverText("ai.chat.imagesNotConfigured");
function stillUsesProfile(ai: AiSettings, expected: ReturnType<typeof resolveAIProfile<string>>) {
	const current = resolveAIProfile(ai);
	return (
		ai.enabled &&
		current.provider === expected.provider &&
		current.baseUrl === expected.baseUrl &&
		current.model === expected.model &&
		current.apiKey === expected.apiKey
	);
}

/** 聊天一条消息的字数上限。 */
const CHAT_MESSAGE_MAX_CHARS = 4000;
/** 单张聊天附件上限 5MB —— 与卡片背景图同口径。图库自己的线是 8MB,这是上传这一层更紧的规矩。 */
const MAX_CHAT_IMAGE_BYTES = 5 * 1024 * 1024;
/** 一条消息最多带几张图。与动态点评那条路的上限一致(`posts/post-comment.ts` 的 `POST_COMMENT_IMAGES_MAX`)。 */
const MAX_CHAT_IMAGES_PER_MESSAGE = 4;
/** 认不出是图、或不是聊天附件收的格式时对主人说的话(图库还收 gif,聊天附件不收)。 */
const chatImageUnsupportedMessage = () => serverText("service.routes.ai.text.5");

export function createAiRoute(
	deps: RouteDeps,
	opts?: {
		/**
		 * 皮肤库。给了才把 `create_skin` 挂进聊天 —— 女仆手上唯一一个会写东西的
		 * 工具,不该因为「某处装配忘了传」而以别的形式凭空出现。
		 */
		skinStore?: SkinStore;
		/**
		 * 女仆技能的读口。给了才有 `load_skill`(女仆自选)与斜杠命令那条路;
		 * 不给就当这个部署没装技能,聊天照旧。
		 */
		skillReader?: MaidSkillReader;
		/**
		 * 卡片皮肤库。给了才有卡片皮肤工坊(ADR-0015 决策 11) —— 与 `skinStore` 同理,
		 * 写能力不该因为「某处装配忘了传」而以别的形式凭空出现。
		 */
		cardSkinStore?: CardSkinStore;
		/**
		 * 给卡片工坊的 `look_card` 截一张图(data URL);回 null = 服务端没装 Chrome。
		 * 不给就当截不了(决策 19 的 🔗:看不见不报错)。
		 */
		cardSkinShot?: (skinId: string, kind: CardKind) => Promise<string | null>;
		/** 可注入的 Jev 客户端（单测用）。 */
		jevClient?: {
			evaluate: typeof evaluateJevRules;
			listModels: typeof listJevModels;
		};
		/** 拓展名单，用于解析拓展订阅的平台展示名称。 */
		extensions?: () => readonly ExtensionEntry[];
	},
): Hono {
	const app = new Hono();
	const usageStore = () => deps.runtime.pipeline?.usageStore;

	app.get("/usage", async (c) => {
		const store = usageStore();
		if (!store) return respondFailure(c, fail("unavailable", pipelineNotReadyMessage()));
		const days = Number(c.req.query("days")?.trim() || "7");
		return c.json<AiUsageResponse>(await store.query(days));
	});

	app.delete("/usage", async (c) => {
		const store = usageStore();
		if (!store) return respondFailure(c, fail("unavailable", pipelineNotReadyMessage()));
		await store.clear();
		return c.json(ok());
	});

	const jevClient = opts?.jevClient ?? {
		evaluate: evaluateJevRules,
		listModels: listJevModels,
	};
	const labelDeps = () => ({
		sources: {
			get(sourceKey: string) {
				const live = deps.runtime.sourceRegistry?.get(sourceKey);
				if (live) return live;
				const entry = opts?.extensions?.().find((one) => one.id === sourceKey);
				const descriptor = entry?.manifest && manifestSourceDescriptor(entry.manifest);
				return descriptor ? { descriptor } : undefined;
			},
		},
		extensionPlatformLabel: (sourceKey: string) => {
			const entry = opts?.extensions?.().find((one) => one.id === sourceKey);
			if (!entry) return undefined;
			const descriptor = entry.manifest && manifestSourceDescriptor(entry.manifest);
			return descriptor?.label ?? entryIdentity(entry)?.name;
		},
	});
	const describeCreator = (identity: Identity, displayId?: string) => {
		const d = labelDeps();
		return {
			platformLabel: platformLabelOf(identity.sourceKey, d),
			identityLabel: creatorAccountLabelOf(identity, d, displayId),
		};
	};

	const JevModelsRequestSchema = z
		.object({
			apiKey: z.string().optional(),
			baseUrl: z.string().optional(),
		})
		.default({});

	const JevTestRequestSchema = z.object({
		text: z.string().trim().min(1),
		rules: z.array(z.string().trim().min(1)).min(1).max(JEV_MAX_RULES),
		apiKey: z.string().optional(),
		baseUrl: z.string().optional(),
		model: z.string().optional(),
	});

	app.post("/jev/models", async (c) => {
		const rawBody = (await c.req.json().catch(() => null)) as unknown;
		const masked = maskedCellsFailure(rawBody);
		if (masked) return respondFailure(c, masked);
		const parsed = JevModelsRequestSchema.safeParse(rawBody ?? {});
		if (!parsed.success) {
			return respondFailure(
				c,
				fail("invalid", serverText("service.routes.ai.text.6"), {
					issues: issuesFromZod(parsed.error),
				}),
			);
		}
		const saved = deps.store.getGlobals().ai.jev;
		const service = resolveJevService({
			baseUrl: parsed.data.baseUrl ?? saved.baseUrl,
			apiKey: parsed.data.apiKey ?? saved.apiKey,
			model: saved.model,
		});
		const result = await jevClient.listModels(service, { signal: c.req.raw.signal });
		return result.ok ? c.json(result) : respondFailure(c, result);
	});

	app.post("/jev/test", async (c) => {
		const rawBody = (await c.req.json().catch(() => null)) as unknown;
		const masked = maskedCellsFailure(rawBody);
		if (masked) return respondFailure(c, masked);
		const parsed = JevTestRequestSchema.safeParse(rawBody);
		if (!parsed.success) {
			return respondFailure(
				c,
				fail("invalid", serverText("service.routes.ai.text.6"), {
					issues: issuesFromZod(parsed.error),
				}),
			);
		}
		const saved = deps.store.getGlobals().ai.jev;
		const service = resolveJevService({
			baseUrl: parsed.data.baseUrl ?? saved.baseUrl,
			apiKey: parsed.data.apiKey ?? saved.apiKey,
			model: parsed.data.model ?? saved.model,
		});
		const result = await jevClient.evaluate(
			service,
			{ text: parsed.data.text, rules: parsed.data.rules },
			{ signal: c.req.raw.signal },
		);
		return result.ok ? c.json(result) : respondFailure(c, result);
	});

	for (const kind of ["asr", "ocr"] as const) {
		const limit = kind === "asr" ? AUDIO_LIMIT : DOCUMENT_LIMIT;
		app.post(
			`/tools/${kind}`,
			uploadBodyLimit(limit, () => kind.toUpperCase()),
			async (c) => {
				const ai = deps.store.getGlobals().ai;
				const profile = resolveAIProfile(ai);
				if (!ai.enabled || profile.provider !== "deepseek" || !profile.apiKey || !profile.baseUrl)
					return respondFailure(c, fail("not_configured", serverText("deepseek.profile")));
				const form = await c.req.parseBody().catch(() => null);
				if (!stillUsesProfile(deps.store.getGlobals().ai, profile))
					return respondFailure(c, fail("not_configured", serverText("deepseek.profile")));
				const file = form?.file;
				if (!(file instanceof File) || !file.size || file.size > limit)
					return respondFailure(c, fail("invalid", serverText("deepseek.file")));
				const result = await recognizeFile(profile, kind, file, c.req.raw.signal);
				return result.ok ? c.json(result) : respondFailure(c, result);
			},
		);
	}

	app.post("/speech/preview", async (c) => {
		const ai = deps.store.getGlobals().ai;
		const result = await fetchSpeech(
			resolveSpeechService(ai.speech, resolveAIProfile(ai)),
			serverText("speech.sample"),
		);
		if (!result.ok) return respondFailure(c, result);
		return c.body(new Uint8Array(result.wav), 200, {
			"Content-Type": "audio/wav",
			"Cache-Control": "no-store",
		});
	});

	app.post("/test", async (c) => {
		const body = (await c.req.json().catch(() => null)) as unknown;
		// 草稿里的密钥格:带着下发时的遮挡一律 400(没动的格不带,带的是新明文或空串)。
		const masked = maskedCellsFailure(body);
		if (masked) return respondFailure(c, masked);
		const parsed = TestPushRequestSchema.safeParse(body);
		if (!parsed.success) {
			return respondFailure(
				c,
				fail("invalid", serverText("service.routes.ai.text.6"), {
					issues: issuesFromZod(parsed.error),
				}),
			);
		}
		const { targetId, message, ai } = parsed.data;

		const pipeline = deps.runtime.pipeline;
		if (!pipeline) return respondFailure(c, fail("unavailable", pipelineNotReadyMessage()));
		const target = deps.store.getTargets().find((t) => t.id === targetId);
		if (!target)
			return respondFailure(c, fail("not_found", serverText("service.routes.ai.text.7")));

		// 用草稿配置**临时**造一个 generator,用完即弃 —— 绝不碰正在跑的 commentary 实例,
		// 否则「试一句」会把未保存的人格泄进真实推送。
		const store = pipeline.usageStore;
		const generator = new CommentaryGenerator({
			serviceCtx: deps.runtime.serviceCtx,
			onUsage: store && ((entry) => void store.record(entry)),
			// 草稿里没带的 apiKey(页面从未见过真值) —— 用已存的那把补回来。
			// 两边都要按**同一个桶**取:草稿选的是哪家,就拿那家已存的 key。
			config: toGeneratorConfig(
				withStoredApiKey(ai, deps.store.getGlobals().ai, (body as { ai?: unknown }).ai),
				builtinPersonasOf(deps.store.getGlobals()),
			),
			nouns: promptNounsOf(deps),
		});
		generator.setProvidedTools(() => deps.runtime.aiToolProviders.tools());

		// 试一次、回报结果(同 cards / push 的测试推送):女仆没答上来、投递没成都是 200 + 失败那一支。
		let reply: string;
		try {
			reply = await generator.chat(message);
		} catch (err) {
			// 模型那头的错(密钥不对、余额不足、网络)—— 对端给的原因就是主人要看的,原话进 `message`。
			const msg = err instanceof Error ? err.message : String(err);
			deps.runtime.serviceCtx.logger.warn(logText("log.http.aiTestFailed"), { error: err });
			return c.json<AiTestPushResponse>(
				fail("unavailable", serverText("service.routes.ai.text.8", { value0: msg })),
			);
		}

		const payload: NotificationPayload = { kind: "text", text: reply };
		const result = await pipeline.push.sendToTarget(target.id, payload);
		const delivered = testResultOfDelivery(result);
		return c.json<AiTestPushResponse>(
			delivered.ok ? ok({ latencyMs: delivered.latencyMs, reply }) : delivered,
		);
	});

	// ---- 女仆 AI 聊天 ------------------------------------------------------
	//
	// 与上面的 `/test` 分工:那条吃**页面草稿**、用完即弃的 generator,是在
	// 调人格;这一族用**已保存**的配置和常驻的 commentary 实例,是在用配好的女仆
	// 干活。会话落磁盘(ConversationStore),重启后接着聊。
	const store = () => deps.runtime.conversationStore;

	app.get("/conversations", async (c) => {
		return c.json<AiConversationListResponse>({ conversations: await store().list() });
	});

	app.post("/conversations", async (c) => {
		// 刻意**不**依赖 pipeline / AI 配置:主人在还没配好 key 的时候点「新对话」,
		// 该看到一个空会话和一句「去把 key 填上」,而不是一个建不出来的按钮。
		//
		// 面孔(模式 / 人格)只在**这一刻**收 —— 之后没有任何接口能改它。「锁定」
		// 不是界面上藏个按钮,是根本没有那条路。
		const parsed = newConversationSchema.safeParse(await c.req.json().catch(() => ({})));
		const init = parsed.success ? parsed.data : {};
		return c.json<AiConversationResponse>({
			conversation: toDetail(await store().create(init)),
		});
	});

	app.get("/conversations/:id", async (c) => {
		const conv = await store().get(c.req.param("id"));
		if (!conv) return respondFailure(c, fail("not_found", conversationGoneMessage()));
		return c.json<AiConversationResponse>({ conversation: toDetail(conv) });
	});

	app.delete("/conversations/:id", async (c) => {
		// 只删会话,不碰它带过的图:图是图库的,按内容起名,同一张可能还被别的会话、历史行引用着。
		// 没有任何一家再引用的图,由图库清扫在宽限期过后收走(会话库就是清扫要问的引用方之一)。
		const removed = await store().remove(c.req.param("id"));
		if (!removed) return respondFailure(c, fail("not_found", conversationGoneMessage()));
		return c.json(ok());
	});

	// ---- 聊天附件 ---------------------------------------------------------
	//
	// 附件存进图库(`images/<sha256>.<ext>`),回的 id 就是图库引用;页面显示缩略图走图库的同源读口
	// `GET /api/images/<ref>`,这里不再有读口。聊天这一家登记成了图库的引用方(`runtime.chatImages`)。

	/** 上传一张附件 → 存进图库,返回图库引用(字段叫 `id`)供随消息带上。 */
	// 闸在 parseBody 之前:超大的当场回绝,别先整份读进那 512MB 的堆里。见 upload-limit.ts。
	app.post(
		"/assets",
		uploadBodyLimit(MAX_CHAT_IMAGE_BYTES, () => serverText("service.routes.ai.text.9")),
		async (c) => {
			const body = await c.req.parseBody().catch(() => null);
			const file = body?.file;
			if (!(file instanceof File))
				return respondFailure(c, fail("invalid", serverText("service.routes.ai.text.10")));
			const bytes = new Uint8Array(await file.arrayBuffer());
			const refusal = chatUploadRefusal(bytes);
			if (refusal) return respondFailure(c, fail("invalid", refusal));
			const stored = await deps.runtime.chatImages.put(bytes);
			if (!stored.ok) {
				if (stored.code === "invalid") return respondFailure(c, stored);
				// 磁盘写失败之类是环境的事:原话(里头可能带路径)只进日志,客户端拿一句固定的话 —— 与全局出错处理同一个口径。
				deps.runtime.serviceCtx.logger.error(logText("log.http.attachmentWriteFailed"), {
					code: stored.code,
					message: stored.message,
				});
				return respondFailure(c, fail(stored.code, unhandledErrorMessage()));
			}
			return c.json(ok({ id: stored.ref }));
		},
	);

	/**
	 * 让女仆看一眼首轮问答,给这个会话起个标题。
	 *
	 * 单开一条路而不是塞进聊天流:标题是**装饰**,聊天是正事。混在一起的话,
	 * 起名慢一点就得让主人多等着流不结束,起名失败还得在流里区分「回复失败」和
	 * 「只是没起出名字」两种错。分开之后,这条怎么错都不碍着已经聊完的那一轮。
	 *
	 * 只看首轮:标题说的是这个会话**从哪儿开始**的,给全量历史既贵又跑题。
	 *
	 * 起名失败一律回 200 + 当前标题。前端拿它去更新侧栏,没起出来就是没变化 ——
	 * 不值得为一个装饰弹红字,尤其余额不足那会儿主人正为聊天本身发愁。
	 */
	app.post("/conversations/:id/title", async (c) => {
		const pipeline = deps.runtime.pipeline;
		if (!pipeline) return respondFailure(c, fail("unavailable", pipelineNotReadyMessage()));
		const commentary = pipeline.commentary;
		if (!commentary) return respondFailure(c, fail("not_configured", aiKeyMissingMessage()));

		const conv = await store().get(c.req.param("id"));
		if (!conv) return respondFailure(c, fail("not_found", conversationGoneMessage()));

		const firstRound = conv.messages.slice(0, 2);
		// 起过就不再起 —— 侧栏那行是主人认会话的路标,不该被反复挪。判据是这个
		// 标记而**不是**「刚聊完第一轮」:拿轮次当判据的话,功能上线前就存在的
		// 会话里早已有好几条消息,永远轮不上,标题永远停在首问那句。
		//
		// 一问一答都齐了才值得起名。只有半轮(或空会话)没什么可总结的,那一次
		// 调用纯属白花。
		if (conv.autoTitled || firstRound.length < 2) {
			return c.json({ conversation: toMeta(conv) } satisfies AiConversationMetaResponse);
		}

		try {
			const title = await commentary.summarizeTitle(
				firstRound.map((m) => ({ role: m.role, content: m.content })),
			);
			const updated = await store().setTitle(conv.id, title);
			if (updated)
				return c.json({ conversation: toMeta(updated) } satisfies AiConversationMetaResponse);
		} catch (err) {
			// warn 而不是 debug:界面上这条是**静默**失败(标题原样留着),主人只会
			// 看到「标题还是我那句提问」,却不知道为什么。日志页里得留下原因,
			// 否则这就是一条无从下手的故障。
			deps.runtime.serviceCtx.logger.warn(logText("log.http.chatTitleFailed"), { error: err });
		}
		return c.json({ conversation: toMeta(conv) } satisfies AiConversationMetaResponse);
	});

	/**
	 * 聊天。响应是 **SSE**,不是一次性 JSON。
	 *
	 * 三种事件:`delta`(正文分片,来一段发一段)、`done`(落盘后的两条消息 +
	 * 会话元信息)、`error`(失败的原因,与非 2xx 的错误体同形)。一次回答动辄十几秒,
	 * 攒到最后一次性甩出来的话,那十几秒里页面上只有三个跳动的点,读起来像卡住了。
	 *
	 * **前置条件仍然走普通 JSON + 非 200 状态码。**这类错误("还没配 key")跟
	 * 「聊到一半断了」是两回事:前者应该像任何一个失败的请求那样被 fetch 直接
	 * 拒掉,而不是先回一个 200 的流、再在流里说其实不行 —— 那样调用方得把两种
	 * 失败分两处处理。所以 SSE 只在真的要开始生成时才开。两处的失败都是
	 * `{ code, message, issues? }`,一头经 `respondFailure`、一头经 `errorBodyOf`。
	 */
	app.post(
		"/conversations/:id/chat",
		uploadBodyLimit(DOCUMENT_LIMIT, () => serverText("deepseek.document")),
	);
	app.post("/conversations/:id/chat", async (c) => {
		const multipart = c.req.header("content-type")?.startsWith("multipart/form-data");
		const documentProfile = multipart ? resolveAIProfile(deps.store.getGlobals().ai) : null;
		const form = multipart ? await c.req.parseBody().catch(() => null) : null;
		const document = form?.document;
		if (
			multipart &&
			(!(document instanceof File) || !document.size || document.size > DOCUMENT_LIMIT)
		)
			return respondFailure(c, fail("invalid", serverText("deepseek.file")));
		let raw: { message?: unknown } | null = null;
		try {
			raw = multipart ? JSON.parse(String(form?.request)) : await c.req.json();
		} catch {
			/* Normal validation handles a malformed request. */
		}

		// 空话单独说:这是最常见的一种"不对",zod 的英文默认话("Too small…")不该出现在主人眼前。
		if (typeof raw?.message !== "string" || raw.message.trim() === "") {
			return respondFailure(c, fail("invalid", serverText("service.routes.ai.text.11")));
		}
		const parsed = ChatRequestSchema.safeParse(raw);
		if (!parsed.success) {
			return respondFailure(
				c,
				fail(
					"invalid",
					serverText("service.routes.ai.text.12", {
						value0: CHAT_MESSAGE_MAX_CHARS,
						value1: MAX_CHAT_IMAGES_PER_MESSAGE,
					}),
					{ issues: issuesFromZod(parsed.error) },
				),
			);
		}
		const message = parsed.data.message.trim();

		const pipeline = deps.runtime.pipeline;
		if (!pipeline) return respondFailure(c, fail("unavailable", pipelineNotReadyMessage()));
		if (!deps.store.getGlobals().ai.enabled) {
			return respondFailure(c, fail("not_configured", aiDisabledMessage()));
		}
		const commentary = pipeline.commentary;
		if (!commentary) return respondFailure(c, fail("not_configured", aiKeyMissingMessage()));

		if (
			documentProfile &&
			(!isDeepSeekFlash(documentProfile.provider, documentProfile.model) ||
				!documentProfile.apiKey ||
				!documentProfile.baseUrl)
		)
			return respondFailure(c, fail("not_configured", serverText("deepseek.profile")));
		const conv = await store().get(c.req.param("id"));
		if (!conv) return respondFailure(c, fail("not_found", conversationGoneMessage()));

		const attached = parsed.data.images ?? [];
		if (attached.length > 0) {
			const aiCfg = deps.store.getGlobals().ai;
			const aiProfile = resolveAIProfile(aiCfg);
			if (!canSendModelImages(aiProfile)) {
				return respondFailure(c, fail("not_configured", visionNotSetMessage()));
			}
		}
		// 主人这一问贴的图(见 readImageUrls:为什么带字节而不是地址)。
		const resolved = attached.length > 0 ? await resolveAttachedImages(deps.runtime, attached) : [];

		/**
		 * 这一问自己没带图时,**捎上最近那一次的**。
		 *
		 * 拼历史只带 content,`m.images` 整个丢掉 —— 女仆不是「忘了」那张图,是从来
		 * 没看见过,于是下一句就请主人再传一遍。而主人自己传的那张往往正是整段对话的
		 * 题眼(做皮肤的参考图、要认的截图),让他一遍遍重传是把最不该重复的一步重复。
		 *
		 * 只捎最近一次、且只在这一问空手时捎:主人重新挑了图就说明他要问的是新的那张,
		 * 旧的一并端上去只会分散注意力,还要多付一份钱。捎来的图**不进落盘的 images**
		 * —— 那一问并没有真的带图,记错了会让重开会话时这条消息凭空多出缩略图。
		 */
		let carried: Array<{ ref: ImageRef; url: string }> = [];
		if (resolved.length === 0) {
			// 先找有没有这么一条,再去碰图库 —— 一句话都不带图的普通聊天(绝大多数)
			// 不该为这个功能多走一步,更不该去读它本来用不着的磁盘。
			const recent = [...conv.messages].reverse().find((m) => m.images?.length);
			if (recent?.images?.length) {
				carried = await readImageUrls(deps.runtime.imageStore, recent.images);
			}
		}

		/**
		 * 这一轮女仆**看得见**的那批图:主人这一问贴的,空手时是捎来的最近那一批。
		 *
		 * 算一次并起个名字 —— 从前「有 resolved 用 resolved,否则用 carried」在下面
		 * 两处各推导一遍(喂给视觉模型的、做壁纸取的),而这两处**必须选同一批**:
		 * 女仆描述得出的图就得是她做得出壁纸的图,否则主人贴完图聊两句再说「用刚才
		 * 那张当背景」,会撞上「她说得出那张图长什么样、一动手却说你没贴图」。
		 *
		 * 落盘那一处**刻意不用它**:捎来的图不算这一问带的图(见 carried 的文档)。
		 */
		const visible = resolved.length > 0 ? resolved : carried;

		// 先在内存里拼出「历史 + 这一问」交给女仆,**拿到回复之后才落盘**。
		// 反过来先写用户消息的话,AI 那一跳一失败,磁盘上就留下一个没人回答的
		// 问题;主人重开会话看到的是自己在自言自语,还得手动删。
		const history: ConversationMessage[] = [
			...conv.messages.map((m) => ({ role: m.role, content: m.content })),
			{ role: "user" as const, content: message },
		];

		/**
		 * 皮肤工坊模式的装配。写能力**只在这个模式里存在**(主人拍板的隔离):
		 * 日常聊天的上下文里有 B 站动态正文、图片里的字这些外部可控文本,写工具
		 * 挂在那儿就是给注入面开口。这个模式反过来 —— 人格、B 站只读工具都不带,
		 * 模型手上只有 create_skin 一把(联网搜索按主人那颗胶囊来,做「某部作品
		 * 风格」的皮肤离不开它)。
		 *
		 * 工具**每个请求现配**:它带着「一轮最多两套」的预算,建在装配处的话那把
		 * 计数器会跨请求累加 —— 聊到第三句就再也做不了皮肤,而且得重启才恢复。
		 */
		// 面孔归会话所有(见 newConversationSchema)—— 这一行是「锁定」的落点。
		const skinMode = conv.mode === "skin";
		const cardMode = skinMode && conv.skinTarget === "card";
		if (skinMode && !(cardMode ? opts?.cardSkinStore : opts?.skinStore)) {
			// 静默退回普通聊天(或另一种工坊)的话,主人会在一个根本做不了这种皮肤的
			// 窗口里反复说「做套皮肤」,而女仆一本正经地打太极。
			return respondFailure(c, fail("unsupported", serverText("service.routes.ai.text.13")));
		}
		const skinTools =
			skinMode && !cardMode && opts?.skinStore
				? createSkinChatTools({
						skinStore: opts.skinStore,
						// 热读同 `/api/dashboard/skins/:id/ai`:pipeline 是后挂的,别做快照。
						generator: () => deps.runtime.pipeline?.commentary ?? null,
						/**
						 * 壁纸的来源:主人这一问贴的图;**这一问空手就用捎来的那张** —— 跟
						 * 喂给视觉模型的是同一批。女仆看得见的图她就得做得出壁纸,否则主人
						 * 贴完图聊两句再说「用刚才那张当背景」,会撞上「她描述得出那张图、
						 * 一动手却说你没贴图」这种自相矛盾。
						 *
						 * 字节直接从图库读 —— 上面那两份存的是喂给视觉模型的 data
						 * URL,拿它再解一次 base64 只是绕远路。扩展名从引用本身得出。
						 */
						attachedImage: async (): Promise<ChatSkinImage | null> => {
							// 读到一张就收手:壁纸只要一张,后面那几张(每张上限 5MB)读进来也是扔。
							for (const { ref } of visible) {
								const img = await deps.runtime.imageStore.read(ref);
								const ext = imageExtOf(ref);
								if (img && ext) return { bytes: img.bytes, ext };
							}
							return null;
						},
					})
				: undefined;

		/**
		 * 卡片皮肤工坊(ADR-0015 决策 11–23)。同样**每个请求现配**:「一轮两套」的预算
		 * 活在工具的闭包里。账本读的是盘上那份,新记的**当场**写回 —— 这一轮后面失败了,
		 * 下一句也不会把同一套再复制一份(决策 18 的 🔗)。
		 */
		const cardWorkshop =
			cardMode && opts?.cardSkinStore
				? createCardWorkshopTools({
						store: opts.cardSkinStore,
						ledger: conv.cardSkinLedger ?? { owned: [], forks: {} },
						record: async (entry) => {
							// 会话在这一轮里被删了就记不下 —— 这一轮末尾本来也会报「会话不存在」。
							await store().recordCardSkin(conv.id, entry);
						},
						activeId: () => deps.store.getGlobals().defaults.cardSkin,
						...(opts.cardSkinShot ? { shoot: opts.cardSkinShot } : {}),
					})
				: undefined;

		/**
		 * 工坊的整套装配 —— 工具、顶掉人格的 system、不带内置只读工具。两种工坊互斥,
		 * 各自的 system 只跟着自己那把工具走;这里原先是日常聊天调用处的一个三元,
		 * 只容得下一种工坊。
		 */
		const workshop = cardWorkshop
			? {
					extraTools: cardWorkshop.tools,
					// 订阅随时会增减,每次进工坊都按当下的全局来源重拼叫法。
					systemPrompt: buildCardWorkshopSystem(promptNounsOf(deps)()),
					builtinTools: false,
					// 从零做一整套至少 8 把调用,默认的 8 轮正好卡死(决策 23 的 🔗)。
					maxToolRounds: CARD_WORKSHOP_MAX_TOOL_ROUNDS,
				}
			: skinTools
				? { extraTools: skinTools, systemPrompt: SKIN_MODE_SYSTEM_PROMPT, builtinTools: false }
				: undefined;

		/**
		 * 女仆技能。**皮肤工坊里一条都不挂** —— 那是专职窗口(人格不带、B 站只读
		 * 工具也不带),技能正文串进去只会跟工坊自己的 system 打架。
		 *
		 * 每个请求现读盘:主人刚在编辑器里改完一条,下一句话就该用上新的;更要紧的是
		 * 他可能刚往 dataRoot 里手放了一份(ADR 决策 3)。
		 */
		let skillTool: ReturnType<typeof createSkillChatTool> = null;
		let pickedSkill: MaidSkillEntry | undefined;
		// 工坊里打了斜杠命令 → 当场说清用不了。静默忽略的话,主人看着自己打的
		// `/weekly-report` 发了出去、女仆却当普通话回了一句,而消息流里连一枚
		// 痕迹都没有 —— 他没法从界面上看出技能压根没生效。
		if (skinMode && parsed.data.skill !== undefined) {
			return respondFailure(c, fail("unsupported", serverText("service.routes.ai.text.14")));
		}
		if (!skinMode && opts?.skillReader) {
			await opts.skillReader.reload();
			const named = parsed.data.skill;
			if (named !== undefined) {
				pickedSkill = opts.skillReader.get(named);
				// 认不得就当场拒。静默发出去的话,主人以为在用技能、其实在跟模型说
				// 一句它不认识的暗号 —— 老 `/锐评 只看这三个人` 栽的正是这个坑。
				// 这一步在 markBusy 之前,所以没有账要销。
				if (!pickedSkill)
					return respondFailure(
						c,
						fail("not_found", serverText("service.routes.ai.text.15", { value0: named })),
					);
			} else {
				// 主人自己点名了就不必再挂「读技能」那把工具 —— 正文这一轮已经在
				// system 里了,再让模型去调一次是白烧一轮。
				skillTool = createSkillChatTool(opts.skillReader.list());
			}
		}

		const effectiveSubscriptions = () => deps.store.getSubscriptions?.("effective") ?? [];
		const readGroups = (): SubscriptionGroup[] =>
			typeof deps.store.getSubscriptionGroups === "function"
				? deps.store.getSubscriptionGroups()
				: [];
		const creatorMemoryStore = deps.runtime.creatorMemoryStore;
		const subs = effectiveSubscriptions();
		const memoryChatEnabled =
			!skinMode &&
			Boolean(creatorMemoryStore) &&
			hasAnyCreatorMemoryEnabled(subs, deps.store.getGlobals().ai);
		const memoryToolNames: ReadonlySet<string> = new Set([
			AI_TOOL_CREATOR_MEMORY_GET,
			AI_TOOL_CREATOR_MEMORY_SAVE,
			AI_TOOL_CREATOR_MEMORY_UPDATE,
			AI_TOOL_CREATOR_MEMORY_DELETE,
		]);
		const skillAllowsMemory =
			!pickedSkill?.allowedTools ||
			pickedSkill.allowedTools.some((name) => memoryToolNames.has(name));
		const describeGroupForChat = (group: SubscriptionGroup) => {
			const members = effectiveSubscriptions().filter((s) => s.subscriptionGroupId === group.id);
			const platformLabel =
				[
					...new Set(members.map((m) => describeCreator(subscriptionIdentityOf(m)).platformLabel)),
				].join(" / ") || serverText("memory.groupAccounts", { count: members.length });
			return {
				platformLabel,
				identityLabel: serverText("memory.groupAccounts", { count: members.length }),
			};
		};
		const memoryTools =
			memoryChatEnabled && creatorMemoryStore
				? createCreatorMemoryTools({
						memoryStore: creatorMemoryStore,
						listSubscriptions: effectiveSubscriptions,
						listGroups: readGroups,
						getAiSettings: () => deps.store.getGlobals().ai,
						describeCreator: (identity) => {
							const sub = effectiveSubscriptions().find((s) =>
								sameIdentity(subscriptionIdentityOf(s), identity),
							);
							const displayId = sub
								? deps.runtime.subscriptionStateStore?.get(sub.id)?.cachedProfile?.displayId
								: undefined;
							return describeCreator(identity, displayId);
						},
						describeGroup: describeGroupForChat,
					})
				: [];
		const normalExtraTools = [...(skillTool ? [skillTool] : []), ...memoryTools];
		const mergedSystemSuffix = [
			pickedSkill ? skillInstruction(pickedSkill) : "",
			memoryTools.length > 0 && skillAllowsMemory ? CREATOR_MEMORY_CHAT_GUIDANCE : "",
		]
			.filter(Boolean)
			.join("\n\n");

		// 这一轮开跑。期间盘上仍是零消息(消息「拿到回复之后才落盘」,见上面那段),
		// 不标一下的话 list() 会把主人正聊着的这一场当空壳藏起来 —— 皮肤生成要几
		// 分钟,侧栏里却没有「我正在聊的那条」。
		const doneBusy = store().markBusy(conv.id);
		return streamSSE(c, async (sse) => {
			const sendFailure = (failure: Failure) =>
				sse.writeSSE({ event: "error", data: JSON.stringify(errorBodyOf(failure)) });
			let uploadedId: string | undefined;
			try {
				/**
				 * 这一轮调过的工具,按**开始**的先后排 —— 那是主人眼看着它们冒出来的
				 * 顺序,落盘之后重开会话得对得上。所以 start 时就占好位子,end 只回填
				 * 成败,而不是等 end 再往后排(那样先开后完的会被插到后面去)。
				 *
				 * 落盘时只取回填过的:一条永远停在「进行中」的痕迹,在界面上就是一个
				 * 转到天荒地老的圈,而落完盘就再没有第二次机会补状态了。
				 */
				const slots: Array<{
					name: string;
					args: Record<string, string>;
					label?: string;
					argText?: string;
					ok?: boolean;
					message?: string;
					sources?: Array<{ title: string; url: string; siteName?: string }>;
				}> = [];
				const byId = new Map<string, (typeof slots)[number]>();

				/**
				 * 斜杠命令那条路的痕迹。
				 *
				 * 技能是主人点名的,没有真的走一趟工具环,但**界面上要一样看得见**
				 * (ADR 决策 9):不留痕的话,女仆突然换了套说法而消息流里毫无交代。
				 * 所以手工补一枚,与模型自选那条路长得一模一样 —— 它先冒出来、
				 * 排在所有真工具之前,那正是它发生的时刻。
				 */
				if (pickedSkill) {
					const args = { name: pickedSkill.name };
					// 与模型自选那条路的 start 事件一样自带标签(技能名没有空白,不必再规整)。
					const ev = {
						name: AI_TOOL_LOAD_SKILL,
						args,
						label: LOAD_SKILL_LABEL.label,
						argText: pickedSkill.name,
					};
					slots.push({ ...ev, ...ok() });
					await sse.writeSSE({
						event: "tool",
						data: JSON.stringify({ phase: "start", id: "skill", ...ev }),
					});
					await sse.writeSSE({
						event: "tool",
						data: JSON.stringify({ phase: "end", id: "skill", ...ev, ...ok() }),
					});
				}

				// 思考流的账本。分片原样拼接 —— AI 生成器那边多轮(工具轮)的思考也走同一个
				// 回调,这里不感知轮次边界。
				let reasoning = "";

				let reply: string;
				try {
					// 聊天的思考设置与 AI 生成器(点评/总结)分了家。开关是会话级的,按消息走
					// 请求体,不带 = 关(配置里已经没有它的位置);等级始终从配置读。
					if (document instanceof File && documentProfile) {
						if (sse.aborted || c.req.raw.signal.aborted) return;
						if (!stillUsesProfile(deps.store.getGlobals().ai, documentProfile)) {
							await sendFailure(fail("not_configured", serverText("deepseek.profile")));
							return;
						}
						const uploaded = await uploadDocument(
							documentProfile,
							document,
							form?.layout === "rich",
						);
						if (!uploaded.ok) {
							await sendFailure(uploaded);
							return;
						}
						uploadedId = uploaded.id;
						if (sse.aborted || c.req.raw.signal.aborted) return;
						if (!stillUsesProfile(deps.store.getGlobals().ai, documentProfile)) {
							await sendFailure(fail("not_configured", serverText("deepseek.profile")));
							return;
						}
					}
					reply = await commentary.chatStatelessStream(history, {
						...(uploadedId ? { documentId: uploadedId } : {}),
						imageUrls: visible.length > 0 ? visible.map((v) => v.url) : undefined,
						thinking: {
							enableThinking: parsed.data.thinking ?? false,
							thinkingLevel: resolveChatThinkingLevel(deps.store.getGlobals().ai),
						},
						// 联网搜索同样会话级;不带 = 不开。执行器没配置时生成器静默不挂。
						// 皮肤工坊里照样透传 —— 「做套某部作品风格的皮肤」得先查得到那部
						// 作品的代表色,靠模型记忆猜配色多半是白做一趟。
						webSearch: parsed.data.search ?? false,
						// 人格同样归会话所有。皮肤工坊那条路整段顶掉 system,人格本来就
						// 不在场 —— 这个字段只对日常聊天起作用。
						persona: conv.persona,
						// 主人点名的那条技能 + 创作者记忆引导:按需拼接进 systemSuffix，工具面按 allowed-tools 收窄。
						...(mergedSystemSuffix ? { systemSuffix: mergedSystemSuffix } : {}),
						...(pickedSkill?.allowedTools ? { restrictTools: pickedSkill.allowedTools } : {}),
						/**
						 * 工坊与技能/记忆工具互斥。真正保证互斥的是上面的 `!skinMode` 判断;
						 * 这里仍写成二选一,让互斥在一处看得见 —— 工坊的 system 与
						 * builtinTools 只挂在它自己那支上,被顶掉就没了。
						 */
						...(workshop ?? (normalExtraTools.length > 0 ? { extraTools: normalExtraTools } : {})),
						onDelta: (text) => {
							// 不 await:回调是同步的,这里排一次写就行。真要背压也轮不到
							// 这一层管 —— SSE 的写在内存里排队,量级是几十 KB。
							void sse.writeSSE({ event: "delta", data: JSON.stringify({ text }) });
						},
						onReasoning: (text) => {
							// 先转发再记账,与 tool 事件同一个纪律:实时那一份才是这个回调
							// 存在的理由,落盘是顺带。
							void sse.writeSSE({ event: "reasoning", data: JSON.stringify({ text }) });
							reasoning += text;
						},
						onToolEvent: (raw) => {
							// 卡片工坊的写工具入参动辄几 KB,上流与落盘都只留认得出是哪块的那几项。
							const ev =
								raw.phase === "start" && cardWorkshop
									? { ...raw, args: slimCardToolArgs(raw.name, raw.args) }
									: raw;
							// 先转发再记账:实时那一份才是这个事件存在的理由,落盘是顺带。
							void sse.writeSSE({ event: "tool", data: JSON.stringify(ev) });
							if (ev.phase === "start") {
								const slot = {
									name: ev.name,
									args: ev.args,
									...(ev.label !== undefined ? { label: ev.label } : {}),
									...(ev.argText !== undefined ? { argText: ev.argText } : {}),
								};
								slots.push(slot);
								byId.set(ev.id, slot);
								return;
							}
							// progress 只转发不记账:它是「此刻」的东西,存进历史就是一条过期的
							// 数字(重开会话看到「已写 860 字」毫无意义)。落盘的痕迹只认收了尾的。
							if (ev.phase === "progress") return;
							const slot = byId.get(ev.id);
							if (slot) {
								slot.ok = ev.ok;
								// 失败的那句话:落盘后重开会话还看得到「为什么没查到」。
								if (ev.message !== undefined) slot.message = ev.message;
								// web_search 的来源列表:落盘后重开会话还能点开「来源」。
								if (ev.sources) slot.sources = ev.sources;
							}
						},
					});
				} catch (err) {
					// 模型那头的错(密钥不对、余额不足、网络、中途断流)—— 对端给的原因就是主人要看的,
					// 原话进 `message`。帧体与非 2xx 的错误体同形。
					const reason = err instanceof Error ? err.message : String(err);
					await sendFailure(
						fail("unavailable", serverText("service.routes.ai.text.16", { value0: reason })),
					);
					return;
				}

				const traces = slots.filter((s): s is AiToolTraceView => s.ok !== undefined);
				const updated = await store().appendMessages(conv.id, [
					// 存**能用的那些**引用,不是主人递进来的原样 —— 存进去的每一个都得
					// 在图库里真实存在,否则重开会话时那几个格子就是一片碎图。
					{ role: "user", content: message, images: resolved.map((r) => r.ref) },
					// reasoning 只作展示,store 会在空串时略去字段;历史回传给模型的
					// 路径(上面的 history 拼装)读的是 content,思考永不回炉。
					{
						role: "assistant",
						content: reply,
						tools: traces,
						reasoning,
						// 这一轮碰过的卡片皮肤 —— 消息末尾的预览块照它画(决策 20 的 🔗)。
						...(cardWorkshop ? { cardSkins: cardWorkshop.touched() } : {}),
					},
				]);
				if (!updated) {
					// 聊天期间这个会话被删了(另一个标签页 / 超出会话数上限被修剪)。
					await sendFailure(fail("not_found", conversationGoneMessage()));
					return;
				}

				const [user, assistant] = updated.messages.slice(-2) as [
					AiChatMessageView,
					AiChatMessageView,
				];
				const payload: AiChatReplyResponse = {
					user,
					reply: assistant,
					conversation: toMeta(updated),
				};
				await sse.writeSSE({ event: "done", data: JSON.stringify(payload) });
			} finally {
				// 早退(报错 / 会话被删)与正常收尾都要销账,漏一次这场就永久钉在侧栏上。
				doneBusy();
				if (uploadedId && documentProfile) {
					const cleanup = await removeDocument(documentProfile, uploadedId);
					if (!cleanup.ok)
						deps.runtime.serviceCtx.logger.warn(logText("log.http.deepseekFileCleanup"), {
							code: cleanup.code,
							upstreamCode: cleanup.upstreamCode,
						});
				}
			}
		});
	});

	// ---- 创作者长期记忆与近期点评管理 -----------------------------------------
	const memoryStoreOrFail = (): Result<{ store: CreatorMemoryStore }> => {
		const store = deps.runtime.creatorMemoryStore;
		return store ? ok({ store }) : fail("unavailable", serverText("memory.unavailable"));
	};

	const MemoryItemBodySchema = z.object({
		content: z
			.string()
			.trim()
			.min(1, { error: () => serverText("memory.emptyContent") })
			.max(AI_MEMORY_ITEM_MAX_CHARS, {
				error: () => serverText("memory.tooLong", { max: AI_MEMORY_ITEM_MAX_CHARS }),
			}),
	});

	const buildCreatorSummary = (
		identity: Identity,
		data: Awaited<ReturnType<CreatorMemoryStore["get"]>>,
		sub: Subscription | undefined,
		aiSettings: AiSettings,
	): CreatorMemorySummaryView => {
		const cachedProfile = sub
			? deps.runtime.subscriptionStateStore?.get(sub.id)?.cachedProfile
			: undefined;
		const { platformLabel, identityLabel } = describeCreator(identity, cachedProfile?.displayId);
		const displayName = cachedProfile?.name?.trim() || identityLabel;
		const prompt = sub?.overrides.ai?.prompt?.trim() || undefined;
		return {
			identity: { sourceKey: identity.sourceKey, externalId: identity.externalId },
			...(sub ? { subscriptionId: sub.id } : {}),
			displayName,
			...(cachedProfile?.avatar ? { avatar: cachedProfile.avatar } : {}),
			platformLabel,
			identityLabel,
			memoryEnabled: resolveCreatorMemoryEnabled(sub?.overrides.ai, aiSettings),
			...(sub?.overrides.ai?.memoryEnabled !== undefined
				? { memoryOverride: sub.overrides.ai.memoryEnabled }
				: {}),
			...(prompt ? { prompt } : {}),
			memoryCount: data.memories.length,
			recentCommentCount: data.recentComments.length,
			...(data.updatedAt ? { updatedAt: data.updatedAt } : {}),
		};
	};

	const effectiveSubs = () => deps.store.getSubscriptions?.("effective") ?? [];
	const readGroups = (): SubscriptionGroup[] =>
		typeof deps.store.getSubscriptionGroups === "function"
			? deps.store.getSubscriptionGroups()
			: [];

	const buildGroupSummary = (
		group: SubscriptionGroup,
		members: Subscription[],
		data: Awaited<ReturnType<CreatorMemoryStore["get"]>>,
		aiSettings: AiSettings,
	): CreatorMemorySummaryView => {
		const avatarSub = members.find((m) => m.id === group.avatarSubscriptionId) ?? members[0];
		const avatar = avatarSub
			? deps.runtime.subscriptionStateStore?.get(avatarSub.id)?.cachedProfile?.avatar
			: undefined;
		const platformLabel = [
			...new Set(members.map((m) => describeCreator(subscriptionIdentityOf(m)).platformLabel)),
		].join(" / ");
		const prompt = group.overrides.ai?.prompt?.trim() || undefined;
		return {
			identity: groupMemoryIdentity(group.id),
			subscriptionGroupId: group.id,
			displayName: group.name,
			...(avatar ? { avatar } : {}),
			platformLabel,
			identityLabel: serverText("memory.groupAccounts", { count: members.length }),
			memoryEnabled:
				members.length > 0
					? members.some((m) => resolveCreatorMemoryEnabled(m.overrides.ai, aiSettings))
					: resolveCreatorMemoryEnabled(group.overrides.ai, aiSettings),
			...(group.overrides.ai?.memoryEnabled !== undefined
				? { memoryOverride: group.overrides.ai.memoryEnabled }
				: {}),
			...(prompt ? { prompt } : {}),
			memoryCount: data.memories.length,
			recentCommentCount: data.recentComments.length,
			...(data.updatedAt ? { updatedAt: data.updatedAt } : {}),
		};
	};

	const buildCreatorDetail = async (
		ms: CreatorMemoryStore,
		identity: Identity,
	): Promise<CreatorMemoryDetailView> => {
		const aiSettings = deps.store.getGlobals().ai;
		const subs = effectiveSubs();
		const subscriptionGroupId = parseGroupMemoryIdentity(identity);
		const group = subscriptionGroupId
			? readGroups().find((g) => g.id === subscriptionGroupId)
			: undefined;
		const data = await ms.get(identity);
		const summary = group
			? buildGroupSummary(
					group,
					subs.filter((s) => s.subscriptionGroupId === group.id),
					data,
					aiSettings,
				)
			: buildCreatorSummary(
					identity,
					data,
					subs.find((s) => sameIdentity(subscriptionIdentityOf(s), identity)),
					aiSettings,
				);
		return {
			...summary,
			memories: data.memories.map(({ id, content, source, createdAt, updatedAt }) => ({
				id,
				content,
				source,
				createdAt,
				updatedAt,
			})),
			recentComments: data.recentComments.map(
				({ postId, postSummary, comment, url, createdAt }) => ({
					postId,
					postSummary,
					comment,
					url,
					createdAt,
				}),
			),
		};
	};

	const identityParams = (
		sourceKey: string,
		externalId: string,
	): Result<{ identity: Identity }> => {
		const sk = sourceKey.trim();
		const eid = externalId.trim();
		if (!sk || !eid) return fail("invalid", serverText("memory.invalidCreator"));
		return ok({ identity: { sourceKey: sk, externalId: eid } });
	};

	const requireMemoryTarget = (
		c: Context,
	): Result<{ store: CreatorMemoryStore; identity: Identity }> => {
		const storeRes = memoryStoreOrFail();
		if (!storeRes.ok) return storeRes;
		const idRes = identityParams(c.req.param("sourceKey") ?? "", c.req.param("externalId") ?? "");
		if (!idRes.ok) return idRes;
		let targetIdentity = idRes.identity;
		if (!parseGroupMemoryIdentity(targetIdentity)) {
			const groupIds = new Set(readGroups().map((g) => g.id));
			const matched = effectiveSubs().find((s) =>
				sameIdentity(subscriptionIdentityOf(s), targetIdentity),
			);
			if (matched?.subscriptionGroupId && groupIds.has(matched.subscriptionGroupId)) {
				targetIdentity = groupMemoryIdentity(matched.subscriptionGroupId);
			}
		}
		return ok({ store: storeRes.store, identity: targetIdentity });
	};

	const parseMemoryContent = async (c: Context): Promise<Result<{ content: string }>> => {
		const body = await c.req.json().catch(() => null);
		const parsed = MemoryItemBodySchema.safeParse(body);
		if (!parsed.success) {
			return fail("invalid", parsed.error.issues[0]?.message ?? serverText("memory.emptyContent"), {
				issues: issuesFromZod(parsed.error),
			});
		}
		return ok({ content: parsed.data.content });
	};

	app.get("/memories", async (c) => {
		const storeRes = memoryStoreOrFail();
		if (!storeRes.ok) return respondFailure(c, storeRes);
		const ms = storeRes.store;
		const aiSettings = deps.store.getGlobals().ai;
		const subs = effectiveSubs();
		const groups = readGroups();
		const groupById = new Map(groups.map((g) => [g.id, g]));
		type MemoryEntry =
			| { kind: "group"; group: SubscriptionGroup; members: Subscription[] }
			| { kind: "solo"; identity: Identity; sub?: Subscription };
		const seen: MemoryEntry[] = [];
		const groupSlots = new Map<string, Extract<MemoryEntry, { kind: "group" }>>();
		for (const sub of subs) {
			const group = sub.subscriptionGroupId ? groupById.get(sub.subscriptionGroupId) : undefined;
			if (!group) {
				seen.push({ kind: "solo", identity: subscriptionIdentityOf(sub), sub });
				continue;
			}
			let slot = groupSlots.get(group.id);
			if (!slot) {
				slot = { kind: "group", group, members: [] };
				groupSlots.set(group.id, slot);
				seen.push(slot);
			}
			slot.members.push(sub);
		}
		const diskIdentities = await ms.listIdentities();
		for (const diskId of diskIdentities) {
			if (!subs.some((sub) => sameIdentity(subscriptionIdentityOf(sub), diskId))) {
				seen.push({ kind: "solo", identity: diskId });
			}
		}
		const creators = await Promise.all(
			seen.map(async (entry) =>
				entry.kind === "group"
					? buildGroupSummary(
							entry.group,
							entry.members,
							await ms.get(groupMemoryIdentity(entry.group.id)),
							aiSettings,
						)
					: buildCreatorSummary(
							entry.identity,
							await ms.get(entry.identity),
							entry.sub,
							aiSettings,
						),
			),
		);
		return c.json<CreatorMemoryListResponse>({ creators });
	});

	app.get("/memories/:sourceKey/:externalId", async (c) => {
		const target = requireMemoryTarget(c);
		if (!target.ok) return respondFailure(c, target);
		return c.json<CreatorMemoryDetailResponse>({
			creator: await buildCreatorDetail(target.store, target.identity),
		});
	});

	app.post("/memories/:sourceKey/:externalId/items", async (c) => {
		const target = requireMemoryTarget(c);
		if (!target.ok) return respondFailure(c, target);
		const parsed = await parseMemoryContent(c);
		if (!parsed.ok) return respondFailure(c, parsed);
		const added = await target.store.addMemory(target.identity, {
			content: parsed.content,
			source: "manual",
		});
		if (!added.ok) return respondFailure(c, added);
		const { id, content, source, createdAt, updatedAt } = added.item;
		return c.json<CreatorMemoryItemResponse>(
			ok({ item: { id, content, source, createdAt, updatedAt } }),
		);
	});

	app.patch("/memories/:sourceKey/:externalId/items/:itemId", async (c) => {
		const target = requireMemoryTarget(c);
		if (!target.ok) return respondFailure(c, target);
		const parsed = await parseMemoryContent(c);
		if (!parsed.ok) return respondFailure(c, parsed);
		const updated = await target.store.updateMemory(target.identity, c.req.param("itemId"), {
			content: parsed.content,
		});
		if (!updated.ok) return respondFailure(c, updated);
		const { id, content, source, createdAt, updatedAt } = updated.item;
		return c.json<CreatorMemoryItemResponse>(
			ok({ item: { id, content, source, createdAt, updatedAt } }),
		);
	});

	app.delete("/memories/:sourceKey/:externalId/items/:itemId", async (c) => {
		const target = requireMemoryTarget(c);
		if (!target.ok) return respondFailure(c, target);
		const deleted = await target.store.deleteMemory(target.identity, c.req.param("itemId"));
		if (!deleted.ok) return respondFailure(c, deleted);
		return c.json(ok());
	});

	app.delete("/memories/:sourceKey/:externalId/comments/:postId", async (c) => {
		const target = requireMemoryTarget(c);
		if (!target.ok) return respondFailure(c, target);
		const deleted = await target.store.deleteComment(target.identity, c.req.param("postId"));
		if (!deleted.ok) return respondFailure(c, deleted);
		return c.json(ok());
	});

	app.delete("/memories/:sourceKey/:externalId/comments", async (c) => {
		const target = requireMemoryTarget(c);
		if (!target.ok) return respondFailure(c, target);
		await target.store.clearComments(target.identity);
		return c.json(ok());
	});

	return app;
}

/**
 * 上限比 `/test` 的 500 宽得多:那条是「试一句人格」,这条是真聊天,主人
 * 可能整段贴一份文案进来让女仆改。
 */
const ChatRequestSchema = z.object({
	message: z.string().min(1).max(CHAT_MESSAGE_MAX_CHARS),
	/**
	 * 这一问带的图,装图库引用(上传时拿到的 `id`)。上限与动态点评那条路一致(4 张)—— 超了在这里就拒,
	 * 而不是悄悄截断:主人明明挑了 6 张,只有 4 张被看了却什么都不说,比报错更难查。
	 * 形状不对的、图库里已经没了的,到 `resolveAttachedImages` 才静默跳过。
	 */
	images: z.array(z.string()).max(MAX_CHAT_IMAGES_PER_MESSAGE).optional(),
	/**
	 * 这一问开不开深度思考。聊天页那颗胶囊是**会话级**的(默认关、手动开、
	 * 不落盘),所以按消息走请求体;不带 = 老客户端,回落到配置里的 chat 段。
	 * 思考**等级**始终从配置读 —— 低频档位不值得每条消息驮一遍。
	 */
	thinking: z.boolean().optional(),
	/** 这一问允不允许联网搜索。同上,会话级;不带 = 不开(默认不烧钱)。 */
	search: z.boolean().optional(),
	/**
	 * 主人打的斜杠命令点名的那条技能。
	 *
	 * 走这条路时**服务端**去库里取正文,而不是让网页把正文塞进消息里:落盘的用户
	 * 消息就该是主人真打的那几个字。名字不认得一律 400 —— 静默当普通消息发出去的话,
	 * 主人以为在用技能、其实在跟模型说一句它不认识的暗号(老 `/锐评 只看这三个人`
	 * 栽的正是这个坑)。
	 */
	skill: z.string().optional(),
});

/**
 * `POST /conversations` 的入参 —— 这场对话的**面孔**,只在建的时候定一次。
 *
 * 模式曾经跟思考 / 搜索同口径,按消息走请求体。主人后来定了锁定,而这不只是界面
 * 上少个 picker:写能力(create_skin)**只在皮肤模式里存在**,让请求体决定模式,
 * 等于把开那道口子的钥匙交给了每一条消息。现在它归会话所有,聊天会话里再怎么喊
 * `mode: "skin"` 都不作数。
 */
const newConversationSchema = z.object({
	mode: z.enum(["chat", "skin"]).optional(),
	persona: z.boolean().optional(),
	/** 工坊做哪种皮肤(ADR-0015 决策 11),与模式同样只在这一刻收。 */
	skinTarget: z.enum(["dashboard", "card"]).optional(),
});

/**
 * 会话 → 侧栏要的那点元信息(不驮消息体)。
 *
 * `messageCount` 是**算**出来的而不是存出来的:落盘结构里没有这个字段,存了就
 * 得跟 messages 同步维护,裁剪一次忘了改就永久对不上。
 */
function toMeta(conv: Conversation): ConversationMeta {
	return {
		id: conv.id,
		title: conv.title,
		createdAt: conv.createdAt,
		updatedAt: conv.updatedAt,
		messageCount: conv.messages.length,
		autoTitled: conv.autoTitled,
		mode: conv.mode,
		persona: conv.persona,
		skinTarget: conv.skinTarget,
	};
}

/** 会话 → 详情载荷(元信息 + 全部消息)。 */
function toDetail(conv: Conversation): AiConversationView {
	return {
		...toMeta(conv),
		messages: conv.messages,
	};
}

/**
 * 聊天附件的规矩(图库本身不管):不收 gif、不超 5MB;格式按字节嗅探,**不信**客户端声明的
 * `file.type`。收的回 `undefined`,不收的回给主人看的中文原因。
 */
function chatUploadRefusal(bytes: Uint8Array): string | undefined {
	if (bytes.byteLength > MAX_CHAT_IMAGE_BYTES) return serverText("service.routes.ai.text.17");
	const format = sniffImageFormat(bytes);
	if (format === undefined) return chatImageUnsupportedMessage();
	if (format === "gif") return serverText("service.routes.ai.text.18");
	return undefined;
}

/**
 * 一批图库引用 → 读得出来的那些(引用 + data URL)。
 *
 * 图库里已经没了的一律**跳过**,不让它们混进去 —— 混进去的话视觉模型收到一个读不动的地址,
 * 而主人只看到女仆说「这张图我看不清」。形状不对的引用 `read` 不碰盘、直接当没有。
 *
 * 视觉服务商在公网,拉不到主人本地的 `http://localhost:9000/api/images/xxx`,
 * 只能把字节本身带过去。这与 B 站动态里的图不同 —— 那些本来就是公网可达的,
 * 所以那条路直接传 URL。mime 随引用走(扩展名按嗅探定),不信任何人的声明。
 */
async function readImageUrls(
	imageStore: ImageStore,
	refs: readonly ImageRef[],
): Promise<Array<{ ref: ImageRef; url: string }>> {
	const out: Array<{ ref: ImageRef; url: string }> = [];
	for (const ref of refs) {
		const image = await imageStore.read(ref);
		if (image)
			out.push({ ref, url: `data:${image.mime};base64,${image.bytes.toString("base64")}` });
	}
	return out;
}

/**
 * 请求里带的图引用 → 这一问真能用的那些:先过形状(不碰盘)、同一张只算一张,再逐个 `keep` 续期 ——
 * 上传时的宽限期是一天,而这一问要用它(也要把它写进消息、被会话引用),所以让它回到宽限期里 ——
 * `keep` 回 `false` 就是图已经不在了,静默跳过;读得出来的才留下。
 */
async function resolveAttachedImages(
	runtime: Pick<AppRuntime, "imageStore" | "chatImages">,
	refs: readonly string[],
): Promise<Array<{ ref: ImageRef; url: string }>> {
	const live: ImageRef[] = [];
	for (const ref of new Set(refs)) {
		if (isValidImageRef(ref) && (await runtime.chatImages.keep(ref))) live.push(ref);
	}
	return readImageUrls(runtime.imageStore, live);
}

/**
 * 草稿里没带的密钥格,用已存的那把补上。
 *
 * 页面永远看不到真 key(下发的是 `{ masked }`),所以主人没改过的 key 面板**不发**这一格。
 * 带了 = 用草稿里的(新值,还没保存也能先试;空串就是拿空 key 去试,不替他补);没带 = 已存的。
 * zod 的 `.default("")` 会把「没带」和「空串」糊成一个,所以按**解析前的原始体**判断带没带。
 *
 * 按**草稿选中的那份实例**去已存配置里取对应桶的 key —— 取错桶就会用 A 家的 key 打 B 家的接口。
 */
export function withStoredApiKey(
	draft: AiSettings,
	stored: AiSettings,
	rawDraft: unknown,
): AiSettings {
	const rawProviders = asRecord(asRecord(rawDraft).providers);
	let providers: AiSettings["providers"] | undefined;
	for (const id of new Set([draft.activeProfile, draft.fallbackProfile, draft.lightProfile])) {
		if (!id) continue;
		const profile = aiProfileAt(draft.providers, id);
		if (!profile || typeof asRecord(rawProviders[id]).apiKey === "string") continue;
		const apiKey = aiProfileAt(stored.providers, id)?.apiKey ?? "";
		providers ??= { ...draft.providers };
		providers[id] = { ...profile, apiKey };
	}
	return providers ? { ...draft, providers } : draft;
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

// 草稿 AI 配置 → CommentaryGeneratorSettings 的翻译住在 `runtime/ai-config.ts` ——
// 常驻 generator 与统计页的锐评用的是同一份映射。这里曾经自带一份一模一样的,
// 于是「人格该从哪儿读」有了两个答案,修一处另一处照旧。
