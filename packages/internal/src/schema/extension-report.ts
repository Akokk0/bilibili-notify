import { z } from "zod";
import { FAILURE_CODES, type Failure, type FailureCode, fail, type Issue, ok } from "../result";
import { ImageRefSchema } from "./history";
import { EXTERNAL_ID_MAX } from "./subscriptions";

/**
 * 一条作品最多几张图。抖音图文一次最多 30 张(开放平台「创建图文」文档:「每次最多上传 30 张图片」;
 * App 里选图也是最多勾 30 张)。
 */
export const SUBSCRIPTION_POST_IMAGES_MAX = 30;

/** 正文、简介这类长文本的字数上限。 */
export const SUBSCRIPTION_REPORT_TEXT_MAX = 10_000;
/** 标题、分区的字数上限。 */
export const SUBSCRIPTION_REPORT_TITLE_MAX = 256;
/** 名字的字数上限。 */
export const SUBSCRIPTION_REPORT_NAME_MAX = 128;
/** 链接的字数上限。 */
export const SUBSCRIPTION_REPORT_URL_MAX = 2048;

const CREATOR_CANDIDATES_MAX = 10;
const TOPIC_MAX = 64;
const BIO_MAX = SUBSCRIPTION_REPORT_TEXT_MAX;

const ExternalIdSchema = z.string().min(1).max(EXTERNAL_ID_MAX);
const NameSchema = z.string().min(1).max(SUBSCRIPTION_REPORT_NAME_MAX);
const UrlSchema = z
	.url({ protocol: /^https?$/, error: "invalid-url" })
	.max(SUBSCRIPTION_REPORT_URL_MAX);
/**
 * 「时刻」那一格:带时区的 ISO(3b-49)。拓展上报用,宿主收拓展适配器交来的能力时刻也用它验 ——
 * 同一套判据只写一份。
 */
export const OffsetIsoTimeSchema = z.iso.datetime({ offset: true });
const TimeSchema = OffsetIsoTimeSchema;
const CountSchema = z.number().int().nonnegative();

function stripTopic(value: string): string {
	const strippable = (char: string | undefined) =>
		char === "#" || (char !== undefined && /\s/.test(char));
	let start = 0;
	let end = value.length;
	while (start < end && strippable(value[start])) start++;
	while (end > start && strippable(value[end - 1])) end--;
	return value.slice(start, end);
}

const TopicSchema = z.preprocess(
	(value) => (typeof value === "string" ? stripTopic(value) : value),
	z.string().min(1).max(TOPIC_MAX),
);

const TRUNCATE_AT = new WeakMap<z.ZodType, number>();

function truncatingText(max: number) {
	const schema = z.string().max(max);
	TRUNCATE_AT.set(schema, max);
	return schema;
}

const PostTextSchema = truncatingText(SUBSCRIPTION_REPORT_TEXT_MAX);
const PostTitleSchema = truncatingText(SUBSCRIPTION_REPORT_TITLE_MAX);
const LongTextSchema = z.string().max(SUBSCRIPTION_REPORT_TEXT_MAX);
const NarrativeTextSchema = z.string().max(SUBSCRIPTION_REPORT_TITLE_MAX);

