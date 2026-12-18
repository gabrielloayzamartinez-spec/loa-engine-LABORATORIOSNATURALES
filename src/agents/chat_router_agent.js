import { GHL_CONFIG, FB_PAGE_ID_MAP, PAGE_TAG_MAP, PALACIOS_USERS, SEDES_GATEWAY, resolveSedeContext, getGhlHeaders, resolveSedeCustomFields } from '../config/index.js';
import { SEDE_ATTRIBUTION_VISIBLE_FIELDS } from '../config/routing_tables.js';
import { toProductTag, PRODUCT_TAGS, normalizeTreatment, normalizeTreatmentOrUnknown, UNKNOWN_TREATMENT } from '../domain/clinical_vocabulary.js';
import { resolveChannelFromEvent, detectSystemMessage, esCanalPermitido, extractMessengerFormSubmission } from '../utils/system_message_filter.js';
import { getOwnerKeyByPageId, getPageMatrixEntry, getQueueTagByPageId, getSmartViewTagsByPageId, getProveedorTagByPageId, esParPaginaProveedorValido, esProveedorPermitidoEnPagina } from '../config/page_matrix.js';
import { resolveDefaultFormIdByPageId, resolveFormIdFieldId, resolveFormMetaById } from '../config/meta_forms.js';
import { recordAuditEvent } from '../services/audit_logger.js';
import { resolveCustomFieldIds, limpiarNombre, esNombreBasura } from '../services/dual_sync_service.js';
import { resolverSedeCamposDinamicos } from '../services/ghl_fields_map.js';
import { ghlFetch, GHL_HEADERS } from '../utils/ghl_http_client.js';
import { analyzeSymptoms, extractShippingData, buildVtigerSource, buildOrigenDeContacto, resolveLeadProvider, resolveExplicitProviderFromMetaText, resolveLeadSede, resolveLeadChannel, inferTreatmentFromCampaignOrUtm, isValidMetaAdId, isAdsetCandidate } from './nlp_symptom_engine.js';
import { extraerAdIdDeMensaje, extraerAdIdDeMensajes, extraerPageIdDeMensaje, extraerPsidDeMensajes, extraerPsidDeContacto, resolverAdId } from '../services/ad_id_resolver.js';
import { yaAtendido, marcarAtendido } from '../services/lead_activity_memory.js';
import { getMetaReferralByPsid } from '../services/meta_referral_store.js';
import { isContextualDuplicate } from './fuzzy_matcher.js';
import { findVTigerContact } from '../services/vtiger_api_service.js';
import { learningBrain } from '../services/learning_brain.js';
import { buildSanitizedCommercialFields, evaluateCommercialTruth } from '../domain/commercial_engine.js';
import { etiquetaCanal, etiquetaProveedor, etiquetaSede, etiquetaPagina, etiquetaProducto, aplicarContratoEtiquetas, canalVtigerDesdeTag, TAGS_ESTADO } from '../domain/ghl_tags.js';
import { syncUnifiedPipelineOpportunity } from '../services/ghl_opportunity_service.js';
import { getMetaAdDetails, getMetaFormDetails, findMetaLeadByPhoneForPage } from '../services/meta_api_service.js';
import { buildSmsDndGuard } from '../utils/geo_phone_sanitizer.js';

const { apiKey, locationId } = GHL_CONFIG;

// [BLINDAJE ANTI-MERGE GHL — AD ID]
// Cuando un lead escribe desde un anuncio y minutos después da su teléfono, GHL fusiona
// el contacto nuevo con una ficha vieja y borra `attributionSource` (dejando `ID de Anuncio`
// vacío). Guardamos 24h el último `ad_id` válido por `conversationId` y `psid` para
// recuperarlo al instante en el re-ruteo posterior a la fusión.
const MERGE_SAFE_AD_TTL_MS = 24 * 60 * 60 * 1000;
const mergeSafeAdIdCache = new Map();

function rememberMergeSafeAdId({ convIds = [], psid = null, adId = null } = {}) {
  if (!adId || !isValidMetaAdId(adId)) return;
  const cleanAd = String(adId).trim();
  const now = Date.now();
  if (mergeSafeAdIdCache.size > 5000) {
    for (const [k, v] of mergeSafeAdIdCache.entries()) {
      if ((now - v.ts) > MERGE_SAFE_AD_TTL_MS) mergeSafeAdIdCache.delete(k);
    }
    if (mergeSafeAdIdCache.size > 5000) mergeSafeAdIdCache.clear();
  }
  const entry = { adId: cleanAd, ts: now };
  for (const cid of convIds) {
    if (cid) mergeSafeAdIdCache.set(`conv:${cid}`, entry);
  }
  if (psid) mergeSafeAdIdCache.set(`psid:${psid}`, entry);
}

function recallMergeSafeAdId({ convIds = [], psid = null } = {}) {
  const now = Date.now();
  const keys = [
    ...convIds.filter(Boolean).map(cid => `conv:${cid}`),
    ...(psid ? [`psid:${psid}`] : [])
  ];
  for (const k of keys) {
    const entry = mergeSafeAdIdCache.get(k);
    if (!entry) continue;
    if ((now - entry.ts) <= MERGE_SAFE_AD_TTL_MS) return entry.adId;
    mergeSafeAdIdCache.delete(k);
  }
  return null;
}

/**
 * Save Process: Inyecta una Nota Histórica en el perfil de GHL ante un nuevo toque o cambio de pauta
 */
export function buildAdHistoryNoteBody({
  dateStr,
  newAdId,
  oldAdId,
  oldAdDate,
  previousSede,
  previousCampaign,
  previousTreatment,
  campaign,
  pageName,
  clickCount,
  source,
  treatment,
  isDoubleAdEntry = false,
  isGraceExpired = true,
  isMudanzaDeSede = false
}) {
  const formattedDate = dateStr || new Date().toLocaleString('es-PE', { timeZone: 'America/Lima' });
  const isDiffAd = Boolean(oldAdId && oldAdId !== 'Ninguna previa' && oldAdId !== 'Ninguna previa (Orgánico)' && oldAdId !== newAdId);
  const noteTitle = isDiffAd
    ? `[SAVE PROCESS: REINGRESO POR NUEVO ANUNCIO / CAMPAÑA DIFERENTE]`
    : (isDoubleAdEntry ? `[SAVE PROCESS: REINGRESO DE PAUTA / DOBLE INGRESO PUBLICITARIO]` : `[SAVE PROCESS: Ruteo y Diagnostico de Pauta]`);

  let interaccionText = `Clic #${clickCount || 1}`;
  if (isDiffAd || isDoubleAdEntry) {
    const datePart = oldAdDate ? `  ${oldAdDate}` : '';
    let contextPart = '';
    if (isMudanzaDeSede || previousSede === 'OTRA SEDE') {
      contextPart = '  (OTRA SEDE)';
    } else {
      const cleanPrevSede = previousSede || 'PALACIOS';
      const campSnippet = previousCampaign ? ` - ${previousCampaign.substring(0, 32)}` : '';
      const cleanTreatment = (previousTreatment && previousTreatment !== 'General') ? ` - ${previousTreatment}` : (previousTreatment ? ` - ${previousTreatment}` : '');
      contextPart = `  (${cleanPrevSede}${campSnippet}${cleanTreatment})`;
    }
    const vigenciaPart = ` ("${isGraceExpired ? 'tiempo de gracia expirado' : 'vigencia activa'}")`;
    
    const adLabel = isDiffAd
      ? `Anuncio / Campaña Previa: ${oldAdId}`
      : `Anuncio: ${newAdId}`;

    interaccionText = `DOBLE INGRESO PUBLICITARIO - ${adLabel}${datePart}${contextPart}${vigenciaPart}`;
  } else if (!oldAdId || oldAdId.includes('Orgánico')) {
    interaccionText = `1er Ingreso Publicitario tras Tráfico Orgánico`;
  }

  const estadoPautaText = isDiffAd
    ? `ACTUALIZADO (Ad ID y Origen renovados por nuevo anuncio)`
    : (isDoubleAdEntry ? `ACTUALIZADO (Reingreso de pauta detectado - Nuevo clic Meta)` : (newAdId ? `VINCULADO (Ad ID y Origen asignados)` : `ORGÁNICO (Sin costo publicitario)`));

  return `${noteTitle}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
- Fecha: ${formattedDate} (EST)
- Origen/Fuente Asignada: ${source || 'N/A'}
- Tratamiento Detectado: ${treatment || 'General'}
- Nuevo Ad ID: ${newAdId || 'Orgánico / Sin Ad'}
- Fanpage de Entrada: ${pageName || 'N/A'}
- Campaña Detectada: ${campaign || 'N/A'}
- Interacción: ${interaccionText}
- Estado de Pauta: ${estadoPautaText}
----------------------------------------
Powered by LOA Engine - Gabriel Loayza`;
}

const lastInjectedNoteTime = new Map();

export async function saveAdHistoryNote(contactId, params, options = {}) {
  // 1. Memoria rápida anti-loop (evita ráfagas repetidas en menos de 4 horas para el mismo contacto)
  const lastTime = lastInjectedNoteTime.get(contactId) || 0;
  if (Date.now() - lastTime < 4 * 60 * 60 * 1000) {
    console.log(`[Agente 4 Save Process] [GUARD] Nota ya inyectada hace menos de 4h en memoria para ${contactId}. Omitiendo.`);
    return null;
  }

  const targetHeaders = options.headers || getGhlHeaders({ locationId: options.locationId || locationId });
  const noteUrl = `https://services.leadconnectorhq.com/contacts/${contactId}/notes`;

  // 2. Verificación en GHL: Consultar notas recientes para no duplicar si el proceso se reinicia
  try {
    const checkRes = await fetchWithRetry(noteUrl, { headers: targetHeaders });
    if (checkRes.status === 200) {
      const notesData = await checkRes.json();
      const existingNotes = notesData.notes || [];
      const recentSaveProcessNote = existingNotes.find(n => {
        const body = n.body || '';
        if (!body.includes('[SAVE PROCESS:')) return false;
        const noteDate = new Date(n.dateAdded).getTime();
        return (Date.now() - noteDate) < (4 * 60 * 60 * 1000); // Menos de 4 horas
      });
      if (recentSaveProcessNote) {
        console.log(`[Agente 4 Save Process] [GUARD] Ya existe nota Save Process creada en GHL en las últimas 4h para ${contactId}. Omitiendo.`);
        lastInjectedNoteTime.set(contactId, Date.now());
        return null;
      }
    }
  } catch (checkErr) {
    // Continuar si falla la lectura previa
  }

  const noteBody = buildAdHistoryNoteBody(params);

  try {
    await fetchWithRetry(noteUrl, {
      method: 'POST',
      headers: targetHeaders,
      body: JSON.stringify({ body: noteBody })
    });
    lastInjectedNoteTime.set(contactId, Date.now());
    console.log(`[Agente 4 Save Process] [NOTE] Nota histórica inyectada para contacto ${contactId}`);
    return noteBody;
  } catch (err) {
    console.error(`[Agente 4 Save Process Error]:`, err.message);
    return null;
  }
}

/**
 * Save Process: Inyecta una Nota Histórica de MUDANZA DE SEDE AUTORIZADA en GHL
 */
export async function saveMudanzaHistoryNote(contactId, params = {}, options = {}) {
  // En la arquitectura multi-tenant de subcuentas aisladas, cada subcuenta es soberana
  // y la mudanza de sede no existe. Preservado como no-op seguro para retrocompatibilidad.
  return null;
}

const HEADERS = GHL_HEADERS;

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

let liveRateLimitBlockedUntil = 0;
let backgroundRateLimitBlockedUntil = 0;

// ==========================================================================
// [MEDIDOR DE COSTO POR CONTACTO — nivel 1]
// Responde con datos reales, no estimaciones, la pregunta:
// "¿cuánta cuota de API consume atender a UN contacto nuevo de nivel 1?".
// Cada llamada que sale del router pasa por `fetchWithRetry`, así que basta con
// contar ahí y comparar el total al entrar y al salir de cada ruteo. El resultado
// se publica en /api/health para poder planificar la cuota del día.
// ==========================================================================
let contadorLlamadasGhl = 0;
let llamadasAlIniciarRuteo = 0;
const costosRuteo = [];              // últimos ruteos medidos
const COSTOS_MAX = 50;
const estadisticasCosto = { ultimo: null, promedio: null, maximo: null, minimo: null, muestras: 0, ultimoContacto: null, ultimoTs: null };

// ==========================================================================
// [DETECTOR DE BUCLES — LA AUDITORÍA TÉCNICA QUE FALTABA]
// El defecto más grave del sistema (un bucle infinito que reprocesaba los mismos
// contactos cada 5 s y consumía ~13,300 llamadas/hora) NO aparecía en ninguna de las
// auditorías existentes: todas revisaban la EXACTITUD DE LOS DATOS (campos, ruteo,
// atribución), ninguna la SALUD DE LAS FUNCIONES. Este contador cierra ese hueco:
// registra cuántas veces se rutea cada contacto en una hora. Si un contacto se rutea
// decenas de veces, hay un bucle, y se ve de inmediato.
// ==========================================================================
const ruteosPorContacto = new Map();          // contactId -> { count, primera, ultima }
const VENTANA_BUCLES_MS = 60 * 60 * 1000;     // ventana de 1 hora

// [ORIGEN DE CADA RUTEO] Sin esto es imposible saber QUÉ proceso dispara el consumo:
// el contador por servicio agrupa TODAS las llamadas internas del router bajo
// "Agente 3", así que un pico puede venir del radar, del sync del día, de un curador
// o de un corrector, y todos se ven igual. Aquí se registra quién lo pidió.
let origenRuteoActual = 'desconocido';
const ruteosPorOrigen = new Map();            // origen -> { count, primera, ultima }
const contactosPorOrigen = new Map();         // origen -> Set(contactId)

// [ANTI-BUCLE — 17/10] Cooldown por CONTACTO (5 min), no solo por mensaje. El radar,
// el guardian, el webhook y el trabajo del día piden el MISMO contacto en ráfaga con
// timestamps ligeramente distintos: el `yaAtendido` (clave mensaje) no los atrapa y el
// contacto se re-enruta 3+ veces (BUCLE_DE_REPROCESO: 190 contactos, 78% desperdicio,
// y CONSUMO_EXCESIVO ~19k llamadas/h). Con este cooldown, un contacto se enruta COMO
// MÁXIMO una vez por ventana, sin importar quién lo pida.
const ultimoRuteoPorContacto = new Map();       // contactId -> ts del último ruteo
const COOLDOWN_RUTEO_MS = 5 * 60 * 1000;

function enCooldownDeRuteo(contactId) {
  const ahora = Date.now();
  const ultimo = ultimoRuteoPorContacto.get(contactId) || 0;
  if (ahora - ultimo < COOLDOWN_RUTEO_MS) return true;
  ultimoRuteoPorContacto.set(contactId, ahora);
  return false;
}

// [FIX 29/10 — COOLDOWN ANTI-BUCLE PARA PROCESOS DE FONDO (30 min)]
// El curador/guardián/limpiador/trabajo-del-día re-seleccionan los mismos contactos
// porque NUESTRA propia escritura mueve `date_updated` (y el barrido histórico re-sweep).
// Un cooldown de 5 min solo frenaba la velocidad, no la re-selección: el bucle "lento"
// volvía (1 ruteo cada 5 min = 12/hora). Con 30 min se corta el bucle lento: un proceso
// de fondo solo puede re-tocar un contacto 2 veces por hora. El N1 (webhook/radar) NO
// entra aquí y sigue en tiempo real.
const ORIGENES_FONDO = new Set([
  'curador-bidireccional', 'guardian-bandejas', 'limpiador-bandejas',
  'trabajo-del-dia', 'curador-estandar', 'day-sync'
]);
const ultimoRuteoFondo = new Map();            // contactId -> timestamp
// [PRIORIDAD N1 — FIX 2026-11-26] El fondo (curador/guardián/limpiador/trabajo-del-día)
// curaba ~480 contactos/h (una vez cada 60 min cada uno) y disparaba 92k llamadas de
// Nivel 2 (55% del consumo). Con 4 h, el fondo re-toca cada contacto 4x menos y deja
// la cuota al Nivel 1 (radar/webhook), que NO entra en este cooldown.
const COOLDOWN_FONDO_MS = 4 * 60 * 60 * 1000;   // 4 horas (prioridad al Nivel 1)

function estaEnCooldownFondo(contactId) {
  const ts = ultimoRuteoFondo.get(contactId) || 0;
  if (Date.now() - ts < COOLDOWN_FONDO_MS) return true;
  ultimoRuteoFondo.set(contactId, Date.now());
  if (ultimoRuteoFondo.size > 8000) {
    const corte = Date.now() - COOLDOWN_FONDO_MS;
    for (const [id, t] of ultimoRuteoFondo) if (t < corte) ultimoRuteoFondo.delete(id);
  }
  return false;
}

// [WEBHOOK COOLDOWN — 60s] El webhook se dispara por CUALQUIER escritura (backfill N2,
// tags, CF). Sin cooldown, una campaña de backfill satura el motor: cada write genera
// un ruteo completo. Con 60s, un contacto se rutea por webhook COMO MÁXIMO 1 vez/min.
const ultimoWebhookPorContacto = new Map();
const COOLDOWN_WEBHOOK_MS = 60 * 1000;
function enCooldownWebhook(contactId) {
  const ahora = Date.now();
  const ultimo = ultimoWebhookPorContacto.get(contactId) || 0;
  if (ahora - ultimo < COOLDOWN_WEBHOOK_MS) return true;
  ultimoWebhookPorContacto.set(contactId, ahora);
  if (ultimoWebhookPorContacto.size > 12000) {
    const corte = ahora - COOLDOWN_WEBHOOK_MS;
    for (const [id, t] of ultimoWebhookPorContacto) if (t < corte) ultimoWebhookPorContacto.delete(id);
  }
  return false;
}

function contarRuteoDeContacto(contactId, origen = 'desconocido') {
  const ahora = Date.now();
  const reg = ruteosPorContacto.get(contactId);
  if (!reg || (ahora - reg.primera) > VENTANA_BUCLES_MS) {
    ruteosPorContacto.set(contactId, { count: 1, primera: ahora, ultima: ahora });
  } else {
    reg.count++;
    reg.ultima = ahora;
  }

  // Conteo por origen: permite responder "quién consume" sin adivinar.
  const ro = ruteosPorOrigen.get(origen);
  if (!ro || (ahora - ro.primera) > VENTANA_BUCLES_MS) {
    ruteosPorOrigen.set(origen, { count: 1, primera: ahora, ultima: ahora });
    contactosPorOrigen.set(origen, new Set([contactId]));
  } else {
    ro.count++;
    ro.ultima = ahora;
    contactosPorOrigen.get(origen)?.add(contactId);
  }

  // Poda oportunista para que los mapas no crezcan sin control.
  if (ruteosPorContacto.size > 5000) {
    for (const [id, r] of ruteosPorContacto) {
      if ((ahora - r.ultima) > VENTANA_BUCLES_MS) ruteosPorContacto.delete(id);
    }
  }
}

/**
 * Diagnóstico de reprocesamiento: cuántos contactos se rutearon más de una vez en la
 * última hora y cuáles fueron los peores. Un valor alto delata un bucle.
 */
