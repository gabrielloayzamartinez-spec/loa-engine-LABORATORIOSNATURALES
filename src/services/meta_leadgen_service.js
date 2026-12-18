/**
 * ==============================================================================
 * CAPTURA Y VINCULACIÓN DE form_id DE META LEAD ADS → GHL
 * ==============================================================================
 * GHL no extrae el form_id de los leads de Lead Ads; ese dato queda en Meta. Este
 * servicio intercepta el evento `leadgen`, consulta el detalle en la Graph API de la
 * App Maestra, extrae el TELÉFONO (llave única) y vincula el form_id + atribución de
 * Meta al contacto correspondiente en GHL (Sede + Central), sin bloquear el Nivel 1.
 *
 * REGLAS (gobernanza):
 *   - Llave única = teléfono normalizado (E.164).
 *   - Inyección NO destructiva (solo añade tag/form_id, no pisa datos existentes).
 *   - El Nivel 2 (vTiger) se despacha en background: un Lead Ad YA trae número desde
 *     el segundo 0, así que se valida la sede en paralelo sin retrasar la entrega.
 * ==============================================================================
 */

import { META_CONFIG, SEDES_GATEWAY, getMetaConfigBySede, resolveSedeCustomFields } from '../config/index.js';
import { SEDE_ATTRIBUTION_VISIBLE_FIELDS } from '../config/routing_tables.js';
import { getMetaCandidateTokens, getMetaAdDetails, getMetaPageAccessToken, getMetaFormDetails } from '../services/meta_api_service.js';
import { recordMetaLeadPhoneMatch } from './meta_referral_store.js';
import { getSedeByPageId, getPageMatrixEntry, esProveedorPermitidoEnPagina } from '../config/page_matrix.js';
import { resolveFormIdFieldId, resolveFormMetaById, NOMBRE_FIELD_FORM_ID } from '../config/meta_forms.js';
import { normalizeToE164, buildSmsDndGuard } from '../utils/geo_phone_sanitizer.js';
import { fetchConTimeout } from '../utils/http_timeout.js';
import { ghlFetch } from '../utils/ghl_http_client.js';
import { recordAuditEvent } from './audit_logger.js';
import { findContactByPhone, isCentralConfigured, resolveCustomFieldIds } from './dual_sync_service.js';
import { resolverSedeCamposDinamicos } from './ghl_fields_map.js';
import { aplicarContratoEtiquetas, etiquetaProveedor, etiquetaPagina, etiquetaProducto } from '../domain/ghl_tags.js';
import { inferTreatmentFromCampaignOrUtm, resolveLeadProvider, resolveExplicitProviderFromMetaText, buildOrigenDeContacto, PAGINAS_MULTI_PROVEEDOR } from '../agents/nlp_symptom_engine.js';
import { normalizeTreatmentOrUnknown } from '../domain/clinical_vocabulary.js';
import { rememberLeadgenId, sendCrmConversionEvent } from './meta_capi_crm_service.js';

// ──────────────────────────────────────────────────────────────────────────────
// 1. LECTURA DEL DETALLE DEL LEAD EN GRAPH API (App Maestra)
// ──────────────────────────────────────────────────────────────────────────────
/**
 * Consulta el detalle de un leadgen en Meta. Devuelve null si falla (defensivo:
 * la API de Meta puede caer sin tumbar el motor).
 */
