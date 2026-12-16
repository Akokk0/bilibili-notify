import { once } from "node:events";
import { createServer } from "node:net";

// 仅用于必须提前传入端口号的场景。探测连接关闭后端口会释放，测试自己监听时优先直接传 0。
export async function findFreePort(): Promise<number> {
	const probe = createServer();
	probe.listen(0, "127.0.0.1");
	await once(probe, "listening");
	const address = probe.address();
	await new Promise<void>((resolve, reject) =>
		probe.close((error) => (error ? reject(error) : resolve())),
	);
	if (!address || typeof address === "string") throw new Error("failed to allocate test port");
	return address.port;
}