/** 按 UTF-16 单元截、不劈开代理对。 */
export function truncateText(value: string, max: number): string {
	const last = value.charCodeAt(max - 1);
	return value.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

interface ArrayRule {
	max?: number;
}

const ARRAY_RULES = new WeakMap<z.ZodType, ArrayRule>();

function list<T extends z.ZodType>(item: T, rule: ArrayRule = {}) {
	const schema =
		rule.max === undefined ? z.array(item) : z.array(item).max(rule.max, `max:${rule.max}`);
	ARRAY_RULES.set(schema, rule);
	return schema;
}

const SubscriptionCreatorSchema = z.strictObject({
	name: NameSchema.optional(),
	avatar: ImageRefSchema.optional(),
});

const ExtensionRichTextSegmentSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("text"),
		text: LongTextSchema,
	}),
	z.strictObject({
		kind: z.literal("mention"),
		text: LongTextSchema,
		externalId: ExternalIdSchema.optional(),
	}),
	z.strictObject({
		kind: z.literal("topic"),
		text: LongTextSchema,
		name: TopicSchema,
	}),
	z.strictObject({
		kind: z.literal("link"),
		text: LongTextSchema,
		url: UrlSchema,
		icon: ImageRefSchema.optional(),
	}),
	z.strictObject({
		kind: z.literal("emoji"),
		text: LongTextSchema,
		image: ImageRefSchema.optional(),
	}),
]);

const PostVideoSchema = z.strictObject({
	cover: ImageRefSchema.optional(),
	title: PostTitleSchema.optional(),
	description: LongTextSchema.optional(),
	durationSec: z.number().nonnegative().optional(),
	views: CountSchema.optional(),
});

const PostStatsSchema = z.strictObject({
	likes: CountSchema.optional(),
	comments: CountSchema.optional(),
	shares: CountSchema.optional(),
	saves: CountSchema.optional(),
});

const PostSchema = z.strictObject({
	creator: SubscriptionCreatorSchema.optional(),
	publishedAt: TimeSchema,
	label: NarrativeTextSchema.optional(),
	text: PostTextSchema,
	title: PostTitleSchema.optional(),
	richText: list(ExtensionRichTextSegmentSchema).optional(),
	images: list(ImageRefSchema, { max: SUBSCRIPTION_POST_IMAGES_MAX }).optional(),
	topic: TopicSchema.optional(),
	attachment: z
		.strictObject({
			kind: z.literal("card"),
			title: z.string().min(1).max(SUBSCRIPTION_REPORT_TITLE_MAX),
			cover: ImageRefSchema.optional(),
			lines: list(z.strictObject({ text: NarrativeTextSchema }), { max: 4 }).optional(),
			button: z.strictObject({ text: NameSchema, enabled: z.boolean() }).optional(),
		})
		.optional(),
	video: PostVideoSchema.optional(),
	stats: PostStatsSchema.optional(),
});

export const ExtensionPostReportSchema = z.strictObject({
	postId: ExternalIdSchema,
	url: UrlSchema,
	post: PostSchema,
});

/** 群聊作品可来自未订阅的作者，必须提供可显示的名字。 */
export const ExtensionLinkPreviewSchema = ExtensionPostReportSchema.extend({
	post: PostSchema.extend({
		creator: SubscriptionCreatorSchema.extend({
			name: NameSchema.refine((name) => name.trim() !== ""),
		}),
	}),
});

const LiveDetailsSchema = z.strictObject({
	isRestricted: z.boolean().optional(),
	creator: SubscriptionCreatorSchema.optional(),
	title: NarrativeTextSchema.optional(),
	cover: ImageRefSchema.optional(),
	category: NarrativeTextSchema.optional(),
	url: UrlSchema.optional(),
	currentViewers: CountSchema.optional(),
	totalViewers: CountSchema.optional(),
	heatScore: CountSchema.optional(),
	vipViewers: CountSchema.optional(),
	likes: CountSchema.optional(),
	description: LongTextSchema.optional(),
});

const ExtensionLiveStartSchema = z.strictObject({
	kind: z.literal("start"),
	startedAt: TimeSchema.optional(),
	details: LiveDetailsSchema,
});

const ExtensionLiveStatusSignalSchema = z.strictObject({
	kind: z.literal("status"),
	isLive: z.boolean(),
	startedAt: TimeSchema.optional(),
	details: LiveDetailsSchema,
});

const ExtensionLiveEndSchema = z.strictObject({
	kind: z.literal("end"),
	endedAt: TimeSchema.optional(),
	startedAt: TimeSchema.optional(),
	details: LiveDetailsSchema.optional(),
});

