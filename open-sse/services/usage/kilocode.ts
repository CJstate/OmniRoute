/**
 * usage/kilocode.ts — Kilo Code balance + Kilo Pass usage fetcher (Provider Limits).
 *
 * Upstream requests per usage fetch, all authenticated with the existing kilocode
 * OAuth access token (personal scope; no organization support):
 * - GET {KILO_API_URL|https://api.kilo.ai}/api/profile/balance → personal USD balance
 * - GET {KILO_API_URL|https://api.kilo.ai}/api/trpc/kiloPass.getState?batch=1&input={"0":null}
 *   → Kilo Pass subscription state (official tRPC endpoint, Kilo-Org/kilocode contract)
 * - When no active Kilo Pass exists, GET codingPlans.listSubscriptions and
 *   codingPlans.getUsage for BYOK Coding Plan quota windows (separate product).
 *
 * The requests fail independently: coding plan or Kilo Pass errors never hide the
 * personal balance. Only when all sources are unavailable does the dashboard fall
 * back to the existing { message } convention.
 */
import type { UsageQuota } from "./quota.ts";
import { parseResetTime } from "./quota.ts";
import { toRecord, toNumber, roundCurrency } from "./scalars.ts";

/** Upstream API base. Environment override mirrors sibling fetchers. */
const KILO_API_BASE: string = process.env.KILO_API_URL || "https://api.kilo.ai";
const BALANCE_PATH = "/api/profile/balance";
const BALANCE_URL = `${KILO_API_BASE}${BALANCE_PATH}`;
const PASS_PATH = "/api/trpc/kiloPass.getState";
const CODING_PLANS_LIST_PATH = "/api/trpc/codingPlans.listSubscriptions";
const CODING_PLANS_USAGE_PATH = "/api/trpc/codingPlans.getUsage";

const KILO_EDITOR_NAME = "OmniRoute";
const FETCH_TIMEOUT_MS = 8_000;

/** Fallback token for Kilo's anonymous freetier (registry anonymousApiKey).
 * Balance/pass endpoints require authenticated accounts, value rejected
 * before any request made. */
const KILO_ANONYMOUS_TOKEN = "anonymous";

/** Live subscription statuses that represent an active Kilo Pass, per the
 * official Kilo-Org/kilocode parseKiloPassState contract. The cloud returns
 * full records after cancellation too; only these statuses consume credits. */
const KILO_PASS_LIVE_STATUSES = new Set(["active", "past_due", "trialing"]);

/** Kilo Pass subscription state (mirrors official Kilo-Org/kilocode KiloPassState). */
export interface KiloPassState {
  currentPeriodBaseCreditsUsd: number;
  currentPeriodUsageUsd: number;
  currentPeriodBonusCreditsUsd: number;
  nextBillingAt: string | null;
}

function readAccessToken(connection: Record<string, unknown>): string | null {
  const value = connection["accessToken"];
  if (typeof value === "string" && value.trim().length > 0) return value;
  return null;
}

function isAnonymousToken(token: string): boolean {
  return token.trim() === KILO_ANONYMOUS_TOKEN;
}

function kiloHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "X-KILOCODE-EDITORNAME": KILO_EDITOR_NAME,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

/** Extract non-negative USD balance from upstream JSON body. Returns null
 * when value missing, null, negative, not numeric. */
export function parseKilocodeBalance(data: unknown): number | null {
  const obj = toRecord(data);
  if (obj.balance === undefined || obj.balance === null) return null;
  const balance = toNumber(obj.balance, Number.NaN);
  if (!Number.isFinite(balance) || balance < 0) return null;
  return roundCurrency(balance);
}

/** Coerce a USD credit amount the way the official client does: finite
 * non-negative numbers pass through, everything else becomes 0. */
