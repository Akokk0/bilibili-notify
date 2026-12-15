import type { CardStyleHook, CardTemplateProperty } from "@bilibili-notify/internal/card-skin";
import { useT } from "../../i18n";

/** 旧版块与新模板共用的名称，所有语言都必须覆盖。 */
export function useStudioLabels() {
	const tx = useT();
	return {
		frame: tx("studio.frame"),
		glass: tx("studio.glass"),
		avatar: tx("studio.avatar"),
		author: tx("studio.author"),
		time: tx("studio.time"),
		title: tx("studio.title"),
		body: tx("studio.body"),
		media: tx("studio.media"),
		tag: tx("studio.tag"),
		metrics: tx("studio.metrics"),
		metricIcon: tx("studio.metricIcon"),
		divider: tx("studio.divider"),
		quote: tx("studio.quote"),
		background: tx("studio.background"),
		color: tx("studio.color"),
		size: tx("studio.size"),
		weight: tx("studio.weight"),
		font: tx("studio.font"),
		radius: tx("studio.radius"),
		stroke: tx("studio.stroke"),
		shadow: tx("studio.shadow"),
		diameter: tx("studio.diameter"),
		opacity: tx("studio.opacity"),
		blur: tx("studio.blur"),
	} satisfies Record<CardStyleHook | CardTemplateProperty, string>;
}
