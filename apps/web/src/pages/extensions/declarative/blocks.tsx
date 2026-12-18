import type {
	ExtensionBlock,
	ExtensionButton,
	ExtensionPanelBlock,
	ExtensionTableCell,
	ExtensionTableColumn,
	ExtensionTone,
	ExtensionViewFault,
	ExtensionViewText,
	Result,
} from "@bilibili-notify/contract";
import {
	Btn,
	ErrorNote,
	HintNote,
	Icon,
	KindMark,
	MonoChip,
	Pill,
	QrPanel,
	StatusDot,
	type StatusDotKind,
	type TriState,
	TriStateChip,
	WarnNote,
} from "@bilibili-notify/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Fragment, type ReactNode } from "react";
import { useT } from "../../../i18n";
import { ApiError, api } from "../../../services/api";
import { safeImage } from "../../../utils/settings-image";
import { reasonOf } from "../shared";
import { extensionAddress } from "./address";
import { CopyControl, TriStateLegend } from "./parts";
import { extensionStatusKey } from "./view-query";
import { ViewText } from "./view-text";

/**
 * 拓展交来的积木怎么画(ADR-0019 决策 20 / 27)—— 一组**封闭的**积木,拓展只说「画什么」。
 *
 * 版式照今天的桥页(决策 24「版式、交互、状态都照今天」):键值是抖音稿上那排小格、表格是
 * 桥的 bot 行、提示条是那三种提示盒、`copy` 是头卡上的地址行。每一块都画成**兄弟节点**、
 * 不自带外层间距,间距归摆放处(头卡正文是 `gap-2.5`,列表项卡里是 `gap-3`)。
 */

/** 「改设置」那种按钮要改的那一格(决策 22)。只挂在列表项上,由列表那一层接。 */
export type SetHandler = (set: Readonly<Record<string, string | number | boolean>>) => void;

/** 视图顶层的图片字典(决策 39)—— 图标格与二维码按键引用。 */
type ViewImages = Readonly<Record<string, string>>;

/** 列表项卡里的积木:拓展交的那一串,宿主核过(一项坏了整项换成提示,这里不会有半块坏的)。 */
export function Blocks({ blocks, ...rest }: { blocks: readonly ExtensionBlock[] } & BlockOptions) {
	return <BlockSlots slots={blocks.map((block) => ({ block }))} {...rest} />;
}

/**
 * 头卡正文里的积木:**按块降级**过的那一串(ADR-0019 决策 40)—— 坏了的那块宿主换成一条
 * `{ fault }`,画在原来的位置上,前后的好块照画。
 */
export function PageBlocks({
	slots,
	...rest
}: { slots: readonly ExtensionPanelBlock[] } & BlockOptions) {
	return <BlockSlots slots={slots} {...rest} />;
}

/**
 * 宿主说「这一块 / 这一项画不出来」—— 原话照摆:哪儿、为什么。
 *
 * 🔴 失败的原因不许吞:那句话是拓展作者与主人唯一能照着查的线索,换成一句「出错了」等于让人对着
 * 黑盒猜。标记只有宿主加得了(拓展交的积木包在 `{ block }` 里,它造不出一条 `{ fault }`)。
 */
export function ViewFaultNote({ fault }: { fault: ExtensionViewFault }) {
	const tx = useT();

	return (
		<ErrorNote size="sm">
			{tx("panelUi.pages.extensions.declarative.blocks.1", {
				where: fault.where,
				reason: fault.reason,
			})}
		</ErrorNote>
	);
}

interface BlockOptions {
	extensionId: string;
	/** 视图顶层的图片字典;没有就是一张图都没有 —— 图标格印两个字母,二维码不画。 */
	images?: ViewImages;
	/**
	 * 有三态列的表要不要自己挂图例。页级积木要(没有别处可挂);列表项卡里的不要 ——
	 * 那一页的图例挂在列表头上,只挂一次(决策 27)。
	 */
	legend?: boolean;
	/** 接「改设置」的按钮。不给就不画那种按钮 —— 页级积木里本来就不许有。 */
	onSet?: SetHandler;
	/**
	 * 摆放处有一发写还在路上:积木里的按钮一律按不动。每一发都带着读到的版本号 ——
	 * 「改设置」的按钮在前一发没回来时再按,带的还是写之前的版本号,只会撞 409。
	 */
	disabled?: boolean;
	/**
	 * 每张表上面划一道发丝线 —— 列表项卡里,表是字段行底下另起的一段(今天桥卡上 token 行与
	 * 「它驮着的 bot」之间就是这一道)。页级积木不要:头卡正文里各块本来就是并列的。
	 */
	ruleBeforeTables?: boolean;
}

