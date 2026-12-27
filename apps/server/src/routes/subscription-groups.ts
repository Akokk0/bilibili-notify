import {
	IdentitySchema,
	makeEmptySubscription,
	MemberDeliverySchema,
	RoastScheduleSchema,
	type Subscription,
	SubscriptionGroupSchema,
} from "@bilibili-notify/internal";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { ConfigValidationError } from "../config/store.js";
import { readJsonObject } from "./request-body.js";
import { respondFailure } from "./respond-failure.js";
import { checkApprovalReachable } from "./roast-approval-guard.js";
import type { RouteDeps } from "./types.js";

const create = SubscriptionGroupSchema.extend({
	memberIds: z.array(z.uuid()).min(1),
	newMembers: z
		.array(
			z.strictObject({
				id: z.uuid(),
				identity: IdentitySchema,
				cachedProfile: z.unknown().optional(),
			}),
		)
		.optional(),
	deliveries: z
		.array(
			z.strictObject({ id: z.uuid(), before: MemberDeliverySchema, after: MemberDeliverySchema }),
		)
		.optional(),
});

// Zod 的 partial() 会保留字段默认值。PATCH 只校验传入的字段，由配置仓在写锁内合并。
const schedule = RoastScheduleSchema.shape;
const schedulePatch = z
	.object({
		enabled: schedule.enabled.removeDefault(),
		cron: schedule.cron.removeDefault(),
		days: schedule.days.removeDefault(),
		targets: schedule.targets.removeDefault(),
		approval: schedule.approval.removeDefault(),
		notifyOnError: schedule.notifyOnError.removeDefault(),
	} satisfies Record<keyof typeof schedule, z.ZodType>)
	.partial();
const patch = create
	.omit({ id: true })
	.extend({
		tagIds: create.shape.tagIds.removeDefault(),
		overrides: create.shape.overrides.removeDefault(),
		roastSchedule: schedulePatch,
	})
	.partial();

/** 成员归属只在本路由调整，普通订阅写口不能直接设置 subscriptionGroupId。 */
export function createSubscriptionGroupsRoute(
	{ store, runtime }: RouteDeps,
	prepare: (
		c: Context,
		sub: Subscription & { cachedProfile?: unknown },
	) => Response | { sub: Subscription; seed: () => Promise<void> },
): Hono {
	function checkRoastApproval(
		approval: boolean | undefined,
		existingApproval: boolean,
	): ReturnType<typeof checkApprovalReachable> {
		return checkApprovalReachable({
			approvalOn: approval ?? existingApproval,
			masterTargetId: store.getGlobals().master.targetId,
			targets: store.getTargets(),
			connections: store.getConnections(),
			capabilitiesOf: (connectionId) => runtime.pipeline?.connectionCapabilities(connectionId),
		});
	}
	function additionsFor(c: Context, members: z.infer<typeof create>["newMembers"]) {
		const additions: Subscription[] = [];
		const seeds: (() => Promise<void>)[] = [];
		for (const { id, identity, cachedProfile } of members ?? []) {
			const result = prepare(c, { ...makeEmptySubscription({ id, identity }), cachedProfile });
			if (result instanceof Response) return result;
			additions.push(result.sub);
			seeds.push(result.seed);
		}
		return {
			additions,
			async seed() {
				for (const seed of seeds) await seed();
			},
		};
	}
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
		const { memberIds, deliveries, newMembers, ...group } = parsed.data;
		if (read.body.roastSchedule !== undefined) {
			const gate = checkRoastApproval(group.roastSchedule.approval, false);
			if (!gate.ok) return respondFailure(c, gate);
		}
		const pending = additionsFor(c, newMembers);
		if (pending instanceof Response) return pending;
		const saved = await store.createSubscriptionGroup(group, memberIds, {
			deliveries,
			additions: pending.additions,
		});
		await pending.seed();
		return c.json(saved, 201);
	});
	app.patch("/:id", async (c) => {
		const id = c.req.param("id");
		const read = await readJsonObject(c);
		if (!read.ok) return respondFailure(c, read);
		const parsed = patch.safeParse(read.body);
		if (!parsed.success) throw ConfigValidationError.fromZod("subscriptions", parsed.error);
		const { memberIds, deliveries, newMembers, ...changes } = parsed.data;
		if (read.body.roastSchedule !== undefined && changes.roastSchedule) {
			const existing = store.getSubscriptionGroups().find((g) => g.id === id);
			const gate = checkRoastApproval(
				changes.roastSchedule.approval,
				existing?.roastSchedule.approval ?? false,
			);
			if (!gate.ok) return respondFailure(c, gate);
		}
		const pending = additionsFor(c, newMembers);
		if (pending instanceof Response) return pending;
		const saved = await store.patchSubscriptionGroup(id, changes, memberIds, {
			deliveries,
			additions: pending.additions,
		});
		await pending.seed();
		return c.json(saved);
	});
	app.delete("/:id", async (c) => {
		await store.dissolveSubscriptionGroup(c.req.param("id"));
		return c.body(null, 204);
	});
	return app;
}
