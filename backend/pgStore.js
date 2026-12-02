// backend/pgStore.js
// Centralized Supabase PostgreSQL + PostGIS Persistent Data Layer for SafeCity
// Ensures Vercel serverless instances and local Express servers share one authoritative database.

const { Pool } = require('pg');

const IS_TEST_ENV = process.env.NODE_ENV === 'test';

const CATEGORY_TO_ID = {
  'Harassment': 1,
  'Stalking': 2,
  'Threat': 3,
  'Unsafe Area': 4,
  'Poor Lighting': 5,
  'Suspicious Activity': 6,
  'Other': 7
};

const ID_TO_CATEGORY = {
  1: 'Harassment',
  2: 'Stalking',
  3: 'Threat',
  4: 'Unsafe Area',
  5: 'Poor Lighting',
  6: 'Suspicious Activity',
  7: 'Other'
};

function normalizeSeverityDb(sev) {
  const s = String(sev || 'MEDIUM').trim().toUpperCase();
  if (s === 'HIGH' || s === 'CRITICAL') return 'HIGH';
  if (s === 'LOW') return 'LOW';
  return 'MEDIUM';
}

function normalizeSeverityDisplay(sev) {
  const s = String(sev || 'MEDIUM').trim().toUpperCase();
  if (s === 'HIGH') return 'High';
  if (s === 'LOW') return 'Low';
  return 'Medium';
}

function severityToScore(sev) {
  const s = normalizeSeverityDb(sev);
  if (s === 'HIGH') return 0.85;
  if (s === 'LOW') return 0.35;
  return 0.60;
}

function resolveCategoryId(cat) {
  if (!cat) return 7;
  if (CATEGORY_TO_ID[cat]) return CATEGORY_TO_ID[cat];
  const lower = String(cat).toLowerCase();
  for (const [k, v] of Object.entries(CATEGORY_TO_ID)) {
    if (k.toLowerCase() === lower) return v;
  }
  return 7;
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
  const cat =
    row.final_category ||
    row.category_name ||
    ID_TO_CATEGORY[row.category_id] ||
    row.ai_category ||
    'Harassment';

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
    report_id: row.public_report_id,
    category: cat,
    severity: normalizeSeverityDisplay(row.severity_level),
    latitude: parseFloat(row.latitude),
    longitude: parseFloat(row.longitude),
    location_name: row.location_name || 'Bengaluru Street Pin',
    description: row.description,
    incident_time: row.incident_time ? new Date(row.incident_time).toISOString() : new Date(row.created_at).toISOString(),
    status: String(row.verification_status || 'PENDING').toUpperCase(),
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
      // No status filter
    } else if (status) {
      params.push(status.toUpperCase());
      conditions.push(`i.verification_status = $${params.length}`);
    } else {
      conditions.push(`i.verification_status IN ('VERIFIED', 'PENDING')`);
    }

    if (category && category !== 'ALL') {
      params.push(category);
      conditions.push(`COALESCE(i.final_category, c.name, i.ai_category) = $${params.length}`);
    }

    if (severity && severity !== 'ALL') {
      params.push(normalizeSeverityDb(severity));
      conditions.push(`i.severity_level = $${params.length}`);
    }

    params.push(limit);
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `
      SELECT i.*, c.name AS category_name
      FROM public.incidents i
      LEFT JOIN public.incident_categories c ON i.category_id = c.id
      ${whereClause}
      ORDER BY COALESCE(i.created_at, i.incident_time) DESC, i.id DESC
      LIMIT $${params.length}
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
    const categoryId = resolveCategoryId(record.category);
    const sevLevel = normalizeSeverityDb(record.severity);
    const sevScore = severityToScore(record.severity);
    const incTime = record.incident_time ? new Date(record.incident_time).toISOString() : new Date().toISOString();
    const imgPathsJson = JSON.stringify(Array.isArray(record.image_paths) ? record.image_paths : []);
    const imgUrlsJson = JSON.stringify(Array.isArray(record.image_urls) ? record.image_urls : []);

    const sql = `
      INSERT INTO public.incidents (
        public_report_id,
        category_id,
        description,
        latitude,
        longitude,
        location,
        incident_time,
        ai_category,
        ai_confidence,
        severity_score,
        severity_level,
        verification_status,
        final_category,
        location_name,
        is_anonymous,
        image_paths,
        image_urls
      ) VALUES (
        $1::varchar, $2::integer, $3::text, $4::numeric, $5::numeric,
        ST_SetSRID(ST_MakePoint(($5::numeric)::double precision, ($4::numeric)::double precision), 4326)::geography,
        $6::timestamptz, $7::varchar, $8::numeric, $9::numeric, $10::varchar, 'PENDING', $7::varchar, $11::text, $12::boolean, $13::jsonb, $14::jsonb
      )
      ON CONFLICT (public_report_id) DO UPDATE SET
        updated_at = NOW()
      RETURNING *
    `;

    const params = [
      record.report_id,
      categoryId,
      record.description,
      record.latitude,
      record.longitude,
      incTime,
      record.category,
      0.92,
      sevScore,
      sevLevel,
      record.location_name || 'Bengaluru Street Pin',
      record.is_anonymous !== 0 && record.is_anonymous !== false,
      imgPathsJson,
      imgUrlsJson
    ];

    const res = await pgPool.query(sql, params);
    if (res.rows && res.rows[0]) {
      return mapPgRowToIncident({ ...res.rows[0], category_name: record.category });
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
    const sql = `
      SELECT i.*, c.name AS category_name
      FROM public.incidents i
      LEFT JOIN public.incident_categories c ON i.category_id = c.id
      WHERE i.public_report_id = $1
      LIMIT 1
    `;
    const res = await pgPool.query(sql, [reportId]);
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
    const cleanCategoryId = category ? resolveCategoryId(category) : null;
    const cleanSev = severity ? normalizeSeverityDb(severity) : null;

    const sql = `
      UPDATE public.incidents
      SET
        verification_status = COALESCE($2::varchar, verification_status),
        final_category = COALESCE($3::varchar, final_category),
        category_id = COALESCE($4::integer, category_id),
        severity_level = COALESCE($5::varchar, severity_level),
        rejection_reason = CASE WHEN $6::text IS NOT NULL THEN $6::text ELSE rejection_reason END,
        reviewed_by = COALESCE($7::text, reviewed_by),
        moderator_notes = COALESCE($8::text, moderator_notes),
        verified_at = CASE WHEN $2::varchar = 'VERIFIED' THEN COALESCE(verified_at, NOW()) ELSE verified_at END,
        updated_at = NOW()
      WHERE public_report_id = $1::varchar
      RETURNING *
    `;

    const res = await pgPool.query(sql, [
      reportId,
      cleanStatus,
      category || null,
      cleanCategoryId,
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
      `SELECT verification_status AS status, COUNT(*) AS count FROM public.incidents GROUP BY verification_status`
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
    await pgPool.query('SELECT 1');
    return true;
  } catch (err) {
    return false;
  }
}

module.exports = {
  isEnabled,
  fetchIncidents,
  insertIncident,
  findByReportId,
  updateIncident,
  getStats,
  healthCheck
};
