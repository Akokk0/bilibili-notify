/**
 * B 站时间只精确到秒。新订阅以启用那一秒为截止点（不补推），
 * 看到第一条新动态后，记录最新一秒已经处理过的 ID。
 */
export class DynamicCursor {
	private ids?: Set<string>;

	constructor(public time: number) {}

	/** 同秒时，已处理的作品仍可能有同秒新邻居，启用时刻则整秒排除。 */
	precedes(other: DynamicCursor): boolean {
		return this.time < other.time || (this.time === other.time && !!this.ids && !other.ids);
	}

	isUnread(time: number, id: string): boolean {
		// 「刚刚」「几分钟前」的推算时间会漂移，已知 ID 优先。
		if (this.ids?.has(id)) return false;
		return time > this.time || (time === this.time && this.ids !== undefined);
	}

	advance(time: number, id: string): void {
		if (!this.isUnread(time, id)) return;
		if (time > this.time) {
			this.time = time;
			this.ids = new Set();
		}
		if (time === this.time) this.ids?.add(id);
	}
}

/**
 * 每位创作者只在订阅有效期间持有这份进度。关注流先新后旧，不能交出第一条就
 * 越过后面的作品。被登录失效打断时保留已处理 ID，下轮读完再合并到最新一秒。
 */
export class DynamicProgress {
	private readonly cursor: DynamicCursor;
	private processed?: Map<string, number>;

	constructor(start: number) {
		this.cursor = new DynamicCursor(start);
	}

	get time(): number {
		return this.cursor.time;
	}

	/** 登录恢复会清掉关注流位置，用最早的订阅进度兜底，保留同秒判据。 */
	static feedStart(
		previous: DynamicCursor | undefined,
		roster: Iterable<DynamicProgress>,
	): DynamicCursor {
		let earliest: DynamicCursor | undefined;
		for (const { cursor } of roster) {
			if (previous && previous.time >= cursor.time) return previous;
			if (!earliest || cursor.precedes(earliest)) earliest = cursor;
		}
		return earliest ?? new DynamicCursor(Infinity);
	}

	isDue(time: number, id: string): boolean {
		return !this.processed?.has(id) && this.cursor.isUnread(time, id);
	}

	record(time: number, id: string): void {
		this.processed ??= new Map();
		this.processed.set(id, time);
	}

	commit(): boolean {
		if (!this.processed) return false;
		for (const [id, time] of this.processed) this.cursor.advance(time, id);
		this.processed = undefined;
		return true;
	}
}
