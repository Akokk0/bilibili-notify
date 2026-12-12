import type { ExtensionContext } from "@bilibili-notify/extension";
import { createAccount } from "./account";
import { watchFeed } from "./feed";
import { links } from "./notes";
import { creators } from "./profiles";

export function activate(ctx: ExtensionContext): void {
	const account = createAccount(ctx);
	let stopFeed: (() => void) | undefined;
	ctx.registerSource({
		auth: account.auth,
		...creators(ctx, account),
		resolveLink: links(ctx, account),
		start(source) {
			stopFeed?.();
			account.start();
			stopFeed = watchFeed(ctx, source, account);
			source.onDispose(stopFeed);
		},
		stop() {
			stopFeed?.();
			stopFeed = undefined;
			account.stop();
		},
	});
}
