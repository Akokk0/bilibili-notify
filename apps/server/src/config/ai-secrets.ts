/**
 * AI 密钥与核心设置文件(`config/settings/core.json`)之间的唯一通道。
 *
 * 「按实例分桶」之后密钥不再是一把,而是**每个实例桶两把** —— 主模型的
 * `apiKey` 与看图副模型的 `vision.apiKey`。两者可以使用不同的服务商。
 *
 * 三个函数配成一套:
 *
 * - {@link collectAiSecrets} 收集要存进加密袋的
 * - {@link stripAiSecrets} 落盘前把明文抠掉(`config/settings/core.json` **不加密**)
 * - {@link applyAiSecrets} 读回时从袋子灌回内存,AI 生成器照旧读得到
 *
 * 三者必须互为逆运算:`apply(strip(g), collect(g))` 恒等于 `g`。破了这条就意味着
 * 「重启一次配置就掉一部分」,而这种故障看着像「配置丢了」,极难溯源。
 *
 * **袋子的键是自描述的路径**(`"<实例id>"` / `"<实例id>:vision"`),而不是固定的
 * 一批字段名:添加实例时这里自动跟上,不必再改一次数据结构。上一代按服务商分桶
 * 时袋键就是服务商名 —— 迁移刻意保留桶键,袋子无需搬迁。
 */

import type { GlobalSettings } from "@bilibili-notify/internal";
import type { ConfigSecrets } from "./secret-store.js";

type ExtraAiSecrets = Pick<ConfigSecrets, "speechApiKey" | "deepseekSpeechApiKey" | "jevApiKey">;

/** 视觉副模型那把 key 在袋子里的后缀。 */
const VISION_SUFFIX = ":vision";

/** 搜索后端的袋键前缀。 */
const SEARCH_PREFIX = "search:";

/** 一把 AI 密钥在袋子里的键。 */
export function aiSecretKey(profileId: string, vision = false): string {
	return vision ? `${profileId}${VISION_SUFFIX}` : profileId;
}

/**
 * 联网搜索后端的 key 在袋子里的键(`search:bocha` / `search:tavily`)。
 * 与实例桶的袋键不同域:实例 id 由 addProfile 生成(`<provider>` / `<provider>-<N>`),
 * 永不带冒号,不会撞车。
 */
function searchSecretKey(backend: string): string {
	return `${SEARCH_PREFIX}${backend}`;
}

/**
 * 一把袋键属于搜索域(`ai.search`)还是实例域(`ai.providers`)。配置仓在 `ai` 的某个子格被隔离时,要原样留下
 * 那一域的旧袋键(那一格在内存里是默认值,收集不到它们);袋键怎么分域的规矩只住在这个文件。
 */
export function isSearchSecretKey(bagKey: string): boolean {
	return bagKey.startsWith(SEARCH_PREFIX);
}

/**
 * 一把袋键是不是某个实例 id 名下的(主模型那把或看图副模型那把)。配置仓在 `ai.providers` 里**一家**被隔离时,
 * 只留这一家名下的旧袋键(它在内存里不在,收集不到),别家照「删一家,key 跟着消失」重算;袋键怎么拼的规矩只住这个文件。
 */
export function isInstanceSecretKey(bagKey: string, profileId: string): boolean {
	return bagKey === aiSecretKey(profileId) || bagKey === aiSecretKey(profileId, true);
}

/**
 * 收集所有非空的 AI 密钥。
 *
 * **空值不进袋**:袋里存个空串等于把「未配置」记成「配置了一个空的」,
 * 而 {@link applyAiSecrets} 回填时两者的表现是一样的,于是这个区别会静默丢失。
 */
export function collectAiSecrets(g: GlobalSettings): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [id, p] of Object.entries(g.ai.providers)) {
		if (!p) continue;
		if (p.apiKey) out[aiSecretKey(id)] = p.apiKey;
		if (p.vision.apiKey) out[aiSecretKey(id, true)] = p.vision.apiKey;
	}
	for (const [backend, key] of Object.entries(g.ai.search.keys)) {
		if (key) out[searchSecretKey(backend)] = key;
	}
	return out;
}