function passUsd(value: unknown): number {
  const num = toNumber(value, 0);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

/**
 * Parse Kilo Pass state from the tRPC response, mirroring the official
 * Kilo-Org/kilocode parseKiloPassState semantics exactly:
 * - batched tRPC shape: [{ result: { data: { json: { subscription } } } }]
 * - unbatched result.data.json: { result: { data: { json: { subscription } } } }
 * - plain result.data (no superjson json wrapper): { result: { data: { subscription } } }
 * - plain fallback: { subscription }
 * - requires at least one period amount present (base or usage)
 * - status, when present as string, must be a live status
 * - negative/non-finite amounts clamp to 0; invalid dates become null
 *
 * Returns null when no live pass data is present (no pass, canceled, expired,
 * missing fields, malformed tRPC envelope).
 */
export function parseKiloPassState(value: unknown): KiloPassState | null {
  const item = Array.isArray(value) ? value[0] : value;
  const data = toRecord(toRecord(toRecord(item)?.result)?.data);
  // Official Kilo-Org/kilocode fallback chain: data.json envelope first,
  // then the tRPC data object itself (plain-JSON responses carry the
  // subscription there without a superjson json wrapper), then raw payload.
  const jsonValue = data?.json;
  const root =
    jsonValue !== null && typeof jsonValue === "object" && !Array.isArray(jsonValue)
      ? toRecord(jsonValue)
      : Object.keys(data).length > 0
        ? data
        : toRecord(value);
  const sub = toRecord(root?.subscription);

  if (!sub || (sub.currentPeriodBaseCreditsUsd == null && sub.currentPeriodUsageUsd == null)) {
    return null;
  }
  if (typeof sub.status === "string" && !KILO_PASS_LIVE_STATUSES.has(sub.status)) {
    return null;
  }

  const next = sub.nextBillingAt ?? sub.nextRenewalAt;

  return {
    currentPeriodBaseCreditsUsd: passUsd(sub.currentPeriodBaseCreditsUsd),
    currentPeriodUsageUsd: passUsd(sub.currentPeriodUsageUsd),
    currentPeriodBonusCreditsUsd: passUsd(sub.currentPeriodBonusCreditsUsd),
    // Normalize to the ISO format OmniRoute expects; invalid dates must not
    // break the whole fetch (parseResetTime returns null instead).
    nextBillingAt: parseResetTime(typeof next === "string" ? next : null),
  };
}

/**
 * Fetch Kilo Pass state. Returns null on any failure (HTTP error, network,
 * timeout, malformed body, no live pass) — matches the official client's
 * silent-degradation contract. Never throws, never logs tokens/bodies.
 */
export async function fetchKiloPassState(token: string): Promise<KiloPassState | null> {
  try {
    const params = new URLSearchParams({
      batch: "1",
      input: JSON.stringify({ "0": null }),
    });
    const response = await fetch(`${KILO_API_BASE}${PASS_PATH}?${params}`, {
      method: "GET",
      headers: kiloHeaders(token),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return parseKiloPassState(await response.json());
  } catch {
    return null;
  }
}

/** A BYOK Coding Plan subscription (separate product from Kilo Pass). */
export interface KiloCodingPlan {
  id: string;
  planName: string;
  providerName: string;
}

export interface KiloCodingPlanWindow {
  id: string;
  remainingPercent: number;
  resetsAt: string | null;
  label: string;
}

export interface KiloCodingPlanEntry {
  plan: KiloCodingPlan;
  windows: KiloCodingPlanWindow[];
}

function unwrapTrpcData(value: unknown): unknown {
  const item = Array.isArray(value) ? value[0] : value;
  const itemRecord = toRecord(item);
  const resultRaw = itemRecord?.result;
  if (!resultRaw || typeof resultRaw !== "object") return value;
  const result = resultRaw as Record<string, unknown>;
  const data = toRecord(result.data);
  if (data && data.json !== undefined && data.json !== null && typeof data.json === "object") {
    return data.json;
  }
  return result.data ?? value;
}

const INACTIVE_CODING_PLAN_STATUSES = new Set(["canceled", "cancelled", "expired", "inactive"]);

/** Extract the raw subscription/plan list, preserving root arrays. */
function codingPlanListFrom(value: unknown): unknown[] {
  const unwrapped = unwrapTrpcData(value);
  if (Array.isArray(unwrapped)) return unwrapped;
  const root = toRecord(unwrapped);
  if (Array.isArray(root.subscriptions)) return root.subscriptions;
  if (Array.isArray(root.plans)) return root.plans;
  return [];
}

function toCodingPlan(raw: unknown): KiloCodingPlan | null {
  const entry = toRecord(raw);
  const nested = entry.subscription;
  const sub = nested && typeof nested === "object" ? toRecord(nested) : entry;
  if (!sub) return null;
  const id = typeof sub.id === "string" ? sub.id.trim() : "";
  if (!id) return null;
  const status = typeof sub.status === "string" ? sub.status.toLowerCase() : "";
  if (INACTIVE_CODING_PLAN_STATUSES.has(status)) return null;
  return {
    id,
    planName: typeof sub.planName === "string" ? sub.planName : "",
    providerName: typeof sub.providerName === "string" ? sub.providerName : "",
  };
}

/** Parse codingPlans.listSubscriptions (batched or unbatched tRPC, or raw payload). */
export function parseCodingPlansList(value: unknown): KiloCodingPlan[] {
  const plans: KiloCodingPlan[] = [];
  for (const raw of codingPlanListFrom(value)) {
    const plan = toCodingPlan(raw);
    if (plan) plans.push(plan);
  }
  return plans;
}

const CODING_PLAN_PERIOD_SUFFIXES: Record<string, string> = {
  month: "mo",
  months: "mo",
  week: "w",
  weeks: "w",
  day: "d",
  days: "d",
  hour: "h",
  hours: "h",
  minute: "m",
  minutes: "m",
};

function codingPlanPeriodLabel(period: unknown, fallback: string): string {
  const p = toRecord(period);
  const value = toNumber(p?.value, Number.NaN);
  const unit = typeof p?.unit === "string" ? p.unit.toLowerCase() : "";
  if (!Number.isFinite(value) || !unit) return fallback;
  return `${value}${CODING_PLAN_PERIOD_SUFFIXES[unit] ?? unit}`;
}

/** Parse codingPlans.getUsage windows (batched or unbatched tRPC, or raw payload). */
export function parseCodingPlanUsage(value: unknown): KiloCodingPlanWindow[] {
  const root = toRecord(unwrapTrpcData(value));
  const sub =
    root && root.subscription && typeof root.subscription === "object"
      ? toRecord(root.subscription)
      : root;
  const rawWindows = Array.isArray(sub?.windows) ? sub.windows : [];
  const windows: KiloCodingPlanWindow[] = [];
  for (const raw of rawWindows) {
    const w = toRecord(raw);
    if (!w) continue;
    const id = typeof w.id === "string" && w.id.trim() ? w.id.trim() : "";
    if (!id) continue;
    const remaining = toNumber(w.remainingPercent, Number.NaN);
    if (!Number.isFinite(remaining)) continue;
    const resetsAt = parseResetTime(typeof w.resetsAt === "string" ? w.resetsAt : null);
    windows.push({
      id,
      remainingPercent: Math.max(0, Math.min(100, remaining)),
      resetsAt,
      label: codingPlanPeriodLabel(w.period, id),
    });
  }
  return windows;
}

/**
 * Fetch BYOK Coding Plan subscriptions and their quota windows. Returns []
 * on any failure; callers keep balance and Kilo Pass results independent.
 */
export async function fetchKiloCodingPlans(token: string): Promise<KiloCodingPlanEntry[]> {
  try {
    const listParams = new URLSearchParams({
      batch: "1",
      input: JSON.stringify({ "0": null }),
    });
    const listRes = await fetch(`${KILO_API_BASE}${CODING_PLANS_LIST_PATH}?${listParams}`, {
      method: "GET",
      headers: kiloHeaders(token),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!listRes.ok) return [];
    const plans = parseCodingPlansList(await listRes.json());
    if (plans.length === 0) return [];
    const settled = await Promise.allSettled(
      plans.map(async (plan) => {
        const usageParams = new URLSearchParams({
          batch: "1",
          input: JSON.stringify({ "0": { subscriptionId: plan.id } }),
        });
        const usageRes = await fetch(`${KILO_API_BASE}${CODING_PLANS_USAGE_PATH}?${usageParams}`, {
          method: "GET",
          headers: kiloHeaders(token),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!usageRes.ok) return { plan, windows: [] as KiloCodingPlanWindow[] };
        return { plan, windows: parseCodingPlanUsage(await usageRes.json()) };
      })
    );
    return settled.flatMap((entry) =>
      entry.status === "fulfilled" && entry.value.windows.length > 0 ? [entry.value] : []
    );
  } catch {
    return [];
  }
}

/** Build normalized quota entries for Coding Plan usage windows. */
export function buildCodingPlanUsageResult(entries: KiloCodingPlanEntry[]): {
  plan: string;
  quotas: Record<string, UsageQuota>;
} {
  const quotas: Record<string, UsageQuota> = {};
  for (const { plan, windows } of entries) {
    const planLabel = [plan.providerName, plan.planName].filter(Boolean).join(" ") || "Coding Plan";
    for (const window of windows) {
      const remaining = window.remainingPercent;
      // `|` is percent-encoded by encodeURIComponent, so encoded ids cannot collide at the boundary.
      const key = `codingPlan|${encodeURIComponent(plan.id)}|${encodeURIComponent(window.id)}`;
      quotas[key] = {
        used: Math.max(0, Math.round((100 - remaining) * 100) / 100),
        total: 100,
        remaining,
        remainingPercentage: remaining,
        resetAt: window.resetsAt,
        unlimited: false,
        displayName: `${planLabel} · ${window.label}`,
        isPercentageOnly: true,
      };
    }
  }
  return { plan: "Kilo Code", quotas };
}

/** Build normalized usage response from successful balance fetch. */
export function buildKilocodeUsageResult(balance: number): {
  plan: string;
  quotas: Record<string, UsageQuota>;
} {
  const balanceQuota: UsageQuota = {
    used: 0,
    total: 0,
    remaining: balance,
    remainingPercentage: balance > 0 ? 100 : 0,
    resetAt: null,
    unlimited: true,
    currency: "USD",
    displayName: "Balance (USD)",
  };

  return {
    plan: "Kilo Code",
    quotas: { balance: balanceQuota },
  };
}

/**
 * Build Kilo Pass quota entries. Remaining pass credits follow the official
 * Kilo Pass meter semantics (total pool = base + bonus, used consumed from it):
 * remaining = max(0, base + bonus - usage). resetAt carries nextBillingAt on
 * the period-defining Base Credits row.
 */
export function buildKiloPassUsageResult(pass: KiloPassState): {
  plan: string;
  quotas: Record<string, UsageQuota>;
} {
  const base = pass.currentPeriodBaseCreditsUsd;
  const bonus = pass.currentPeriodBonusCreditsUsd;
  const usage = pass.currentPeriodUsageUsd;
  const remaining = Math.max(0, roundCurrency(base + bonus - usage));

  const quotas: Record<string, UsageQuota> = {
    kiloPassBase: {
      used: 0,
      total: base,
      remaining: base,
      remainingPercentage: base > 0 ? 100 : 0,
      resetAt: pass.nextBillingAt,
      unlimited: false,
      currency: "USD",
      displayName: "Base Credits",
    },
    kiloPassBonus: {
      used: 0,
      total: bonus,
      remaining: bonus,
      remainingPercentage: bonus > 0 ? 100 : 0,
      resetAt: null,
      unlimited: false,
      currency: "USD",
      displayName: "Bonus Credits",
    },
    kiloPassUsage: {
      used: usage,
      total: base + bonus,
      remaining,
      remainingPercentage: base + bonus > 0 ? Math.max(0, (remaining / (base + bonus)) * 100) : 0,
      resetAt: pass.nextBillingAt,
      unlimited: false,
      currency: "USD",
      displayName: "Kilo Pass Usage",
    },
    kiloPassRemaining: {
      used: 0,
      total: 0,
      remaining,
      remainingPercentage: remaining > 0 ? 100 : 0,
      resetAt: pass.nextBillingAt,
      unlimited: false,
      currency: "USD",
      displayName: "Pass Remaining",
    },
  };

  return {
    plan: "Kilo Code",
    quotas,
  };
}

/**
 * Fetch balance from upstream API. Throws with the historical per-status
 * messages so getKilocodeUsage can surface the same diagnostics as before
 * when the pass request fails alongside it.
 */
async function fetchBalance(token: string): Promise<number> {
  let response: Response;
  try {
    response = await fetch(BALANCE_URL, {
      method: "GET",
      headers: kiloHeaders(token),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Kilo Code balance error: ${(error as Error).message}`);
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error("Kilo Code token expired access denied. Please re-authenticate connection.");
  }
  if (response.status === 429) {
    throw new Error("Kilo Code balance request rate limited. Try again later.");
  }
  if (!response.ok) {
    throw new Error(`Kilo Code balance request failed with HTTP ${response.status}.`);
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch (error) {
    throw new Error(`Kilo Code balance error: ${(error as Error).message}`);
  }

  const balance = parseKilocodeBalance(data);
  if (balance === null) {
    throw new Error("Kilo Code balance response invalid missing balance value.");
  }
  return balance;
}

/** Coding Plans are a separate product from Kilo Pass. Query them only when no
 * active Kilo Pass is present so BYOK subscribers still get quota windows. */
async function collectCodingPlanQuotas(
  token: string,
  pass: KiloPassState | null
): Promise<{ plans: KiloCodingPlanEntry[]; quotas: Record<string, UsageQuota> }> {
  if (pass !== null) return { plans: [], quotas: {} };
  const plans = await fetchKiloCodingPlans(token);
  return { plans, quotas: buildCodingPlanUsageResult(plans).quotas };
}

function buildUsageResponse(
  balance: number | null,
  pass: KiloPassState | null,
  codingPlans: KiloCodingPlanEntry[],
  codingQuotas: Record<string, UsageQuota>,
  balanceError: string | null
): { plan: string; quotas: Record<string, UsageQuota> } | { plan: string; message: string } {
  if (balance !== null && pass !== null) {
    return {
      plan: "Kilo Code",
      quotas: {
        ...buildKilocodeUsageResult(balance).quotas,
        ...buildKiloPassUsageResult(pass).quotas,
      },
    };
  }
  if (balance !== null) {
    return {
      plan: "Kilo Code",
      quotas: {
        ...buildKilocodeUsageResult(balance).quotas,
        ...codingQuotas,
      },
    };
  }
  if (pass !== null) return buildKiloPassUsageResult(pass);
  if (codingPlans.length > 0) return buildCodingPlanUsageResult(codingPlans);

  return {
    plan: "Kilo Code",
    message: balanceError ?? "Kilo Code usage unavailable. Try again later.",
  };
}

/** Fetch and normalize Kilo Code balance + Kilo Pass usage for connection. */
export async function getKilocodeUsage(
  _connectionId: string | undefined,
  connection?: Record<string, unknown>
): Promise<
  { plan: string; quotas: Record<string, UsageQuota> } | { plan: string; message: string }
> {
  const token = connection ? readAccessToken(connection) : null;
  if (connection?.["apiKey"] !== undefined && !token) {
    return {
      plan: "Kilo Code",
      message: "Kilo Code balance uses Kilo Code OAuth account; separate API key not supported.",
    };
  }
  if (!token) {
    return {
      plan: "Kilo Code",
      message: "Kilo Code balance not available. Add Kilo Code account view usage.",
    };
  }
  if (isAnonymousToken(token)) {
    return {
      plan: "Kilo Code",
      message:
        "Kilo Code balance only available authenticated accounts. Free anonymous usage balance.",
    };
  }

  // Both requests share one usage fetch but fail independently.
  const [balanceSettled, passSettled] = await Promise.allSettled([
    fetchBalance(token),
    fetchKiloPassState(token),
  ]);

  const balance = balanceSettled.status === "fulfilled" ? balanceSettled.value : null;
  const pass = passSettled.status === "fulfilled" ? passSettled.value : null;
  const { plans: codingPlans, quotas: codingQuotas } = await collectCodingPlanQuotas(token, pass);
  const balanceError =
    balanceSettled.status === "rejected" ? (balanceSettled.reason as Error).message : null;
  return buildUsageResponse(balance, pass, codingPlans, codingQuotas, balanceError);
}
