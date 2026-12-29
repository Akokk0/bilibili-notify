import type { AiSkinTarget } from "@bilibili-notify/contract";
import { AddFileButton, Btn, Icon } from "@bilibili-notify/ui";
import { useNavigate } from "react-router-dom";
import { useT } from "../../i18n";
import { useAiChatStore } from "../../store/aiChat";

export function SkinLibraryActions({
	skinTarget,
	importer,
}: {
	skinTarget: AiSkinTarget;
	importer: { busy: boolean; pick: (file: File) => void };
}) {
	const tx = useT();
	const navigate = useNavigate();
	const start = useAiChatStore((s) => s.startSkinWorkshop);
	const dashboard = skinTarget === "dashboard";
	return (
		<div className="flex flex-wrap items-center gap-2">
			<Btn
				size="sm"
				variant="primary"
				onClick={() => {
					start(skinTarget, dashboard ? tx("studio.newDashboardPrompt") : tx("studio.newPrompt"));
					navigate("/chat");
				}}
			>
				<Icon.ai size={14} />
				{tx("studio.aiCreate")}
			</Btn>
			<AddFileButton
				accept=".zip,application/zip"
				uploading={importer.busy}
				onFile={(file) => {
					if (file) importer.pick(file);
				}}
				className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-bn-sm"
			>
				{dashboard ? tx("skinUi.SkinSection.6") : tx("skinUi.CardSkinSection.7")}
			</AddFileButton>
		</div>
	);
}