/**
 * 落盘前把所有 AI 密钥抠成空串。
 *
 * 抠成空串而不是 `delete` 掉那个键:globals 必须保持 zod parse 后的**规范形态**
 * (键序敏感) —— 设置变更处理的 config-changed diff 是拿 `JSON.stringify` 逐 section 比
 * 相等的,少一个键再补回去会让它落到对象末尾,键序偏移,于是重启后第一次改任何
 * 设置都会被误判成「AI 配置变了」而白热重载一次。
 *
 * 不改动传进来的那份 —— 内存里的明文还要继续给 AI 生成器用。
 */
export function stripAiSecrets(g: GlobalSettings): GlobalSettings {
	return mapAiSecrets(
		g,
		() => "",
		() => "",
		{},
	);
}

/**
 * 从加密袋把密钥灌回内存。
 *
 * 袋里有而 `providers` 里没有的键**一律忽略**:主人删掉一家、袋里却还留着它的
 * key 时会走到这儿,凭空造出桶来会让设置页左栏多一块本该没有的。
 */
export function applyAiSecrets(
	g: GlobalSettings,
	bag: Record<string, string>,
	extraSecrets: ExtraAiSecrets = {},
): GlobalSettings {
	return mapAiSecrets(
		g,
		(id, vision) => bag[aiSecretKey(id, vision)] ?? "",
		(backend) => bag[searchSecretKey(backend)] ?? "",
		extraSecrets,
	);
}

/**
 * 对每个已存在的桶里的两把 key、以及搜索后端的每格 key 各取一次新值。
 * 只读入参,返回新对象。**没有早退**:就算一个实例桶都没有,搜索 key 也要照走。
 */
function mapAiSecrets(
	g: GlobalSettings,
	next: (profileId: string, vision: boolean) => string,
	nextSearch: (backend: string) => string,
	extraSecrets: ExtraAiSecrets,
): GlobalSettings {
	// 生产里的调用方只有配置仓(store.ts):`applyAiSecrets` 在 `hydrateSecrets` 里、`stripAiSecrets` 在落盘前,
	// 递进来的都是读盘 / 内存里已过 schema 的 globals。备份恢复(assemble.ts 的 openFullBackup)并不经过这里,
	// 它是用备份信封里的 `redacted` 清单填回密钥。这里仍保留「缺哪段就原样跳过哪段」的守卫(没有 ai、没有
	// providers 桶、没有 ai.search 段):补默认是下游 GlobalSettingsSchema parse 的事,这里只对存在的形状灌密钥;
	// 这道守卫的来历:恢复路径曾经把老备份的 globals 原样递进来,无守卫的 Object.keys(undefined) 让升级前的
	// 全量备份全都恢复不了。
	const ai = g.ai as GlobalSettings["ai"] | undefined;
	if (!ai) return g;
	const search = ai.search as GlobalSettings["ai"]["search"] | undefined;
	const providers = ai.providers as GlobalSettings["ai"]["providers"] | undefined;
	return {
		...g,
		ai: {
			...ai,
			...(ai.speech
				? {
						speech: {
							...ai.speech,
							apiKey: extraSecrets.speechApiKey ?? "",
							...(ai.speech.deepseekApiKey !== undefined
								? { deepseekApiKey: extraSecrets.deepseekSpeechApiKey ?? "" }
								: {}),
						},
					}
				: {}),
			...(ai.jev
				? {
						jev: {
							...ai.jev,
							apiKey: extraSecrets.jevApiKey ?? "",
						},
					}
				: {}),
			...(providers
				? {
						providers: Object.fromEntries(
							Object.entries(providers).map(([id, p]) => [
								id,
								p && {
									...p,
									apiKey: next(id, false),
									vision: { ...p.vision, apiKey: next(id, true) },
								},
							]),
						),
					}
				: {}),
			...(search?.keys
				? {
						search: {
							...search,
							keys: Object.fromEntries(
								Object.keys(search.keys).map((backend) => [backend, nextSearch(backend)]),
							) as GlobalSettings["ai"]["search"]["keys"],
						},
					}
				: {}),
		},
	};
}