function BlockSlots({
	slots,
	extensionId,
	images = {},
	legend = false,
	onSet,
	disabled = false,
	ruleBeforeTables = false,
}: { slots: readonly ExtensionPanelBlock[] } & BlockOptions) {
	const keys = blockKeysOf(slots);
	return (
		<>
			{slots.map((slot, i) => (
				<Fragment key={keys[i]}>
					{"fault" in slot ? (
						<ViewFaultNote fault={slot.fault} />
					) : (
						<>
							{ruleBeforeTables && slot.block.type === "table" ? (
								<div data-table-rule className="h-px bg-bn-border-subtle" />
							) : null}
							<Block
								block={slot.block}
								extensionId={extensionId}
								images={images}
								legend={legend}
								onSet={onSet}
								disabled={disabled}
							/>
						</>
					)}
				</Fragment>
			))}
		</>
	);
}

/**
 * 每块积木的 key。
 *
 * 🔴 **不能按下标认**:视图是拓展整份交来的,会重排(拓展在最前面插一块新的提示条)。块自己攥着
 * 状态 —— 调拓展的那一发(没成那句话)、复制过的那一格 —— 按下标认的话,重排之后状态留在原来
 * 那个位置上,挂到另一块头上:「「立即同步」没成」出现在一颗从没按过的钮底下。
 *
 * 身份 = 种类 + 带状态的那样东西:按钮认**动作名**(名字可能随状态变,动作名不会;「改设置」
 * 那种没有动作名,认它的名字),复制那一格认它的名字。别的块没有自己的状态,种类就够。同一份
 * 视图里撞了的按出现的先后加序号 —— 序号只在撞了的那几块里数,别的块插进来挪不动它们。
 */
function blockKeysOf(slots: readonly ExtensionPanelBlock[]): string[] {
	const seen = new Map<string, number>();
	return slots.map((slot) => {
		// 宿主的提示认它点名的那一处 —— 那一块修好了回来,是一块新的积木。
		const identity = "fault" in slot ? `fault:${slot.fault.where}` : blockIdentityOf(slot.block);
		const n = seen.get(identity) ?? 0;
		seen.set(identity, n + 1);
		return `${identity}#${n}`;
	});
}

function blockIdentityOf(block: ExtensionBlock): string {
	const buttonOf = (button: ExtensionButton) =>
		button.kind === "action" ? `action:${button.action}` : `set:${button.label}`;
	switch (block.type) {
		case "notice":
			return block.button ? `notice:${buttonOf(block.button)}` : "notice";
		case "button":
			return `button:${buttonOf(block.button)}`;
		case "copy":
			return `copy:${block.label}`;
		default:
			return block.type;
	}
}

/**
 * 这几块积木里有没有带三态列的表 —— 有的话,列表那一节要在标题行挂一次图例(决策 27)。
 * 它与表格自己挂图例用的是同一个判据,两处各写一份的话迟早对不上。
 */
export function hasTriStateTable(blocks: readonly ExtensionBlock[] | undefined): boolean {
	return (blocks ?? []).some(
		(block) => block.type === "table" && block.columns.some((column) => column.kind === "tristate"),
	);
}

/** 某一种积木 —— 每种积木的组件收的就是它,字段不再一格格拆成 prop(拆了就得再抄一遍类型)。 */
type BlockOf<T extends ExtensionBlock["type"]> = Extract<ExtensionBlock, { type: T }>;

