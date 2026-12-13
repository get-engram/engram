// Delivery to engram-web's /api/reports/daily, which owns SMTP and emails
// what it is sent: the daily report and its failure notice
// (daily-report.ts), and the alert that a database is nearly full
// (storage-watch.ts).
import type { Env } from "../types.js";
import { websiteBearer } from "./secrets.js";

/** Bounds a hung delivery. engram-web reads the inbox (15 s cap), then sends. */
const DELIVERY_TIMEOUT_MS = 30_000;

export function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class DeliveryError extends Error {
  /** False for a refusal (401, 400): it is the same answer every time. */
  readonly retryable: boolean;
  /** True when no answer came in time: the email may have gone out all the same. */
  readonly timedOut: boolean;
  constructor(message: string, retryable: boolean, timedOut = false) {
    super(message);
    this.retryable = retryable;
    this.timedOut = timedOut;
  }
}

/** POST to engram-web, which owns SMTP. Throws a DeliveryError. */
export async function deliver(env: Env, body: unknown): Promise<void> {
  const bearer = websiteBearer(env);
  // Not retried: it is the same answer every time.
  if (!bearer) {
    throw new DeliveryError(
      "delivery failed: neither INTERNAL_CRON_SECRET nor ADMIN_SECRET is set",
      false,
    );
  }
  let res: Response;
  try {
    res = await fetch(`${env.APP_URL}/api/reports/daily`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    throw new DeliveryError(`delivery failed: ${describe(err)}`, true, timedOut);
  }
  if (res.ok) return;
  const text = (await res.text().catch(() => "")).slice(0, 200);
  throw new DeliveryError(
    `delivery failed: ${res.status} ${text}`,
    res.status === 429 || res.status >= 500,
  );
}
