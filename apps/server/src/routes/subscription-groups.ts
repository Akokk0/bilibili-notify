import { SubscriptionGroupSchema } from "@bilibili-notify/internal";
import { Hono } from "hono";
import { z } from "zod";
import { ConfigValidationError } from "../config/store.js";
import { readJsonObject } from "./request-body.js";
import { respondFailure } from "./respond-failure.js";
import type { RouteDeps } from "./types.js";

const create = SubscriptionGroupSchema.extend({ memberIds: z.array(z.uuid()).min(1) });
// PATCH 缺省字段一律沿用当前值。去掉默认值，避免暂停时重置标签和规则。
const patch = create
	.omit({ id: true })
	.extend({
		tagIds: create.shape.tagIds.removeDefault(),
		overrides: create.shape.overrides.removeDefault(),
	})
	.partial();

/** 成员归属只在本路由调整，普通订阅写口不能直接设置 groupId。 */
export function createSubscriptionGroupsRoute({ store }: RouteDeps): Hono {
	const app = new Hono();
	app.onError((err, c) => {
		if (err instanceof ConfigValidationError) return respondFailure(c, err.toFailure());
		throw err;
	});
	app.get("/", (c) => c.json(store.getSubscriptionGroups()));
	app.post("/", async (c) => {
		const read = await readJsonObject(c);
		if (!read.ok) return respondFailure(c, read);
		const parsed = create.safeParse(read.body);
		if (!parsed.success) throw ConfigValidationError.fromZod("subscriptions", parsed.error);
		const { memberIds, ...group } = parsed.data;
		return c.json(await store.createSubscriptionGroup(group, memberIds), 201);
	});
	app.patch("/:id", async (c) => {
		const read = await readJsonObject(c);
		if (!read.ok) return respondFailure(c, read);
		const parsed = patch.safeParse(read.body);
		if (!parsed.success) throw ConfigValidationError.fromZod("subscriptions", parsed.error);
		const { memberIds, ...changes } = parsed.data;
		return c.json(await store.patchSubscriptionGroup(c.req.param("id"), changes, memberIds));
	});
	app.delete("/:id", async (c) => {
		await store.dissolveSubscriptionGroup(c.req.param("id"));
		return c.body(null, 204);
	});
	return app;
}