function Block({
	block,
	extensionId,
	images,
	legend,
	onSet,
	disabled,
}: {
	block: ExtensionBlock;
	extensionId: string;
	images: ViewImages;
	legend: boolean;
	onSet?: SetHandler;
	disabled: boolean;
}) {
	switch (block.type) {
		case "keyValue":
			return <KeyValueBlock block={block} extensionId={extensionId} />;
		case "table":
			return <TableBlock block={block} extensionId={extensionId} images={images} legend={legend} />;
		case "notice":
			return (
				<NoticeBlock block={block} extensionId={extensionId} onSet={onSet} disabled={disabled} />
			);
		case "copy":
			return (
				<CopyBlock
					label={block.label}
					value={typeof block.value === "string" ? block.value : extensionAddress(extensionId)}
					note={block.note}
					extensionId={extensionId}
				/>
			);
		case "qr":
			return <QrBlock block={block} extensionId={extensionId} images={images} />;
		case "button":
			return (
				<ButtonBlock
					button={block.button}
					extensionId={extensionId}
					onSet={onSet}
					disabled={disabled}
				/>
			);
		default:
			// 面板比服务端旧(应用内升级那几秒)时可能碰上没见过的积木 —— 不画,别整页白屏。
			return null;
	}
}

// ── 语气 ─────────────────────────────────────────────────────────────────────

/** 语气 → 那颗点。`off` 走浅灰:「关着的」与「等着的」靠深浅分(StatusDot 那条)。 */
export const TONE_DOT: Record<ExtensionTone, StatusDotKind> = {
	ok: "ok",
	warn: "warn",
	error: "err",
	off: "off",
};

/** 语气 → 字色。与桥卡上那句状态同一套(已连接 / 对不上 / 没连上)。 */
export const TONE_TEXT: Record<ExtensionTone, string> = {
	ok: "text-bn-success-text",
	warn: "text-bn-warning-text",
	error: "text-bn-danger-text",
	off: "text-bn-text-tertiary",
};

// ── keyValue ────────────────────────────────────────────────────────────────

/** 几格就排几列,最多四列一行;窄屏两列。列数是版式,不是数据,不交给拓展。 */
function kvColumns(count: number): string {
	if (count <= 1) return "grid-cols-1";
	if (count === 2) return "grid-cols-2";
	if (count === 3) return "grid-cols-2 md:grid-cols-3";
	return "grid-cols-2 md:grid-cols-4";
}

function KeyValueBlock({
	block: { items },
	extensionId,
}: {
	block: BlockOf<"keyValue">;
	extensionId: string;
}) {
	return (
		<dl className={`grid gap-2.5 ${kvColumns(items.length)}`}>
			{items.map((item, i) => (
				// oxlint-disable-next-line react/no-array-index-key -- 标签不保证不重名;整份交来的一排,按位置就是身份
				<div key={i} className="min-w-0 rounded-lg bg-bn-surface-muted px-2.5 py-2">
					<dt className="text-bn-2xs text-bn-text-tertiary">{item.label}</dt>
					<dd
						className={`mt-0.5 flex min-w-0 items-center gap-[5px] text-bn-sm font-bold ${
							item.tone ? TONE_TEXT[item.tone] : "text-bn-text-primary"
						}`}
					>
						{item.tone ? <StatusDot kind={TONE_DOT[item.tone]} /> : null}
						<span className="min-w-0 truncate">
							<ViewText text={item.value} extensionId={extensionId} />
						</span>
					</dd>
				</div>
			))}
		</dl>
	);
}

// ── table ───────────────────────────────────────────────────────────────────

/** 视图里的三态词 → 面板的三态。 */
const TRISTATE_OF: Readonly<Record<"yes" | "no" | "unknown", TriState>> = {
	yes: "supported",
	no: "unsupported",
	unknown: "unknown",
};

/**
 * 一格三态画成哪一档。格子自带种类、宿主核过「与那一列同种」(决策 39);面板比服务端旧的那几秒
 * 可能碰上别的,按「还不知道」算 —— 缺席不是「不支持」。
 */
function triStateOf(cell: ExtensionTableCell | undefined): TriState {
	return cell?.kind === "tristate" ? (TRISTATE_OF[cell.value] ?? "unknown") : "unknown";
}

/** 图标格 / 二维码引用的那张图:按键从字典里取,再认一次形状(`safeImage`)。取不到就是没有。 */
function imageOf(images: ViewImages, key: string | undefined): string | undefined {
	return key !== undefined && Object.hasOwn(images, key) ? safeImage(images[key]) : undefined;
}

/**
 * 一行里的几段:连着的三态列并成一段(它们在一个自己的 flex 里横排、间距比别的格宽 ——
 * 今天 bot 行上那排能力就是这么排的),其余每列一段。
 */