export function getReprocesos(umbralVeces = 3) {
  const ahora = Date.now();
  const vigentes = [...ruteosPorContacto.entries()].filter(([, r]) => (ahora - r.ultima) <= VENTANA_BUCLES_MS);
  const repetidos = vigentes.filter(([, r]) => r.count > 1);
  const bucle = vigentes.filter(([, r]) => r.count >= umbralVeces);

  const ruteosTotales = vigentes.reduce((a, [, r]) => a + r.count, 0);
  const contactosUnicos = vigentes.length;
  const desperdicioPct = ruteosTotales > 0
    ? Math.round(((ruteosTotales - contactosUnicos) / ruteosTotales) * 1000) / 10
    : 0;

  const peores = bucle
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 15)
    .map(([id, r]) => ({
      contactId: id,
      ruteos: r.count,
      minutosActivo: Math.round((r.ultima - r.primera) / 60000),
      ultimoRuteo: new Date(r.ultima).toISOString()
    }));

  return {
    ventanaMin: 60,
    contactosUnicos,
    ruteosTotales,
    contactosRepetidos: repetidos.length,
    contactosEnBucle: bucle.length,
    desperdicioPct,
    // [QUIÉN CONSUME] Desglose por proceso que pidió el ruteo. Es la respuesta
    // directa a "de dónde viene el consumo" cuando el contador por servicio agrupa
    // todo bajo "Agente 3".
    porOrigen: [...ruteosPorOrigen.entries()]
      .filter(([, r]) => (ahora - r.ultima) <= VENTANA_BUCLES_MS)
      .map(([origen, r]) => ({
        origen,
        ruteos: r.count,
        contactosUnicos: contactosPorOrigen.get(origen)?.size || 0,
        minutosActivo: Math.max(1, Math.round((r.ultima - r.primera) / 60000)),
        ruteosPorHora: Math.round(r.count / Math.max(1, (r.ultima - r.primera) / 3600000))
      }))
      .sort((a, b) => b.ruteosPorHora - a.ruteosPorHora),
    veredicto: bucle.length === 0
      ? '🟢 SIN BUCLES: ningún contacto se rutea en exceso.'
      : (desperdicioPct > 50
        ? '🔴 BUCLE PROBABLE: más de la mitad de los ruteos son repeticiones sobre los mismos contactos.'
        : '🟡 REINTENTOS ALTOS: hay contactos ruteados varias veces; revisar la causa.'),
    peores
  };
}

function registrarCostoRuteo(contactId) {
  const costo = contadorLlamadasGhl - llamadasAlIniciarRuteo;
  if (costo <= 0) return;           // rutas abortadas antes de llamar (no ensucian la media)
  contarRuteoDeContacto(contactId, origenRuteoActual);
  costosRuteo.push(costo);
  if (costosRuteo.length > COSTOS_MAX) costosRuteo.shift();
  estadisticasCosto.ultimo = costo;
  estadisticasCosto.ultimoContacto = contactId;
  estadisticasCosto.ultimoTs = new Date().toISOString();
  estadisticasCosto.muestras++;
  estadisticasCosto.promedio = Math.round((costosRuteo.reduce((a, b) => a + b, 0) / costosRuteo.length) * 10) / 10;
  estadisticasCosto.maximo = Math.max(...costosRuteo);
  estadisticasCosto.minimo = Math.min(...costosRuteo);
}

/** Estadísticas del costo de atender un contacto de nivel 1 (para /api/health). */
export function getCostoRuteo() {
  return { ...estadisticasCosto, llamadasTotalesRouter: contadorLlamadasGhl };
}

// fetchWithRetry ahora es un wrapper delgado sobre ghlFetch (centralizado en ghl_http_client.js)
async function fetchWithRetry(url, options, attempt = 1, _isLive = false) {
  contadorLlamadasGhl++;
  return ghlFetch(url, options, attempt, 'Agente 3');
}

// Mapa para controlar reintentos por delay de indexación
const indexingRetries = new Map();

// LOCK POR CONTACTO: Evita que el Radar y el Reverse Sync hagan PUT simultáneo al mismo contacto
const contactLocks = new Set();
const MAX_LOCK_WAIT_MS = 15000; // Máximo 15 segundos esperando un lock

async function acquireContactLock(contactId) {
  const start = Date.now();
  while (contactLocks.has(contactId)) {
    if (Date.now() - start > MAX_LOCK_WAIT_MS) {
      console.warn(`[Lock Guard] [WARN] Lock timeout para ${contactId}. Forzando liberación.`);
      contactLocks.delete(contactId);
      break;
    }
    await sleep(200);
  }
  contactLocks.add(contactId);
}

function releaseContactLock(contactId) {
  contactLocks.delete(contactId);
}

// Exportar para que vtiger_sync_agent.js también use el mismo lock
export { acquireContactLock, releaseContactLock };

/**
 * Agente 3: Chat Router
 * Evalúa los últimos mensajes de un contacto para enrutar el chat a la sede correcta,
 * aplicando una regla "Anti-Vivazos" (cooldown de 24 horas) para evitar rebotes entre oficinas.
 */
