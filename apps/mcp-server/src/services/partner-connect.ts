import type { Env } from "../types.js";
import { stripeFetch } from "./stripe.js";

type Account = { id:string; payouts_enabled:boolean; capabilities?:{transfers?:string} };

export async function payoutStatus(env:Env, id:string) {
  const account = await stripeFetch<Account>(env.STRIPE_SECRET_KEY, "/accounts/"+encodeURIComponent(id));
  return account.id === id && account.payouts_enabled && account.capabilities?.transfers === "active"
    ? "ready" : "incomplete";
}

// Never accept a connected account ID or a callback URL from the browser.
export async function onboarding(env:Env, owner:string) {
  if (env.PARTNER_CONNECT_ENABLED !== "true") return null;
  const lookup = () => env.DB.prepare(`SELECT code,connect_account FROM student_partners
    WHERE owner_id=? AND status='approved'`).bind(owner).first<{code:string;connect_account:string|null}>();
  let partner = await lookup();
  if (!partner) return null;
  if (!partner.connect_account) {
    const account = await stripeFetch<Account>(env.STRIPE_SECRET_KEY,"/accounts",{
      type:"express", "capabilities[transfers][requested]":"true",
      "metadata[partner_code]":partner.code,
    },"partner-connect-"+partner.code);
    if (!/^acct_[a-zA-Z0-9]+$/.test(account.id)) throw new Error("Invalid connected account");
    await env.DB.prepare(`UPDATE student_partners SET connect_account=?
      WHERE code=? AND owner_id=? AND status='approved' AND connect_account IS NULL`)
      .bind(account.id,partner.code,owner).run();
    partner = await lookup();
  }
  if (!partner?.connect_account) return null;
  const back = new URL("/dashboard/partners",env.APP_URL).href;
  const link = await stripeFetch<{url:string}>(env.STRIPE_SECRET_KEY,"/account_links",{
    account:partner.connect_account,type:"account_onboarding",return_url:back,refresh_url:back+"?expired=1",
  });
  if (new URL(link.url).origin !== "https://connect.stripe.com") throw new Error("Invalid onboarding URL");
  return link.url;
}