export async function consultarLeadgenDetalle(leadgenId, pageId) {
  try {
    const apiVersion = META_CONFIG.graphApiVersion || 'v20.0';
    const pageToken = await getMetaPageAccessToken(pageId);
    if (!pageToken) {
      console.warn(`[Leadgen] No se pudo obtener page token para ${pageId}`);
      return null;
    }

    const url = `https://graph.facebook.com/${apiVersion}/${leadgenId}?fields=id,created_time,field_data,form_id,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name&access_token=${encodeURIComponent(pageToken)}`;
    const res = await fetchConTimeout(url);
    if (!res.ok) {
      console.warn(`[Leadgen] Detalle de lead ${leadgenId}: HTTP ${res.status}`);
      return null;
    }
    return await res.json();
  } catch (err) {
    console.warn(`[Leadgen] Error consultando detalle ${leadgenId}: ${err.message}`);
    return null;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// 2. EXTRACCIÓN DE DATOS DESDE field_data
// ──────────────────────────────────────────────────────────────────────────────
/** field_data viene como [{name, values:[...]}, ...]. Se busca el teléfono. */
export function extraerTelefono(fieldData = []) {
  const candidatos = [
    'phone_number', 'phone', 'tel', 'telefono', 'numero_de_telefono', 'mobile', 'celular', 'phone_number_2'
  ];
  for (const f of fieldData) {
    const name = String(f?.name || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    if (candidatos.includes(name) || name.includes('phone') || name.includes('telefono')) {
      const raw = Array.isArray(f?.values) ? f.values[0] : f?.values;
      const phone = normalizeToE164(raw);
      if (phone) return phone;
    }
  }
  // Fallback: escanear cualquier campo que parezca teléfono (10+ dígitos).
  for (const f of fieldData) {
    const raw = Array.isArray(f?.values) ? f.values[0] : f?.values;
    const phone = normalizeToE164(raw);
    if (phone) return phone;
  }
  return '';
}

/** Extrae nombre completo y/o desglose desde field_data. */
export function extraerNombre(fieldData = []) {
  let fullName = '';
  let firstName = '';
  let lastName = '';
  for (const f of fieldData) {
    const name = String(f?.name || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim();
    const raw = Array.isArray(f?.values) ? f.values[0] : (f?.values || '');
    const val = String(raw || '').trim();
    if (!val) continue;
    if (name === 'full_name' || name === 'nombre_completo' || name === 'nombre_y_apellidos' || name === 'nombre') {
      fullName = val;
    } else if (name === 'first_name' || name === 'primer_nombre') {
      firstName = val;
    } else if (name === 'last_name' || name === 'apellido' || name === 'apellidos') {
      lastName = val;
    }
  }
  if (!fullName && (firstName || lastName)) {
    fullName = `${firstName} ${lastName}`.trim();
  }
  return { fullName, firstName, lastName };
}

// [19/10] El email se ELIMINÓ del flujo: la operación no usa Gmail/email, y
// extraerlo causaba errores. El único dato de contacto es el TELÉFONO (llave única).


// ──────────────────────────────────────────────────────────────────────────────
// 3. VINCULACIÓN DEL form_id AL CONTACTO EN GHL (no destructiva)
// ──────────────────────────────────────────────────────────────────────────────
const FIELD_META_AD_ID = process.env.GHL_META_AD_ID_FIELD || ''; // opcional

// El nombre del custom field "id_form_clipo" y el mapa determinista de IDs por
// sede viven en la FUENTE ÚNICA: src/config/meta_forms.js. Aquí solo se consulta
// a través de resolveFormIdFieldId() / NOMBRE_FIELD_FORM_ID.

// Cache del id del campo resuelto por nombre (locationId -> id), con TTL de 30 min.
const campoIdCache = new Map();

/**
 * Resuelve el ID del custom field por su NOMBRE (ej. "id_form_clipo") consultando
 * la lista de custom fields de la subcuenta en GHL v2.
 */
async function resolverCampoPorNombre(locationId, headers, nombre) {
  const clave = `${locationId}:${nombre}`;
  const cached = campoIdCache.get(clave);
  if (cached && Date.now() - cached.ts < 30 * 60 * 1000) return cached.id;

  try {
    const res = await ghlFetch(
      `https://services.leadconnectorhq.com/locations/${locationId}/customFields`,
      { headers }, 1, 'Leadgen'
    );
    if (res.status !== 200) return '';
    const data = await res.json();
    const campos = data.customFields || [];
    const target = String(nombre).toLowerCase().replace(/\s+/g, '_');
    const campo = campos.find(c => {
      const nom = String(c?.name || '').toLowerCase().replace(/\s+/g, '_');
      return nom === target || nom.includes('id_form_clipo') || nom.includes('form_id') || nom.includes('id_form');
    });
    const id = campo?.id || '';
    if (id) campoIdCache.set(clave, { id, ts: Date.now() });
    return id;
  } catch (err) {
    console.warn(`[Leadgen] No se pudo resolver el campo "${nombre}": ${err.message}`);
    return '';
  }
}

/**
 * Resuelve el Custom Field ID del formulario para una sede dada, con prioridad:
 * 1. Variable de entorno explícita GHL_FORM_ID_FIELD (override del operador)
 * 2. Mapa determinista por sede/locationId (cero latencia)  [meta_forms.js]
 * 3. Descubrimiento dinámico por nombre vía API de GHL
 */
async function resolverCampoFormId(locationId, headers, sedeName) {
  // 1. Fuente única: env explícito o mapa determinista por sede/locationId (0 latencia).
  const conocido = resolveFormIdFieldId({ sede: sedeName, locationId });
  if (conocido) return conocido;
  // 2. Descubrimiento dinámico por nombre vía API de GHL (sedes sin ID registrado).
  return await resolverCampoPorNombre(locationId, headers, NOMBRE_FIELD_FORM_ID);
}

async function vincularEnSede(locationId, headers, phone, datos, sedeName) {
  let existente = await findContactByPhone(locationId, phone, headers);

  // Si no se encuentra de inmediato, dar una pequeña ventana de gracia (1.5s) por si GHL
  // nativo está creando el contacto concurrentemente.
  if (!existente?.id) {
    await new Promise(r => setTimeout(r, 1500));
    existente = await findContactByPhone(locationId, phone, headers);
  }

  const customFields = [];

  // form_id: se inyecta en el custom field oficial "id form clipo" (no como etiqueta extra)
  if (datos.formId) {
    const idCampo = await resolverCampoFormId(locationId, headers, sedeName);
    if (idCampo) customFields.push({ id: idCampo, field_value: datos.formId });
  }

  // Atribución de anuncio y chat fresco desde Meta (resuelve las 4 sedes incl. Roosevelt y Piura)
  let sedeCf = resolveSedeCustomFields({ sede: sedeName, locationId });
  const sedeKeyUpper = String(sedeName || '').toUpperCase();
  const hasStaticCf = Boolean(SEDES_GATEWAY[sedeKeyUpper]?.customFields);
  if (!hasStaticCf || !sedeCf?.idAnuncio) {
    try {
      const dinamicos = await resolverSedeCamposDinamicos(locationId, headers);
      if (dinamicos && Object.keys(dinamicos).length > 0) {
        sedeCf = { ...(sedeCf || {}), ...dinamicos };
      }
    } catch { /* no crítico */ }
  }
  const visCf = SEDE_ATTRIBUTION_VISIBLE_FIELDS[sedeKeyUpper] || {};
  let atribucionIds = {};
  if (!visCf.nombreAnuncio || !visCf.campanaMeta || !visCf.conjuntoAnuncios || !sedeCf?.idAnuncio) {
    try {
      atribucionIds = await resolveCustomFieldIds(locationId, headers);
    } catch { /* no crítico */ }
  }

  const cfIdAnuncio = sedeCf?.idAnuncio || atribucionIds?.idAnuncio || null;
  const cfAdIdAlt = sedeCf?.adIdAlt || atribucionIds?.adIdAlt || null;
  if (datos.adId) {
    if (cfIdAnuncio) customFields.push({ id: cfIdAnuncio, field_value: datos.adId });
    if (cfAdIdAlt && cfAdIdAlt !== cfIdAnuncio) customFields.push({ id: cfAdIdAlt, field_value: datos.adId });
    if (FIELD_META_AD_ID && FIELD_META_AD_ID !== cfIdAnuncio && FIELD_META_AD_ID !== cfAdIdAlt) {
      customFields.push({ id: FIELD_META_AD_ID, field_value: datos.adId });
    }
  }
  const adsetVal = datos.adsetName || datos.adgroupId;
  if (adsetVal && sedeCf?.adsetId) customFields.push({ id: sedeCf.adsetId, field_value: adsetVal });
  if (sedeCf?.utmSource) customFields.push({ id: sedeCf.utmSource, field_value: 'facebook' });
  if (sedeCf?.utmMedium) customFields.push({ id: sedeCf.utmMedium, field_value: 'lead_ad' });
  if (datos.campaignName && sedeCf?.utmCampaign) customFields.push({ id: sedeCf.utmCampaign, field_value: datos.campaignName });
  if (datos.adName && sedeCf?.utmContent) customFields.push({ id: sedeCf.utmContent, field_value: datos.adName });
  if (adsetVal && sedeCf?.utmTerm) customFields.push({ id: sedeCf.utmTerm, field_value: adsetVal });

  const cfNombreAnuncio = visCf.nombreAnuncio || atribucionIds?.nombreAnuncio;
  const cfCampanaMeta = visCf.campanaMeta || atribucionIds?.campanaMeta;
  const cfConjuntoAnuncios = visCf.conjuntoAnuncios || atribucionIds?.conjuntoAnuncios;
  if (datos.adName && cfNombreAnuncio) customFields.push({ id: cfNombreAnuncio, field_value: datos.adName });
  if (datos.campaignName && cfCampanaMeta) customFields.push({ id: cfCampanaMeta, field_value: datos.campaignName });
  if (adsetVal && cfConjuntoAnuncios) customFields.push({ id: cfConjuntoAnuncios, field_value: adsetVal });

  if (datos.tratamiento && sedeCf?.tratamientoComprado) customFields.push({ id: sedeCf.tratamientoComprado, field_value: datos.tratamiento });
  if (datos.proveedor && sedeCf?.proveedor) customFields.push({ id: sedeCf.proveedor, field_value: datos.proveedor });
  if (sedeName !== 'Central' && sedeCf?.sedeAsignada) customFields.push({ id: sedeCf.sedeAsignada, field_value: sedeName });
  const pagTargetTag = datos.pageName ? etiquetaPagina(datos.pageName) : null;
  const paginasExistentes = (existente?.tags || []).map(t => String(t).trim().toLowerCase()).filter(t => t.startsWith('pagina-'));
  const mismaPaginaExistente = !pagTargetTag || paginasExistentes.length === 0 || paginasExistentes.includes(pagTargetTag);
  const yaEsMsgrForm = mismaPaginaExistente && (existente?.tags || []).some(t => String(t).trim().toLowerCase() === 'canal-messenger-form');
  const canalGanadorTag = yaEsMsgrForm ? 'canal-messenger-form' : 'canal-forms';
  if (sedeCf?.canalCaptacion) customFields.push({ id: sedeCf.canalCaptacion, field_value: canalGanadorTag === 'canal-messenger-form' ? 'FB-MSGR-FORM' : 'FORM' });
  if (sedeCf?.canalUltimoChat) customFields.push({ id: sedeCf.canalUltimoChat, field_value: canalGanadorTag === 'canal-messenger-form' ? 'Messenger Form' : 'Forms' });
  if (datos.pageName && sedeCf?.paginaUltimoChat) customFields.push({ id: sedeCf.paginaUltimoChat, field_value: datos.pageName });
  if (datos.origenLead && sedeCf?.origenLead) customFields.push({ id: sedeCf.origenLead, field_value: datos.origenLead });
  if (sedeCf?.tieneTelefono) customFields.push({ id: sedeCf.tieneTelefono, field_value: 'Sí' });
  if (sedeCf?.ultimaInteraccion) customFields.push({ id: sedeCf.ultimaInteraccion, field_value: new Date().toISOString().split('T')[0] });

  const contrato = aplicarContratoEtiquetas({
    actuales: existente?.tags || [],
    proveedor: datos.proveedor ? etiquetaProveedor(datos.proveedor) : null,
    pagina: datos.pageName ? etiquetaPagina(datos.pageName) : null,
    canal: canalGanadorTag,
    producto: datos.tratamiento ? etiquetaProducto(datos.tratamiento) : null
  });

  const smsDndGuard = buildSmsDndGuard(phone);

  // Si el contacto ya existe en GHL, actualizamos con contrato limpio y fuente más reciente
  // y liberamos `assignedTo: null` para que no quede atrapado bajo Monitor SMS tras fusión.
  const sourceLeadgen = datos.origenLead
    ? (canalGanadorTag === 'canal-messenger-form' ? datos.origenLead.replace(/-FORM-/i, '-FB-MSGR-FORM-') : datos.origenLead)
    : null;
  if (existente?.id) {
    const body = { tags: contrato.tags, assignedTo: null };
    if (sourceLeadgen) body.source = sourceLeadgen;
    if (customFields.length) body.customFields = customFields;
    if (smsDndGuard && existente?.dndSettings?.SMS?.status !== 'active') {
      body.dndSettings = smsDndGuard;
    }

    try {
      await ghlFetch(`https://services.leadconnectorhq.com/contacts/${existente.id}`, {
        method: 'PUT', headers, body: JSON.stringify(body)
      }, 1, 'Leadgen');
      return existente.id;
    } catch (err) {
      console.warn(`[Leadgen] No se pudo inyectar form_id en ${sedeName}: ${err.message}`);
      return null;
    }
  }

  // Si el contacto NO existe aún en GHL, lo creamos directamente con los datos de Meta
  const createPayload = {
    locationId,
    phone,
    tags: contrato.tags,
    customFields
  };
  if (sourceLeadgen) createPayload.source = sourceLeadgen;
  if (smsDndGuard) createPayload.dndSettings = smsDndGuard;
  if (datos.fullName) createPayload.name = datos.fullName;
  if (datos.firstName) createPayload.firstName = datos.firstName;
  if (datos.lastName) createPayload.lastName = datos.lastName;

  try {
    const resCreate = await ghlFetch('https://services.leadconnectorhq.com/contacts/', {
      method: 'POST', headers, body: JSON.stringify(createPayload)
    }, 1, 'LeadgenCreate');

    if (resCreate.ok) {
      const dataCreate = await resCreate.json();
      return dataCreate?.contact?.id || null;
    } else {
      const errText = await resCreate.text().catch(() => '');
      // [RECUPERACIÓN DE DUPLICADO POR CARRERA CON GHL NATIVO]
      // Si GHL nativo de Facebook creó el contacto 0.5s antes y POST /contacts/ devuelve
      // HTTP 400 con `meta.contactId`, recuperamos ese ID y aplicamos PUT no destructivo.
      let dupContactId = null;
      try {
        const errJson = JSON.parse(errText);
        dupContactId = errJson?.meta?.contactId || null;
      } catch { /* no JSON */ }
      if (dupContactId) {
        try {
          const getDup = await ghlFetch(`https://services.leadconnectorhq.com/contacts/${dupContactId}`, {
            method: 'GET', headers
          }, 1, 'LeadgenDup');
          const dupContact = getDup.ok ? (await getDup.json())?.contact : null;
          const dupTags = Array.isArray(dupContact?.tags) ? dupContact.tags : [];
          const dupPaginas = dupTags.map(t => String(t).trim().toLowerCase()).filter(t => t.startsWith('pagina-'));
          const mismaPaginaDup = !pagTargetTag || dupPaginas.length === 0 || dupPaginas.includes(pagTargetTag);
          const dupEsMsgrForm = mismaPaginaDup && dupTags.some(t => String(t).trim().toLowerCase() === 'canal-messenger-form');
          const dupContrato = aplicarContratoEtiquetas({
            actuales: dupTags,
            proveedor: datos.proveedor ? etiquetaProveedor(datos.proveedor) : null,
            pagina: datos.pageName ? etiquetaPagina(datos.pageName) : null,
            canal: dupEsMsgrForm ? 'canal-messenger-form' : 'canal-forms',
            producto: datos.tratamiento ? etiquetaProducto(datos.tratamiento) : null
          });
          const putBody = { tags: dupContrato.tags, assignedTo: null };
          if (datos.origenLead) {
            putBody.source = dupEsMsgrForm ? datos.origenLead.replace(/-FORM-/i, '-FB-MSGR-FORM-') : datos.origenLead;
          }
          if (customFields.length) putBody.customFields = customFields;
          if (smsDndGuard && dupContact?.dndSettings?.SMS?.status !== 'active') {
            putBody.dndSettings = smsDndGuard;
          }
          await ghlFetch(`https://services.leadconnectorhq.com/contacts/${dupContactId}`, {
            method: 'PUT', headers, body: JSON.stringify(putBody)
          }, 1, 'LeadgenDup');
          return dupContactId;
        } catch (dupErr) {
          console.warn(`[Leadgen] Error recuperando duplicado ${dupContactId} en ${sedeName}: ${dupErr.message}`);
          return null;
        }
      }
      console.warn(`[Leadgen] Contacto no creado en ${sedeName} (HTTP ${resCreate.status}): ${errText}`);
      return null;
    }
  } catch (err) {
    console.warn(`[Leadgen] Error creando contacto nuevo en ${sedeName}: ${err.message}`);
    return null;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// 4. ORQUESTADOR (lo llama el webhook)
// ──────────────────────────────────────────────────────────────────────────────
/**
 * Procesa un evento `leadgen` completo:
 *   - extrae page_id + leadgen_id
 *   - consulta el detalle en Meta
 *   - extrae el teléfono (llave única), nombre y correo
 *   - vincula form_id + atribución en GHL (Sede + Central)
 *   - despacha la validación de sede (Nivel 2) en background
 */
export async function procesarLeadgen(payload) {
  try {
    const entries = payload?.entry || [];
    for (const entry of entries) {
      const pageId = entry.id;
      const changes = entry.changes || [];
      for (const change of changes) {
        if (change.field !== 'leadgen') continue;
        const leadgenId = change.value?.leadgen_id || change.value?.id;
        if (!leadgenId) continue;

        const detalle = await consultarLeadgenDetalle(leadgenId, pageId);
        if (!detalle) {
          recordAuditEvent({ type: 'LEADGEN_DETALLE_FALLIDO', severity: 'warn', leadgenId, pageId });
          continue;
        }
        await procesarLeadDetalle(detalle, pageId, leadgenId, change.value || null);
      }
    }
    return { ok: true };
  } catch (err) {
    console.error('[Leadgen] Error general:', err.message);
    recordAuditEvent({ type: 'LEADGEN_EXCEPTION', severity: 'error', message: err.message });
    return { ok: false, error: err.message };
  }
}

/**
 * Procesa el DETALLE de un lead (venga del webhook o del backfill): extrae teléfono,
 * nombre y correo, vincula form_id + atribución en GHL (Sede + Central) y despacha
 * el Nivel 2 en background. Es la unidad compartida por ambas rutas.
 */
async function procesarLeadDetalle(detalle, pageId, leadgenId = '', webhookValue = null) {
  const phone = extraerTelefono(detalle.field_data);
  const { fullName, firstName, lastName } = extraerNombre(detalle.field_data);
  const formId = String(detalle.form_id || webhookValue?.form_id || '').trim();
  const adId = String(detalle.ad_id || webhookValue?.ad_id || '').trim();
  const adgroupId = String(detalle.adset_id || detalle.adgroup_id || webhookValue?.adgroup_id || '').trim();

  if (!phone) {
    recordAuditEvent({ type: 'LEADGEN_SIN_TELEFONO', severity: 'warn', leadgenId, pageId, formId });
    return { ok: false, reason: 'sin telefono' };
  }

  const sedeName = getSedeByPageId(pageId) || 'PALACIOS';
  const sedeCfg = SEDES_GATEWAY[sedeName];
  if (!sedeCfg?.ghl?.locationId) {
    recordAuditEvent({ type: 'LEADGEN_SEDE_SIN_CREDENCIALES', severity: 'warn', leadgenId, pageId, sedeName });
    return { ok: false, reason: 'sede sin credenciales' };
  }

  // Enriquecer desde Meta App en vivo (ad_id y nombre de form si no está catalogado)
  const formMeta = formId ? resolveFormMetaById(formId) : null;
  const [adDetails, formDetails] = await Promise.all([
    adId
      ? Promise.race([
          getMetaAdDetails(adId, { pageId, sede: sedeName }),
          new Promise(r => setTimeout(() => r(null), 1500))
        ]).catch(() => null)
      : null,
    (!formMeta && formId)
      ? Promise.race([
          getMetaFormDetails(formId, pageId),
          new Promise(r => setTimeout(() => r(null), 1500))
        ]).catch(() => null)
      : null
  ]);

  const pageEntry = getPageMatrixEntry(pageId);
  const pageName = formMeta?.pageName || formDetails?.pageName || pageEntry?.pageName || '';
  const campaignName = adDetails?.campaignName || detalle.campaign_name || '';
  const adsetName = adDetails?.adsetName || detalle.adset_name || '';
  const adName = adDetails?.adName || detalle.ad_name || '';

  // Registrar el match por teléfono E.164 en Segundo 0 para cruce instantáneo desde Messenger
  recordMetaLeadPhoneMatch({
    pageId,
    phone,
    leadId: leadgenId || detalle.id || null,
    formId,
    formName: formDetails?.formName || null,
    adId,
    adName,
    adsetId: adgroupId || null,
    adsetName,
    campaignId: adDetails?.campaignId || detalle.campaign_id || null,
    campaignName,
    createdTime: detalle.created_time || null
  });

  // Proveedor: en páginas exclusivas (Ultra, BioNatural Salud, Laboratorios Naturales BIO, etc.)
  // manda siempre PAGE_MATRIX; en páginas multi-proveedor se valida lista blanca por página.
  const esPaginaExclusiva = Boolean(pageEntry?.proveedor && !PAGINAS_MULTI_PROVEEDOR.has(String(pageId || '').trim()));
  const explicitProv = resolveExplicitProviderFromMetaText(`${campaignName} ${adsetName} ${adName}`);
  const explicitPermitido = explicitProv && esProveedorPermitidoEnPagina(pageId, explicitProv) ? explicitProv : null;
  const formProvPermitido = formMeta?.proveedor && esProveedorPermitidoEnPagina(pageId, formMeta.proveedor) ? formMeta.proveedor : null;
  const proveedor = esPaginaExclusiva
    ? pageEntry.proveedor
    : (
      explicitPermitido ||
      formProvPermitido ||
      pageEntry?.proveedor ||
      resolveLeadProvider({ pageId, pageName, isPaidAd: true })
    );

  const rawTratamiento =
    inferTreatmentFromCampaignOrUtm(adsetName) ||
    formMeta?.padecimiento ||
    inferTreatmentFromCampaignOrUtm(formDetails?.formName) ||
    inferTreatmentFromCampaignOrUtm(adName) ||
    inferTreatmentFromCampaignOrUtm(campaignName) ||
    '';
  const tratamiento = normalizeTreatmentOrUnknown(rawTratamiento);
  // [META CAPI CRM] Guardar lead_id por teléfono y reportar etapa Lead al Dataset de Meta
  const metaLeadIdReal = leadgenId || detalle.id || null;
  const emailLead = Array.isArray(detalle.field_data)
    ? (detalle.field_data.find(f => /email|correo/i.test(String(f?.name || '')))?.values?.[0] || null)
    : null;
  if (metaLeadIdReal && phone) {
    rememberLeadgenId(phone, metaLeadIdReal);
  }
  sendCrmConversionEvent({
    eventName: 'Lead',
    leadId: metaLeadIdReal,
    phone,
    firstName,
    lastName,
    email: emailLead,
    sede: sedeName,
    treatment: tratamiento
  }).catch(() => {});
  const origenObj = buildOrigenDeContacto({
    pageId,
    pageName,
    campaignName,
    adsetName,
    adName,
    channel: 'FORM',
    treatment: tratamiento,
    sede: sedeName,
    proveedor
  });

  const headers = {
    Authorization: `Bearer ${sedeCfg.ghl.apiKey}`,
    Version: '2021-07-28',
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };
  const datos = {
    formId,
    adId,
    adgroupId,
    pageId,
    pageName,
    campaignName,
    adsetName,
    adName,
    proveedor,
    tratamiento,
    origenLead: origenObj.origen,
    fullName,
    firstName,
    lastName
  };

  // Sede operativa.
  const contactId = await vincularEnSede(sedeCfg.ghl.locationId, headers, phone, datos, sedeName);

  // Central (EMPRESA): solo si está configurada y activa (no pausada).
  const centralLoc = process.env.GHL_LOCATION_ID_CENTRAL;
  const centralKey = process.env.GHL_API_KEY_CENTRAL;
  if (centralLoc && centralKey && isCentralConfigured()) {
    const centralHeaders = {
      Authorization: `Bearer ${centralKey}`,
      Version: '2021-07-28',
      'Content-Type': 'application/json',
      Accept: 'application/json'
    };
    await vincularEnSede(centralLoc, centralHeaders, phone, datos, 'Central');
  }

  recordAuditEvent({
    type: 'LEADGEN_VINCULADO',
    severity: 'info',
    leadgenId,
    pageId,
    formId,
    adId,
    adgroupId,
    sede: sedeName,
    phone,
    contactId
  });

  // [19/10 — FIX BUCLE] El enriquecimiento vTiger YA NO se dispara por cada lead:
  // el Reverse Sync (cada 3 min) y el Sales Bridge (cada 10 min) lo cubren de forma
  // periódica y controlada. Disparar runVtigerSalesBridge por lead saturaba la cola
  // y causaba un bucle que no continuaba.

  return { ok: true, contactId };
}

/**
 * BACKFILL de Lead Ads históricos: lee los leads pasados de un formulario
 * (GET /{form_id}/leads) y los procesa uno a uno, para sincronizar el pasado
 * operativo del canal, no solo los entrantes.
 */
export async function backfillLeadgen({ formId, pageId, limit = 100, cursor = null } = {}) {
  try {
    const apiVersion = META_CONFIG.graphApiVersion || 'v20.0';
    const sedeMeta = getMetaConfigBySede({ pageId });
    const systemToken = sedeMeta?.accessToken || getMetaCandidateTokens({ pageId })[0] || '';
    if (!systemToken || !formId || !pageId) {
      recordAuditEvent({ type: 'LEADGEN_BACKFILL_SKIP', severity: 'warn', formId, pageId, reason: 'falta token/form_id/page_id' });
      return { ok: false, reason: 'falta token/form_id/page_id' };
    }

    const tokenUrl = `https://graph.facebook.com/${apiVersion}/${pageId}?fields=access_token&access_token=${systemToken}`;
    const tokenRes = await fetchConTimeout(tokenUrl);
    const tokenData = tokenRes.ok ? await tokenRes.json() : {};
    const pageToken = tokenData.access_token;
    if (!pageToken) return { ok: false, reason: 'sin page token' };

    const url = `https://graph.facebook.com/${apiVersion}/${formId}/leads?fields=id,created_time,field_data,form_id,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name&limit=${limit}${cursor ? `&after=${cursor}` : ''}&access_token=${pageToken}`;
    const res = await fetchConTimeout(url);
    if (!res.ok) {
      const err = await res.text().catch(() => '');
      recordAuditEvent({ type: 'LEADGEN_BACKFILL_FAIL', severity: 'error', formId, pageId, message: err.slice(0, 200) });
      return { ok: false, reason: `HTTP ${res.status}` };
    }

    const data = await res.json();
    const leads = data.data || [];
    let procesados = 0;
    let sinTelefono = 0;
    for (const lead of leads) {
      const r = await procesarLeadDetalle(lead, pageId, lead.id);
      if (r.ok) procesados++;
      else if (r.reason === 'sin telefono') sinTelefono++;
    }

    recordAuditEvent({
      type: 'LEADGEN_BACKFILL_OK',
      severity: 'info',
      formId,
      pageId,
      total: leads.length,
      procesados,
      sinTelefono,
      next: data.paging?.cursors?.after || null
    });
    return { ok: true, total: leads.length, procesados, sinTelefono, next: data.paging?.cursors?.after || null };
  } catch (err) {
    console.error('[Leadgen Backfill] Error:', err.message);
    recordAuditEvent({ type: 'LEADGEN_BACKFILL_EXCEPTION', severity: 'error', message: err.message });
    return { ok: false, error: err.message };
  }
}
