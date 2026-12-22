import { isIP } from "node:net";
import { isCookiePublicSuffix } from "@bilibili-notify/http";

export function validPublicHostname(hostname: string) {
	return (
		typeof hostname === "string" &&
		hostname.length <= 253 &&
		/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(hostname) &&
		!isIP(hostname) &&
		!isCookiePublicSuffix(hostname) &&
		!/\.(?:localhost|local|internal|lan|home|invalid|test)$/.test(hostname)
	);
}

export function validPublicHttpsUrl(url: URL, allowWss = false) {
	return (
		(url.protocol === "https:" || (allowWss && url.protocol === "wss:")) &&
		!url.port &&
		!url.username &&
		!url.password &&
		!url.hostname.startsWith("[") &&
		validPublicHostname(url.hostname)
	);
}
