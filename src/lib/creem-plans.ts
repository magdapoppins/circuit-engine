// Plans pool credits at the credit-pack rate (EUR 19 = 200 credits, EUR 49 = 600): Maker equals the EUR 19 pack,
// Pro gives a small volume discount (1,000 credits for EUR 79). A check is 20 credits, a kit 100.
export const PLANS = {
  maker: { name: "Maker", price_cents: 1900, checks: 5, kits: 1, external_id: "firstack_maker_monthly" },
  pro: { name: "Pro", price_cents: 7900, checks: 25, kits: 5, external_id: "firstack_pro_monthly" },
} as const;

export type Plan = keyof typeof PLANS;
export const isPlan = (value: unknown): value is Plan => typeof value === "string" && Object.hasOwn(PLANS, value);
export const monthlyCredits = (plan: Plan) => PLANS[plan].checks * 20 + PLANS[plan].kits * 100;
