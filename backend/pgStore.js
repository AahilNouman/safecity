// backend/pgStore.js
// Clean, Dedicated Supabase PostgreSQL + PostGIS Storage for SafeCity Incident Reports
// Shared across Vercel serverless instances and local server runs (table: public.safecity_reports).

const { Pool } = require('pg');

const IS_TEST_ENV = process.env.NODE_ENV === 'test';
const REPORTS_TABLE = 'public.safecity_reports';

function normalizeSeverityDisplay(sev) {
  const s = String(sev || 'Medium').trim().toLowerCase();
  if (s === 'high' || s === 'critical') return 'High';
  if (s === 'low') return 'Low';
  return 'Medium';
}

let pgPool = null;
if (!IS_TEST_ENV) {
  try {
    const connStr = process.env.POSTGRES_URL || process.env.SUPABASE_DB_URL;
    if (connStr) {
      pgPool = new Pool({
        connectionString: connStr,
        ssl: { rejectUnauthorized: false },
        max: 5,
        idleTimeoutMillis: 20000,
        connectionTimeoutMillis: 15000
      });
    } else {
      pgPool = new Pool({
        host: process.env.PG_POOLER_HOST || 'aws-0-ap-south-1.pooler.supabase.com',
        port: parseInt(process.env.PG_POOLER_PORT || '6543', 10),
        database: process.env.PG_POOLER_DATABASE || 'postgres',
        user: process.env.PG_POOLER_USER || 'postgres.zdnrrzgwstnpbadgpbtq',
        password: process.env.PG_POOLER_PASSWORD || '%7jS4JHq-u.!z?W',
        ssl: { rejectUnauthorized: false },
        max: 5,
        idleTimeoutMillis: 20000,
        connectionTimeoutMillis: 15000
      });
    }
    pgPool.on('error', (err) => {
      console.warn('[SafeCity PG Pool] Idle client warning:', err.message);
    });
  } catch (err) {
    console.warn('[SafeCity PG] Pool init warning:', err.message);
    pgPool = null;
  }
}

function isEnabled() {
  return Boolean(pgPool && !IS_TEST_ENV);
}

function mapPgRowToIncident(row) {
  if (!row) return null;

  let imagePaths = [];
  if (Array.isArray(row.image_paths)) {
    imagePaths = row.image_paths;
  } else if (typeof row.image_paths === 'string') {
    try { imagePaths = JSON.parse(row.image_paths); } catch (e) {}
  }

  let imageUrls = [];
  if (Array.isArray(row.image_urls)) {
    imageUrls = row.image_urls;
  } else if (typeof row.image_urls === 'string') {
    try { imageUrls = JSON.parse(row.image_urls); } catch (e) {}
  }

  return {
    id: row.id,
    report_id: row.report_id,
    category: row.category || 'Harassment',
    severity: normalizeSeverityDisplay(row.severity),
    latitude: parseFloat(row.latitude),
    longitude: parseFloat(row.longitude),
    location_name: row.location_name || 'Bengaluru Street Pin',
    description: row.description,
    incident_time: row.incident_time ? new Date(row.incident_time).toISOString() : new Date(row.created_at).toISOString(),
    status: String(row.status || 'PENDING').toUpperCase(),
    rejection_reason: row.rejection_reason || null,
    reviewed_by: row.reviewed_by || null,
    moderator_notes: row.moderator_notes || null,
    is_anonymous: row.is_anonymous === false ? 0 : 1,
    image_paths: imagePaths,
    image_urls: imageUrls,
    created_at: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
    verified_at: row.verified_at ? new Date(row.verified_at).toISOString() : null
  };
}

async function fetchIncidents({ status, category, severity, limit = 200 } = {}) {
  if (!isEnabled()) return null;
  try {
    const conditions = [];
    const params = [];

    if (status && status.toUpperCase() === 'ALL') {
      // Return all statuses
    } else if (status) {
      params.push(status.toUpperCase());
      conditions.push(`status = $${params.length}::varchar`);
    } else {
      conditions.push(`status IN ('VERIFIED', 'PENDING')`);
    }

    if (category && category !== 'ALL') {
      params.push(category);
      conditions.push(`category = $${params.length}::varchar`);
    }

    if (severity && severity !== 'ALL') {
      params.push(normalizeSeverityDisplay(severity));
      conditions.push(`severity = $${params.length}::varchar`);
    }

    params.push(limit);
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `
      SELECT *
      FROM ${REPORTS_TABLE}
      ${whereClause}
      ORDER BY created_at DESC, id DESC
      LIMIT $${params.length}::integer
    `;
    const res = await pgPool.query(sql, params);
    return res.rows.map(mapPgRowToIncident);
  } catch (err) {
    console.warn('[SafeCity PG] fetchIncidents error:', err.message);
    return null;
  }
}

