import type { CardKind } from "@bilibili-notify/internal";
import { CARD_KIND_SHORT_NAMES } from "@bilibili-notify/internal/card-skin";
import { Btn, Icon } from "@bilibili-notify/ui";
import { useNavigate } from "react-router-dom";
import { useT } from "../../i18n";
import { useAiChatStore } from "../../store/aiChat";

export function CardWorkshopButton({
	target,
	dirty,
	returnToChat,
}: {
	target?: { id: string; kind: CardKind };
	dirty?: boolean;
	returnToChat?: boolean;
}) {
	const tx = useT();
	const navigate = useNavigate();
	const start = useAiChatStore((s) => s.startCardWorkshop);
	const onClick = () => {
		if (returnToChat) {
			navigate(-1);
			return;
		}
		start(
			target
				? tx("studio.editPrompt", {
						id: target.id,
						kind: target.kind,
						label: CARD_KIND_SHORT_NAMES[target.kind],
					})
				: tx("studio.newPrompt"),
		);
		navigate("/chat");
	};
	return (
		<>
			<Btn size="sm" variant={target ? "outline" : "primary"} disabled={dirty} onClick={onClick}>
				<Icon.ai size={14} />
				{returnToChat
					? tx("studio.backWorkshop")
					: target
						? tx("studio.aiEdit")
						: tx("studio.aiCreate")}
			</Btn>
			{dirty ? (
				<span className="text-bn-xs text-bn-text-secondary">{tx("studio.saveFirst")}</span>
			) : null}
		</>
	);
}
