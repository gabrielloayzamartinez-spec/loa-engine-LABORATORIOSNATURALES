/**
 * ==============================================================================
 * META CONVERSIONS API (CAPI) FOR CRM — PUENTE vTiger / Leadgen → Meta Ads
 * ==============================================================================
 * Envía etapas reales del CRM (`Lead`, `QualifiedLead`, `Purchase`) al Dataset
 * de Meta (`META_PIXEL_ID`) con `action_source: "system_generated"` y
 * `event_source: "crm"`, habilitando optimización por Conversion Leads en
 * campañas de Formularios Instantáneos.
 *
 * Garantías:
 *  - Fail-safe: nunca lanza excepciones no capturadas ni frena Nivel 1 / Nivel 3.
 *  - Privacidad Meta: todos los PII (`ph`, `em`, `fn`, `ln`, `ct`, `st`, `zp`,
 *    `country`) se normalizan y hashean en SHA-256 antes de salir del servidor.
 *  - Idempotencia: `event_id` determinístico + caché en memoria para evitar
 *    duplicados si un registro se edita varias veces el mismo día en vTiger.
 *  - Cero secretos hardcodeados: lee `META_PIXEL_ID` y `META_CAPI_ACCESS_TOKEN`.
 * ==============================================================================
 */

import crypto from 'crypto';
import { recordAuditEvent } from './audit_logger.js';

const GRAPH_VERSION = process.env.META_API_VERSION || 'v21.0';
const LEAD_EVENT_SOURCE = 'vTiger CRM - LOA Engine';

const MAX_LEAD_ID_CACHE = 10000;
const MAX_SENT_CACHE = 10000;
const LEAD_ID_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 días

/** Mapa teléfono (solo dígitos) -> { leadId, ts } para cruzar formularios con ventas vTiger. */
const phoneToLeadId = new Map();
/** Caché de event_id ya enviados exitosamente para evitar duplicados. */
const sentEvents = new Map();

const stats = {
  sent: 0,
  skipped: 0,
  errors: 0,
  byEvent: { Lead: 0, QualifiedLead: 0, Purchase: 0 },
  lastSentAt: null,
  lastError: null
};

