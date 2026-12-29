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
	target: { id: string; kind: CardKind };
	dirty?: boolean;
	returnToChat?: boolean;
}) {
	const tx = useT();
	const navigate = useNavigate();
	const start = useAiChatStore((s) => s.startSkinWorkshop);
	const onClick = () => {
		if (returnToChat) {
			navigate(-1);
			return;
		}
		start(
			"card",
			tx("studio.editPrompt", {
				id: target.id,
				kind: target.kind,
				label: CARD_KIND_SHORT_NAMES[target.kind],
			}),
		);
		navigate("/chat");
	};
	return (
		<>
			<Btn size="sm" variant="outline" disabled={dirty} onClick={onClick}>
				<Icon.ai size={14} />
				{returnToChat ? tx("studio.backWorkshop") : tx("studio.aiEdit")}
			</Btn>
			{dirty ? (
				<span className="text-bn-xs text-bn-text-secondary">{tx("studio.saveFirst")}</span>
			) : null}
		</>
	);
}
