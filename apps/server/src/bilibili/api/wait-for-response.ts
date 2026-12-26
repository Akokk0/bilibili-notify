/** 调用方停止等待时及时返回，即使底层还没响应中止信号或还有其他调用方在等待。 */
export async function waitForResponse<T>(
	result: Promise<T>,
	signal: AbortSignal,
): Promise<T | undefined> {
	let cancel!: () => void;
	const cancelled = new Promise<undefined>((resolve) => {
		cancel = () => resolve(undefined);
	});
	if (signal.aborted) cancel();
	else signal.addEventListener("abort", cancel, { once: true });
	try {
		return await Promise.race([result, cancelled]);
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}
