/** 内容由上游生产，取消只结束本次等待。等待结束后，迟到的失败仍有处理器接收。 */
export async function waitForContent<T>(
	pending: Promise<T>,
	signal?: AbortSignal,
): Promise<T | undefined> {
	if (!signal) return pending;
	if (signal.aborted) {
		void pending.catch(() => {});
		return undefined;
	}
	let cancel!: () => void;
	const cancelled = new Promise<undefined>((resolve) => {
		cancel = () => resolve(undefined);
	});
	signal.addEventListener("abort", cancel, { once: true });
	try {
		return await Promise.race([pending, cancelled]);
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}
