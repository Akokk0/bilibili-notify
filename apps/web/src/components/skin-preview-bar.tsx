import { Btn } from "@bilibili-notify/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useT } from "../i18n";
import { api } from "../services/api";
import { syncActiveSkinToStore } from "../services/skin-active";
import { useSkinStore } from "../store/skin";
import { useSkinMotion } from "./skin-motion";

/**
 * 试穿浮条:preview 非空时悬在页面顶部中央。「应用」把预览按皮肤具备的模式
 * 落进服务端的深浅槽,「取消」清预览回真实状态;刷新页面预览自然消失(不落盘)。
 */
export function SkinPreviewBar() {
	const tx = useT();
	const play = useSkinMotion();

	const preview = useSkinStore((s) => s.preview);
	// 编辑器开着时 preview 是它的实时画布,「应用/取消」由编辑器自己的「保存/取消」承接。
	const editing = useSkinStore((s) => s.editing);
	const qc = useQueryClient();
	const [error, setError] = useState<string | null>(null);

	const apply = useMutation({
		// 要发的东西必须走 variables —— preview 闭包在 onMutate/onSuccess 时序下靠不住。
		mutationFn: (id: string) => api.put<{ ok: boolean }>("/api/dashboard/skins/active", { id }),
		onSuccess: async (result, id) => {
			// 服务端双槽是权威(单模皮肤只占一个槽),回拉而不是本地拼
			await syncActiveSkinToStore();
			useSkinStore.getState().setPreview(null);
			if (result.ok) play({ event: "success", id });
			setError(null);
			void qc.invalidateQueries({ queryKey: ["dashboard", "skins"] });
		},
		onError: (e) => setError(String((e as Error).message)),
	});

	if (!preview || editing) return null;
	return (
		<div className="fixed inset-x-0 top-3 z-bn-preview flex justify-center px-4">
			<div className="bn-glass-strong flex max-w-full flex-wrap items-center gap-3 rounded-bn-card px-4 py-2 shadow-bn-elev sm:flex-nowrap sm:rounded-bn-pill">
				<span className="min-w-0 flex-1 basis-full break-words text-bn-sm text-bn-text-primary sm:basis-auto">
					<b>{tx("panelUi.components.skin-preview-bar.1", { name: preview.manifest.name })}</b>
					<span className="ml-1 text-bn-text-secondary">
						{tx("panelUi.components.skin-preview-bar.2")}
					</span>
				</span>
				{error ? (
					<span className="min-w-0 basis-full break-words text-bn-sm text-bn-danger sm:basis-auto">
						{error}
					</span>
				) : null}
				<div className="ml-auto flex shrink-0 items-center gap-3">
					<Btn size="sm" onClick={() => apply.mutate(preview.id)} disabled={apply.isPending}>
						{apply.isPending
							? tx("panelUi.components.skin-preview-bar.3")
							: tx("panelUi.components.skin-preview-bar.4")}
					</Btn>
					<Btn
						size="sm"
						variant="outline"
						onClick={() => useSkinStore.getState().setPreview(null)}
						disabled={apply.isPending}
					>
						{tx("panelUi.components.skin-preview-bar.5")}
					</Btn>
				</div>
			</div>
		</div>
	);
}
