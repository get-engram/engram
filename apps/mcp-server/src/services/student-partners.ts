export const partnerCode = /^[a-f0-9]{32}$/;

// Only server-stamped Checkout sessions qualify. The unique buyer
// constraint also covers retries, later subscriptions and competing links.
export async function recordStudentSale(db: D1Database, session: Record<string, unknown>) {
  const meta = session.metadata as Record<string, unknown> | undefined;
  const match = typeof meta?.offer === "string"
    ? /^(student-year|student-month|pro-month|pro-year):([a-f0-9]{32})$/.exec(meta.offer) : null;
  if (!match) return;
  const [,plan,code] = match;
  const subtotal = plan === "pro-year" ? 9000 : plan === "student-year" ? 2700 : plan === "student-month" ? 300 : 900;
  if (!partnerCode.test(code) || typeof meta?.organization_id !== "string" ||
      session.mode !== "subscription" || session.payment_status !== "paid" ||
      session.currency !== "usd" || session.amount_subtotal !== subtotal ||
      typeof session.amount_total !== "number" || session.amount_total < subtotal ||
      typeof session.id !== "string" || typeof session.customer !== "string") return;
  await db.prepare(`INSERT INTO student_commissions(session_id,buyer_id,code,cents)
    SELECT ?,b.id,p.code,? FROM organizations b JOIN student_partners p ON p.code=?
    JOIN organizations a ON a.id=p.owner_id
    WHERE b.id=? AND b.stripe_customer_id=? AND b.deleted_at IS NULL
    AND a.deleted_at IS NULL AND a.id<>b.id AND p.status='approved'
    ON CONFLICT DO NOTHING`).bind(session.id,subtotal / 5,code,meta.organization_id,session.customer).run();
}
