import { createServer } from "node:http";
import { onTestFinished } from "vite-plus/test";
import { createNodeMessageBus } from "../../runtime/message-bus.js";
import { createNodeServiceContext } from "../../runtime/service-context.js";
import { createWsServer, type CreateWsServerOptions } from "../../ws/server.js";
import { closeTestServer, listenLoopback } from "./free-port.js";

/** 先分配端口，允许用实际地址配置 Origin。资源逐项登记，测试结束时按相反顺序释放。 */
export async function createWsTestHost() {
	const httpServer = createServer((_req, res) => res.writeHead(404).end());
	const port = await listenLoopback(httpServer);
	onTestFinished(() => closeTestServer(httpServer));
	const bus = createNodeMessageBus();
	const serviceCtx = createNodeServiceContext({ name: "ws-test", level: "fatal", pretty: false });
	onTestFinished(() => serviceCtx.dispose());

	function start(options: Omit<CreateWsServerOptions, "httpServer" | "bus" | "serviceCtx"> = {}) {
		const ws = createWsServer({
			httpServer,
			bus,
			serviceCtx,
			heartbeatIntervalMs: 0,
			heartbeatTimeoutMs: 0,
			...options,
		});
		serviceCtx.setLogHook((entry) => ws.logChannel.push(entry));
		onTestFinished(() => {
			serviceCtx.setLogHook(undefined);
			ws.dispose();
		});
	}
	return { port, bus, serviceCtx, start };
}
