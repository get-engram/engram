export const partnerCode = /^[a-f0-9]{32}$/;

// Only server-stamped annual Checkout sessions qualify. The unique buyer
// constraint also covers retries, later subscriptions and competing links.
export async function recordStudentSale(db: D1Database, session: Record<string, unknown>) {
  const meta = session.metadata as Record<string, unknown> | undefined;
  const code = typeof meta?.offer === "string" && meta.offer.startsWith("student-year:")
    ? meta.offer.slice("student-year:".length) : "";
  if (!partnerCode.test(code) || typeof meta?.organization_id !== "string" ||
      session.mode !== "subscription" || session.payment_status !== "paid" ||
      session.currency !== "usd" || session.amount_subtotal !== 2700 ||
      typeof session.amount_total !== "number" || session.amount_total < 2700 ||
      typeof session.id !== "string" || typeof session.customer !== "string") return;
  await db.prepare(`INSERT INTO student_commissions(session_id,buyer_id,code,cents)
    SELECT ?,b.id,p.code,540 FROM organizations b JOIN student_partners p ON p.code=?
    JOIN organizations a ON a.id=p.owner_id
    WHERE b.id=? AND b.stripe_customer_id=? AND b.deleted_at IS NULL
    AND a.deleted_at IS NULL AND a.id<>b.id AND p.status='approved'
    ON CONFLICT DO NOTHING`).bind(session.id,code,meta.organization_id,session.customer).run();
}