async function insertIncident(record) {
  if (!isEnabled()) return null;
  try {
    const safeSev = normalizeSeverityDisplay(record.severity);
    const incTime = record.incident_time ? new Date(record.incident_time).toISOString() : new Date().toISOString();
    const imgPathsJson = JSON.stringify(Array.isArray(record.image_paths) ? record.image_paths : []);
    const imgUrlsJson = JSON.stringify(Array.isArray(record.image_urls) ? record.image_urls : []);

    const sql = `
      INSERT INTO ${REPORTS_TABLE} (
        report_id,
        category,
        severity,
        description,
        latitude,
        longitude,
        location,
        location_name,
        incident_time,
        status,
        is_anonymous,
        image_paths,
        image_urls
      ) VALUES (
        $1::varchar,
        $2::varchar,
        $3::varchar,
        $4::text,
        $5::numeric,
        $6::numeric,
        ST_SetSRID(ST_MakePoint(($6::numeric)::double precision, ($5::numeric)::double precision), 4326)::geography,
        $7::text,
        $8::timestamptz,
        'PENDING',
        $9::boolean,
        $10::jsonb,
        $11::jsonb
      )
      ON CONFLICT (report_id) DO UPDATE SET
        updated_at = NOW()
      RETURNING *
    `;

    const params = [
      record.report_id,
      record.category,
      safeSev,
      record.description,
      record.latitude,
      record.longitude,
      record.location_name || 'Bengaluru Street Pin',
      incTime,
      record.is_anonymous !== 0 && record.is_anonymous !== false,
      imgPathsJson,
      imgUrlsJson
    ];

    const res = await pgPool.query(sql, params);
    if (res.rows && res.rows[0]) {
      return mapPgRowToIncident(res.rows[0]);
    }
    return null;
  } catch (err) {
    console.warn('[SafeCity PG] insertIncident error:', err.message);
    return null;
  }
}

async function findByReportId(reportId) {
  if (!isEnabled()) return null;
  try {
    const res = await pgPool.query(
      `SELECT * FROM ${REPORTS_TABLE} WHERE report_id = $1::varchar LIMIT 1`,
      [reportId]
    );
    if (res.rows && res.rows[0]) {
      return mapPgRowToIncident(res.rows[0]);
    }
    return null;
  } catch (err) {
    console.warn('[SafeCity PG] findByReportId error:', err.message);
    return null;
  }
}

async function updateIncident(reportId, { status, category, severity, rejection_reason, reviewed_by, moderator_notes } = {}) {
  if (!isEnabled()) return null;
  try {
    const cleanStatus = status ? status.toUpperCase() : null;
    const cleanSev = severity ? normalizeSeverityDisplay(severity) : null;

    const sql = `
      UPDATE ${REPORTS_TABLE}
      SET
        status = COALESCE($2::varchar, status),
        category = COALESCE($3::varchar, category),
        severity = COALESCE($4::varchar, severity),
        rejection_reason = CASE WHEN $5::text IS NOT NULL THEN $5::text ELSE rejection_reason END,
        reviewed_by = COALESCE($6::text, reviewed_by),
        moderator_notes = COALESCE($7::text, moderator_notes),
        verified_at = CASE WHEN $2::varchar = 'VERIFIED' THEN COALESCE(verified_at, NOW()) ELSE verified_at END,
        updated_at = NOW()
      WHERE report_id = $1::varchar
      RETURNING *
    `;

    const res = await pgPool.query(sql, [
      reportId,
      cleanStatus,
      category || null,
      cleanSev,
      rejection_reason !== undefined ? rejection_reason : null,
      reviewed_by || null,
      moderator_notes !== undefined ? moderator_notes : null
    ]);

    if (res.rows && res.rows[0]) {
      return mapPgRowToIncident(res.rows[0]);
    }
    return null;
  } catch (err) {
    console.warn('[SafeCity PG] updateIncident error:', err.message);
    return null;
  }
}

async function getStats() {
  if (!isEnabled()) return null;
  try {
    const res = await pgPool.query(
      `SELECT status, COUNT(*) AS count FROM ${REPORTS_TABLE} GROUP BY status`
    );
    let total = 0, pending = 0, verified = 0, rejected = 0;
    for (const row of res.rows) {
      const c = Number(row.count);
      total += c;
      if (row.status === 'PENDING') pending += c;
      else if (row.status === 'VERIFIED') verified += c;
      else if (row.status === 'REJECTED') rejected += c;
    }
    return { total, pending, verified, rejected };
  } catch (err) {
    console.warn('[SafeCity PG] getStats error:', err.message);
    return null;
  }
}

async function healthCheck() {
  if (!isEnabled()) return false;
  try {
    await pgPool.query(`SELECT 1 FROM ${REPORTS_TABLE} LIMIT 1`);
    return true;
  } catch (err) {
    return false;
  }
}

module.exports = {
  REPORTS_TABLE,
  isEnabled,
  fetchIncidents,
  insertIncident,
  findByReportId,
  updateIncident,
  getStats,
  healthCheck
};
