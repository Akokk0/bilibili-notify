/**
 * B 站时间只精确到秒。新订阅以启用那一秒为截止点（不补推），
 * 看到第一条新动态后，记录最新一秒已经处理过的 ID。
 */
export class DynamicCursor {
	private ids?: Set<string>;

	constructor(public time: number) {}

	isUnread(time: number, id: string): boolean {
		if (time !== this.time) return time > this.time;
		return this.ids !== undefined && !this.ids.has(id);
	}

	advance(time: number, id: string): void {
		if (time > this.time) {
			this.time = time;
			this.ids = new Set();
		}
		if (time === this.time) this.ids?.add(id);
	}
}