type RowSegment =
	| { kind: "cell"; column: ExtensionTableColumn; index: number }
	| { kind: "tristates"; columns: { label: string; index: number }[] };

function segmentsOf(columns: readonly ExtensionTableColumn[]): RowSegment[] {
	const segments: RowSegment[] = [];
	columns.forEach((column, index) => {
		const last = segments[segments.length - 1];
		if (column.kind === "tristate") {
			if (last?.kind === "tristates") last.columns.push({ label: column.label, index });
			else segments.push({ kind: "tristates", columns: [{ label: column.label, index }] });
			return;
		}
		segments.push({ kind: "cell", column, index });
	});
	return segments;
}

function TableBlock({
	block: { title, count, empty, columns, rows },
	extensionId,
	images,
	legend,
}: {
	block: BlockOf<"table">;
	extensionId: string;
	images: ViewImages;
	legend: boolean;
}) {
	const withLegend = legend && columns.some((column) => column.kind === "tristate");
	const segments = segmentsOf(columns);
	return (
		<div className="flex flex-col gap-3">
			{title || count || withLegend ? (
				<div className="flex flex-wrap items-center gap-2">
					{title ? (
						<span className="text-bn-xs font-bold text-bn-text-tertiary">{title}</span>
					) : null}
					{count ? (
						<Pill subtle size="sm">
							{rows.length}
						</Pill>
					) : null}
					{withLegend ? (
						<span className="ml-auto">
							<TriStateLegend />
						</span>
					) : null}
				</div>
			) : null}
			{rows.length === 0 ? (
				empty ? (
					<span className="text-bn-xs text-bn-text-tertiary">
						<ViewText text={empty} extensionId={extensionId} />
					</span>
				) : null
			) : (
				<div className="flex flex-col divide-y divide-bn-border-subtle">
					{rows.map((row, r) => (
						<div
							// oxlint-disable-next-line react/no-array-index-key -- 行是拓展整份交来的,没有自带身份
							key={r}
							className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-[9px]"
						>
							{segments.map((segment) =>
								segment.kind === "tristates" ? (
									<div
										key={`t${segment.columns[0]?.index}`}
										className="flex flex-wrap items-center gap-x-4 gap-y-1.5"
									>
										{segment.columns.map(({ label, index }) => (
											<TriStateChip key={index} label={label} state={triStateOf(row[index])} />
										))}
									</div>
								) : (
									<TableCell
										key={segment.index}
										column={segment.column}
										cell={row[segment.index]}
										images={images}
									/>
								),
							)}
						</div>
					))}
				</div>
			)}
		</div>
	);
}

/**
 * 一格。格子**自带种类**(决策 39),照它自己的 `kind` 画;列只管版式(定宽)。宿主核过「这一格与
 * 这一列同种」,面板比服务端旧的那几秒对不上时照格子画 —— 不把一个字画成图标。
 */
function TableCell({
	column,
	cell,
	images,
}: {
	column: ExtensionTableColumn;
	cell: ExtensionTableCell | undefined;
	images: ViewImages;
}) {
	switch (cell?.kind) {
		case "icon":
			return (
				<span className="flex shrink-0">
					<KindMark text={cell.fallback} size={26} logo={imageOf(images, cell.image)} />
				</span>
			);
		case "text":
			return (
				// 定宽是版式的承重件:多行排下来,后面的三态记号得在同一条竖线上起排。宽度是几何量,
				// 留在行内。
				<div
					className="min-w-0"
					style={column.kind === "text" && column.width ? { width: column.width } : undefined}
				>
					<div className="truncate text-bn-sm font-bold text-bn-text-primary">{cell.text}</div>
					{cell.sub ? (
						<div className="mt-px truncate font-mono text-bn-2xs text-bn-text-tertiary">
							{cell.sub}
						</div>
					) : null}
				</div>
			);
		case "mono":
			return (
				<span className="min-w-0 truncate font-mono text-bn-xs text-bn-text-secondary">
					{cell.text}
				</span>
			);
		default:
			return null;
	}
}

// ── notice ──────────────────────────────────────────────────────────────────

