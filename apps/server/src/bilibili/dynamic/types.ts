// ---- Dynamic API response types ----

type RichTextNode = {
	orig_text: string;
	text: string;
	type: string;
	emoji?: { icon_url: string; size: number; text: string; type: number };
	jump_url?: string;
	rid?: string;
	// oxlint-disable-next-line typescript/no-explicit-any -- API response
	goods?: any;
	icon_name?: string;
};

export type Dynamic = {
	// oxlint-disable-next-line typescript/no-wrapper-object-types -- API response shape
	basic: Object;
	id_str: string;
	type: string;
	orig?: Dynamic | null;
	modules: {
		module_author: {
			face: string;
			following: boolean;
			jump_url: string;
			label: string;
			mid: number;
			name: string;
			pub_action: string;
			pub_time: string;
			pub_ts?: number | string;
			type: string;
			// oxlint-disable-next-line typescript/no-explicit-any -- API response
			[key: string]: any;
		};
		module_dynamic: {
			// oxlint-disable-next-line typescript/no-explicit-any -- API response
			additional?: any;
			desc?: {
				rich_text_nodes: RichTextNode[];
				text: string;
			};
			major?: {
				opus?: {
					fold_action: string[];
					jump_url: string;
					pics: Array<{
						height: number;
						live_url: string;
						size: number;
						url: string;
						width: number;
					}>;
					summary: {
						rich_text_nodes: RichTextNode[];
						text: string;
					};
					title: string;
				};
				archive?: {
					title: string;
					jump_url: string;
					// oxlint-disable-next-line typescript/no-explicit-any -- API response
					[key: string]: any;
				};
				// oxlint-disable-next-line typescript/no-explicit-any -- API response
				[key: string]: any;
			};
		};
	};
};

export type AllDynamicResponse = {
	code: number;
	message: string;
	data: {
		has_more: boolean;
		items: Dynamic[];
		offset: string;
		update_baseline: string;
		update_num: number;
	};
};

/** 要推动态的人(作品开关开着的 uid)→ 「看到哪一刻为止」(秒)。 */
export type DynamicAnchors = Map<string, number>;
