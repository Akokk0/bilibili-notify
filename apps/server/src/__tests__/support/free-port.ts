import { once } from "node:events";
import { createServer, type Server } from "node:net";

/** 测试服务只在回环地址监听。once 同时接住 error，绑定失败时直接抛出系统错误。 */
export async function listenLoopback(server: Server): Promise<number> {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("failed to allocate test port");
	return address.port;
}

/** beforeAll 可能只启动了部分服务，afterAll 只关闭已监听的。 */
export async function closeTestServer(server: Server | undefined): Promise<void> {
	if (!server?.listening) return;
	await new Promise<void>((resolve, reject) =>
		server.close((error) => (error ? reject(error) : resolve())),
	);
}

// 仅用于必须提前传入端口号的场景。探测连接关闭后端口会释放，测试自己监听时优先直接传 0。
export async function findFreePort(): Promise<number> {
	const probe = createServer();
	try {
		return await listenLoopback(probe);
	} finally {
		await closeTestServer(probe);
	}
}
