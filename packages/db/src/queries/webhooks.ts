export function insertWebhookEndpoint(
  db: D1Database,
  id: string,
  organizationId: string,
  url: string,
  events: string[],
  secret: string
) {
  return db
    .prepare(
      "INSERT INTO webhook_endpoints (id, organization_id, url, events, secret) VALUES (?, ?, ?, ?, ?)"
    )
    .bind(id, organizationId, url, JSON.stringify(events), secret)
    .run();
}

export function getWebhookEndpointsByOrg(db: D1Database, organizationId: string) {
  return db
    .prepare("SELECT * FROM webhook_endpoints WHERE organization_id = ? AND active = 1")
    .bind(organizationId)
    .all();
}

export function getWebhookEndpointById(db: D1Database, id: string, organizationId: string) {
  return db
    .prepare("SELECT * FROM webhook_endpoints WHERE id = ? AND organization_id = ?")
    .bind(id, organizationId)
    .first();
}

export function getWebhookEndpointCount(db: D1Database, organizationId: string) {
  return db
    .prepare("SELECT COUNT(*) as count FROM webhook_endpoints WHERE organization_id = ? AND active = 1")
    .bind(organizationId)
    .first<{ count: number }>();
}

export function deleteWebhookEndpoint(db: D1Database, id: string, organizationId: string) {
  return db
    .prepare("UPDATE webhook_endpoints SET active = 0 WHERE id = ? AND organization_id = ?")
    .bind(id, organizationId)
    .run();
}

// Deliveries are written and read by apps/mcp-server/src/services/webhooks.ts,
// next to the retry logic that owns their columns (engram#895).
