import { it, expect } from "vitest";
import { Miniflare } from "miniflare";
import { applyAllMigrations } from "./miniflare.js";
import { recordStudentSale } from "../services/student-partners.js";

it("credits one paid annual checkout per buyer, excluding self and unapproved referrals", async () => {
  const mf = new Miniflare({modules:true,script:"export default {}",d1Databases:["DB"]});
  try {
    const db = await mf.getD1Database("DB") as D1Database;
    await applyAllMigrations(db);
    const code = "a".repeat(32);
    await db.prepare("INSERT INTO organizations(id,name,stripe_customer_id) VALUES ('a','A','ca'),('b','B','cb')").run();
    await db.prepare("INSERT INTO student_partners(code,owner_id,name,channel) VALUES (?,'a','Club','Campus')").bind(code).run();
    const metadata = {organization_id:"b",offer:"student-year:"+code};
    const sale = {id:"cs_1",metadata,mode:"subscription",payment_status:"paid",customer:"cb",amount_total:2700,amount_subtotal:2700,currency:"usd"};
    await recordStudentSale(db,sale);
    await db.prepare("UPDATE student_partners SET status='approved'").run();
    await recordStudentSale(db,{...sale,customer:"ca",metadata:{...metadata,organization_id:"a"}});
    await recordStudentSale(db,{...sale,payment_status:"unpaid"});
    await recordStudentSale(db,{...sale,customer:"other"});
    await recordStudentSale(db,{...sale,amount_subtotal:300});
    const rows = () => db.prepare("SELECT session_id,cents,status FROM student_commissions").all();
    expect((await rows()).results).toEqual([]);
    await recordStudentSale(db,sale);
    await recordStudentSale(db,sale);
    await recordStudentSale(db,{...sale,id:"cs_2"});
    expect((await rows()).results).toEqual([{session_id:"cs_1",cents:540,status:"pending"}]);
    for (const [plan,amount] of [["pro-month",900],["student-month",300]] as const) {
      await db.prepare("INSERT INTO organizations(id,name,stripe_customer_id) VALUES (?,?,?)").bind(plan,plan,plan).run();
      await recordStudentSale(db,{...sale,id:plan,customer:plan,amount_total:amount,amount_subtotal:amount,
        metadata:{offer:plan+":"+code,organization_id:plan}});
      expect((await rows()).results).toContainEqual({session_id:plan,cents:amount/5,status:"pending"});
    }
  } finally { await mf.dispose(); }
},60000);

import { Hono } from "hono";
import { vi } from "vitest";
import { billing } from "../routes/billing.js";
import { admin } from "../routes/admin.js";
import * as stripe from "../services/stripe.js";
import * as checkout from "../services/checkout.js";
import type { AuthContext, Env } from "../types.js";

it("reviews an application and gates annual checkout on verification and the Stripe price", async () => {
  const mf = new Miniflare({modules:true,script:"export default {}",d1Databases:["DB"]});
  try {
    const db = await mf.getD1Database("DB") as D1Database;
    await applyAllMigrations(db);
    await db.prepare("INSERT INTO organizations(id,name) VALUES ('a','A'),('b','B')").run();
    const env = {DB:db,APP_URL:"https://example.com",STRIPE_PRICE_ID_STUDENT_YEAR:"annual",STRIPE_PRICE_ID_PRO:"regular",STRIPE_PRICE_ID_STUDENT:"student"} as Env;
    let organizationId = "a";
    const app = new Hono<{Bindings:Env;Variables:{auth:AuthContext}}>();
    app.use("*",async (c,next)=>{
      c.set("auth",{organizationId,apiKeyId:"key",tier:"free",scopes:["read","write"]});
      await next();
    });
    app.route("/billing",billing);
    app.route("/admin",admin);
    const send = (path:string,data:object,method="POST") => app.request(path,{
      method,headers:{"Content-Type":"application/json"},body:JSON.stringify(data)
    },env);
    const path = "/billing/student-partner";
    expect((await send(path,{name:"Club",channel:"campus"})).status).toBe(200);
    const summary = async () => (await app.request(path,{},env)).json();
    expect(await summary()).toMatchObject({partner:{code:null,status:"pending"}});
    const code = await db.prepare("SELECT code FROM student_partners").first<string>("code");
    expect((await send("/admin/student-partners/"+code,{status:"approved"},"PATCH")).status).toBe(200);
    expect(await summary()).toMatchObject({partner:{code,status:"approved"}});
    organizationId = "b";
    expect(await summary()).toEqual({partner:null});
    const buy = () => send("/billing/checkout",{plan:"student",student_annual:true,partner:code});
    expect((await buy()).status).toBe(403);
    await db.prepare("UPDATE organizations SET student_verified_at=datetime('now'), student_expires_at=datetime('now','+1 year') WHERE id='b'").run();
    const price = {id:"annual",currency:"usd",active:true,unit_amount:2700,product:"student",livemode:false,lookup_key:null,recurring:{interval:"year",interval_count:1}};
    const get = vi.spyOn(stripe,"getPrice").mockResolvedValue({...price,unit_amount:300});
    const start = vi.spyOn(checkout,"checkoutForOrg").mockResolvedValue({kind:"session",url:"https://example.com",sessionId:"s"});
    expect((await buy()).status).toBe(503);
    expect(start).not.toHaveBeenCalled();
    get.mockResolvedValue(price);
    expect((await buy()).status).toBe(200);
    expect(start.mock.calls[0][2]).toMatchObject({priceId:"annual",offer:"student-year:"+code,allowPromotionCodes:false});
    await db.prepare("UPDATE organizations SET student_verified_at=NULL WHERE id='b'").run();
    const monthly = (plan:string) => send("/billing/checkout",{plan,partner:code});
    expect((await monthly("student")).status).toBe(403);
    get.mockResolvedValue({...price,id:"regular",unit_amount:900,recurring:{interval:"month",interval_count:1}});
    expect((await monthly("pro")).status).toBe(200);
    expect(start.mock.calls[1][2]).toMatchObject({priceId:"regular",offer:"pro-month:"+code,allowPromotionCodes:false});
  } finally { vi.restoreAllMocks(); await mf.dispose(); }
},60000);