export const ExtensionLiveSignalReportSchema = z.discriminatedUnion("kind", [
	ExtensionLiveStartSchema,
	ExtensionLiveStatusSignalSchema,
	ExtensionLiveEndSchema,
]);

const ExtensionViewerChatSchema = z.strictObject({
	kind: z.literal("viewerChat"),
	viewer: z.strictObject({ id: ExternalIdSchema, name: NameSchema }),
	text: truncatingText(1024).min(1),
});

const ExtensionViewerEnterSchema = z.strictObject({
	kind: z.literal("viewerEnter"),
	viewer: z.strictObject({ id: ExternalIdSchema, name: NameSchema }),
});

const ExtensionGiftSchema = z.strictObject({
	kind: z.literal("gift"),
	count: z.number().int().positive(),
});

export const ExtensionLiveInteractionReportSchema = z.discriminatedUnion("kind", [
	ExtensionViewerChatSchema,
	ExtensionViewerEnterSchema,
	ExtensionGiftSchema,
]);

export const ExtensionCreatorProfileReportSchema = z.strictObject({
	name: NameSchema,
	displayId: z.string().max(EXTERNAL_ID_MAX).optional(),
	avatar: ImageRefSchema.optional(),
	bio: z.string().max(BIO_MAX).optional(),
	followers: CountSchema.optional(),
	fanClubName: NameSchema.optional(),
});

const ExtensionCreatorCandidateSchema = z.strictObject({
	externalId: ExternalIdSchema,
	name: NameSchema,
	displayId: z.string().max(EXTERNAL_ID_MAX).optional(),
	avatar: ImageRefSchema.optional(),
	bio: z.string().max(BIO_MAX).optional(),
	followers: CountSchema.optional(),
	fanClubName: NameSchema.optional(),
});

export const ExtensionCreatorCandidatesSchema = z
	.array(ExtensionCreatorCandidateSchema)
	.max(CREATOR_CANDIDATES_MAX)
	.superRefine((candidates, ctx) => {
		const seen = new Set<string>();
		candidates.forEach((candidate, index) => {
			if (seen.has(candidate.externalId)) {
				ctx.addIssue({
					code: "custom",
					path: [index, "externalId"],
					message: "duplicate",
				});
			}
			seen.add(candidate.externalId);
		});
	});

const LiveStatusLiveSchema = z.strictObject({
	ok: z.literal(true),
	kind: z.literal("live"),
	startedAt: TimeSchema.optional(),
	details: LiveDetailsSchema,
});

const LiveStatusOfflineSchema = z.strictObject({
	ok: z.literal(true),
	kind: z.literal("offline"),
});

const LiveStatusFailureSchema = z.strictObject({
	ok: z.literal(false),
	code: z.enum(Object.keys(FAILURE_CODES) as [FailureCode, ...FailureCode[]]),
	message: z.string().min(1),
});

export const ExtensionLiveStatusResultSchema = z.union([
	z.discriminatedUnion("kind", [LiveStatusLiveSchema, LiveStatusOfflineSchema]),
	LiveStatusFailureSchema,
]);

export const ExtensionSourceHealthSchema = z.strictObject({
	summary: z.string(),
});

const REPORT_SCHEMAS = {
	post: ExtensionPostReportSchema,
	live: ExtensionLiveSignalReportSchema,
	interaction: ExtensionLiveInteractionReportSchema,
	profile: ExtensionCreatorProfileReportSchema,
} as const;

export type ExtensionReportKind = keyof typeof REPORT_SCHEMAS;
export type ExtensionReportValue<K extends ExtensionReportKind> = z.infer<
	(typeof REPORT_SCHEMAS)[K]
>;

export type ExtensionReportIssueCode =
	| "unknown-field"
	| "required"
	| "type"
	| "invalid"
	| "too-short"
	| "too-long"
	| "below-min"
	| "above-max"
	| "not-integer"
	| "negative"
	| "too-many"
	| "duplicate";

