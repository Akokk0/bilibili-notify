import {
	BASE_FEATURE_KEYS,
	CHANGE_KEYS,
	EXTRA_KEYS,
	SubscriptionSchema,
} from "@bilibili-notify/internal";
import { isPlainObject } from "./files.js";

/** 数据格式 1 / 2 和备份 23 / 24 还没有变更路由。只迁整套缺席的旧路由。 */
export function upgradeChangeRouting<T>(row: T): T {
	if (!isPlainObject(row) || !isPlainObject(row.routing)) return row;
	const routing = row.routing;
	if (CHANGE_KEYS.some((key) => Object.hasOwn(routing, key))) return row;

	// 借当前校验识别旧订阅，只写入新增路由，隔离行与原有字段原样保留。
	const changes = Object.fromEntries(CHANGE_KEYS.map((key) => [key, [] as string[]]));
	const parsed = SubscriptionSchema.safeParse({ ...row, routing: { ...routing, ...changes } });
	if (!parsed.success) return row;
	const sub = parsed.data;
	// 全选且未单独配置附加项的目标才跟随。显式 false 也是自定义。
	const following = sub.routing.post.filter(
		(id) =>
			BASE_FEATURE_KEYS.every((key) => sub.routing[key].includes(id)) &&
			!EXTRA_KEYS.some((key) => Object.hasOwn(sub.extraTargets[key], id)),
	);
	for (const key of CHANGE_KEYS) changes[key] = [...following];
	return { ...row, routing: { ...routing, ...changes } };
}
