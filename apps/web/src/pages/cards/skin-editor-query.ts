/**
 * 编辑器要的那两趟请求:**读一套皮肤的完整清单**(`GET /api/cards/skins/:id`)与
 * **就地保存**(`PUT /api/cards/skins/:id`)。
 *
 * 与 `card-skins-query.ts` 分开是因为读的不是同一样东西:那份是**列表**(每套只几个
 * 字段,三处共用一份缓存),这份是**某一套的整份清单**(块、CSS、资产名单),只有编辑器
 * 要,而且一次只看一套。共用一个 key 的话打开编辑器就会把列表那份挤掉。
 */

import type {
	CardSkinDuplicateResponse,
	CardSkinManifestResponse,
	CardSkinPreviewRequest,
	CardSkinPreviewResponse,
	CardSkinSaveResponse,
	CardSkinShotResponse,
} from "@bilibili-notify/contract";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTextOptions } from "../../i18n";
import { api } from "../../services/api";
import { CARD_SKIN_MANIFEST_KEY, CARD_SKINS_KEY, useCardSkinList } from "./card-skins-query";

/** 某一套皮肤完整清单的 react-query 键。 */
const cardSkinManifestKey = (id: string) => [...CARD_SKIN_MANIFEST_KEY, id] as const;

/**
 * 某一套皮肤的完整清单。`enabled` 是给**出厂那份**留的口:接管一种卡时要抄它,而多数
 * 时候用不上 —— 每开一次编辑器都白打一趟不值当。
 */
export function useCardSkinManifest(id: string, enabled = true) {
	const { locale } = useTextOptions();
	const list = useCardSkinList();
	const builtin = list.data?.skins.find((skin) => skin.id === id)?.builtin === true;
	return useQuery({
		// 只有内置只读清单含宿主译文；作者清单是编辑基线，切语不能重取并覆盖草稿。
		queryKey: builtin ? [...cardSkinManifestKey(id), locale] : cardSkinManifestKey(id),
		queryFn: () => api.get<CardSkinManifestResponse>(`/api/cards/skins/${id}`),
		placeholderData: (previous, query) => (query?.queryKey[1] === id ? previous : undefined),
		enabled,
		// 清单是编辑器的**正本**:窗口切回来时重拉会把主人正在编的草稿基线换掉,
		// 「有没有未保存的改动」当场算错。只在进页面时拉一次。
		refetchOnWindowFocus: false,
		staleTime: Number.POSITIVE_INFINITY,
	});
}

export function useSaveCardSkin(id: string) {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (manifest: unknown) =>
			api.put<CardSkinSaveResponse>(`/api/cards/skins/${id}`, manifest),
		onSuccess: () => {
			// 存完两份都过期:列表里那一行的名字 / 旋钮声明可能刚被改掉(旋钮区照它画控件),
			// 清单本身也要换成**服务端清洗之后**那一份 —— 编辑器显示的必须是存进去的东西。
			void qc.invalidateQueries({ queryKey: CARD_SKINS_KEY });
			void qc.invalidateQueries({ queryKey: cardSkinManifestKey(id) });
		},
	});
}

/** 某一套皮肤盘上有哪些资产。字体那张表照它画候选。 */
const cardSkinAssetsKey = (id: string) => ["card-skin-assets", id] as const;

export function useCardSkinAssets(id: string) {
	return useQuery({
		queryKey: cardSkinAssetsKey(id),
		queryFn: () => api.get<{ assets: string[] }>(`/api/cards/skins/${id}/assets`),
	});
}

/**
 * 往**这套皮肤**里传一份资产。传的是皮肤目录那条路由,不是主人自己的字体 / 图库 ——
 * 清单里的 `asset:assets/<文件>` 只能指包内文件,指到别处的话导出的 zip 里没有它,
 * 别人装上是回落字体。
 */
export function useUploadCardSkinAsset(id: string) {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (file: File) => {
			const form = new FormData();
			form.append("file", file);
			return api.upload<{ name: string }>(`/api/cards/skins/${id}/assets`, form);
		},
		// 传完候选表当场要有它 —— 不作废的话作者得刷新页面才选得到,看着像没传上去。
		onSuccess: () => void qc.invalidateQueries({ queryKey: cardSkinAssetsKey(id) }),
	});
}

export function useDeleteCardSkinAsset(id: string) {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (name: string) =>
			api.delete<{ ok: boolean }>(`/api/cards/skins/${id}/assets/${encodeURIComponent(name)}`),
		onSuccess: () => void qc.invalidateQueries({ queryKey: cardSkinAssetsKey(id) }),
	});
}

/**
 * **有没有 Chrome**(`GET /api/cards/renderer`)。「最终效果」得靠它 —— 没有就把钮
 * 禁掉并说清楚该去配什么,而不是让主人按下去吃一个 `not_configured`。
 *
 * 与系统页「卡片渲染浏览器」那一区问的是同一个端点,但那边是直接 `api.get`、不走
 * react-query,所以两处**没有**共用缓存。这里不去追它:配 Chrome 的入口在另一页,
 * 主人配完再回编辑器就是一次重新挂载(`refetchOnMount` 默认开着),当场就是新的。
 */
const RENDER_SOURCE_KEY = ["cards", "renderer"] as const;

export function useRenderSource() {
	return useQuery({
		queryKey: RENDER_SOURCE_KEY,
		queryFn: () => api.get<{ enabled: boolean }>("/api/cards/renderer"),
		staleTime: 30_000,
	});
}

/**
 * 草稿 → **一张真图**(`POST /api/cards/skins/:id/screenshot`)。与实时预览同源(server 那头共用
 * 「清单 → HTML」那一步),差别只在这张是 server 上的 Chrome 画的。
 *
 * 同 `usePreviewCardSkin` 不进缓存:键就是整份清单,存下来只会把内存填满而命中率是零。
 * 皮肤 id 只用来拼路径,不进请求体(ADR-0036)。
 */
export function useShotCardSkin() {
	return useMutation({
		mutationFn: ({ skinId, ...body }: CardSkinPreviewRequest & { skinId: string }) =>
			api.post<CardSkinShotResponse>(
				`/api/cards/skins/${encodeURIComponent(skinId)}/screenshot`,
				body,
			),
	});
}

/**
 * 草稿 → 一整份 HTML(`POST /api/cards/skins/:id/preview`)。
 *
 * **不进 react-query 缓存**:草稿每敲一个字都是新的,缓存键就是整份清单,存下来只会把
 * 内存填满而命中率是零。改成 mutation —— 「这一版草稿画一次」本来就是个动作。
 */
export function usePreviewCardSkin(id: string) {
	return useMutation({
		mutationFn: (v: CardSkinPreviewRequest) =>
			api.post<CardSkinPreviewResponse>(`/api/cards/skins/${id}/preview`, v),
	});
}

export function useStudioCopy(id: string) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: () =>
			api.post<CardSkinDuplicateResponse>(`/api/cards/skins/${encodeURIComponent(id)}/duplicate`, {
				upgrade: true,
			}),
		onSuccess: () => client.invalidateQueries({ queryKey: CARD_SKINS_KEY }),
	});
}