export interface ExtensionReportIssue {
	path: (string | number)[];
	code: ExtensionReportIssueCode;
	limit?: number;
}

export type ExtensionReportFailureIssue = Issue & ExtensionReportIssue;

export type ExtensionReportFailure = Failure & {
	code: "invalid";
	issues: ExtensionReportFailureIssue[];
};

export type ExtensionReportResult<K extends ExtensionReportKind> =
	| {
			ok: true;
			value: ExtensionReportValue<K>;
			dropped: ExtensionReportIssue[];
	  }
	| ExtensionReportFailure;

function reportIssue(
	path: (string | number)[],
	code: ExtensionReportIssueCode,
	limit?: number,
): ExtensionReportIssue {
	const issue: ExtensionReportIssue = { path: [...path], code };
	if (limit !== undefined) issue.limit = limit;
	return issue;
}

type CellResult =
	| { accepted: true; value: unknown }
	| { accepted: false; fatal: boolean; issue: ExtensionReportIssue };

interface WalkState {
	dropped: ExtensionReportIssue[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function at(path: (string | number)[], key: string | number): (string | number)[] {
	return [...path, key];
}

function issueLimit(value: bigint | number | undefined): number | undefined {
	return typeof value === "bigint" ? Number(value) : value;
}

function parsedIssue(
	schema: z.ZodType,
	value: unknown,
	path: (string | number)[],
): ExtensionReportIssue {
	const parsed = schema.safeParse(value);
	if (parsed.success) return reportIssue(path, "invalid");
	const first = parsed.error.issues[0];
	if (first === undefined) return reportIssue(path, "invalid");
	if (first.code === "too_small") {
		const limit = issueLimit(first.minimum);
		if (first.origin === "string") return reportIssue(path, "too-short", limit);
		if (limit === 0) return reportIssue(path, "negative", limit);
		return reportIssue(path, "below-min", limit);
	}
	if (first.code === "too_big") {
		const limit = issueLimit(first.maximum);
		return reportIssue(path, first.origin === "string" ? "too-long" : "above-max", limit);
	}
	if (
		first.code === "invalid_type" &&
		typeof value === "number" &&
		Number.isFinite(value) &&
		!Number.isInteger(value)
	) {
		return reportIssue(path, "not-integer");
	}
	if (first.code === "invalid_type") return reportIssue(path, "type");
	return reportIssue(path, "invalid");
}

function walkObject(
	shape: Record<string, z.ZodType>,
	raw: Record<string, unknown>,
	path: (string | number)[],
	state: WalkState,
): CellResult {
	const unknown = Object.keys(raw).filter((key) => !Object.hasOwn(shape, key));
	if (unknown.length > 0) {
		return {
			accepted: false,
			fatal: true,
			issue: reportIssue(at(path, unknown[0]), "unknown-field"),
		};
	}
	const out: Record<string, unknown> = {};
	for (const [key, schema] of Object.entries(shape)) {
		const where = at(path, key);
		const optional = schema instanceof z.ZodOptional;
		const value = raw[key];
		if (value === undefined) {
			if (!optional) {
				return {
					accepted: false,
					fatal: false,
					issue: reportIssue(where, "required"),
				};
			}
			continue;
		}
		const cell = walkCell((optional ? schema.unwrap() : schema) as z.ZodType, value, where, state);
		if (cell.accepted) {
			out[key] = cell.value;
		} else if (cell.fatal || !optional) {
			return cell;
		} else {
			state.dropped.push(cell.issue);
		}
	}
	return { accepted: true, value: out };
}

function walkUnion(
	schema: { options: readonly z.ZodType[] },
	value: unknown,
	path: (string | number)[],
	state: WalkState,
) {
	if (!isRecord(value) || typeof value.kind !== "string") {
		return {
			accepted: false as const,
			fatal: false,
			issue: reportIssue(path, "invalid"),
		};
	}
	for (const option of schema.options) {
		if (!(option instanceof z.ZodObject)) continue;
		const kind = option.shape.kind;
		if (!(kind instanceof z.ZodLiteral) || kind.value !== value.kind) continue;
		return walkObject(option.shape as Record<string, z.ZodType>, value, path, state);
	}
	return {
		accepted: false as const,
		fatal: false,
		issue: reportIssue(path, "invalid"),
	};
}

function walkCell(
	schema: z.ZodType,
	value: unknown,
	path: (string | number)[],
	state: WalkState,
): CellResult {
	if (schema instanceof z.ZodObject) {
		if (!isRecord(value)) {
			return { accepted: false, fatal: false, issue: reportIssue(path, "type") };
		}
		return walkObject(schema.shape as Record<string, z.ZodType>, value, path, state);
	}
	if (schema instanceof z.ZodUnion) {
		return walkUnion(schema as unknown as { options: readonly z.ZodType[] }, value, path, state);
	}
	if (schema instanceof z.ZodArray) {
		if (!Array.isArray(value)) {
			return { accepted: false, fatal: false, issue: reportIssue(path, "type") };
		}
		const max = ARRAY_RULES.get(schema)?.max;
		const kept: unknown[] = [];
		const limit = max ?? value.length;
		for (let index = 0; index < Math.min(value.length, limit); index++) {
			const cell = walkCell(
				schema.element as unknown as z.ZodType,
				value[index],
				at(path, index),
				state,
			);
			if (cell.accepted) kept.push(cell.value);
			else if (cell.fatal) return cell;
			else state.dropped.push(cell.issue);
		}
		if (max !== undefined && value.length > max) {
			state.dropped.push(reportIssue(at(path, max), "too-many", max));
		}
		return { accepted: true, value: kept };
	}
	if (typeof value === "string") {
		const cut = TRUNCATE_AT.get(schema);
		if (cut !== undefined && value.length > cut) {
			state.dropped.push(reportIssue(path, "too-long", cut));
			value = truncateText(value, cut);
		}
	}
	const parsed = schema.safeParse(value);
	return parsed.success
		? { accepted: true, value: parsed.data }
		: { accepted: false, fatal: false, issue: parsedIssue(schema, value, path) };
}

function liveSchemaFor(raw: Record<string, unknown>): z.ZodType | undefined {
	switch (raw.kind) {
		case "start":
			return ExtensionLiveStartSchema;
		case "status":
			return ExtensionLiveStatusSignalSchema;
		case "end":
			return ExtensionLiveEndSchema;
		default:
			return undefined;
	}
}

function liveStatusSchemaFor(raw: Record<string, unknown>): z.ZodType | undefined {
	if (raw.ok === false) return LiveStatusFailureSchema;
	if (raw.ok !== true) return undefined;
	switch (raw.kind) {
		case "live":
			return LiveStatusLiveSchema;
		case "offline":
			return LiveStatusOfflineSchema;
		default:
			return undefined;
	}
}

function rejected(issues: ExtensionReportIssue[]): ExtensionReportFailure {
	return fail("invalid", "extension-report-invalid", {
		issues: issues.map((issue) => ({ ...issue, message: issue.code })),
	}) as ExtensionReportFailure;
}

/**
 * 片段拼起来必须等于正文(契约原话)。核的是拓展**原样交来**的串:两边各自先换行再比,
 * 会把「正文是 `\r\n`、片段是 `\n`」这种不合契约的上报放过去,出口的片段也仍带着 `\r`。
 * 对不上就丢整份 `richText` —— 收件口的 `normalizePost` 本来也会这么丢,在这里丢才进得了出入表。
 */
function dropMismatchedRichText<K extends ExtensionReportKind>(
	kind: K,
	value: ExtensionReportValue<K>,
	dropped: ExtensionReportIssue[],
): void {
	if (kind !== "post") return;
	const report = value as unknown as ExtensionReportValue<"post">;
	const { post } = report;
	if (post.richText === undefined) return;
	if (post.richText.map((segment) => segment.text).join("") === post.text) return;
	dropped.push(reportIssue(["post", "richText"], "invalid"));
	const { richText: _richText, ...rest } = post;
	report.post = rest;
}

/**
 * 逐格走一遍、整份再核一遍,选填坏了只丢那一格(`dropped`),必填坏了 / 多一格整份拒。
 * 上报与拉取式两条路共用这一套(3b-50 R25):同一张表推拉宽严必须一致。
 */
function checkObject(
	schema: z.ZodType,
	raw: unknown,
): { ok: true; value: unknown; dropped: ExtensionReportIssue[] } | ExtensionReportFailure {
	if (!isRecord(raw)) {
		return rejected([reportIssue([], "type")]);
	}
	if (!(schema instanceof z.ZodObject)) {
		return rejected([reportIssue([], "invalid")]);
	}
	const state: WalkState = { dropped: [] };
	const walked = walkObject(schema.shape as Record<string, z.ZodType>, raw, [], state);
	if (!walked.accepted) return rejected([walked.issue]);
	const whole = schema.safeParse(walked.value);
	if (!whole.success) {
		return rejected(
			whole.error.issues.map((issue) =>
				reportIssue(
					issue.path.map((part) => (typeof part === "symbol" ? String(part) : part)),
					"invalid",
				),
			),
		);
	}
	return ok({ value: whole.data, dropped: state.dropped });
}

export function checkExtensionReport<K extends ExtensionReportKind>(
	kind: K,
	raw: unknown,
): ExtensionReportResult<K> {
	try {
		if (!isRecord(raw)) {
			return rejected([reportIssue([], "type")]);
		}
		const schema: z.ZodType | undefined =
			kind === "live"
				? liveSchemaFor(raw)
				: kind === "interaction"
					? raw.kind === "viewerChat"
						? ExtensionViewerChatSchema
						: raw.kind === "viewerEnter"
							? ExtensionViewerEnterSchema
							: raw.kind === "gift"
								? ExtensionGiftSchema
								: undefined
					: REPORT_SCHEMAS[kind];
		if (schema === undefined) {
			return rejected([reportIssue(["kind"], "invalid")]);
		}
		const checked = checkObject(schema, raw);
		if (!checked.ok) return checked;
		const value = checked.value as ExtensionReportValue<K>;
		dropMismatchedRichText(kind, value, checked.dropped);
		return ok({ value, dropped: checked.dropped });
	} catch {
		return rejected([reportIssue([], "invalid")]);
	}
}

/**
 * 拉取式直播状态的形状核对(3b-50 R25):与推送式上报同一套规矩 —— 多一格 / 必填坏了整份拒,
 * 选填坏了只丢那一格。它核的 `LiveDetailsSchema` 与推送式是同一张表,两条路的宽严必须一致。
 */
export function checkExtensionLiveStatus(raw: unknown):
	| {
			ok: true;
			value: z.infer<typeof ExtensionLiveStatusResultSchema>;
			dropped: ExtensionReportIssue[];
	  }
	| ExtensionReportFailure {
	try {
		if (!isRecord(raw)) {
			return rejected([reportIssue([], "type")]);
		}
		const schema = liveStatusSchemaFor(raw);
		if (schema === undefined) {
			return rejected([reportIssue(raw.ok === true ? ["kind"] : ["ok"], "invalid")]);
		}
		const checked = checkObject(schema, raw);
		if (!checked.ok) return checked;
		return ok({
			value: checked.value as z.infer<typeof ExtensionLiveStatusResultSchema>,
			dropped: checked.dropped,
		});
	} catch {
		return rejected([reportIssue([], "invalid")]);
	}
}