function NoticeBlock({
	block: { tone, text, button },
	extensionId,
	onSet,
	disabled,
}: {
	block: BlockOf<"notice">;
	extensionId: string;
	onSet?: SetHandler;
	disabled: boolean;
}) {
	const control = useButtonControl(button, extensionId, onSet, disabled);
	const trailing = control.node ? (
		<span className="shrink-0 self-center">{control.node}</span>
	) : null;
	/** 带按钮时正文占满、按钮贴右;不带就只有正文。 */
	const withTrailing = (body: ReactNode) =>
		trailing ? (
			<>
				<div className="min-w-0 flex-1">{body}</div>
				{trailing}
			</>
		) : (
			body
		);
	const note =
		tone === "info" ? (
			<HintNote
				className={trailing ? "flex items-center gap-[9px] leading-[1.65]" : "leading-[1.65]"}
			>
				{withTrailing(
					<ViewText text={text} extensionId={extensionId} monoClassName="text-bn-text-secondary" />,
				)}
			</HintNote>
		) : tone === "warn" ? (
			<WarnNote size="sm" icon={<Icon.warning size={15} />} className="leading-[1.7]">
				{trailing ? (
					<div className="flex gap-[9px]">
						{withTrailing(<ViewText text={text} extensionId={extensionId} />)}
					</div>
				) : (
					<ViewText text={text} extensionId={extensionId} />
				)}
			</WarnNote>
		) : (
			<ErrorNote size="sm" className={trailing ? "flex items-center gap-[9px]" : undefined}>
				{withTrailing(<ViewText text={text} extensionId={extensionId} />)}
			</ErrorNote>
		);
	// 按钮没成的原因摆在提示条**底下**,不塞进提示条肚子里 —— 黄盒里再套一个红盒读不成话。
	return (
		<>
			{note}
			{control.error}
		</>
	);
}

// ── copy ────────────────────────────────────────────────────────────────────

/** 今天头卡上那一行:名字 + 值 + 复制 | 一句说明。 */
function CopyBlock({
	label,
	value,
	note,
	extensionId,
}: {
	label: string;
	value: string;
	note?: ExtensionViewText;
	extensionId: string;
}) {
	const tx = useT();

	return (
		<div className="flex flex-wrap items-center gap-x-5 gap-y-2 py-0.5">
			<div className="flex min-w-0 max-w-full items-center gap-[7px] text-bn-xs text-bn-text-secondary">
				<span className="text-bn-text-tertiary">{label}</span>
				<MonoChip className="min-w-0 break-all">{value}</MonoChip>
				<CopyControl
					iconOnly
					label={tx("panelUi.pages.extensions.declarative.blocks.2", { value0: label })}
					text={value}
				/>
			</div>
			{note ? (
				<>
					<span className="h-4 w-px bg-bn-border-subtle" />
					<span className="text-bn-xs text-bn-text-tertiary">
						<ViewText
							text={note}
							extensionId={extensionId}
							boldClassName="text-bn-text-secondary"
						/>
					</span>
				</>
			) : null}
		</div>
	);
}

// ── qr ──────────────────────────────────────────────────────────────────────

/** 与系统页 B 站登录同一件(`QrPanel`)—— 任何拓展的扫码都该与 BN 自己的长一样。 */
function QrBlock({
	block: { image, caption },
	extensionId,
	images,
}: {
	block: BlockOf<"qr">;
	extensionId: string;
	images: ViewImages;
}) {
	const tx = useT();

	return (
		<QrPanel src={imageOf(images, image)} alt={tx("panelUi.pages.extensions.declarative.blocks.3")}>
			{caption ? (
				<div className="text-bn-sm text-bn-text-secondary">
					<ViewText text={caption} extensionId={extensionId} />
				</div>
			) : null}
		</QrPanel>
	);
}

// ── 按钮 ─────────────────────────────────────────────────────────────────────

function ButtonBlock({
	button,
	extensionId,
	onSet,
	disabled,
}: {
	button: ExtensionButton;
	extensionId: string;
	onSet?: SetHandler;
	disabled: boolean;
}) {
	const control = useButtonControl(button, extensionId, onSet, disabled);
	if (!control.node) return null;
	return (
		<div className="flex flex-col items-start gap-1.5">
			{control.node}
			{control.error}
		</div>
	);
}

/** 调拓展的那种按钮(决策 22)。 */
type ActionButton = Extract<ExtensionButton, { kind: "action" }>;

