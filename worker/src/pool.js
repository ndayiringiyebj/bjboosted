export const MONTHLY_CUTOFF_BYTES = 4_500_000_000;

export function serviceCutoffBytes(service, fallback = MONTHLY_CUTOFF_BYTES) {
  return service?.cutoff_bytes == null ? fallback : Number(service.cutoff_bytes);
}

export function currentMonthKey(now = new Date()) {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

export async function listServices(db, monthKey = currentMonthKey()) {
  const result = await db.prepare(`
    SELECT s.id, s.name, s.base_url, s.enabled, s.cutoff_bytes, s.failover_priority,
      COALESCE(u.bytes, 0) AS used_bytes
    FROM routing_services s
    LEFT JOIN routing_usage u
      ON u.service_id = s.id AND u.month_key = ?1
    ORDER BY s.id
  `).bind(monthKey).all();
  return result.results || [];
}

export function chooseService(services, cutoffBytes = MONTHLY_CUTOFF_BYTES, excluded = new Set()) {
  return services
    .filter(service =>
      Number(service.enabled) === 1
      && !excluded.has(service.id)
      && Number(service.used_bytes || 0) < serviceCutoffBytes(service, cutoffBytes))
    .sort((left, right) =>
      Number(left.used_bytes || 0) - Number(right.used_bytes || 0)
      || left.id.localeCompare(right.id))[0] || null;
}

export function orderFailoverServices(services, excluded = new Set()) {
  return services
    .filter(service =>
      Number(service.enabled) === 1
      && !excluded.has(service.id)
      && Number(service.used_bytes || 0) < serviceCutoffBytes(service))
    .sort((left, right) =>
      Number(right.failover_priority || 0) - Number(left.failover_priority || 0)
      || Number(left.used_bytes || 0) - Number(right.used_bytes || 0)
      || left.id.localeCompare(right.id));
}

export async function saveService(db, service) {
  await db.prepare(`
    INSERT INTO routing_services (id, name, base_url, enabled, cutoff_bytes, failover_priority)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      base_url = excluded.base_url,
      enabled = excluded.enabled,
      cutoff_bytes = excluded.cutoff_bytes,
      failover_priority = excluded.failover_priority,
      updated_at = CURRENT_TIMESTAMP
  `).bind(
    service.id,
    service.name,
    service.baseUrl,
    service.enabled ? 1 : 0,
    service.cutoffBytes ?? MONTHLY_CUTOFF_BYTES,
    service.failoverPriority ? 1 : 0,
  ).run();
}

export async function deleteService(db, id) {
  await db.batch([
    db.prepare('DELETE FROM routing_usage WHERE service_id = ?1').bind(id),
    db.prepare('DELETE FROM routing_services WHERE id = ?1').bind(id),
  ]);
}

export async function recordUsage(db, serviceId, bytes, monthKey = currentMonthKey()) {
  await db.prepare(`
    INSERT INTO routing_usage (service_id, month_key, bytes)
    SELECT ?1, ?2, ?3
    WHERE EXISTS (SELECT 1 FROM routing_services WHERE id = ?1)
    ON CONFLICT(service_id, month_key) DO UPDATE SET bytes = bytes + excluded.bytes
  `).bind(serviceId, monthKey, bytes).run();
}

export async function setUsage(db, serviceId, bytes, monthKey = currentMonthKey()) {
  await db.prepare(`
    INSERT INTO routing_usage (service_id, month_key, bytes)
    SELECT ?1, ?2, ?3
    WHERE EXISTS (SELECT 1 FROM routing_services WHERE id = ?1)
    ON CONFLICT(service_id, month_key) DO UPDATE SET bytes = excluded.bytes
  `).bind(serviceId, monthKey, bytes).run();
}