function getConfig() {
  const pixelId = String(process.env.META_PIXEL_ID || '').trim();
  const accessToken = String(process.env.META_CAPI_ACCESS_TOKEN || process.env.META_ACCESS_TOKEN || '').trim();
  return { pixelId, accessToken, configured: Boolean(pixelId && accessToken) };
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function normalizeText(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function normalizePhoneDigits(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.length === 10) return `1${d}`;
  if (d.length >= 11 && d.length <= 15) return d;
  return '';
}

function isValidMetaLeadId(raw) {
  const s = String(raw || '').trim();
  return /^\d{12,20}$/.test(s);
}

/**
 * Registra el `leadgen_id` de un Formulario Instantáneo por teléfono normalizado
 * para adjuntarlo automáticamente cuando ese lead compre en vTiger.
 */
export function rememberLeadgenId(phone, leadId) {
  const digits = normalizePhoneDigits(phone);
  if (!digits || !isValidMetaLeadId(leadId)) return;
  phoneToLeadId.set(digits, { leadId: String(leadId).trim(), ts: Date.now() });
  if (phoneToLeadId.size > MAX_LEAD_ID_CACHE) {
    const oldestKey = phoneToLeadId.keys().next().value;
    if (oldestKey) phoneToLeadId.delete(oldestKey);
  }
}

export function recallLeadgenId(phone) {
  const digits = normalizePhoneDigits(phone);
  if (!digits) return null;
  const entry = phoneToLeadId.get(digits);
  if (!entry) return null;
  if (Date.now() - entry.ts > LEAD_ID_TTL_MS) {
    phoneToLeadId.delete(digits);
    return null;
  }
  return entry.leadId;
}

/**
 * Envía un evento de etapa CRM a Meta Conversions API (`POST /{pixelId}/events`).
 *
 * @param {object} params
 * @param {'Lead'|'QualifiedLead'|'Purchase'} params.eventName
 * @param {string} [params.phone]
 * @param {string} [params.email]
 * @param {string} [params.firstName]
 * @param {string} [params.lastName]
 * @param {string} [params.city]
 * @param {string} [params.state]
 * @param {string} [params.zip]
 * @param {string} [params.country='us']
 * @param {string|number} [params.leadId]
 * @param {number} [params.value]
 * @param {string} [params.currency='USD']
 * @param {string} [params.sede]
 * @param {string} [params.treatment]
 * @param {string} [params.externalId]
 * @param {number} [params.eventTimeUnix]
 * @param {string} [params.eventId]
 */
export async function sendCrmConversionEvent(params = {}) {
  const { pixelId, accessToken, configured } = getConfig();
  if (!configured) {
    stats.skipped++;
    return { ok: false, skipped: true, reason: 'META_CAPI_NOT_CONFIGURED' };
  }

  const eventName = String(params.eventName || 'Lead').trim();
  const phoneDigits = normalizePhoneDigits(params.phone);
  const emailNorm = String(params.email || '').trim().toLowerCase();
  const resolvedLeadId = isValidMetaLeadId(params.leadId)
    ? String(params.leadId).trim()
    : recallLeadgenId(phoneDigits);

  // Sin ningún identificador útil (ni lead_id, ni teléfono, ni email) no se envía
  if (!resolvedLeadId && !phoneDigits && !emailNorm) {
    stats.skipped++;
    return { ok: false, skipped: true, reason: 'NO_USER_IDENTIFIER' };
  }

  const dayKey = new Date().toISOString().slice(0, 10);
  const idPart = String(params.externalId || resolvedLeadId || phoneDigits || emailNorm).replace(/[^a-zA-Z0-9_-]/g, '');
  const eventId = params.eventId || `loa_crm_${eventName.toLowerCase()}_${idPart}_${dayKey}`;

  if (sentEvents.has(eventId)) {
    stats.skipped++;
    return { ok: true, skipped: true, reason: 'DEDUPED', eventId };
  }

  const userData = {};
  if (resolvedLeadId) userData.lead_id = Number(resolvedLeadId) <= Number.MAX_SAFE_INTEGER ? Number(resolvedLeadId) : resolvedLeadId;
  if (phoneDigits) userData.ph = [sha256(phoneDigits)];
  if (emailNorm && emailNorm.includes('@')) userData.em = [sha256(emailNorm)];

  const fn = normalizeText(params.firstName);
  const ln = normalizeText(params.lastName);
  const ct = normalizeText(params.city);
  const st = normalizeText(params.state);
  const zp = normalizeText(params.zip);
  const country = normalizeText(params.country || 'us');

  if (fn) userData.fn = [sha256(fn)];
  if (ln) userData.ln = [sha256(ln)];
  if (ct) userData.ct = [sha256(ct)];
  if (st) userData.st = [sha256(st)];
  if (zp) userData.zp = [sha256(zp)];
  if (country) userData.country = [sha256(country)];
  if (params.externalId) userData.external_id = [sha256(String(params.externalId).trim())];

  const customData = {
    event_source: 'crm',
    lead_event_source: LEAD_EVENT_SOURCE
  };
  const numericVal = Number(params.value);
  if (Number.isFinite(numericVal) && numericVal > 0) {
    customData.value = Number(numericVal.toFixed(2));
    customData.currency = String(params.currency || 'USD').toUpperCase();
  }
  if (params.treatment) customData.content_name = String(params.treatment).trim();
  if (params.sede) customData.content_category = String(params.sede).trim();

  const eventTime = Number.isFinite(params.eventTimeUnix)
    ? Math.floor(params.eventTimeUnix)
    : Math.floor(Date.now() / 1000);

  const payload = {
    data: [
      {
        action_source: 'system_generated',
        event_name: eventName,
        event_time: eventTime,
        event_id: eventId,
        custom_data: customData,
        user_data: userData
      }
    ]
  };

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const url = `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(accessToken)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    }).finally(() => clearTimeout(timer));

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      stats.errors++;
      stats.lastError = data?.error?.message || `HTTP ${res.status}`;
      recordAuditEvent({
        type: 'META_CAPI_CRM_ERROR',
        severity: 'warn',
        eventName,
        eventId,
        status: res.status,
        message: stats.lastError
      });
      return { ok: false, status: res.status, error: stats.lastError };
    }

    sentEvents.set(eventId, Date.now());
    if (sentEvents.size > MAX_SENT_CACHE) {
      const oldest = sentEvents.keys().next().value;
      if (oldest) sentEvents.delete(oldest);
    }

    stats.sent++;
    stats.byEvent[eventName] = (stats.byEvent[eventName] || 0) + 1;
    stats.lastSentAt = new Date().toISOString();

    recordAuditEvent({
      type: 'META_CAPI_CRM_OK',
      severity: 'info',
      eventName,
      eventId,
      hasLeadId: Boolean(resolvedLeadId),
      sede: params.sede || null,
      eventsReceived: data?.events_received || 1
    });
    return { ok: true, eventId, eventsReceived: data?.events_received || 1, hasLeadId: Boolean(resolvedLeadId) };
  } catch (err) {
    stats.errors++;
    stats.lastError = err.message;
    recordAuditEvent({
      type: 'META_CAPI_CRM_ERROR',
      severity: 'warn',
      eventName,
      eventId,
      message: err.message
    });
    return { ok: false, error: err.message };
  }
}

export function getMetaCapiStats() {
  const { pixelId, configured } = getConfig();
  return {
    configured,
    pixelId: configured ? pixelId : null,
    leadIdCacheSize: phoneToLeadId.size,
    ...stats
  };
}