/**
 * 调拓展的那一发:`POST /api/ext/:id/actions/:name`,只走 `/api/…`、吃面板会话鉴权(决策 23 那条
 * 红线在服务端守着)。成了就重读状态 —— 拓展多半会在动作里改自己的状态,等它喊
 * `statusChanged` 也行,但主人按完那一下就该看见结果。
 *
 * 积木里的按钮与列表项卡头上的按钮**共用这一份**:两处各写一份的话,「回了 200 却说没成」
 * 那条迟早只被记起一半。
 */
export function useExtensionAction(extensionId: string) {
	const qc = useQueryClient();
	return useMutation({
		// 按的是哪一颗走 variables,不从闭包里拿 —— 失败那句要说出**这一发**的名字。
		mutationFn: async (button: ActionButton) => {
			const name = button.action;
			const answer = await api.post<Result | undefined>(
				`/api/ext/${extensionId}/actions/${encodeURIComponent(name)}`,
			);
			// 服务端的失败都带非 2xx(400 / 404 / 409 / 503 / 504),这一条防的是哪天回了 200 却说没成:
			// 造成 `ApiError`,让下面按 `code` / `message` 读的地方与非 2xx 走同一条路。
			if (answer && !answer.ok) throw new ApiError(200, answer, answer.message);
			return answer;
		},
		// 🔴 **取消重发,别并到在飞的那一发上**:宿主不替状态那一口发失效帧,在飞的可能是动作之前
		// 就发出去的(窗口聚焦、上一帧 bot 快照),并过去就拿着动作之前的样子。
		onSuccess: () => qc.invalidateQueries({ queryKey: extensionStatusKey(extensionId) }),
	});
}

/**
 * 那一发没成时那句话。
 *
 * 🔴 失败的原因不许吞:服务端那句原话(没声明 / 代码没接 / 超时 / 拓展自己抛的)是主人唯一能
 * 照着做的线索,换成一句「操作失败」等于让人对着黑盒再按一下。
 *
 * `conflict` 不算失败:同一个动作的上一发还没回来(ADR-0019 决策 42:不排队、不并发)—— 说「还在跑」,
 * 主人等一等就好,不用去查。服务端那句照样接在后面(超时叫停了却还没停的,那句话里说着)。
 */
export function ActionFailure({ label, error }: { label: string; error: unknown }) {
	const tx = useT();

	if (error instanceof ApiError && error.code === "conflict") {
		return (
			// WarnNote 自己不带角色 —— 包一层 status,读屏的人按下去也听得到这一句。
			<div role="status">
				<WarnNote size="sm">
					{tx("panelUi.pages.extensions.declarative.blocks.4", { label, reason: reasonOf(error) })}
				</WarnNote>
			</div>
		);
	}
	return (
		<ErrorNote size="sm">
			{tx("panelUi.pages.extensions.declarative.blocks.5", { label, reason: reasonOf(error) })}
		</ErrorNote>
	);
}

/**
 * 一颗按钮连同它「没成」时那句话。两种按钮(决策 22):
 * - **调拓展**:见 {@link useExtensionAction}。
 * - **改设置**:交给列表那一层(它知道是哪一项);没人接就不画。
 */
function useButtonControl(
	button: ExtensionButton | undefined,
	extensionId: string,
	onSet: SetHandler | undefined,
	disabled: boolean,
): { node: ReactNode; error: ReactNode } {
	const run = useExtensionAction(extensionId);

	if (!button) return { node: null, error: null };
	if (button.kind === "action") {
		return {
			node: (
				<Btn
					variant="outline"
					size="sm"
					disabled={disabled || run.isPending}
					onClick={() => run.mutate(button)}
				>
					{button.label}
				</Btn>
			),
			// 点名按下去时的那个名字(走 variables)—— 视图后来换了名字,说的也还是按的那一下。
			error:
				run.isError && run.variables ? (
					<ActionFailure label={run.variables.label} error={run.error} />
				) : null,
		};
	}
	if (!onSet) return { node: null, error: null };
	return {
		node: (
			<Btn variant="outline" size="sm" disabled={disabled} onClick={() => onSet(button.set)}>
				{button.label}
			</Btn>
		),
		error: null,
	};
}
