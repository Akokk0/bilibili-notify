/** 创作者记忆工具给模型看的说明与返回值（只进入模型上下文，不翻；日志与给人的报错走 i18n）。 */
export const CREATOR_MEMORY_CHAT_GUIDANCE = [
	"【创作者长期记忆工具】",
	"当用户讨论某位已订阅创作者的稳定特征、固定系列、重要近况，或明确要求记住/修改/忘掉某条信息时，可调用创作者记忆工具：",
	"- 识别创作者一律使用 `sourceKey:externalId`（不要只传昵称；重名时先列出候选并结合平台名与身份标识区分）。",
	'- `save_creator_memory` 与 `update_creator_memory` 在模型自主判断值得长期记住或微调时传 `trigger: "auto"`，在用户明确要求记住、修改、纠正或恢复时传 `trigger: "user_explicit"`。',
	"- 只有开启了记忆功能的创作者允许读写记忆；手写提示词由用户在规则页编辑，不要尝试修改提示词。",
].join("\n");

export const CREATOR_MEMORY_TOOL_TEXTS = {
	getDescription:
		"读取指定创作者的长期记忆条目与近期自动点评摘要。creator 参数必须为 sourceKey:externalId。",
	getCreatorParam: "创作者标识，格式必须为 sourceKey:externalId。",
	saveDescription:
		"保存一条关于指定创作者的长期记忆。creator 必须为 sourceKey:externalId；仅保存值得跨次复用的稳定事实或偏好。",
	saveCreatorParam: "创作者标识，格式为 sourceKey:externalId。",
	saveContentParam: "精炼、事实清晰的记忆内容（单条不超过 300 字符）。",
	saveTriggerParam:
		"user_explicit 表示用户明确要求记住或恢复；auto 表示你在对话中自主判断值得记下。",
	updateDescription:
		'更新创作者的既有长期记忆条目内容（若该条目已被用户手工编辑锁定，仅在用户明确要求修改时传 trigger: "user_explicit" 才可更新）。',
	updateIdParam: "要更新的记忆条目 id。",
	updateContentParam: "新的记忆内容。",
	updateTriggerParam:
		"user_explicit 表示用户明确要求修改或纠正该条记忆（同时抑制被替换的旧内容）；auto 表示你在对话中自主微调。",
	deleteDescription: "删除创作者的一条长期记忆，并记录抑制标记以防止相同内容再次被自动写回。",
	deleteIdParam: "要删除的记忆条目 id。",
	creatorHeader: (header: string): string => `创作者：${header}`,
	memoriesEmpty: "长期记忆：暂无",
	memoriesHeading: "长期记忆：",
	recentCommentsHeading: "近期点评记录：",
	recentCommentLine: (date: string, postSummary: string, comment: string): string =>
		`- [${date}] 作品：${postSummary}｜点评：${comment}`,
	savedDeduplicated: (id: string, content: string): string => `已存在相同记忆：[${id}] ${content}`,
	savedNew: (id: string, content: string): string => `已记录记忆：[${id}] ${content}`,
	updated: (id: string, content: string): string => `已更新记忆 [${id}]：${content}`,
	deleted: (id: string): string => `已删除记忆 [${id}]`,
} as const;