export async function routeChatByContact(contactId, isLive = false, isDryRun = false, options = {}) {
  await acquireContactLock(contactId);
  // Punto de partida del medidor de costo (llamadas a GHL que consumirá este ruteo).
  llamadasAlIniciarRuteo = contadorLlamadasGhl;
  // Quién pidió este ruteo (radar, day-sync, webhook, curador...). Se refleja en
  // /api/auditoria/tecnica para saber de dónde viene el consumo.
  origenRuteoActual = options.origen || 'desconocido';
  // [SOSTENIBILIDAD CUOTA] La actividad se marca como atendida en el FINALLY, incluso
  // si el ruteo falla a mitad de camino. Antes solo se marcaba al terminar bien (PUT
  // exitoso / sin cambios), y un fallo dejaba el contacto sin marca: los 5 procesos de
  // fondo lo volvían a seleccionar -> BUCLE_DE_REPROCESO y cuota quemada.
  let actividadMs = 0;
  // [FIX 2026-11-26 — P1 AUDITORÍA] Solo se marca "atendido" cuando el ruteo llegó a
  // concluir (contacto al día o PUT aplicado). Si un gate cortó antes (p.ej. conversación
  // aún no indexada), NO se marca y el radar/webhook lo reintenta hasta etiquetarlo.
  let ruteoConcluido = false;
  try {
    // ========================================================================
    // [ARMONIZADOR — SALIDA TEMPRANA SIN COSTO]
    // Si quien llama YA nos dice la fecha del último mensaje del lead y esa
    // actividad ya fue atendida (por este u otro proceso), se sale de inmediato
    // sin gastar NI UNA llamada. Así da igual que el radar, el curador, el
    // guardián y el trabajo del día pidan el mismo contacto: el mensaje se atiende
    // UNA sola vez.
    // ========================================================================
    const mensajeMsEntrante = Number(options.mensajeMs) || 0;
    // [FIX 29/10] Cooldown anti-bucle de 30 min para TODO proceso de fondo: si ya se
    // ruteó hace < 30 min, se salta (corta el bucle lento). El N1 (webhook/radar) NO
    // está en ORIGENES_FONDO y sigue en tiempo real.
    if (!isDryRun && ORIGENES_FONDO.has(origenRuteoActual) && estaEnCooldownFondo(contactId)) {
      return 'UNCHANGED';
    }
    if (!isDryRun && mensajeMsEntrante > 0 && yaAtendido(contactId, mensajeMsEntrante)) {
      console.log(`[Agente 3] [ARMONIZADOR] ${contactId} ya fue atendido para esta actividad (${origenRuteoActual}). Sin llamadas.`);
      // [FIX 2026-11-26 — ANTI-BUCLE] Salida definitiva: refrescar la marca.
      ruteoConcluido = true;
      return 'UNCHANGED';
    }
    // [WEBHOOK COOLDOWN] El webhook (disparado por el backfill o por nuestra propia
    // escritura) no re-rutea el mismo contacto más de 1 vez/min: corta el bucle de
    // escritura->webhook->escritura que satura la cuota.
    if (!isDryRun && origenRuteoActual === 'webhook' && enCooldownWebhook(contactId)) {
      console.log(`[Agente 3] [WEBHOOK-COOLDOWN] ${contactId} en cooldown de webhook. Se omite.`);
      return 'UNCHANGED';
    }
    // [19/10 HOTFIX — LATENCIA N1] El dueño (Nivel 1) se asigna SIN cooldown. Antes el
    // cooldown de 5 min estaba AQUÍ: si el radar ya había tocado el contacto, el webhook
    // con el PAGE_ID quedaba en cooldown y el dueño NO se asignaba durante 2-4 min.
    // El cooldown anti-bucle se movió al Nivel 2 (vTiger / enriquecimiento).

    console.log(`[Agente 3] Analizando ruteo para el contacto ${contactId}... (Live: ${isLive}, DryRun: ${isDryRun})`);

    let activeLocationId = options.locationId || SEDES_GATEWAY.PALACIOS.ghl.locationId;
    let activeHeaders = options.headers || getGhlHeaders({ locationId: activeLocationId, sede: options.sede });

    // [SEDE GATEWAY] Resolución del contexto de subcuenta y bloqueo de sedes no registradas.
    // ARQUITECTURA DESCENTRALIZADA: no existe cuenta central; una ubicación desconocida
    // se rechaza en lugar de enrutarse contra la subcuenta de Palacios.
    const activeContext = resolveSedeContext({ locationId: activeLocationId });
    if (activeContext?.isUnresolved) {
      console.warn(`[Agente 3] [SEDE-UNRESOLVED] Ubicación ${activeLocationId} no pertenece a ninguna sede registrada. Ruteo abortado (fail-safe).`);
      return 'UNCHANGED';
    }

    // [CONFIG GUARD] Sede sin PIT/locationId cargado: no se emite tráfico externo.
    if (activeContext && activeContext.isConfigured === false) {
      console.warn(`[Agente 3] [SEDE-NO-CONFIGURADA] La sede ${activeContext.sedeId} no tiene credenciales cargadas. Ruteo diferido.`);
      return 'RETRY';
    }

    // 1. Cargar contacto de GHL UNA SOLA VEZ con detección y fallback de subcuenta (Palacios <-> Benavides)
    let contactRes = await fetchWithRetry(`https://services.leadconnectorhq.com/contacts/${contactId}`, { headers: activeHeaders }, 1, isLive);

    if (contactRes.status === 403 || contactRes.status === 404) {
      const otrasSedes = Object.values(SEDES_GATEWAY).filter(
        s => s?.ghl?.locationId && s?.ghl?.apiKey && s.ghl.locationId !== activeLocationId
      );
      for (const altSede of otrasSedes) {
        const altLocId = altSede.ghl.locationId;
        const altHeaders = getGhlHeaders({ locationId: altLocId });
        const altRes = await fetchWithRetry(`https://services.leadconnectorhq.com/contacts/${contactId}`, { headers: altHeaders }, 1, isLive);
        if (altRes.status === 200) {
          contactRes = altRes;
          activeLocationId = altLocId;
          activeHeaders = altHeaders;
          console.log(`[Agente 3] [MULTI-SEDE] Contacto ${contactId} resuelto en subcuenta ${altSede.sedeId} (${activeLocationId})`);
          break;
        }
      }
    }

    if (contactRes.status !== 200) {
      console.log(`[Agente 3] No se pudo obtener el contacto ${contactId}. Status: ${contactRes.status}`);
      if (contactRes.status >= 500) return 'RETRY';
      return;
    }

    const contactData = await contactRes.json();
    const contact = contactData.contact || contactData;
    if (contact.locationId && contact.locationId !== activeLocationId) {
      activeLocationId = contact.locationId;
      activeHeaders = getGhlHeaders({ locationId: activeLocationId });
    }

    // Etiquetas actuales del contacto. No bloqueamos de forma ciega por 'sms-enviado':
    // si hoy el contacto vuelve por Facebook (Messenger o Lead Ads), debe re-etiquetarse
    // para las vistas inteligentes de redes sin borrar su etiqueta protegida 'sms-enviado'.
    // Los mensajes reales de SMS / WSP se omiten más abajo según el transporte del chat (#L710).
    const contactTagsRaw = (contact.tags || []).map(t => String(t).toLowerCase());

    // 2. Obtener la conversación del contacto
    const convUrl = `https://services.leadconnectorhq.com/conversations/search?locationId=${activeLocationId}&contactId=${contactId}`;
    const convRes = await fetchWithRetry(convUrl, { headers: activeHeaders }, 1, isLive);
    
    let allMessages = [];
    let fbMessages = [];
    // [CANAL REAL] Tipo del transporte del mensaje mas reciente, segun GHL.
    // Necesario para no asumir 'FB-MSGR' cuando el mensaje llego por SMS/Twilio.
    let latestMessageTransport = '';

    if (convRes.status === 200) {
      const convData = await convRes.json();
      const conversations = convData.conversations || [];
      
      if (conversations.length > 0) {
        // [FIX MISMO DÍA — MULTI-ATRIBUCIÓN] Recorrer TODAS las conversaciones (no solo
        // la primera). Un lead que entra por 2 anuncios de campañas distintas el MISMO
        // DÍA genera 2 conversaciones: si solo se lee la primera, el ad_id de la SEGUNDA
        // interacción se pierde y el origen queda atascado en el primer anuncio.
        const limiteConvs = Math.min(conversations.length, isLive ? 2 : 5);
        const fetchPromises = [];
        for (let ci = 0; ci < limiteConvs; ci++) {
          const conv = conversations[ci];
          if (!conv?.id) continue;
          const msgUrl = `https://services.leadconnectorhq.com/conversations/${conv.id}/messages?locationId=${activeLocationId}&limit=20`;
          fetchPromises.push(
            fetchWithRetry(msgUrl, { headers: activeHeaders }, 1, isLive)
              .then(res => res.status === 200 ? res.json() : null)
              .then(data => data?.messages?.messages || [])
              .catch(() => [])
          );
        }
        const results = await Promise.all(fetchPromises);
        const todasMsgs = results.flat();

        allMessages = todasMsgs.sort((a, b) => new Date(b.dateAdded).getTime() - new Date(a.dateAdded).getTime());

        for (const m of allMessages) {
          // [EXTRACCION SISTEMATICA] El Ad ID se extrae SIEMPRE, aunque el mensaje
          // no traiga page id. DEFECTO CORREGIDO: antes la lectura del Ad ID estaba
          // DENTRO de `if (pageId)`, asi que un anuncio de WhatsApp/Instagram o un
          // referido sin `fromPageId` perdia el ID por completo y el lead quedaba
          // como ORGANICO aunque en Meta Business Suite tuviera su ID.
          const pageId = extraerPageIdDeMensaje(m);
          const adIdMsg = extraerAdIdDeMensaje(m);
          if (pageId || adIdMsg) {
            fbMessages.push({
              id: m.id,
              pageId: pageId ? String(pageId) : null,
              direction: m.direction || null,
              timestamp: new Date(m.dateAdded).getTime(),
              dateStr: m.dateAdded,
              adId: adIdMsg || null
            });
          }
        }
        fbMessages.sort((a, b) => b.timestamp - a.timestamp);
        // El transporte del mensaje mas reciente dicta el canal real.
        const newestAny = allMessages[0];
        latestMessageTransport = String(newestAny?.messageType || newestAny?.type || '').trim();
      } else {
        console.log(`[Agente 3] [FAST-PATH] Sin conversaciones indexadas aún para ${contactId}. Procesando y asignando directamente por subcuenta (${activeLocationId}).`);
      }
    } else {
      console.log(`[Agente 3] [FAST-PATH] Conversaciones no disponibles (Status ${convRes.status}). Ruteando directamente por subcuenta.`);
    }

    // ========================================================================
    // [ARMONIZADOR — SEGUNDA SALIDA, YA CON LA EVIDENCIA REAL]
    // Cuando quien llama NO nos dijo la fecha del mensaje, aquí ya la tenemos
    // (recién leímos las conversaciones). Si esa actividad ya fue atendida por
    // cualquier otro proceso, se corta AQUÍ: se ahorran las llamadas caras que
    // siguen (vTiger, búsqueda por nombre, PUT, etiquetas, nota).
    // ========================================================================
    const mensajeRealMs = allMessages.length > 0
      ? Math.max(...allMessages.map(m => new Date(m.dateAdded || 0).getTime()).filter(Number.isFinite))
      : 0;
    actividadMs = mensajeMsEntrante || mensajeRealMs || 0;
    // [FIX 2026-11-26 — GARANTIZAR ETIQUETA] El armonizador bloqueaba contactos
    // marcados como "atendidos" AUNQUE no tuvieran `prov-*` (p.ej. una pasada vieja
    // que corrió antes de capturar la página). Así quedaban atrapados sin etiqueta
    // para siempre. Ahora solo se salta si el contacto YA tiene proveedor asignado.
    const contactTagsLow = (contact.tags || []).map(t => String(t).trim().toLowerCase());
    const provTagsLow = contactTagsLow.filter(t => t.startsWith('prov-'));
    const pagTagsLow = contactTagsLow.filter(t => t.startsWith('pagina-'));
    const tieneContaminacionPagProv =
      pagTagsLow.length === 1 &&
      provTagsLow.length === 1 &&
      !esParPaginaProveedorValido(pagTagsLow[0], provTagsLow[0]);
    const tieneDuplicadoFamilia =
      provTagsLow.length > 1 ||
      pagTagsLow.length > 1 ||
      contactTagsLow.filter(t => t.startsWith('canal-')).length > 1 ||
      contactTagsLow.filter(t => t.startsWith('producto-')).length > 1;
    const tieneDuenoIndebidoEnMeta = Boolean(contact.assignedTo) && fbMessages.length > 0;
    const tieneProvEnContacto = provTagsLow.length > 0;
    // [RESCATE DE AD ID EN ARMONIZADOR] Si el contacto ya fue marcado como atendido
    // pero quedó SIN ID de Anuncio en sus campos y el respaldo en memoria (Agente 4)
    // ya tiene su Ad ID por PSID, permitimos el re-ruteo para hidratar el Ad ID y UTMs.
    const psidArmonizador = extraerPsidDeMensajes(allMessages) || extraerPsidDeContacto(contact);
    const refEnRespaldo = psidArmonizador ? getMetaReferralByPsid(psidArmonizador) : null;
    let tieneAdIdRecuperableEnRespaldo = false;
    if (refEnRespaldo?.adId && isValidMetaAdId(refEnRespaldo.adId)) {
      let armFields = resolveSedeCustomFields({ locationId: activeLocationId });
      if (activeContext && !activeContext.customFields) {
        try {
          const din = await resolverSedeCamposDinamicos(activeLocationId, activeHeaders);
          if (din && Object.keys(din).length > 0) armFields = din;
        } catch { /* fallback estático */ }
      }
      const tieneAdIdValidoEnContacto = (contact.customFields || []).some(
        f => (f.id === armFields?.idAnuncio || f.id === armFields?.adIdAlt) && isValidMetaAdId(f.value ?? f.field_value)
      );
      tieneAdIdRecuperableEnRespaldo = !tieneAdIdValidoEnContacto;
    }
    if (!isDryRun && !tieneDuplicadoFamilia && !tieneContaminacionPagProv && !tieneDuenoIndebidoEnMeta && !tieneAdIdRecuperableEnRespaldo && yaAtendido(contactId, actividadMs) && tieneProvEnContacto) {
      console.log(`[Agente 3] [ARMONIZADOR] ${contactId} ya atendido para la actividad ${new Date(actividadMs || 0).toISOString()} (${origenRuteoActual}). Se evita el resto del trabajo.`);
      // [FIX 2026-11-26 — ANTI-BUCLE] Ya está atendido Y etiquetado: es una salida
      // definitiva, se refresca la marca para que el radar no lo re-seleccione.
      ruteoConcluido = true;
      return 'UNCHANGED';
    }

    // ==========================================================================
    // [EARLY DROP] FILTRO DE MENSAJES DE SISTEMA / TRANSACCIONALES
    // ==========================================================================
    // INCIDENTE QUE ORIGINA ESTE FILTRO: un SMS con un código OTP de WhatsApp
    // ("Your WhatsApp code: 825-319") disparó todo el pipeline y creó un contacto
    // fantasma, una Oportunidad y una Tarjeta Forense con atribución FALSA.
    //
    // Los mensajes automatizados NO son leads. Se descartan AQUÍ, antes de
    // cualquier escritura en GHL, y el contacto queda intacto. Este es el punto
    // único por el que pasa todo ruteo (radar en vivo, webhooks y curación), por
    // lo que la defensa cubre todos los caminos de entrada.
    const ultimoEntrante = Array.isArray(allMessages)
      ? allMessages.find(m => m.direction === 'inbound' && m.body)
      : null;
    if (ultimoEntrante) {
      const sys = detectSystemMessage(ultimoEntrante.body);
      if (sys.isSystem) {
        console.log(`[Agente 3] [EARLY-DROP] Mensaje de sistema descartado (${sys.matched}). El contacto ${contactId} NO se procesa: cero mutaciones en GHL.`);
        recordAuditEvent({
          type: 'SYSTEM_MESSAGE_DROPPED',
          severity: 'info',
          contactId,
          locationId: activeLocationId,
          matched: sys.matched,
          bodyPreview: String(ultimoEntrante.body).slice(0, 60)
        });
        // Salida definitiva para esa actividad: evita re-seleccionar el mismo OTP en bucle
        ruteoConcluido = true;
        return 'SKIPPED_SYSTEM_MESSAGE';
      }
    }

    // [ARMONIZADOR POR ÚLTIMO MENSAJE ENTRANTE] Si el llamador (ej. webhook limpiador-bandejas)
    // no trajo `mensajeMs` y el último mensaje ENTRANTЕ del lead ya fue atendido, y el contacto
    // ya porta sus 4 etiquetas del contrato, cortamos aquí sin tocar Meta, vTiger ni PUT.
    const newestInboundMs = ultimoEntrante?.dateAdded ? new Date(ultimoEntrante.dateAdded).getTime() : 0;
    if (newestInboundMs > actividadMs) actividadMs = newestInboundMs;
    if (!isDryRun && !tieneDuplicadoFamilia && !tieneContaminacionPagProv && !tieneDuenoIndebidoEnMeta && !tieneAdIdRecuperableEnRespaldo && mensajeMsEntrante === 0 && newestInboundMs > 0 && yaAtendido(contactId, newestInboundMs)) {
      const tiene4 = contactTagsLow.filter(t => t.startsWith('prov-')).length === 1
        && contactTagsLow.filter(t => t.startsWith('pagina-')).length === 1
        && contactTagsLow.filter(t => t.startsWith('canal-')).length === 1
        && contactTagsLow.filter(t => t.startsWith('producto-')).length === 1;
      if (tiene4) {
        ruteoConcluido = true;
        return 'UNCHANGED';
      }
    }

    let targetPageId = null;
    let targetPageName = null;
    // Priorizar SIEMPRE el mensaje ENTRANTE (inbound) más reciente que traiga pageId real:
    // evita perder la página si fbMessages[0] vino con pageId=null y evita que un mensaje
    // saliente automático de otra fanpage pise la página donde escribió hoy el cliente.
    const newestMsg = fbMessages.find(m => m.pageId && m.direction === 'inbound')
      || fbMessages.find(m => m.pageId)
      || null;

    if (newestMsg) {
      // El mensaje más reciente dicta a qué página acaba de escribir el usuario
      targetPageId = newestMsg.pageId;
      targetPageName = FB_PAGE_ID_MAP[targetPageId];
    }

    // Fallback: Si no se determinó por mensaje de Facebook, verificar si el contacto ya tiene etiquetas pagina-* o slug de fanpage.
    if (!targetPageName) {
      const tags = (contact.tags || []).map(t => String(t).toLowerCase().trim());
      const slugificar = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      for (const [pId, pName] of Object.entries(FB_PAGE_ID_MAP)) {
        const slug = slugificar(pName);
        if (slug && (tags.includes(`pagina-${slug}`) || tags.includes(slug))) {
          targetPageId = pId;
          targetPageName = pName;
          break;
        }
      }
    }

    // [PROCEDENCIA REAL vs CONTEXTO DE SUBCUENTA]
    let hasRealFanpage = Boolean(targetPageId || targetPageName);

    // [FORMULARIO META — DETECCIÓN Y RESOLUCIÓN TEMPRANA]
    const hasRealPageFromMsg = Boolean(newestMsg?.pageId);
    const msgrFormInfo = extractMessengerFormSubmission(allMessages);
    const permitAttrFormByMsg = !hasRealPageFromMsg || msgrFormInfo.isFormMessage;
    const attrFormId = contact.lastAttributionSource?.formId
      || contact.attributionSource?.formId
      || (Array.isArray(contact.attributions) ? [...contact.attributions].reverse().find(a => a?.formId)?.formId : null);
    const formClipoFieldId = resolveFormIdFieldId({ locationId: activeLocationId });
    const cfFormIdEntry = formClipoFieldId && Array.isArray(contact.customFields)
      ? contact.customFields.find(f => f?.id === formClipoFieldId)
      : null;
    const cfFormIdVal = String(cfFormIdEntry?.value ?? cfFormIdEntry?.field_value ?? '').trim();
    const hasFormChannelTag = (contact.tags || []).some(t => {
      const low = String(t).trim().toLowerCase();
      return low === 'canal-forms' || low === 'canal-messenger-form';
    });
    const isAutoFormLead = msgrFormInfo.isFormMessage
      || (permitAttrFormByMsg && Boolean(attrFormId))
      || (Boolean(cfFormIdVal) && allMessages.length === 0)
      || (hasFormChannelTag && allMessages.length === 0)
      || (permitAttrFormByMsg && Boolean((contact.tags || []).some(t => /^form-id-/i.test(String(t)))));

    let formMeta = null;
    const tagForm = (contact.tags || []).map(String).find(t => /^form-id-(\d+)$/i.test(t));
    const formIdEarlyRaw = (permitAttrFormByMsg ? attrFormId : null)
      || cfFormIdVal
      || (tagForm ? tagForm.replace(/^form-id-/i, '') : (msgrFormInfo.formId || ''));
    if (isAutoFormLead) {
      formMeta = resolveFormMetaById(formIdEarlyRaw);
      if (!formMeta && formIdEarlyRaw) {
        try {
          const liveForm = await Promise.race([
            getMetaFormDetails(formIdEarlyRaw, targetPageId),
            new Promise(r => setTimeout(() => r(null), 1200))
          ]);
          if (liveForm) {
            formMeta = {
              pageId: liveForm.pageId || targetPageId || null,
              pageName: liveForm.pageName || targetPageName || '',
              formName: liveForm.formName || '',
              padecimiento: inferTreatmentFromCampaignOrUtm(liveForm.formName || ''),
              proveedor: null
            };
          }
        } catch { /* no crítico */ }
      }
      if (!formMeta && targetPageId) {
        formMeta = resolveFormMetaById(resolveDefaultFormIdByPageId(targetPageId));
      }
      if (formMeta && hasRealPageFromMsg && targetPageId && formMeta.pageId && String(formMeta.pageId) !== String(targetPageId)) {
        console.log(`[Agente 3] [FORM-PAGE-SHIELD] ${contactId}: formMeta pertenece a ${formMeta.pageId}, pero el mensaje real viene de ${targetPageId}. Se descarta formMeta.`);
        formMeta = null;
      }
      if (formMeta) {
        if (formMeta.pageId) targetPageId = formMeta.pageId;
        if (formMeta.pageName) targetPageName = formMeta.pageName;
        if (targetPageId || targetPageName) hasRealFanpage = true;
      }
    }

    // [DIRECTIVA — 15/10] LOA Engine SOLO opera META (Facebook + Instagram). Los
    // transportes NO-Meta (SMS/Twilio, WhatsApp, Email) los gestiona el WORKFLOW
    // nativo de GHL. Hay que cortar AQUÍ, ANTES de fabricar fanpage y asignar dueño:
    // antes un SMS quedaba con fanpage INVENTADA y se le asignaba asesor por NOMBRE.
    const transportLimpio = String(latestMessageTransport || '').toLowerCase();
    // [CANAL-NO-META] Reconoce los `message_type` nativos de GHL, incluido
    // TYPE_CUSTOM_PROVIDER (WhatsApp) que antes no se detectaba y dejaba al WSP
    // caer a FB-MSGR/REDES. El canal se corta AQUÍ, antes de asignar dueño.
    if (/sms|twilio|whatsapp|wsp|type_custom_provider|custom[-_ ]?provider|waba|email|mail|type_email/.test(transportLimpio)) {
      console.log(`[Agente 3] [CANAL-NO-META] ${contactId} transporte '${latestMessageTransport}': lo gestiona el WF de GHL. Ruteo omitido (sin dueño ni etiquetas).`);
      // [FIX 2026-11-26 — ANTI-BUCLE] Es una salida DEFINITIVA (no es lead de Meta):
      // debe marcarse como atendida o el radar/curador lo reprocesan cada ciclo
      // (incidente medido: 1.717 ruteos/h con 51% de desperdicio y 57 en bucle).
      ruteoConcluido = true;
      return 'UNCHANGED';
    }

    // [BLINDAJE — 15/10] Sin evidencia de META (ni page id ni fanpage) y sin transporte
    // de Facebook/Instagram/formulario, el contacto NO es un lead de Meta: puede ser un
    // SMS/WSP o un comprador del backfill. NO se le asigna dueño ni etiquetas.
    // (Antes el `else` de la asignación lo tiraba a REDES 1 por defecto: el incidente
    // recurrente "se reasignó a REDES 1 y 2".)
    // [BLINDAJE SEGUNDO 0 — MESSENGER FORM PREMATURO]
    // Cuando entra un Messenger Form (ej. Noel Flores / Carlos Hernandez en Laboratorios Naturales BIO),
    // el webhook de GHL dispara en Segundo 0.2 ANTES de que GHL indexe la conversación (`allMessages = []`).
    // Si `isAutoFormLead` es true pero `hasRealFanpage` es false en los primeros 30s de vida del contacto,
    // esperamos 1.5s-4s (`return 'RETRY'`) para leer la página real del mensaje y no etiquetar a ciegas.
    if (!hasRealFanpage && allMessages.length === 0 && isAutoFormLead) {
      const edadMsForm = Date.now() - new Date(contact.dateAdded || 0).getTime();
      if (Number.isFinite(edadMsForm) && edadMsForm < 30 * 1000) {
        console.log(`[Agente 3] [FORM-PREMATURO-RETRY] ${contactId}: form detectado en Segundo 0 sin fanpage ni mensajes aún (${Math.round(edadMsForm / 1000)}s). Reintentando tras indexación GHL.`);
        return 'RETRY';
      }
    }

    const esTransporteMeta = /facebook|messenger|fb[-_ ]?msg|instagram|ig[-_ ]?dm|form|lead[-_ ]?ad/.test(transportLimpio);
    if (!hasRealFanpage && !esTransporteMeta && !isAutoFormLead) {
      // [FIX 2026-11-26 — P4 AUDITORÍA] Si AÚN no hay conversación indexada (el chat
      // acaba de entrar y GHL no la publicó), NO es un contacto "no-Meta": es un ruteo
      // PREMATURO. Se devuelve RETRY para que el radar lo reintente con la conversación
      // ya disponible, en vez de quemarlo como UNCHANGED sin etiquetas.
      if (allMessages.length === 0) {
        // Si ya pertenece a SMS/WSP y no tiene mensajes nuevos de Meta, omitir sin reintentos.
        if (contactTagsRaw.includes('sms-enviado') || contactTagsRaw.some(t => t === 'canal-sms' || t === 'canal-whatsapp')) {
          console.log(`[Agente 3] [CANAL-NO-META] ${contactId} sin mensajes Meta nuevos y marcado con SMS/WSP. Ruteo omitido.`);
          ruteoConcluido = true;
          return 'UNCHANGED';
        }
        // Si el contacto acaba de ser creado/sincronizado desde vTiger CRM (venta/teléfono)
        // y no tiene conversación de Meta, NO programar 4 min de reintentos buscando un chat inexistente.
        const esCreadoDesdeVtiger = /vtiger/i.test(String(contact.source || ''))
          || (Array.isArray(contact.customFields) && contact.customFields.some(f => /^12x\d+$/.test(String(f?.value ?? f?.field_value ?? '').trim())));
        if (esCreadoDesdeVtiger) {
          console.log(`[Agente 3] [ORIGEN-VTIGER-SIN-CHAT] ${contactId} proveniente de vTiger sin conversación Meta. Ruteo omitido sin reintentos.`);
          ruteoConcluido = true;
          return 'UNCHANGED';
        }
        // Reintentar SOLO durante los primeros 4 min de vida del contacto si aún no indexa Meta.
        // primeros 4 min de vida del contacto: es el margen real en que GHL indexa la
        // conversación. Pasado ese margen se cierra como salida definitiva. Con 10 min
        // + backoff de 90 s cada contacto se reintentaba ~7 veces y generaba el bucle
        // medido (44 contactos, sobre todo Roosevelt con conversación aún no indexada).
        const edadMsContacto = Date.now() - new Date(contact.dateAdded || 0).getTime();
        const RETRY_WINDOW_MS = 4 * 60 * 1000;
        const esNuevoAun = Number.isFinite(edadMsContacto) && edadMsContacto < RETRY_WINDOW_MS;
        if (esNuevoAun) {
          console.log(`[Agente 3] [SIN-EVIDENCIA-META-PREMATURO] ${contactId}: conversación aún no indexada (${Math.round(edadMsContacto/60000)}m). Se reintentará.`);
          return 'RETRY';
        }
        console.log(`[Agente 3] [SIN-EVIDENCIA-META-SIN-CONV] ${contactId}: sin conversación tras 4 min. Se cierra sin etiquetas.`);
        ruteoConcluido = true;
        return 'UNCHANGED';
      }
      console.log(`[Agente 3] [SIN-EVIDENCIA-META] ${contactId} sin fanpage ni transporte Meta ('${latestMessageTransport || 'vacio'}'): NO se asigna dueño ni etiquetas.`);
      recordAuditEvent({
        type: 'ROUTEO_SIN_EVIDENCIA_META',
        severity: 'info',
        contactId,
        locationId: activeLocationId,
        transporte: latestMessageTransport || 'vacio',
        origen: origenRuteoActual
      });
      // [FIX 2026-11-26 — ANTI-BUCLE] Salida DEFINITIVA con conversación confirmada:
      // si no se marca, el radar lo reintenta en cada ciclo indefinidamente.
      ruteoConcluido = true;
      return 'UNCHANGED';
    }

    // Resolver Sede Actual: la subcuenta física define la soberanía hermética
    const subaccountSede = Object.values(SEDES_GATEWAY).find(s => s?.ghl?.locationId === activeLocationId)?.sedeId
      || (activeLocationId === SEDES_GATEWAY.BENAVIDES.ghl.locationId ? 'BENAVIDES' : 'PALACIOS');

    // [FIX — página por defecto POR SEDE] Antes toda sede sin fanpage caía en
    // "Naturales BioNatural" (página de Palacios), lo que marcaba leads de Piura y
    // Roosevelt como "fanpage no mapeada (Naturales BioNatural)" y ensuciaba la
    // revisión de ruteo. Ahora cada sede usa su propia página por defecto.
    if (!targetPageName) {
      const DEFAULT_PAGE_BY_SEDE = {
        PALACIOS: 'Naturales BioNatural',
        BENAVIDES: 'Naturales Bio Corp',
        ROOSEVELT: 'Bio Naturales',
        PIURA: 'Natural Bio'
      };
      targetPageName = DEFAULT_PAGE_BY_SEDE[subaccountSede] || 'Naturales BioNatural';
    }

    let currentSedeName = resolveLeadSede({
      pageId: targetPageId,
      pageName: hasRealFanpage ? targetPageName : ''
    }) || subaccountSede;

    // Hermetismo de Subcuenta: la subcuenta física prima sobre cualquier heurística
    if (subaccountSede && currentSedeName !== subaccountSede) {
      console.warn(`[Agente 3] [SEDE-SHIELD] Desalineación corregida: lead en subcuenta ${subaccountSede} intentó resolver como ${currentSedeName}. Fijando a ${subaccountSede}.`);
      currentSedeName = subaccountSede;
    }
    if (!hasRealFanpage) {
      console.log(`[Agente 3] [PROCEDENCIA] Sin evidencia de fanpage de Meta (transporte: ${latestMessageTransport || 'desconocido'}). Sede operativa: ${currentSedeName}. No se atribuye proveedor de pauta.`);
    }

    // [FORMULARIO META] `isAutoFormLead` y `formMeta` ya se resolvieron ARRIBA
    // (antes de los gates). Un formulario queda SIN DUEÑO y en cola-forms.

    // Determinar a qué asesor le corresponde esta página (por Sede, Page ID o por Nombre de Fanpage)
    let targetAdvisorId = null;
    let targetAdvisorName = null;
    // [AUDITORIA DE RUTEO] Motivo por el que la asignacion NO se pudo confirmar con
    // evidencia de Meta. Si queda con valor, el contacto se etiqueta "revisar-ruteo"
    // para que sea auditable (antes la asignacion fallida era silenciosa).
    let routingReviewReason = null;

    const resolvedSede = resolveSedeContext({ pageId: targetPageId, sede: currentSedeName, locationId: activeLocationId });
    if (resolvedSede && resolvedSede.users) {
      // [REGLA ÚNICA — 27/11] EL DUEÑO ES EL PROVEEDOR.
      // Antes había dos columnas (proveedor y dueño) que se contradecían y una rama
      // `sinDueno` que mandaba a Cola Forms páginas que sí tenían proveedor.
      // Ahora la matriz solo declara `proveedor` y el dueño se deriva de él:
      //   ERNESTO → ERNESTO · IN_HOUSE → IN_HOUSE · CLICK2RING → CLICK2RING · EN CASA G → EN CASA G
      // (En GHL el `assignedTo` sigue en null: el trabajo se ordena por etiquetas.)
      const pageEntry = getPageMatrixEntry(targetPageId);
      // [INICIATIVAS — 27/11] El `canal` declarado en la matriz dice qué iniciativa
      // corre cada página. Se usa como RESPALDO cuando no hay mensaje (un lead de
      // FORMULARIO no tiene conversación: sin esto quedaba sin página y en revisión).
      if (pageEntry?.canal && !hasRealFanpage) {
        hasRealFanpage = true;
        if (!targetPageName) targetPageName = pageEntry.pageName;
      }
      // Solo se omite el ruteo para canales que NO son Meta (WSP nativo/GHL), no para
      // FORM: los formularios sí se etiquetan (prov-* + pagina-*).
      if (pageEntry?.canal && pageEntry.canal !== 'FB-MSGR' && pageEntry.canal !== 'FORM') {
        console.log(`[Agente 3] [PAGINA-NO-META] ${contactId} página ${targetPageName || targetPageId} es canal ${pageEntry.canal}: lo gestiona el WF de GHL.`);
        return 'UNCHANGED';
      }
      if (isAutoFormLead) {
        // Un formulario Lead Ads no va a una persona: va a Cola Forms.
        console.log(`[Agente 3] [FORM-COLA] ${contactId} es formulario Lead Ads en página ${targetPageName || targetPageId}: Cola Forms.`);
        targetAdvisorId = null;
        targetAdvisorName = 'Cola Forms';
      } else {
        targetAdvisorId = null;
        targetAdvisorName = pageEntry?.proveedor || 'Sin proveedor';
        if (!hasRealFanpage) {
          routingReviewReason = 'sin evidencia de fanpage de Meta';
        } else if (!pageEntry) {
          routingReviewReason = `fanpage no mapeada (${targetPageName || targetPageId})`;
        }
      }
    }

    // ==================================================================
    // [FALLBACK CONTEXTUAL SEGURO — SOLO ASESORES DE LA MISMA SUBCUENTA]
    //
    // DEFECTO ANTERIOR (afectaba a ROOSEVELT y PIURA): el fallback tenia un
    // `else` que asignaba el asesor de PALACIOS (ERNESTO) a CUALQUIER sede que
    // no fuera Benavides. Es decir, un lead de Roosevelt o Piura quedaba
    // asignado a un asesor de OTRA subcuenta: una fuga entre sedes.
    //
    // Ahora se toman SOLO los asesores de la subcuenta activa. Si la sede no
    // tiene asesores configurados, NO se asigna uno ajeno: queda para revision.
    // ==================================================================
    if (!targetAdvisorId && targetAdvisorName !== 'Cola Forms') {
      const sedeActual = Object.values(SEDES_GATEWAY)
        .find(s => s?.ghl?.locationId === activeLocationId);
      const asesoresPropios = sedeActual?.users
        ? Object.values(sedeActual.users).filter(u => u?.id)
        : [];
      if (asesoresPropios.length > 0) {
        // [FIX 27/11 — "REVISAR-RUTEO" EN CADA LEAD NUEVO]
        // Antes se asignaba el PRIMER asesor de la sede y se marcaba
        // "asignado por defecto al primer asesor de la sede". Pero más abajo el
        // payload fuerza `assignedTo = null` (el N1 trabaja por ETIQUETAS), así que
        // la asignación no llegaba nunca a GHL: lo ÚNICO que quedaba era la etiqueta
        // `revisar-ruteo` en TODOS los leads de Messenger sin teléfono.
        // Ahora no se asigna a nadie y NO se marca revisión: si la página, el
        // proveedor y el canal están resueltos, el lead está bien etiquetado.
        targetAdvisorId = null;
        targetAdvisorName = 'Sin dueño (etiquetas)';
      } else {
        routingReviewReason = `sede ${currentSedeName} sin asesores configurados`;
        console.warn(`[Agente 3] [RUTEO] ${currentSedeName} no tiene asesores configurados: no se asigna un asesor de otra subcuenta.`);
      }
    }

    // ==================================================================
    // [BLINDAJE MULTI-SEDE GENÉRICO]
    // El asesor asignado DEBE pertenecer a la subcuenta activa. Antes este
    // guard solo cubria BENAVIDES y PALACIOS: Roosevelt y Piura quedaban sin
    // proteccion. Ahora se aplica a las 4 sedes por locationId.
    // ==================================================================
    {
      const sedeActual = Object.values(SEDES_GATEWAY)
        .find(s => s?.ghl?.locationId === activeLocationId);
      const asesoresValidos = sedeActual?.users
        ? Object.values(sedeActual.users).filter(u => u?.id)
        : [];
      if (targetAdvisorId && asesoresValidos.length > 0
          && !asesoresValidos.some(u => u.id === targetAdvisorId)) {
        console.warn(`[Agente 3] [GUARD] Prevenida asignacion de asesor ajeno (${targetAdvisorId}) en ${currentSedeName}. Corrigiendo a ${asesoresValidos[0].name}.`);
        targetAdvisorId = asesoresValidos[0].id;
        targetAdvisorName = asesoresValidos[0].name;
        routingReviewReason = 'asesor de otra subcuenta prevenido por el guard';
      }
    }

    // [FIX 27/11 — CORTE POR "SIN ASESOR"] Antes, si no se resolvía un asesor para la
    // página, el ruteo se ABORTABA aquí (`return`). Eso era coherente cuando el N1
    // asignaba dueños; hoy el dueño se fuerza a null y el trabajo es por ETIQUETAS:
    // abortar dejaba al lead SIN canal, SIN proveedor y SIN página (el defecto que
    // rompía las vistas del equipo de redes). Se deja constancia y se continúa.
    if (!targetAdvisorId && !targetAdvisorName) {
      console.log(`[Agente 3] [SIN-PROVEEDOR] ${contactId}: página ${targetPageName || targetPageId || '(sin página)'} sin proveedor resuelto. Se etiqueta igual.`);
      targetAdvisorName = 'Sin proveedor';
    }

    indexingRetries.delete(contactId); // Limpiar reintentos en caso de éxito

    const existingTags = (contact.tags || []).map(t => String(t).toLowerCase());
    const isCustomerWon = existingTags.includes('cliente-comprador') || existingTags.includes('venta-cerrada');

    // 4. MULTI-SEDE INDEPENDIENTE: OMISIÓN DE TIEMPO DE GRACIA ARTIFICIAL
    // Cada sede opera como entidad independiente en su propia subcuenta.
    // Se detecta si existió toque en otra fanpage previa con fines de auditoría forense,
    // pero sin abortar el procesamiento ni bloquear la asignación legítima.
    let expiredGraceMsg = null;
    let expiredTimeDiffHours = 0;

    if (newestMsg && fbMessages.length > 1) {
      for (const msg of fbMessages) {
        if (msg.pageId !== targetPageId) {
          const timeDiffHours = (newestMsg.timestamp - msg.timestamp) / (1000 * 60 * 60);
          expiredGraceMsg = msg;
          expiredTimeDiffHours = timeDiffHours;
          break;
        }
      }
    }

    // Custom Field IDs Oficiales Dinámicos por Subcuenta
    let sedeFields = resolveSedeCustomFields({ locationId: activeLocationId });
    // [FIX 28/10] Subcuenta standby (Roosevelt/Piura sin SEDE_CUSTOM_FIELDS estático):
    // resolver los IDs dinámicamente por nombre contra /customFields, en vez de caer
    // al fallback de Palacios (que escribía en campos equivocados de esas subcuentas).
    if (activeContext && !activeContext.customFields) {
      try {
        const dinamicos = await resolverSedeCamposDinamicos(activeLocationId, activeHeaders);
        if (dinamicos && Object.keys(dinamicos).length > 0) sedeFields = dinamicos;
      } catch { /* si falla el descubrimiento, se mantiene el fallback estático */ }
    }
    const ID_ANUNCIO_FIELD = sedeFields.idAnuncio;
    const AD_ID_ALT_FIELD = sedeFields.adIdAlt;
    const TRATAMIENTO_FIELD = sedeFields.tratamientoComprado;
    const VTIGER_NOTAS_FIELD = sedeFields.historialCompleto;
    const UTM_SOURCE_FIELD = sedeFields.utmSource;
    const UTM_MEDIUM_FIELD = sedeFields.utmMedium;
    const UTM_CAMPAIGN_FIELD = sedeFields.utmCampaign;
    const UTM_CONTENT_FIELD = sedeFields.utmContent;
    const UTM_TERM_FIELD = sedeFields.utmTerm;
    const ADSET_ID_FIELD = sedeFields.adsetId;
    const SEDE_ASIGNADA_FIELD = sedeFields.sedeAsignada;
    const ORIGEN_LEAD_FIELD = sedeFields.origenLead;
    const TIENE_TELEFONO_FIELD = sedeFields.tieneTelefono;
    const ULTIMA_INTERACCION_FIELD = sedeFields.ultimaInteraccion;
    const PROVEEDOR_FIELD = sedeFields.proveedor;
    // [AUDITORÍA 27/11 — CF FALTANTE EN N1] "Canal Captación" nunca lo escribía el
    // router: sólo el Nivel 2 (desde cf_3507). Resultado medido: cobertura ~0% en los
    // leads de Meta y la dimensión de canal dependía únicamente de la etiqueta.
    const CANAL_CAPTACION_FIELD = sedeFields.canalCaptacion;
    const PAGINA_ULTIMO_CHAT_FIELD = sedeFields.paginaUltimoChat || null;
    const CANAL_ULTIMO_CHAT_FIELD = sedeFields.canalUltimoChat || null;

    // [ATRIBUCION VISIBLE] Campos claros (Nombre del Anuncio / Campaña Meta / Conjunto).
    // Se resuelven POR NOMBRE (no estan en las tablas fijas por sede). Si aun no fueron
    // creados, la resolucion devuelve null y simplemente no se escriben (no es critico).
    const visFields = SEDE_ATTRIBUTION_VISIBLE_FIELDS[activeContext?.sedeId] || {};
    let NOMBRE_ANUNCIO_FIELD = visFields.nombreAnuncio || null;
    let CAMPANA_META_FIELD = visFields.campanaMeta || null;
    let CONJUNTO_ANUNCIOS_FIELD = visFields.conjuntoAnuncios || null;
    if (!NOMBRE_ANUNCIO_FIELD || !CAMPANA_META_FIELD || !CONJUNTO_ANUNCIOS_FIELD) {
      try {
        const atribucionIds = await resolveCustomFieldIds(activeLocationId, getGhlHeaders({ locationId: activeLocationId }));
        NOMBRE_ANUNCIO_FIELD = NOMBRE_ANUNCIO_FIELD || atribucionIds.nombreAnuncio || null;
        CAMPANA_META_FIELD = CAMPANA_META_FIELD || atribucionIds.campanaMeta || null;
        CONJUNTO_ANUNCIOS_FIELD = CONJUNTO_ANUNCIOS_FIELD || atribucionIds.conjuntoAnuncios || null;
      } catch { /* sin campos claros: se omite la escritura, no rompe el flujo */ }
    }

    const existingCustomFields = contact.customFields || [];
    const rawCurrentAdId = existingCustomFields.find(f => (f.id === ID_ANUNCIO_FIELD || f.id === AD_ID_ALT_FIELD) && f.value)?.value;
    const currentAdId = isValidMetaAdId(rawCurrentAdId) ? String(rawCurrentAdId).trim() : null;
    const currentTratamiento = existingCustomFields.find(f => f.id === TRATAMIENTO_FIELD && f.value)?.value;
    const currentVtigerNota = existingCustomFields.find(f => f.id === VTIGER_NOTAS_FIELD && f.value)?.value;

 // A. FRESHNESS FIRST: DETECCIÓN DEL AD ID, ADSET (CONJUNTO DE ANUNCIOS), CAMPAÑA Y UTMS
    let latestAdId = null;
    let latestCampaign = null;
    let latestMedium = null;
    let latestAdSetName = null;

    // 1. Referral del mensaje (prioridad máxima para Ad ID). Se usa el resolutor
    //    SISTEMATICO: busca el ID en cualquier canal y en cualquier clave del
    //    metadata (Messenger, WhatsApp, Instagram, ads_context_data...), en vez de
    //    4 rutas fijas que dejaban fuera los formatos no previstos.
    const deMensajes = extraerAdIdDeMensajes(allMessages);
    if (deMensajes.adId) {
      latestAdId = deMensajes.adId;
      console.log(`[Agente 3] [AD-ID] Resuelto desde referral del mensaje (${deMensajes.fecha || 'sin fecha'}): ${latestAdId}`);
    }

    // [BLINDAJE ANTI-ATRIBUCIÓN HISTÓRICA EN REINGRESOS — 15/12]
    // Si el contacto fue creado hace >24h respecto a su mensaje entrante de hoy y
    // `lastAttributionSource` llegó SIN adId ni campaña nueva (ej. sessionSource='Social media',
    // adId=null), NO se debe reciclar `attributionSource` / `attributions` / `currentAdId` /
    // `contact.source` de meses atrás: eso pisaba la fanpage y el padecimiento del día.
    const latestInboundMsg = allMessages.find(m => m?.direction === 'inbound' && m?.dateAdded);
    const latestInboundTs = latestInboundMsg ? Date.parse(latestInboundMsg.dateAdded) : NaN;
    const contactCreatedTs = contact?.dateAdded ? Date.parse(contact.dateAdded) : NaN;
    const lastAttr = contact?.lastAttributionSource || null;
    const lastAttrTienePauta = Boolean(
      lastAttr && (
        isValidMetaAdId(lastAttr.utmAdId || lastAttr.adId) ||
        lastAttr.utmCampaign || lastAttr.campaign || lastAttr.utmMedium || lastAttr.adsetName || lastAttr.adSetName
      )
    );
    const prevPaginaTags = (contact?.tags || [])
      .map(t => String(t || '').trim().toLowerCase())
      .filter(t => t.startsWith('pagina-'));
    const prevProvTags = (contact?.tags || [])
      .map(t => String(t || '').trim().toLowerCase())
      .filter(t => t.startsWith('prov-'));
    const provPrevioIncompatible = Boolean(
      hasRealFanpage &&
      targetPageId &&
      prevProvTags.some(pt => !esProveedorPermitidoEnPagina(targetPageId, pt))
    );
    const nuevaPaginaTag = hasRealFanpage && targetPageName ? etiquetaPagina(targetPageName) : null;
    const cambioDeFanpage = Boolean(
      (nuevaPaginaTag && prevPaginaTags.length > 0 && !prevPaginaTags.includes(nuevaPaginaTag)) ||
      provPrevioIncompatible
    );
    const esReingresoMayor24h = Boolean(
      Number.isFinite(latestInboundTs) &&
      Number.isFinite(contactCreatedTs) &&
      (latestInboundTs - contactCreatedTs) > 24 * 60 * 60 * 1000
    );
    const esReingresoSinAtribucionNueva = Boolean(
      !deMensajes.adId && (
        cambioDeFanpage ||
        (esReingresoMayor24h && (!lastAttr || !lastAttrTienePauta))
      )
    );
    if (esReingresoSinAtribucionNueva) {
      console.log(`[Agente 3] [REINGRESO-LIMPIO] ${contactId}: ${cambioDeFanpage ? `cambio de fanpage (${prevPaginaTags.join(',')} -> ${nuevaPaginaTag})` : 'reingreso (>24h) sin pauta nueva'}; se descarta atribución histórica.`);
    }

    // [EL RESPALDO CLAVE — SEGUNDO 0-1 DE AGENT 4]
    // Si GHL no trajo el referral en el mensaje, consultamos inmediatamente el almacén
    // de respaldo capturado de Meta en Segundo 0 por PSID (incluido pSid de GHL) o Fanpage.
    const psidParaCache = extraerPsidDeMensajes(allMessages) || extraerPsidDeContacto(contact);
    const convIdsParaCache = [...new Set(allMessages.map(m => m?.conversationId).filter(Boolean))];
    if (!latestAdId) {
      const contactoParaAd = cambioDeFanpage
        ? { ...contact, lastAttributionSource: null, attributionSource: null, attributions: [] }
        : (esReingresoSinAtribucionNueva ? { ...contact, attributionSource: null, attributions: [] } : contact);
      const resAd = resolverAdId({
        mensajes: allMessages,
        contacto: contactoParaAd,
        adIdActual: esReingresoSinAtribucionNueva ? null : currentAdId,
        psid: psidParaCache,
        pageId: targetPageId
      });
      if (resAd.adId) {
        latestAdId = resAd.adId;
        console.log(`[Agente 3] [RESPALDO-META] Ad ID resuelto desde ${resAd.fuente} (${resAd.evidencia}): ${latestAdId}`);
      } else {
        const cachedAdId = recallMergeSafeAdId({ convIds: convIdsParaCache, psid: psidParaCache });
        if (cachedAdId && !cambioDeFanpage) {
          latestAdId = cachedAdId;
          console.log(`[Agente 3] [MERGE-SHIELD] Ad ID recuperado tras fusión GHL: ${latestAdId}`);
        }
      }
    }

    // 2. Recopilar todas las fuentes de atribución disponibles en GHL ordenadas por recencia
    const attributionSources = [];
    if (contact.lastAttributionSource && !cambioDeFanpage) {
      attributionSources.push(contact.lastAttributionSource);
    }
    if (!esReingresoSinAtribucionNueva) {
      if (contact.attributions && Array.isArray(contact.attributions)) {
        attributionSources.push(...[...contact.attributions].reverse());
      }
      if (contact.attributionSource) attributionSources.push(contact.attributionSource);
    }

    // [ATRIBUCIÓN MÁS RECIENTE] Helper para todo lo que refleja la interacción ACTUAL
    // (tratamiento, pauta pagada, canal). Evita caer en el PRIMER toque (attributionSource)
    // cuando el lead re-engaña el mismo día por otra campaña.
    const attrReciente = contact.lastAttributionSource || contact.attributionSource || null;

    for (const attr of attributionSources) {
      if (!attr) continue;

      // Ad ID
      const rawAttrId = attr.utmAdId || attr.adId;
      if (!latestAdId && isValidMetaAdId(rawAttrId)) latestAdId = String(rawAttrId).trim();

      // Campaña
      if (!latestCampaign && (attr.utmCampaign || attr.campaign)) {
        latestCampaign = attr.utmCampaign || attr.campaign;
      }

      // Medium
      if (!latestMedium && attr.utmMedium) {
        latestMedium = attr.utmMedium;
      }

 // Detección de Nombre de Conjunto de Anuncios (AdSet Name)
      // Meta Ads / GHL puede almacenar el AdSet en utmMedium, utmTerm, utmContent o adsetName
      if (!latestAdSetName) {
        if (isAdsetCandidate(attr.utmMedium)) {
          latestAdSetName = String(attr.utmMedium).trim();
        } else if (isAdsetCandidate(attr.utmTerm)) {
          latestAdSetName = String(attr.utmTerm).trim();
        } else if (isAdsetCandidate(attr.utmContent)) {
          latestAdSetName = String(attr.utmContent).trim();
        } else if (isAdsetCandidate(attr.adsetName || attr.adSetName)) {
          latestAdSetName = String(attr.adsetName || attr.adSetName).trim();
        }
      }
    }

    // Fallback de AdSet desde campos personalizados existentes si ya se guardó previamente
    // (omitido en reingresos sin pauta nueva para no reciclar el AdSet de meses atrás)
    if (!latestAdSetName && !esReingresoSinAtribucionNueva) {
      const existingAdset = existingCustomFields.find(f => (f.id === ADSET_ID_FIELD || f.id === UTM_TERM_FIELD) && f.value)?.value;
      if (isAdsetCandidate(existingAdset)) {
        latestAdSetName = String(existingAdset).trim();
      }
    }

 // B. ANÁLISIS INTELIGENTE DE SÍNTOMAS (NLP + LEARNING BRAIN) Y DATOS DE ENVÍO
    const combinedText = allMessages.map(m => m.body || '').join(' \n ');
    // [FIX 28/10 + 15/12] Para inferir el PADECIMIENTO usamos SOLO los mensajes ENTRANTES
    // recientes del cliente (últimos 5 inbound, del más nuevo al más viejo): así ni un
    // padecimiento viejo ni una plantilla saliente del bot (ej. "Nopal Natural") pisan
    // lo que el cliente pidió hoy (ej. "MUESTRA GRATIS POTENCIA").
    const inboundRecientesNLP = allMessages.filter(m => m?.direction === 'inbound').slice(0, 5);
    const textoRecienteNLP = (inboundRecientesNLP.length > 0 ? inboundRecientesNLP : allMessages.slice(0, 5))
      .map(m => m.body || '').join(' \n ');

    // [DETECCIÓN DE MENSAJE AUTOMÁTICO DE FORMULARIO DE META (EN MESSENGER O LEAD ADS)]
    // Usa el extractor unificado (`extractMessengerFormSubmission`) para inglés y español.
    let autoFormPhone = msgrFormInfo.phone || null;
    let autoFormFullName = msgrFormInfo.fullName || null;
    if (isAutoFormLead && !autoFormPhone) {
      const phoneMatch = combinedText.match(/(?:phone(?:\s*number)?|tel[eé]fono|n[uú]mero|celular)\s*:\s*([^\r\n]+)/i);
      if (phoneMatch) {
        const rawP = phoneMatch[1].replace(/\D/g, '');
        if (rawP.length === 10) autoFormPhone = `+1${rawP}`;
        else if (rawP.length === 11 && rawP.startsWith('1')) autoFormPhone = `+${rawP}`;
      }
    }
    if (isAutoFormLead && !autoFormFullName) {
      const nameMatch = combinedText.match(/(?:full\s*name|nombre\s*completo)\s*:\s*([^\r\n]+)/i);
      if (nameMatch) {
        autoFormFullName = nameMatch[1].trim();
      }
    }

    const shippingData = extractShippingData(combinedText, contact.phone || autoFormPhone);
    const effectivePhone = autoFormPhone || contact.phone || (shippingData?.hasPhone ? shippingData.phone : null);

    let vtigerTreatment = null;
    let vContact = null;
    // [19/10] El Nivel 2 (vTiger) tiene su PROPIO cooldown anti-bucle (5 min). No
    // retrasa el dueño (ya asignado arriba); solo evita re-consultar vTiger en ráfaga
    // por el radar/guardian/webhook. Sin teléfono → no hay Nivel 2 (el findVTiger ya
    // lo descarta, pero se evita incluso la llamada).
    const vTigerEnCooldown = !isDryRun && enCooldownDeRuteo(`vt:${contactId}`);
    try {
      if (!vTigerEnCooldown && effectivePhone) {
        // [FAST-PATH] En ruteo en vivo, proteger con timeout rápido para no demorar la entrega del chat
        // [FIX 2026-11-26 — P9] 2500ms → 900ms: el gate de vTiger tenía 9.4s de espera
        // media, así que 2.5s SIEMPRE cortaba y sólo añadía latencia pura a cada ruteo
        // con teléfono. Con 900ms se conserva el dato cuando vTiger responde rápido.
        vContact = await Promise.race([
          findVTigerContact({ ...contact, phone: effectivePhone }, currentSedeName),
          new Promise((_, reject) => setTimeout(() => reject(new Error('vTiger Timeout 900ms')), 900))
        ]).catch(err => {
          console.warn(`[Agente 3] [VTIGER-FAST-TIMEOUT] vTiger diferido para ${contactId}: ${err.message}`);
          return null;
        });
      }
      if (vContact) {
 // SEDE-SHIELD: Bloqueo total de contacto de otra sede (prioriza cf_3590 SEDE ACTUAL)
        const vSede = (vContact.cf_3590 || vContact.cf_3451 || '').toUpperCase().trim();
        const curSede = (currentSedeName || '').toUpperCase().trim();
        if (vSede && curSede && vSede !== curSede) {
          console.warn(`[Agente 3] [SEDE-SHIELD] Bloqueado match vTiger ${vContact.id} (Sede Actual: ${vSede}) para subcuenta de ${curSede}. Contacto invalidado.`);
          vContact = null;
        }
      }

      // ======================================================================
      // [N1 — "SE OBTUVO EL NÚMERO"] El momento crítico del Nivel 1.
      //
      // Hasta que el lead da su teléfono (o llega por formulario) NO hay nada que
      // buscar en el CRM. En cuanto el número aparece en el chat, ESE es el instante
      // para cruzar con vTiger:
      //   · si el número PERTENECE a un contacto del CRM → se traen sus datos y se
      //     llenan sus CF en GHL (esto es el "éxito de la sincronización");
      //   · si NO pertenece a nadie → es un lead NUEVO y no se hace nada
      //     (el motor jamás escribe en vTiger).
      //
      // El primer intento usa el fast-path de 900 ms (para no demorar el chat). Un
      // número recién obtenido ocurre UNA vez por contacto, así que aquí sí se
      // permite esperar más: se reintenta con 2.5 s y se deja constancia en auditoría.
      // ======================================================================
      const telefonoRecienObtenido = Boolean(
        (autoFormPhone && contact.phone !== autoFormPhone) ||
        (shippingData?.hasPhone && String(contact.phone || '') !== String(shippingData.phone || ''))
      );
      if (!vContact && telefonoRecienObtenido && effectivePhone && !vTigerEnCooldown) {
        try {
          const vc = await Promise.race([
            findVTigerContact({ ...contact, phone: effectivePhone }, currentSedeName),
            new Promise((_, reject) => setTimeout(() => reject(new Error('vTiger Timeout 2500ms')), 2500))
          ]);
          if (vc) {
            const vSedeNuevo = String(vc.cf_3590 || vc.cf_3451 || '').toUpperCase().trim();
            const curSedeNuevo = String(currentSedeName || '').toUpperCase().trim();
            if (!vSedeNuevo || !curSedeNuevo || vSedeNuevo === curSedeNuevo) {
              vContact = vc;
              recordAuditEvent({
                type: 'N1_NUMERO_MATCH_OK',
                severity: 'info',
                contactId,
                sede: currentSedeName,
                vTigerId: vc.id,
                compras: vc.spl_num_compras || 0,
                motivo: 'número obtenido en el chat'
              });
              console.log(`[Agente 3] [NUMERO-MATCH] ${contactId}: el número corresponde a vTiger ${vc.id} (${vc.spl_num_compras || 0} compras). Se llenan sus CF.`);
            } else {
              recordAuditEvent({ type: 'N1_NUMERO_MATCH_OTRA_SEDE', severity: 'warn', contactId, sede: currentSedeName, vTigerId: vc.id, sedeVtiger: vSedeNuevo });
              console.warn(`[Agente 3] [NUMERO-MATCH] ${contactId}: el número es de ${vSedeNuevo}, no de ${curSedeNuevo}. No se cruza.`);
            }
          } else {
            // Lead nuevo: no existe en el CRM. No se hace nada (no se crea en vTiger).
            recordAuditEvent({
              type: 'N1_NUMERO_SIN_MATCH',
              severity: 'info',
              contactId,
              sede: currentSedeName,
              motivo: 'lead nuevo: el número no existe en vTiger'
            });
          }
        } catch (err) {
          recordAuditEvent({ type: 'N1_NUMERO_MATCH_TIMEOUT', severity: 'warn', contactId, sede: currentSedeName, message: err.message });
          console.warn(`[Agente 3] [NUMERO-MATCH] ${contactId}: vTiger no respondió a tiempo (${err.message}). Se reintenta en el próximo ruteo.`);
        }
      }
      if (vContact) {
        const vCond = vContact.cf_2610 || '';
        vtigerTreatment = inferTreatmentFromCampaignOrUtm(vCond) || (vCond.length > 2 ? vCond : null);
        if (vtigerTreatment) {
          console.log(`[Agente 3] [VTIGER] Ground Truth vTiger para ${contact.id}: [${vtigerTreatment}]`);
          // [ANTI-CONTAMINACION DEL CEREBRO]
          // ANTES se pasaba `chatText: combinedText` (el transcript CRUDO de toda
          // la conversación). Eso enseñó asociaciones como `your -> Potencia` a
          // partir de un SMS transaccional en inglés, y luego TODO texto en
          // inglés se clasificaba como Potencia (atribución falsa).
          // El Cerebro aprende del GROUND TRUTH verificable (padecimiento de
          // vTiger + campaña), NO de texto libre de chat.
          learningBrain.learnFromVtigerSale({
            treatment: vtigerTreatment,
            chatText: '',
            campaignName: latestCampaign
          });
        }
 // RECUPERACIÓN DE META AD ID REAL DESDE VTIGER (cf_2850) — solo si NO es reingreso ni cambio de fanpage
        if (!esReingresoSinAtribucionNueva) {
          if (!latestAdId && isValidMetaAdId(vContact.cf_2850)) {
            latestAdId = String(vContact.cf_2850).trim();
            console.log(`[Agente 3] [VTIGER] Meta Ad ID recuperado desde vTiger (cf_2850): ${latestAdId}`);
          }
          if (!latestCampaign && vContact.cf_3472) {
            latestCampaign = vContact.cf_3472;
          }
        }
      }
    } catch (vErr) {
      // Continuar con NLP si vTiger no responde
    }

    const FORM_ID_FIELD_ID = resolveFormIdFieldId({ sede: currentSedeName, locationId: activeLocationId });
    const existingFormIdVal = FORM_ID_FIELD_ID
      ? (existingCustomFields.find(f => f.id === FORM_ID_FIELD_ID && f.value)?.value || null)
      : null;

    let leadgenMatch = null;
    let targetAdId = latestAdId || (esReingresoSinAtribucionNueva ? null : currentAdId) || null;
    let targetAdName = null;
    let adCreativeFormId = null;

    // Si viene de formulario (especialmente dentro de Messenger donde GHL deja adId/formId null)
    // y ya tenemos teléfono + página, consultamos el índice de leads de Meta (por teléfono E.164).
    if ((isAutoFormLead || msgrFormInfo.isFormMessage) && targetPageId && effectivePhone && (!targetAdId || !formIdEarlyRaw)) {
      leadgenMatch = await Promise.race([
        findMetaLeadByPhoneForPage({
          pageId: targetPageId,
          phone: effectivePhone,
          formIdHint: formIdEarlyRaw || existingFormIdVal || null,
          options: { sede: currentSedeName, pageId: targetPageId, locationId: activeLocationId }
        }),
        new Promise(r => setTimeout(() => r(null), 5000))
      ]).catch(() => null);

      if (leadgenMatch) {
        if (!latestAdId && isValidMetaAdId(leadgenMatch.adId)) {
          latestAdId = leadgenMatch.adId;
          targetAdId = leadgenMatch.adId;
        } else if (!targetAdId && isValidMetaAdId(leadgenMatch.adId)) {
          targetAdId = leadgenMatch.adId;
        }
        latestCampaign = leadgenMatch.campaignName || latestCampaign;
        latestAdSetName = leadgenMatch.adsetName || latestAdSetName;
        targetAdName = leadgenMatch.adName || targetAdName;
        if (!formMeta && leadgenMatch.formId) {
          formMeta = resolveFormMetaById(leadgenMatch.formId) || {
            pageId: targetPageId,
            pageName: targetPageName || '',
            formName: leadgenMatch.formName || '',
            padecimiento: inferTreatmentFromCampaignOrUtm(leadgenMatch.formName || ''),
            proveedor: null
          };
        }
        console.log(`[Agente 3] [META-LEAD-MATCH] ${contactId}: form_id=${leadgenMatch.formId || 'N/A'} | ad_id=${leadgenMatch.adId || 'N/A'} (llave teléfono)`);
      }
    }

    if (targetAdId && isValidMetaAdId(targetAdId)) {
      const metaDetails = await Promise.race([
        getMetaAdDetails(targetAdId, {
          sede: currentSedeName,
          pageId: targetPageId,
          locationId: activeLocationId
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Meta API Timeout 3500ms')), 3500))
      ]).catch(err => {
        console.warn(`[Agente 3] [META-FAST-TIMEOUT] Meta Ad Details diferido para ${targetAdId}: ${err.message}`);
        return null;
      });
      if (metaDetails) {
        latestCampaign = metaDetails.campaignName || latestCampaign;
        targetAdName = metaDetails.adName || metaDetails.creativeTitle || targetAdName;
        if (metaDetails.adsetName) {
          latestAdSetName = metaDetails.adsetName;
        }
        if (metaDetails.formId) {
          adCreativeFormId = metaDetails.formId;
        }
        console.log(`[Agente 3] [META] UTMs Actualizados en vivo desde Meta: Campaña [${latestCampaign}], AdSet [${latestAdSetName}], Ad [${targetAdName}]${adCreativeFormId ? `, Form [${adCreativeFormId}]` : ''}`);
      }
    }

    const nlpAnalysis = analyzeSymptoms(textoRecienteNLP, latestCampaign, latestMedium);

 // REGLA DE ORO CON OJOS Y CRÍTICA OPERATIVA:
    // 1. Prioridad Máxima: Dolencia explícita en el Nombre de Conjunto de Anuncios (AdSet / UTM Term)
    //    (ej: "TESTOSTERONA - ..." -> Potencia; "DIABETES - ..." -> Diabetes). Es el anuncio exacto que clicó hoy.
    // 2. Prioridad Chat / NLP: Síntomas o palabras clave en el chat de hoy (ej: "MUESTRA GRATIS POTENCIA", "pajarito").
    // 3. Prioridad Otros UTMs: Creativo, medium, campaña.
    // 4. Fallback CRM vTiger: la dolencia histórica SOLO como último recurso (sin pauta/chat activo).
    // [FIX 28/10] Click2Ring maneja DOS tratamientos (Diabetes y Testosterona->Potencia):
    // NO se fuerza 'Potencia' por fanpage; el padecimiento sale del adset/campaña.
    const adsetInferredTreatment = inferTreatmentFromCampaignOrUtm(latestAdSetName);

    const utmInferredTreatment = inferTreatmentFromCampaignOrUtm(targetAdName) ||
                                  inferTreatmentFromCampaignOrUtm(latestMedium) ||
                                  inferTreatmentFromCampaignOrUtm(latestCampaign) ||
                                  inferTreatmentFromCampaignOrUtm(attrReciente?.campaign) ||
                                  inferTreatmentFromCampaignOrUtm(attrReciente?.utmContent);

    let targetTratamiento = adsetInferredTreatment;
    if (!targetTratamiento) {
      targetTratamiento = nlpAnalysis.primaryTreatment;
    }
    if (!targetTratamiento) {
      targetTratamiento = utmInferredTreatment || vtigerTreatment || currentTratamiento;
    }

    // Detección de pauta pagada (usada tanto en triage como en resolución de proveedor)
    const checkIsPaidAd = (adId) => Boolean(
      (adId && isValidMetaAdId(adId)) ||
      latestAdSetName ||
      attrReciente?.sessionSource === 'Paid Social' ||
      attrReciente?.utmMedium === 'cpc' ||
      attrReciente?.utmMedium === 'paid' ||
      latestMedium === 'cpc' ||
      latestMedium === 'paid'
    );
    let isPaidAd = checkIsPaidAd(targetAdId);

    // [TRIAGE - SIN CLASIFICAR]
    // REGLA DE NEGOCIO: si el lead entra SIN Ad ID y SIN palabras clave de
    // dolencia identificables, NO se le atribuye producto ni proveedor. Antes
    // caía en 'General' y ese valor se usaba igual para armar el origen,
    // atribuyendo métricas falsas a proveedores de pauta.
    if (!targetTratamiento) {
      const sinEvidenciaDePauta = !isPaidAd && !targetAdId;
      targetTratamiento = UNKNOWN_TREATMENT;
      if (sinEvidenciaDePauta) {
        console.log(`[Agente 3] [TRIAGE] Lead sin Ad ID y sin dolencia identificable. Clasificado como ${UNKNOWN_TREATMENT} (sin atribución de producto).`);
      }
    }
    // Normalización final al vocabulario canónico (incluye el estado de triage).
    targetTratamiento = normalizeTreatmentOrUnknown(targetTratamiento);
    let targetVtigerNota = currentVtigerNota || null;
    let duplicateCount = 1;

 // E. Penalización Automática de Falsos Positivos en el Cerebro:
    if ((contact.tags || []).includes('producto-artritis') && targetTratamiento !== 'Artritis') {
      learningBrain.penalizeAssociation({
        phrase: combinedText.slice(0, 100),
        incorrectTreatment: 'Artritis',
        correctTreatment: targetTratamiento
      });
    }

 // C. FUZZY MATCHING FORENSE (Deduplicación Contextual de Historial — solo si falta Ad ID o Tratamiento)
    const phoneParaDedupe = String(contact.phone || '').replace(/\D/g, '');
    if ((!targetAdId || !targetTratamiento || targetTratamiento === UNKNOWN_TREATMENT) && phoneParaDedupe.length >= 7) {
      try {
        const searchRes = await fetchWithRetry(`https://services.leadconnectorhq.com/contacts/?locationId=${activeLocationId}&query=${phoneParaDedupe.slice(-10)}`, { headers: activeHeaders }, 1, isLive);
        if (searchRes.status === 200) {
          const sData = await searchRes.json();
          const matches = (sData.contacts || []).filter(c => c.id !== contact.id);

          for (const m of matches) {
            // Solo heredar notas o tratamientos si comparten teléfono confirmado o coincidencia geográfica
            if (isContextualDuplicate(contact, m, 0.90)) {
              const hasPhoneMatch = Boolean(contact.phone && m.phone && contact.phone.replace(/\D/g,'').slice(-10) === m.phone.replace(/\D/g,'').slice(-10));
              if (hasPhoneMatch) {
                duplicateCount++;
                const mCF = m.customFields || [];
                const vN = mCF.find(f => f.id === VTIGER_NOTAS_FIELD && f.value);
                const aId = mCF.find(f => (f.id === ID_ANUNCIO_FIELD || f.id === AD_ID_ALT_FIELD) && f.value);
                const trat = mCF.find(f => f.id === TRATAMIENTO_FIELD && f.value);
                const attrA = (m.attributions || []).find(a => a.utmAdId || a.adId);

                const candidateAId = aId?.value || attrA?.utmAdId || attrA?.adId;
                if (!targetAdId && isValidMetaAdId(candidateAId)) targetAdId = String(candidateAId).trim();
                if (!targetTratamiento && trat) targetTratamiento = trat.value;
              }
            }
          }
        }
      } catch (err) {
        console.error(`[Agente 3 Dedupe-Telefono Error]:`, err.message);
      }
    }

 // D. PREPARACIÓN DE FUENTE ESTILO VTIGER: [SEDE]-[PROVEEDOR]-[CANAL]-[TRATAMIENTO]
    // Actualizar estado de pauta tras el fuzzy matching
    isPaidAd = checkIsPaidAd(targetAdId);

    let targetProvider = resolveLeadProvider({
      pageId: targetPageId,
      // [ATRIBUCION LIMPIA] Si no hay evidencia real de fanpage, NO se pasa el
      // nombre fabricado: así el proveedor sale por la vía legítima (pauta
      // explícita o IN_HOUSE) y nunca por una página inventada.
      pageName: hasRealFanpage ? targetPageName : '',
      campaignName: latestCampaign,
      adsetName: latestAdSetName,
      adName: targetAdName,
      isPaidAd,
      existingSource: esReingresoSinAtribucionNueva ? '' : contact.source
    });

    // Override para Lead Ads cuando campaña/adset no especificaron proveedor o tratamiento
    const hayProvEnCampanaActual = Boolean(
      resolveExplicitProviderFromMetaText(`${latestCampaign || ''} ${latestAdSetName || ''} ${targetAdName || ''}`)
    );
    if (isAutoFormLead && formMeta) {
      if (formMeta.proveedor && !hayProvEnCampanaActual) targetProvider = formMeta.proveedor;
      if (formMeta.padecimiento && !adsetInferredTreatment) {
        targetTratamiento = normalizeTreatmentOrUnknown(formMeta.padecimiento);
      }
    }

 // [AFINAMIENTO POR PROVEEDOR — SOLO SI LA PAGINA NO FUE CONFIRMADA]
    // DEFECTO CORREGIDO (confirmado por auditoria de ruteo): esta afinacion
    // SOBREESCRIBIA la asignacion correcta por pagina. Un lead de la fanpage de
    // ERNESTO cuyo anuncio/campaña menciona "CLICK2RING" (o CESAR/PIKALEX)
    // terminaba asignado a CLICK2RING: ~50% de Palacios y Benavides mal delegados.
    //
    // La PAGINA es la fuente AUTORITATIVA. El proveedor solo afina cuando NO hay
    // fanpage confirmada (routingReviewReason != null, p.ej. SMS/formulario sin
    // pagina o pagina no mapeada).
    if (routingReviewReason && resolvedSede && resolvedSede.users) {
      if (resolvedSede.sedeId === 'PALACIOS') {
        if (targetProvider === 'CLICK2RING') {
          targetAdvisorId = resolvedSede.users.ultra.id;
          targetAdvisorName = resolvedSede.users.ultra.name;
        } else {
          targetAdvisorId = resolvedSede.users.ernesto.id;
          targetAdvisorName = resolvedSede.users.ernesto.name;
        }
      } else if (resolvedSede.sedeId === 'BENAVIDES') {
        if (targetProvider === 'CLICK2RING') {
          targetAdvisorId = resolvedSede.users.redes2.id;
          targetAdvisorName = resolvedSede.users.redes2.name;
        } else {
          targetAdvisorId = resolvedSede.users.redes1.id;
          targetAdvisorName = resolvedSede.users.redes1.name;
        }
      }
    }

    // [CANAL REAL] Se resuelve desde el transporte del evento, no por defecto.
    // ANTES: resolveLeadChannel() devolvía 'FB-MSGR' siempre, así que un SMS de
    // Twilio se etiquetaba como Messenger y contaminaba la atribución.
    // [30/10] Un formulario Lead Ads (isAutoFormLead) se marca explícitamente como
    // canal FORM, para que el origen SEDE-PROVEEDOR-CANAL-PADECIMIENTO no lo confunda
    // con Messenger.
    const esTransporteFacebook = fbMessages.length > 0
      || /facebook|messenger|\bfb\b|type_facebook/i.test(String(latestMessageTransport || ''));
    const isMessengerForm = Boolean(
      msgrFormInfo.isMessengerFormMsg
      || ((isAutoFormLead || Boolean(leadgenMatch)) && esTransporteFacebook)
      || (contactTagsRaw.includes('canal-messenger-form') && !contactTagsRaw.includes('canal-forms') && esTransporteFacebook)
    );

    const targetChannel = resolveChannelFromEvent({
      type: latestMessageTransport,
      source: attrReciente?.sessionSource || '',
      campaignName: latestCampaign || targetAdName,
      isForm: isAutoFormLead,
      isMessengerForm,
      hasMetaPage: hasRealFanpage
    });

    // [REGLA DEFINITIVA — 15/10] El motor SOLO opera canales META: FACEBOOK (Messenger
    // y formulario de Lead Ads) e INSTAGRAM (IG-DM). SMS, WhatsApp y Email los gestiona
    // GHL nativamente: si el canal resuelto NO es META, se omite sin tocar dueño ni tags.
    if (!esCanalPermitido(targetChannel)) {
      console.log(`[Agente 3] [CANAL-NO-META] ${contactId} es ${targetChannel}: lo gestiona GHL (workflow nativo). Ruteo omitido.`);
      ruteoConcluido = true;
      return 'UNCHANGED';
    }

    // [ARMADO DE ORIGEN DE CONTACTO — fuente única con trazabilidad]
    // (buildOrigenDeContacto consolida SEDE-PROVEEDOR-CANAL-PADECIMIENTO y devuelve
    //  la trazabilidad de cada componente + el flag 'completo'.)
    const origenContacto = buildOrigenDeContacto({
      pageId: targetPageId,
      pageName: hasRealFanpage ? targetPageName : '',
      campaignName: latestCampaign || targetAdName,
      adsetName: latestAdSetName,
      adName: targetAdName,
      channel: targetChannel,
      treatment: targetTratamiento || 'General',
      sede: currentSedeName,
      proveedor: targetProvider
    });
    const vtigerSource = origenContacto.origen;
    if (!origenContacto.completo) {
      console.log(`[Agente 3] [ORIGEN-INCOMPLETO] ${contactId} origen '${vtigerSource}' incompleto (fuentes: ${JSON.stringify(origenContacto.fuentes)}).`);
    }

 // E. ETIQUETADO INTELIGENTE Y MULTI-CONDICIÓN
    const tagsToRemove = [];
    const newTagsSet = new Set((contact.tags || []).map(t => String(t).trim()));
    newTagsSet.add('facebook-messenger');

    // [DIRECTIVA DEL NEGOCIO — 14/10] TODOS los leads son de PAUTA (ADS). El tag
    // 'organico' rompía las Smart Lists: aparecía un lote "orgánico" por leads cuya
    // atribución de Meta llegó SIN Ad ID (el webhook a veces lo omite), y se
    // etiquetaban como orgánicos siendo de pauta. Se elimina el etiquetado orgánico:
    // todo lead se marca 'meta-ads'. El origen "ORGÁNICO" del texto de diagnóstico
    // puede seguir existiendo, pero NUNCA como tag de filtrado.
    newTagsSet.add('meta-ads');
    newTagsSet.delete('organico');
    if ((contact.tags || []).includes('organico')) {
      tagsToRemove.push('organico');
    }

    if (targetPageName) {
      // [19/10 — REDUCCIÓN] El slug de la página ya no se inyecta como tag: la
      // sede/página viven en los custom fields (sede_asignada, origen_lead).
    }

    // [19/10 — REDUCCIÓN] El tag 'form' se eliminó: el formulario ya se registra
    // en el custom field id_form_clipo (leadgen) y en el canal del origen.

    // 1. Definir la ÚNICA etiqueta de producto permitida (El Tratamiento Principal)
    // [VOCABULARIO CANÓNICO] La lista incluye la etiqueta legada
    // `producto-tetosterona`, que aún existe en contactos reales: así la limpieza
    // quirúrgica la purga en cuanto se detecta el tratamiento canónico Potencia.
    const activeProductTag = toProductTag(targetTratamiento);
    
    // 2. Solo añadimos LA etiqueta principal, ignorando detecciones secundarias de NLP para evitar que se disparen múltiples bots
    if (activeProductTag) {
      newTagsSet.add(activeProductTag);
    }

 // 3. Limpieza Quirúrgica ESTRICTA de etiquetas huérfanas
    if (activeProductTag) {
      for (const pTag of PRODUCT_TAGS) {
        if (pTag !== activeProductTag) {
          newTagsSet.delete(pTag);
          // Si el contacto ya tenía esta etiqueta falsa/antigua en GHL, la preparamos para el borrado forzoso
          if ((contact.tags || []).includes(pTag)) {
            tagsToRemove.push(pTag);
          }
        }
      }
    }

 // RE-EVALUAR SEDE SI EL NOMBRE DE CAMPAÑA TRAE DIRECTIVA EXPLÍCITA (MÁXIMA PRIORIDAD):
    if (latestCampaign || targetAdName) {
      const campSede = resolveLeadSede({
        pageId: targetPageId,
        pageName: targetPageName,
        campaignName: latestCampaign || targetAdName
      });
      if (campSede) currentSedeName = campSede;
    }

    const previousSource = contact.source || '';
    let previousSede = null;
    if (previousSource) {
      if (previousSource.includes('BENAVIDES_2') || previousSource.includes('FUERZA')) previousSede = 'BENAVIDES_2';
      else if (previousSource.includes('BENAVIDES') || previousSource.includes('CORP')) previousSede = 'BENAVIDES';
      else if (previousSource.includes('ROOSEVELT') || previousSource.includes('ROOSVELT')) previousSede = 'ROOSEVELT';
      else if (previousSource.includes('PIURA')) previousSede = 'PIURA';
      else if (previousSource.includes('PALACIOS') || previousSource.includes('ULTRA')) previousSede = 'PALACIOS';
    }
    if (!previousSede && vContact?.cf_3451) {
      previousSede = String(vContact.cf_3451).trim().toUpperCase();
    }
    if (!previousSede && expiredGraceMsg) {
      const pName = FB_PAGE_ID_MAP[expiredGraceMsg.pageId] || '';
      if (pName.includes('Benavides') || pName.includes('Corp') || pName.includes('Fuerza')) previousSede = 'BENAVIDES';
      else if (pName.includes('Roosevelt') || pName.includes('Plus')) previousSede = 'ROOSEVELT';
      else if (pName.includes('Piura')) previousSede = 'PIURA';
      else if (pName.includes('Palacios') || pName.includes('Ultra')) previousSede = 'PALACIOS';
    }

 // ARQUITECTURA MULTI-TENANT: Cada subcuenta en GHL es su propia sede soberana e independiente.
    // La mudanza de sede entre subcuentas ya no existe. Cada contacto pertenece a la sede de su subcuenta.
    const isMudanzaDeSede = false;
    // [19/10 — REDUCCIÓN] El tag 'sede-*' se eliminó: la sede vive en el custom
    // field sede_asignada (y cada subcuenta ya es soberana por ubicación).

    // [AUDITORIA DE RUTEO] Si la asignacion no se pudo confirmar con evidencia de
    // Meta, se marca el contacto para revision humana. Es el "ojo" permanente sobre
    // las delegaciones que antes ocurrian en silencio.
    if (routingReviewReason) {
      newTagsSet.add('revisar-ruteo');
      recordAuditEvent({
        type: 'ROUTING_REVIEW_FLAGGED',
        severity: 'warn',
        sede: currentSedeName,
        contactoId: contact.id,
        pageId: targetPageId,
        pageName: targetPageName,
        asesorAsignado: targetAdvisorName,
        motivo: routingReviewReason
      });
      console.warn(`[Agente 3] [RUTEO-REVISAR] ${contact.id}: ${routingReviewReason} -> asignado a ${targetAdvisorName}`);
    } else if (newTagsSet.has('revisar-ruteo') && hasRealFanpage) {
      // El ruteo quedo confirmado: se retira la marca de revision previa.
      newTagsSet.delete('revisar-ruteo');
      tagsToRemove.push('revisar-ruteo');
    }

 // Purga forzosa de etiquetas obsoletas de mudanza que hayan quedado de sincronizaciones previas
    const MUDANZA_OBSOLETE_TAGS = ['mudanza-desde-palacios', 'mudanza-desde-benavides', 'mudanza-de-sede', 'mudanza-gracia-expirada'];
    for (const mTag of MUDANZA_OBSOLETE_TAGS) {
      if (newTagsSet.has(mTag)) {
        newTagsSet.delete(mTag);
        tagsToRemove.push(mTag);
      }
    }

    // INYECCIÓN DE VISTAS INTELIGENTES (SMART VIEWS - OPERACIÓN ÁGIL NIVEL 1)
    // [FIX 2026-11-26 — P3 AUDITORÍA] El CANAL se aplica SIEMPRE, con o sin página:
    // antes estaba dentro de `if (targetPageId)` y un chat sin página resuelta quedaba
    // SIN canal (no entraba a ninguna vista aunque fuera legítimo).
    const canalTag = (() => {
      if (isMessengerForm || targetChannel === 'FB-MSGR-FORM') return 'canal-messenger-form';
      if (isAutoFormLead || targetChannel === 'FORM') return 'canal-forms';
      return etiquetaCanal(targetChannel) || etiquetaCanal(latestMessageTransport) || 'canal-messenger';
    })();
    for (const t of Array.from(newTagsSet)) {
      if (t.startsWith('canal-') && t !== canalTag) {
        newTagsSet.delete(t);
        if (!tagsToRemove.includes(t)) tagsToRemove.push(t);
      }
    }
    for (const t of (contact.tags || [])) {
      if (typeof t === 'string' && t.startsWith('canal-') && t !== canalTag && !tagsToRemove.includes(t)) {
        tagsToRemove.push(t);
      }
    }
    newTagsSet.add(canalTag);

    if (targetPageId || (hasRealFanpage && targetPageName)) {
      const provCampana = targetProvider ? etiquetaProveedor(targetProvider) : null;
      const targetProv = provCampana || (targetPageId ? getProveedorTagByPageId(targetPageId) : null);
      if (targetProv) {
        for (const t of Array.from(newTagsSet)) {
          if (t.startsWith('prov-') && t !== targetProv) {
            newTagsSet.delete(t);
            if (!tagsToRemove.includes(t)) tagsToRemove.push(t);
          }
        }
        for (const t of (contact.tags || [])) {
          if (typeof t === 'string' && t.startsWith('prov-') && t !== targetProv && !tagsToRemove.includes(t)) {
            tagsToRemove.push(t);
          }
        }
        newTagsSet.add(targetProv);
      }
      const pageEntry = targetPageId ? getPageMatrixEntry(targetPageId) : null;
      const nombrePaginaFinal = pageEntry?.pageName || (hasRealFanpage ? targetPageName : '');
      if (nombrePaginaFinal) {
        const targetPaginaTag = etiquetaPagina(nombrePaginaFinal);
        if (targetPaginaTag) {
          for (const t of Array.from(newTagsSet)) {
            if (t.startsWith('pagina-') && t !== targetPaginaTag) {
              newTagsSet.delete(t);
              if (!tagsToRemove.includes(t)) tagsToRemove.push(t);
            }
          }
          for (const t of (contact.tags || [])) {
            if (typeof t === 'string' && t.startsWith('pagina-') && t !== targetPaginaTag && !tagsToRemove.includes(t)) {
              tagsToRemove.push(t);
            }
          }
          newTagsSet.add(targetPaginaTag);
        }
      }
    }

    // [HERMETISMO DE SEDES] Purga quirúrgica de etiquetas de sedes ajenas
    const ALL_SEDE_TAGS = ['sede-palacios', 'sede-benavides', 'sede-roosevelt', 'sede-piura'];
    const currentSedeTag = etiquetaSede(currentSedeName) || `sede-${currentSedeName.toLowerCase()}`;
    for (const sTag of ALL_SEDE_TAGS) {
      if (sTag !== currentSedeTag && newTagsSet.has(sTag)) {
        newTagsSet.delete(sTag);
        tagsToRemove.push(sTag);
      }
      if (sTag !== currentSedeTag && (contact.tags || []).includes(sTag) && !tagsToRemove.includes(sTag)) {
        tagsToRemove.push(sTag);
      }
    }
    newTagsSet.add(currentSedeTag);

    // Alerta de Lead Caliente (Teléfono o Dirección)
    if (shippingData.isHotLead) {
      newTagsSet.add('lead-caliente');
    }

    if (duplicateCount > 1) {
      newTagsSet.add('alerta-duplicado-clic');
      newTagsSet.add(`pauta-clic-x${duplicateCount}`);
    }

    // ALERTA: Doble Ingreso Publicitario (Detección Avanzada CPM)
    let isDoubleAdEntry = false;

    const KNOWN_TRIGGER_KEYWORDS = [
      'muestra gratis', 'azucar alta', 'hormigueo', 'diabetes', 'glucosa', 'potencia', 'dolor intenso', 'prostata', 'colageno', 'mala circulacion', 'vision borrosa'
    ];
    const newestInboundMsg = allMessages.find(m => m.direction === 'inbound');
    const hasTriggerKeyword = Boolean(newestInboundMsg && KNOWN_TRIGGER_KEYWORDS.some(kw => (newestInboundMsg.body || '').toLowerCase().includes(kw)));

    let hoursSinceFirstTouch = 0;
    if (contact.dateAdded && newestInboundMsg?.dateAdded) {
      hoursSinceFirstTouch = (new Date(newestInboundMsg.dateAdded).getTime() - new Date(contact.dateAdded).getTime()) / (1000 * 60 * 60);
    }

    // Regla 1: Entró por un Ad diferente al que tenía registrado.
    if (latestAdId && currentAdId && latestAdId !== currentAdId) {
      isDoubleAdEntry = true;
    } 
    // Regla 2: Lead de pauta que vuelve a interactuar con un gatillo publicitario ("MUESTRA GRATIS...", etc.) tras más de 20 horas
    else if ((latestAdId || currentAdId || isPaidAd) && hoursSinceFirstTouch >= 20 && hasTriggerKeyword) {
      isDoubleAdEntry = true;
    }
    // Regla 3: Entró por el MISMO Ad, pero pasaron más de 20 horas (Nuevo cobro de Meta)
    else if (latestAdId && latestAdId === currentAdId) {
      const adClicks = fbMessages.filter(m => m.adId === latestAdId);
      if (adClicks.length >= 2) {
        const timeDiffHours = (adClicks[0].timestamp - adClicks[adClicks.length - 1].timestamp) / (1000 * 60 * 60);
        if (timeDiffHours >= 20) {
          isDoubleAdEntry = true;
        }
      } else if (hoursSinceFirstTouch >= 20) {
        isDoubleAdEntry = true;
      }
    }

    // [LIMPIEZA ETIQUETAS] doble-ingreso-publicitario y alerta-reingreso-pauta retiradas por decisión operativa.

 // F. PREPARAR CUSTOM FIELDS (FULL DATA STACK)
    const customFieldsToUpdate = [];
    if (targetAdId && isValidMetaAdId(targetAdId)) {
      customFieldsToUpdate.push({ id: ID_ANUNCIO_FIELD, key: 'contact.id_de_anuncio', field_value: String(targetAdId) });
      customFieldsToUpdate.push({ id: AD_ID_ALT_FIELD, key: 'contact.ad_id', field_value: String(targetAdId) });
    } else if (rawCurrentAdId && !isValidMetaAdId(rawCurrentAdId)) {
 // PURGA QUIRÚRGICA: Si el contacto tenía una cadena de origen (ej: PALACIOS-...) en el Ad ID, limpiarlo
      console.log(`[Agente 3] [PURGE] Limpiando Ad ID invalido ("${rawCurrentAdId}") para ${contactId}`);
      customFieldsToUpdate.push({ id: ID_ANUNCIO_FIELD, key: 'contact.id_de_anuncio', field_value: '' });
      customFieldsToUpdate.push({ id: AD_ID_ALT_FIELD, key: 'contact.ad_id', field_value: '' });
    }
    if (targetTratamiento && targetTratamiento !== 'General') {
      customFieldsToUpdate.push({ id: TRATAMIENTO_FIELD, key: 'contact.tratamiento_comprado', field_value: targetTratamiento });
    }
    if (targetVtigerNota) customFieldsToUpdate.push({ id: VTIGER_NOTAS_FIELD, key: 'contact.vtiger_historial_completo', field_value: targetVtigerNota });
    
    // UTMs & Tarjeta de Contacto Completa (Sede, Origen, UTMs, Teléfono, Interacción)
    if (UTM_SOURCE_FIELD) customFieldsToUpdate.push({ id: UTM_SOURCE_FIELD, key: 'contact.utm_source', field_value: 'facebook' });
    if (UTM_MEDIUM_FIELD) customFieldsToUpdate.push({ id: UTM_MEDIUM_FIELD, key: 'contact.utm_medium', field_value: isPaidAd ? 'cpc' : 'messenger' });
    if (UTM_CAMPAIGN_FIELD && latestCampaign) customFieldsToUpdate.push({ id: UTM_CAMPAIGN_FIELD, key: 'contact.utm_campaign', field_value: latestCampaign });
    if (UTM_CONTENT_FIELD) customFieldsToUpdate.push({ id: UTM_CONTENT_FIELD, key: 'contact.utm_content', field_value: targetAdName || targetTratamiento || 'Anuncio' });
    if (UTM_TERM_FIELD && latestAdSetName) customFieldsToUpdate.push({ id: UTM_TERM_FIELD, key: 'contact.utm_term', field_value: latestAdSetName });
    if (ADSET_ID_FIELD && latestAdSetName) customFieldsToUpdate.push({ id: ADSET_ID_FIELD, key: 'contact.adset_id', field_value: latestAdSetName });
    // [ATRIBUCION VISIBLE] Espejo de los UTM en campos con nombre claro para la tarjeta.
    if (NOMBRE_ANUNCIO_FIELD && targetAdName) customFieldsToUpdate.push({ id: NOMBRE_ANUNCIO_FIELD, key: 'contact.nombre_anuncio', field_value: targetAdName });
    if (CAMPANA_META_FIELD && latestCampaign) customFieldsToUpdate.push({ id: CAMPANA_META_FIELD, key: 'contact.campana_meta', field_value: latestCampaign });
    if (CONJUNTO_ANUNCIOS_FIELD && latestAdSetName) customFieldsToUpdate.push({ id: CONJUNTO_ANUNCIOS_FIELD, key: 'contact.conjunto_anuncios', field_value: latestAdSetName });
    if (SEDE_ASIGNADA_FIELD) customFieldsToUpdate.push({ id: SEDE_ASIGNADA_FIELD, key: 'contact.sede_asignada', field_value: currentSedeName });
    // [FIX 05/11] El custom field "Proveedor" se llena desde el proveedor RESUELTO
    // (PAGE_MATRIX / formMeta), no solo desde vTiger cf_2572. Así los leads de
    // formulario nuevo (que aún no tienen cf_2572) también lo llevan lleno.
    // [FIX 2026-11-26] El CF "Proveedor" prioriza el proveedor resuelto por campaña
    // (resolveLeadProvider) porque una misma página puede correr Ernesto e Inhouse.
    if (PROVEEDOR_FIELD && (targetProvider || targetPageId)) {
      const provCfVal = targetProvider || getPageMatrixEntry(targetPageId)?.proveedor || '';
      if (provCfVal) customFieldsToUpdate.push({ id: PROVEEDOR_FIELD, key: 'contact.proveedor', field_value: provCfVal });
    }
    if (ORIGEN_LEAD_FIELD && vtigerSource) customFieldsToUpdate.push({ id: ORIGEN_LEAD_FIELD, key: 'contact.origen_lead', field_value: vtigerSource });
    // Canal Captación con el MISMO vocabulario que vTiger (FB-MSGR / FORM / ...),
    // para que N1 y N2 no describan el mismo canal con valores distintos.
    if (CANAL_CAPTACION_FIELD && canalTag) {
      const canalVtiger = canalVtigerDesdeTag(canalTag);
      if (canalVtiger) customFieldsToUpdate.push({ id: CANAL_CAPTACION_FIELD, key: 'contact.vtiger_canal_captacion', field_value: canalVtiger });
    }
    if (TIENE_TELEFONO_FIELD) customFieldsToUpdate.push({ id: TIENE_TELEFONO_FIELD, key: 'contact.tiene_telfono', field_value: (contact.phone || (shippingData && shippingData.hasPhone)) ? 'Sí' : 'No' });
    if (ULTIMA_INTERACCION_FIELD) customFieldsToUpdate.push({ id: ULTIMA_INTERACCION_FIELD, key: 'contact.ultima_interaccion', field_value: new Date().toISOString().split('T')[0] });
    // [ULTIMO CHAT] Página y canal del último contacto (para conteo por página/canal en Smart Lists).
    if (PAGINA_ULTIMO_CHAT_FIELD && hasRealFanpage && targetPageName) customFieldsToUpdate.push({ id: PAGINA_ULTIMO_CHAT_FIELD, key: 'contact.pagina_ultimo_chat', field_value: targetPageName });
    if (CANAL_ULTIMO_CHAT_FIELD) {
      // [FIX ÚLTIMO CANAL] Valor humano-legible para la vista de chat:
      // 'Facebook' (Messenger), 'Messenger Form', 'Forms', 'WhatsApp', 'SMS'.
      const canalHumano = {
        'canal-messenger': 'Facebook',
        'canal-messenger-form': 'Messenger Form',
        'canal-forms': 'Forms',
        'canal-whatsapp': 'WhatsApp',
        'canal-sms': 'SMS',
        'canal-instagram': 'Instagram'
      };
      customFieldsToUpdate.push({ id: CANAL_ULTIMO_CHAT_FIELD, key: 'contact.canal_ultimo_chat', field_value: (canalHumano[canalTag] || targetChannel || 'Facebook') });
    }

    // Extracción de Form ID e inyección en custom field id_form_clipo (KPI de formularios)
    const formPerteneceAOtraPagina = (fid) => {
      if (!fid || !targetPageId) return false;
      const fm = resolveFormMetaById(fid);
      return Boolean(fm?.pageId && String(fm.pageId) !== String(targetPageId));
    };
    const attrFormIdValido = attrFormId && !formPerteneceAOtraPagina(attrFormId) ? String(attrFormId).trim() : null;
    const existingFormIdValido = existingFormIdVal && !formPerteneceAOtraPagina(existingFormIdVal) ? String(existingFormIdVal).trim() : null;
    let targetFormId = attrFormIdValido
      || leadgenMatch?.formId
      || adCreativeFormId
      || msgrFormInfo.formId
      || existingFormIdValido
      || null;
    if (!targetFormId) {
      const allKnownTags = [...(contact.tags || []), ...Array.from(newTagsSet)];
      for (const t of allKnownTags) {
        const m = String(t).match(/^form-id-(\d+)$/i);
        if (m && !formPerteneceAOtraPagina(m[1])) {
          targetFormId = m[1];
          break;
        }
      }
    }
    if (!targetFormId && (isAutoFormLead || isMessengerForm)) {
      const msgFormMatch = combinedText.match(/form[_\-\s]*id[:=\s]+(\d{10,20})/i);
      if (msgFormMatch) {
        targetFormId = msgFormMatch[1];
      } else {
        // Fuente única: src/config/meta_forms.js (PAGE_DEFAULT_FORM_ID).
        targetFormId = resolveDefaultFormIdByPageId(targetPageId);
      }
    }
    if (FORM_ID_FIELD_ID && targetFormId) {
      customFieldsToUpdate.push({ id: FORM_ID_FIELD_ID, key: 'contact.id_form_clipo', field_value: String(targetFormId) });
    }

    // [FIX 28/10] El "Origen Lead" se mantiene con el ORIGEN MÁS RECIENTE calculado:
    // NO se pisa con cf_3472 de vTiger (eso revivía orígenes históricos). El cruce con
    // vTiger ya aporta el PADECIMIENTO (cf_2610 -> vtigerTreatment) dentro de la
    // resolución de tratamiento, y SOLO cuando hay teléfono (findVTigerContact).

 // G. SINCRONIZACIÓN COMERCIAL CON VTIGER Y PURGA DE COMPRAS FALSAS (EN VIVO - DOMINIO AISLADO)
    let finalCustomerWon = isCustomerWon;
    let finalMonetaryValue = 0;
    try {
      // [SEDE-SHIELD] El veredicto comercial hereda la sede activa del enrutamiento:
      // una sola puerta de aislamiento para veredicto y saneado de campos.
      const truth = evaluateCommercialTruth(contact, vContact, activeContext?.sedeId || '');
      finalCustomerWon = truth.isWon;
      finalMonetaryValue = truth.totalSpent;
      const sanitizedCommercialFields = buildSanitizedCommercialFields(contact, vContact, activeLocationId, sedeFields);
      customFieldsToUpdate.push(...sanitizedCommercialFields);
    } catch (commErr) {
      console.warn(`[Agente 3] [WARN] No se pudo evaluar estado comercial en vivo para ${contactId}:`, commErr.message);
    }

 // INYECCIÓN DE ETIQUETAS ACCIONABLES (TELÉFONO & ESTADO COMERCIAL)
    const hasPhone = Boolean(contact.phone || (shippingData && shippingData.hasPhone));
    if (hasPhone) {
      newTagsSet.add('con-telefono');
      newTagsSet.delete('sin-telefono');
      if ((contact.tags || []).includes('sin-telefono')) tagsToRemove.push('sin-telefono');
    } else {
      newTagsSet.add('sin-telefono');
      newTagsSet.delete('con-telefono');
      if ((contact.tags || []).includes('con-telefono')) tagsToRemove.push('con-telefono');
    }

    if (finalCustomerWon) {
      newTagsSet.add('compro');
      newTagsSet.delete('no-compro');
      if ((contact.tags || []).includes('no-compro')) tagsToRemove.push('no-compro');
    } else {
      newTagsSet.add('no-compro');
      newTagsSet.delete('compro');
      if ((contact.tags || []).includes('compro')) tagsToRemove.push('compro');
    }

 // INYECCIÓN FLUIDA DE ETIQUETAS VTIGER EN VIVO (SOLO LAS ESENCIALES)
    if (vContact || targetVtigerNota) {
      // [19/10 — REDUCCIÓN DE ETIQUETAS] Se eliminan 'vtiger', 'vtiger-sincronizado'
      // y 'vtiger-status-*': eran ruido redundante (cliente/prospecto-vtiger ya
      // resume el estado comercial). Se mantiene solo la etiqueta accionable.
      if (finalCustomerWon) {
        newTagsSet.add(TAGS_ESTADO.CLIENTE);
        newTagsSet.delete(TAGS_ESTADO.PROSPECTO);
        if ((contact.tags || []).includes(TAGS_ESTADO.PROSPECTO)) tagsToRemove.push(TAGS_ESTADO.PROSPECTO);
      } else {
        newTagsSet.add(TAGS_ESTADO.PROSPECTO);
        newTagsSet.delete(TAGS_ESTADO.CLIENTE);
        if ((contact.tags || []).includes(TAGS_ESTADO.CLIENTE)) tagsToRemove.push(TAGS_ESTADO.CLIENTE);
      }
      // Purga de las etiquetas vTiger ruidosas que hayan quedado de sincronizaciones previas.
      for (const t of ['vtiger', 'vtiger-sincronizado']) {
        newTagsSet.delete(t);
        if ((contact.tags || []).includes(t)) tagsToRemove.push(t);
      }
      // [AUDITORÍA 27/11 — DEFECTO CRÍTICO CORREGIDO] Aquí se borraban TAMBIÉN las
      // etiquetas `canal-*` recién calculadas unas líneas antes. Resultado: todo
      // contacto con registro en vTiger quedaba SIN canal, y el Nivel 2 (dual sync /
      // reverse sync) volvía a escribirlo en el ciclo siguiente. Las Smart Views de
      // chat parpadeaban y se gastaba cuota reescribiendo la misma etiqueta.
      // Medición: 95.7% de los contactos recientes tenía canal, pero 8 de Palacios y
      // 11 de Roosevelt quedaban con DOS etiquetas de canal (la vieja y la nueva).
      // Decisión: el canal se conserva (es una dimensión de trabajo, no ruido); solo
      // se purga lo que el contrato declara ruido de vTiger.
      for (const t of Array.from(newTagsSet)) {
        const ts = String(t).trim();
        if (ts.startsWith('vtiger-status-')) {
          newTagsSet.delete(t);
          tagsToRemove.push(ts);
        }
      }
    }

    // El etiquetado final para formularios y Messenger sigue el contrato único de 4 familias
    // en aplicarContratoEtiquetas() (prov-*, pagina-*, canal-*, producto-*), sin form-id-* ni sede-*.

    // SINCRONIZACION DE PIPELINE (Orquestacion LOA)
    // [FIX 2026-11-26 — NIVEL 1 LEAN / AHORRO DE CUOTA] El pipeline (oportunidad
    // visual de GHL) pertenece a la fase CONTACTO, que empieza cuando el lead YA dejó
    // su número. En la fase CHAT (sin número) se omite: ahorra 2-4 llamadas por ruteo
    // sin afectar NI UNA etiqueta (las etiquetas van en el PUT atómico de abajo).
    if (effectivePhone) {
      try {
        const cleanSede = (targetPageName?.toLowerCase().includes('bionatural') || targetPageName?.toLowerCase().includes('palacios')) 
          ? 'PALACIOS' 
          : (targetPageName ? targetPageName.replace(/Naturales\s*/i, '').trim().toUpperCase() : 'SEDE');
        const campaignSnippet = (latestCampaign || targetAdName || 'Directa').substring(0, 32);
        const prodPrefix = targetTratamiento && targetTratamiento !== 'General' ? `[${targetTratamiento.toUpperCase()}] ` : '';
        // [SOLO TÍTULO DE PANTALLA] El nombre aquí es únicamente la ETIQUETA de la
        // oportunidad en el pipeline (visual), NO un dato de emparejamiento. El
        // emparejamiento y la sincronización siguen siendo SOLO por teléfono.
        const fullName = `${contact.firstName || ''} ${contact.lastName || ''}`.trim() || 'Lead';
        const cardTitle = `${prodPrefix}${fullName} | ${cleanSede} | ${campaignSnippet}`;
        await syncUnifiedPipelineOpportunity(contactId, cardTitle, finalCustomerWon, true, finalMonetaryValue, targetAdvisorId, { locationId: activeLocationId, headers: activeHeaders });
      } catch (oppErr) {
        console.error(`[Agente 3] Error sincronizando pipeline para ${contactId}:`, oppErr.message);
      }
    }

 // G. CONSTRUIR PAYLOAD ATÓMICO (1 SOLO PUT)
    // [CONTRATO ESTRICTO 4 ETIQUETAS] Solo se emiten prov-*, pagina-*, canal-*, producto-* (cero etiquetas extra).
    const protectedAgregar = [];

    const proveedorDeLaPagina = getPageMatrixEntry(targetPageId)?.proveedor || null;
    const contrato = aplicarContratoEtiquetas({
      actuales: Array.isArray(contact.tags) ? contact.tags : [],
      proveedor: etiquetaProveedor(targetProvider || proveedorDeLaPagina || ''),
      pagina: hasRealFanpage ? etiquetaPagina(targetPageName) : null,
      canal: canalTag || null,
      producto: activeProductTag || null,
      agregar: protectedAgregar
    });

    const updatePayload = {
      source: vtigerSource,        // Fuente de contacto estilo vTiger
      tags: contrato.tags,
      customFields: customFieldsToUpdate
    };

    // [USER MIXTO — BANDEJA GENERAL] Sin asignación por usuario para Facebook:
    // todo cae en bandeja general con assignedTo = null para Smart Views.
    updatePayload.assignedTo = null;

 // INYECCIÓN AUTOMÁTICA DE "GENERAL INFO" (ESTRICTO USA)
    // 1. Teléfono normalizado
    if (!contact.phone || (autoFormPhone && contact.phone !== autoFormPhone)) {
      if (autoFormPhone) {
        updatePayload.phone = autoFormPhone;
      } else if (shippingData && shippingData.hasPhone) {
        updatePayload.phone = shippingData.phone;
      } else if (vContact) {
        const vPhone = vContact.mobile || vContact.phone || vContact.homephone || vContact.otherphone;
        if (vPhone) updatePayload.phone = String(vPhone).replace(/\D/g, '');
      }
    }

    // 1.1 Nombre (si viene en formulario se prioriza sobre vacío/basura; si en GHL hay "LEAD" o dígitos, se sanea)
    const cleanAutoName = limpiarNombre(autoFormFullName || '');
    if (cleanAutoName && esNombreBasura(contact.firstName)) {
      const nameParts = cleanAutoName.split(/\s+/);
      updatePayload.firstName = nameParts[0] || cleanAutoName;
      updatePayload.lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : null;
    } else {
      if (contact.firstName && esNombreBasura(contact.firstName)) {
        updatePayload.firstName = limpiarNombre(contact.firstName) || null;
      }
      if (contact.lastName && esNombreBasura(contact.lastName)) {
        updatePayload.lastName = limpiarNombre(contact.lastName) || null;
      }
    }

    // 2. País (Siempre US)
    if (!contact.country || contact.country === '--') {
      updatePayload.country = 'US';
    }

    // 3. Dirección Postal (address1)
    if (!contact.address1) {
      if (shippingData && shippingData.address1) updatePayload.address1 = shippingData.address1;
      else if (vContact && vContact.mailingstreet) updatePayload.address1 = String(vContact.mailingstreet).trim();
    }

    // 4. Ciudad (city)
    if (!contact.city) {
      if (shippingData && shippingData.city) updatePayload.city = shippingData.city;
      else if (vContact && (vContact.cf_1157 || vContact.mailingcity)) updatePayload.city = String(vContact.cf_1157 || vContact.mailingcity).trim();
    }

    // 5. Región / Estado (state: e.g. TX, FL, CA, NY)
    if (!contact.state || contact.state === '--') {
      if (shippingData && shippingData.state) updatePayload.state = shippingData.state;
      else if (vContact && (vContact.mailingstate || vContact.splareacodes_state)) {
        updatePayload.state = String(vContact.mailingstate || vContact.splareacodes_state).trim();
      }
    }

    // 6. Código Postal (postalCode: e.g. 33135, 77002)
    if (!contact.postalCode) {
      if (shippingData && shippingData.postalCode) updatePayload.postalCode = shippingData.postalCode;
      else if (vContact && vContact.mailingzip) updatePayload.postalCode = String(vContact.mailingzip).trim();
    }

    // 7. Zona Horaria (timezone IANA: e.g. America/Chicago, America/New_York)
    if ((!contact.timezone || contact.timezone === '--') && shippingData.timezone) {
      updatePayload.timezone = shippingData.timezone;
    }

 // Filtro Silencioso: Comprobar si realmente hay cambios antes de hacer PUT
    // [BANDEJA GENERAL — FIX 2026-11-25] El dueño está DISUELTO: assignedTo siempre
    // queda null. Antes comparaba contact.assignedTo vs targetAdvisorId y, como
    // escribíamos null, cada ruteo veía un "cambio" -> re-escritura infinita -> bucle.
    // Ahora: solo hay "cambio" si el contacto AÚN tiene dueño (se limpia UNA vez).
    const isSameAdvisor = !contact.assignedTo;
    const isSameSource = contact.source === vtigerSource;
    const currentTags = (contact.tags || []).map(t => String(t).trim()).filter(Boolean);
    const currentTagsLower = new Set(currentTags.map(t => t.toLowerCase()));
    const targetTagsLower = new Set((contrato.tags || []).map(t => t.toLowerCase()));
    const tagsToPurgeLive = contrato.removidas.filter(t => currentTagsLower.has(String(t).toLowerCase()));
    const tagsChanged =
      currentTagsLower.size !== targetTagsLower.size ||
      Array.from(targetTagsLower).some(t => !currentTagsLower.has(t)) ||
      tagsToPurgeLive.length > 0;
    const currentCFs = contact.customFields || [];

    const CRITICAL_CF_IDS = [
      ...Object.values(sedeFields),
      FORM_ID_FIELD_ID,
      NOMBRE_ANUNCIO_FIELD,
      CAMPANA_META_FIELD,
      CONJUNTO_ANUNCIOS_FIELD,
      // Palacios (Legacy Fallback)
      '8EQtKkiW7Z022bcN0vhS', '5TY5AIOpu1c8f6WosyF2', 'RLxFOTXkICXLWShjaLaB',
      'GZKRu2z1Z156lRUfyrpo', '5js0Lfbh5XDLq87SDgdT', 'jfaxRCXTLZQCuzsTl49v',
      '7SgOMq4Aeti7gN1SqVN6', 'cN6NrhXqMlEhyp35g7bs', 'Wh4IIv4TEbxJaZBi95cp',
      'XTGicfQtDwBrlr2qPKxF', 'Yd0Ix40PYOcZQn6TokaX'
    ].filter(Boolean);
    const hasCFChanges = customFieldsToUpdate.some(cf => {
      if (!CRITICAL_CF_IDS.includes(cf.id)) return false;
      const existing = currentCFs.find(f => f.id === cf.id);
      const existingVal = existing ? String(existing.value || '') : '';
      const newVal = String(cf.field_value || '');
      return existingVal !== newVal;
    });
    const hasPhoneUpdate = (!contact.phone && shippingData.hasPhone) || (autoFormPhone && contact.phone !== autoFormPhone);
    const hasCountryUpdate = (!contact.country || contact.country === '--');
    const hasAddressUpdate = !contact.address1 && Boolean(shippingData.address1);
    const hasCityUpdate = !contact.city && Boolean(shippingData.city);
    const hasStateUpdate = (!contact.state || contact.state === '--') && Boolean(shippingData.state);
    const hasZipUpdate = !contact.postalCode && Boolean(shippingData.postalCode);
    const hasTzUpdate = (!contact.timezone || contact.timezone === '--') && Boolean(shippingData.timezone);

    const hasGeoUpdate = hasCountryUpdate || hasAddressUpdate || hasCityUpdate || hasStateUpdate || hasZipUpdate || hasTzUpdate;
    // [CONTRATO ÚNICO — 27/11] Se calcula ANTES de decidir si hay cambios.
    // Si el contacto arrastra etiquetas fuera del contrato (cola-*, canal-*, sede-*,
    // producto-*, revisar-ruteo, vtiger, facebook-messenger, meta-ads, sin-telefono…)
    // eso YA es un cambio: hay que hacer el PUT para limpiarlas. Antes el router
    // decía "no hay cambios" y la basura se quedaba pegada para siempre.
    const tieneEtiquetasBasura = contrato.removidas.length > 0;

    // [BLINDAJE SMS DELIVERABILITY] Si el teléfono del contacto es extranjero (no +1),
    // Toll-Free (30006) o mal formado (21211/30005), activar DND únicamente para SMS
    // sin afectar Messenger/WhatsApp/Llamadas ni perder el contacto en el CRM.
    const phoneForSmsGuard = updatePayload.phone || effectivePhone || contact.phone || '';
    const smsDndGuard = buildSmsDndGuard(phoneForSmsGuard);
    const needsSmsDndGuard = Boolean(smsDndGuard && contact?.dndSettings?.SMS?.status !== 'active');
    if (needsSmsDndGuard) {
      updatePayload.dndSettings = smsDndGuard;
    }

    const hasChanges = !isSameAdvisor || !isSameSource || tagsChanged || hasCFChanges
      || hasPhoneUpdate || hasGeoUpdate || isDoubleAdEntry || tieneEtiquetasBasura || needsSmsDndGuard;

    if (!hasChanges) {
      console.log(`[Agente 3] [SYNC] Contacto ${contactId} ya está 100% sincronizado. Omitiendo PUT para evitar parpadeos en pantalla.`);
      // [ARMONIZADOR] El contacto está al día: se marca la actividad como atendida
      // para que NINGÚN otro proceso vuelva a hacer el mismo trabajo.
      ruteoConcluido = true;
      marcarAtendido(contactId, actividadMs);
      if (targetAdId && isValidMetaAdId(targetAdId)) {
        rememberMergeSafeAdId({ convIds: convIdsParaCache, psid: psidParaCache, adId: targetAdId });
      }
      return 'UNCHANGED';
    }

 // Limpieza final del payload para evitar 400 Bad Request por strings vacíos
    for (const key of Object.keys(updatePayload)) {
      if (updatePayload[key] === '') {
        delete updatePayload[key];
      }
    }

    if (isDryRun) {
      console.log(`[Agente 3] [DRY-RUN] Simulacion completada para ${contactId}. Cambios que se habrian inyectado:`);
      console.log(JSON.stringify(updatePayload, null, 2));
      return {
        dryRun: true,
        contactId,
        sede: currentSedeName,
        payload: updatePayload,
        tags: contrato.tags,
        removidas: tagsToPurgeLive,
        asesor: targetAdvisorName || null,
        origen: vtigerSource || null,
        canal: canalTag || null,
        pagina: hasRealFanpage ? (targetPageName || null) : null,
        proveedor: targetProvider || proveedorDeLaPagina || null,
        adId: targetAdId || null,
        formId: targetFormId || null,
        tratamiento: targetTratamiento || null
      };
    }

    // En GHL API v2 (2021-07-28), PUT /contacts/:id con `tags: [...]` reemplaza la lista
    // completa en 1 sola llamada atómica. Solo se usa DELETE /tags cuando `contrato.tags`
    // queda totalmente vacío (GHL ignora arreglos vacíos en PUT).
    if (contrato.tags.length === 0 && tagsToPurgeLive.length > 0) {
      console.log(`[Agente 3] [CLEANUP] Vaciando etiquetas obsoletas de ${contactId}: ${tagsToPurgeLive.join(', ')}`);
      await fetchWithRetry(`https://services.leadconnectorhq.com/contacts/${contactId}/tags`, {
        method: 'DELETE',
        headers: activeHeaders,
        body: JSON.stringify({ tags: tagsToPurgeLive })
      }, 1, isLive);
    }

    const updateRes = await fetchWithRetry(`https://services.leadconnectorhq.com/contacts/${contactId}`, {
      method: 'PUT',
      headers: activeHeaders,
      body: JSON.stringify(updatePayload)
    }, 1, isLive);

    if (updateRes.status === 200) {
      if (global.pushLiveLog) {
        const displayName = `${contact.firstName || ''} ${contact.lastName || ''}`.trim() || contact.contactName || contact.name || 'Lead';
        global.pushLiveLog(`[ROUTING] ${displayName} → ${targetAdvisorName} | ${vtigerSource}${targetAdId ? ' | Ad:' + targetAdId : ''}`);
      }
      console.log(`[Agente 3] [SUCCESS] ${contact.firstName || ''} ${contact.lastName || ''} (${contactId}) | Ad ID: ${targetAdId || 'N/A'} | Fuente: ${vtigerSource} | Estado: ${updatePayload.state || contact.state || '--'} | Actualizado OK.`);
      // [ARMONIZADOR] Se marca la actividad como atendida: este mensaje del lead
      // queda cerrado para TODOS los procesos. Es lo que evita que el curador, el
      // radar, el guardián y el trabajo del día repitan la misma atención.
      ruteoConcluido = true;
      marcarAtendido(contactId, actividadMs);
      if (targetAdId && isValidMetaAdId(targetAdId)) {
        rememberMergeSafeAdId({ convIds: convIdsParaCache, psid: psidParaCache, adId: targetAdId });
      }

 // H. SAVE PROCESS: INYECTAR NOTA HISTÓRICA ANTE NUEVO AD, CAMBIO DE TRATAMIENTO O REINGRESO DE PAUTA (>20H)
      const adChanged = Boolean(
        (latestAdId && currentAdId && latestAdId !== currentAdId) ||
        (latestAdId && !currentAdId)
      );
      const treatmentChanged = Boolean(targetTratamiento && targetTratamiento !== currentTratamiento);
      const shouldSaveNote = adChanged || treatmentChanged || isDoubleAdEntry;

      if (shouldSaveNote) {
        let prevAdDateStr = null;
        let prevAdTimestamp = 0;
        if (currentAdId && fbMessages.length > 0) {
          const prevAdMsg = fbMessages.find(m => m.adId === currentAdId);
          if (prevAdMsg && prevAdMsg.timestamp) {
            prevAdTimestamp = prevAdMsg.timestamp;
            prevAdDateStr = new Date(prevAdMsg.timestamp).toLocaleDateString('es-PE', { timeZone: 'America/Lima' });
          }
        }
        if (!prevAdDateStr && contact.dateAdded) {
          prevAdTimestamp = new Date(contact.dateAdded).getTime();
          prevAdDateStr = new Date(contact.dateAdded).toLocaleDateString('es-PE', { timeZone: 'America/Lima' });
        }

        const nowMs = newestMsg?.timestamp || Date.now();
        const diffHours = prevAdTimestamp > 0 ? (nowMs - prevAdTimestamp) / (1000 * 60 * 60) : 999;
        const graceThreshold = isCustomerWon ? 30 * 24 : 96; // 30 días si es cliente con venta, 4 días si es prospecto
        const isGraceExpiredCalc = Boolean(
          expiredGraceMsg || 
          isMudanzaDeSede || 
          diffHours > graceThreshold
        );

        const prevCampaignVal = existingCustomFields.find(f => f.id === UTM_CAMPAIGN_FIELD && f.value)?.value ||
                                contact.attributionSource?.utmCampaign ||
                                previousSource ||
                                '';
        const prevTreatmentVal = currentTratamiento || 
                                 (vContact?.cf_2610 ? inferTreatmentFromCampaignOrUtm(vContact.cf_2610) || vContact.cf_2610 : null) ||
                                 'General';

        await saveAdHistoryNote(contactId, {
          newAdId: latestAdId || currentAdId || targetAdId,
          oldAdId: currentAdId || 'Ninguna previa (Orgánico)',
          oldAdDate: prevAdDateStr,
          previousSede: previousSede || currentSedeName || 'PALACIOS',
          previousCampaign: prevCampaignVal,
          previousTreatment: prevTreatmentVal,
          campaign: latestCampaign || 'Pauta Reciente',
          pageName: targetPageName,
          clickCount: duplicateCount,
          source: vtigerSource,
          treatment: targetTratamiento,
          isDoubleAdEntry,
          isGraceExpired: isGraceExpiredCalc,
          isMudanzaDeSede: false
        }, { locationId: activeLocationId, headers: activeHeaders });
      }
      return 'SUCCESS';
    } else {
      const errText = await updateRes.text();
      const isDuplicateConflict = updateRes.status === 400 && errText.includes('duplicated contacts') && errText.includes('matchingField');
      const isUserNotExist = updateRes.status === 400 && (
        errText.includes('does not exist in this location') ||
        errText.includes('User') ||
        errText.includes('assignedTo')
      );

 // AUTO-HEALING: Asesor no existe en esta ubicación (Reintentar sin assignedTo)
      if (isUserNotExist) {
        console.warn(`[Agente 3] [AUTO-HEAL] Asesor no válido para ubicación (${activeLocationId}). Reintentando actualización atómica sin assignedTo para ${contactId}...`);
        delete updatePayload.assignedTo;
        const retryUserRes = await fetchWithRetry(`https://services.leadconnectorhq.com/contacts/${contactId}`, {
          method: 'PUT',
          headers: activeHeaders,
          body: JSON.stringify(updatePayload)
        }, 1, isLive);
        if (retryUserRes.status === 200) {
          console.log(`[Agente 3] [SUCCESS] [AUTO-HEAL] Contacto ${contactId} actualizado exitosamente sin assignedTo.`);
          return 'SUCCESS';
        }
      }

 // AUTO-HEALING: Conflicto de Contacto Duplicado (Phone/Email)
      if (isDuplicateConflict) {
        try {
          const errObj = JSON.parse(errText);
          const conflictField = errObj.meta && errObj.meta.matchingField;
          
          if (conflictField && updatePayload[conflictField]) {
            const rescateValor = updatePayload[conflictField];
            console.log(`[Agente 3] [AUTO-HEAL] Conflicto de duplicado en '${conflictField}'. Contacto existente en GHL: ${errObj.meta.contactId}. Aplicando protocolo de rescate...`);
            
            // 1. Remover el campo que causa el conflicto (GHL no permite 2 contactos con el mismo teléfono)
            delete updatePayload[conflictField];
            
            // 3. Reintentar el PUT salvando el resto del contexto (Tags, Custom Fields, Tratamientos)
            const retryRes = await fetchWithRetry(`https://services.leadconnectorhq.com/contacts/${contactId}`, {
              method: 'PUT',
              headers: activeHeaders,
              body: JSON.stringify(updatePayload)
            }, 1, isLive);
            
            if (retryRes.status === 200) {
               console.log(`[Agente 3] [SUCCESS] [AUTO-HEAL] Contacto ${contactId} actualizado exitosamente tras esquivar conflicto de duplicado.`);
               
               if (rescateValor && isLive) {
                 try {
                   const notaText = `[AVISO] NÚMERO RESCATADO DE VTIGER: ${rescateValor}\n(GHL bloqueó la inserción automática porque este número ya le pertenece a otro contacto/familiar en esta ubicación. Usa este número para llamar.)`;
                   await fetchWithRetry(`https://services.leadconnectorhq.com/contacts/${contactId}/notes`, {
                     method: 'POST',
                     headers: activeHeaders,
                     body: JSON.stringify({ body: notaText, userId: updatePayload.assignedTo || null })
                   }, 1, true);
                   console.log(`[Agente 3] [NOTE] Nota de Rescate insertada exitosamente en GHL para ${contactId}.`);
                 } catch (noteErr) {
                   console.log(`[Agente 3] [WARN] No se pudo insertar la nota de rescate: ${noteErr.message}`);
                 }
               }
               return 'SUCCESS';
            } else {
               console.error(`[Agente 3] [ERROR] [AUTO-HEAL] Auto-Heal falló para ${contactId}. Status: ${retryRes.status}`);
            }
          }
        } catch (parseErr) {
           console.error("[Agente 3] [ERROR] Error en protocolo de Auto-Heal:", parseErr.message);
        }
      } else {
        console.error(`[Agente 3] [ERROR] Falló actualización atómica de ${contactId}. Status: ${updateRes.status} - Detalles: ${errText}`);
      }

 // AUTO-HEALING: Errores de servidor GHL (500/502/503)
      // Marcar el contacto para re-proceso en el siguiente ciclo del Radar
      if (updateRes.status >= 500) {
        console.warn(`[Agente 3] [WARN] GHL devolvió ${updateRes.status} para ${contactId}. Marcando para re-proceso en el siguiente ciclo.`);
        return 'RETRY';
      }
    }

  } catch (error) {
    console.error(`[Agente 3] Error crítico en routeChatByContact:`, error.message);
    return 'ERROR';
  } finally {
    // [FIX 2026-11-26 — P1 AUDITORÍA] SOLO se marca atendido si el ruteo concluyó
    // (contacto al día o PUT aplicado). Antes se marcaba SIEMPRE: un gate que cortaba
    // antes de etiquetar dejaba al contacto "atendido sin etiqueta" y el armonizador
    // lo bloqueaba 12 h (causa raíz de los chats sin proveedor/canal).
    if (!isDryRun && ruteoConcluido) marcarAtendido(contactId, actividadMs);
    // [ANTI-DUPLICADO ENTRE PROCESOS] Cualquier ruteo que CONCLUYÓ (incluido el radar)
    // marca el cooldown de fondo para que curador/guardián/limpiador no lo repitan.
    if (!isDryRun && ruteoConcluido) ultimoRuteoFondo.set(contactId, Date.now());
    registrarCostoRuteo(contactId);
    releaseContactLock(contactId);
  }
}

// ==========================================
// POLLER GRATUITO (Alternativa al Webhook Premium)
// ==========================================
// Mantiene un registro de los últimos contactos procesados para no repetir
const processedTimestamps = new Map();
let lastSyncCheck = Date.now() - 60000; // Buscar desde hace 1 minuto

export async function runChatRouterPoller() {
  try {
    const sedes = Object.values(SEDES_GATEWAY).filter(s => s?.isActive && !s?.isPaused && s?.isConfigured);
    for (const s of sedes) {
      const locId = s.ghl.locationId;
      const locHeaders = getGhlHeaders({ locationId: locId });
      const convUrl = `https://services.leadconnectorhq.com/conversations/search?locationId=${locId}&limit=20`;
      const res = await fetchWithRetry(convUrl, { headers: locHeaders });
      if (res.status !== 200) continue;

      const data = await res.json();
      const conversations = data.conversations || [];
      for (const conv of conversations) {
        if (!conv.contactId) continue;
        const lastProc = processedTimestamps.get(conv.contactId) || 0;
        if (Date.now() - lastProc > 60000) {
          processedTimestamps.set(conv.contactId, Date.now());
          routeChatByContact(conv.contactId, false, false, { locationId: locId, headers: locHeaders }).catch(err => console.error(err));
        }
      }
    }
  } catch (error) {
    console.error(`[Agente 3 Poller Error]:`, error.message);
  }
}

/**
 * Agente 2 / 3: Limpiador y Reasignador Continuo de Bandejas por Sede
 * Barre las bandejas asignadas a cada asesor y reasigna cualquier lead que pertenezca a otra página.
 */
export async function runInboxSedeCleaner() {
  const targetPalaciosLoc = SEDES_GATEWAY.PALACIOS.ghl.locationId;
  const targetPalaciosHeaders = getGhlHeaders({ locationId: targetPalaciosLoc });
  for (const [, advisor] of Object.entries(PALACIOS_USERS)) {
    try {
      const convUrl = `https://services.leadconnectorhq.com/conversations/search?locationId=${targetPalaciosLoc}&assignedTo=${advisor.id}&limit=20`;
      const res = await fetchWithRetry(convUrl, { headers: targetPalaciosHeaders });
      if (res.status !== 200) continue;

      const data = await res.json();
      const conversations = data.conversations || [];

      for (const conv of conversations) {
        if (!conv.contactId) continue;
        const lastProc = processedTimestamps.get(conv.contactId) || 0;
        if (Date.now() - lastProc > 45000) {
          processedTimestamps.set(conv.contactId, Date.now());
          await routeChatByContact(conv.contactId);
        }
      }
    } catch (e) {
      console.error(`[Agente 2 Cleaner Error en ${advisor.name}]:`, e.message);
    }
  }
}
