import { avatar, success } from "./login";
export const creator = "6a00d41aca882081eb92fbb5";
export const first = "67c47a822300000000024b23";
export const second = "67c47a822300000000024b24";
export const third = "67c47a822300000000024b25";
export const moment = 1700000000000;
export const thumb = "https://sns-webpic-qc.xhscdn.com/one.jpg";
export const photo = "https://sns-webpic-qc.xhscdn.com/two.jpg";
export function detail(note_id: string, time = moment, extra: Record<string, unknown> = {}) {
	return success({
		items: [
			{
				id: note_id,
				note_card: {
					note_id,
					time,
					type: "normal",
					title: "周末出游",
					desc: "登山\n#周末[话题]# 一起走",
					user: { user_id: creator, nickname: "小山", avatar },
					image_list: [
						{ url_default: thumb },
						{ info_list: [{ image_scene: "WB_DFT", url: photo }] },
					],
					interact_info: {
						liked_count: "1.2万",
						comment_count: 30,
						collected_count: "0",
						share_count: "分享",
					},
					...extra,
				},
			},
		],
	});
}
export function page(ids: string[], more = false, cursor = "", pinned: string[] = []) {
	return success({
		notes: ids.map((note_id) => ({
			note_id,
			user: { user_id: creator },
			xsec_token: `${note_id}=`,
			interact_info: { sticky: pinned.includes(note_id) },
		})),
		has_more: more,
		cursor,
	});
}
