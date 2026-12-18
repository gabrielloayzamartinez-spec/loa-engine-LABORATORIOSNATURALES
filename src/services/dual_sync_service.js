/**
 * ==============================================================================
 * LOA ENGINE - MIDDLEWARE DE SINCRONIZACIÓN DUAL vTiger -> GHL (TICKET 1)
 * ==============================================================================
 * Flujo:
 *   1. VALIDACIÓN : sin teléfono válido (E.164) se descarta y se audita.
 *   2. MACRO      : upsert hacia la Cuenta Empresa (analítica, sin chats).
 *   3. OPERATIVA  : upsert hacia la subcuenta de la sede indicada por `cf_3451`.
 *   4. MERGE SOP  : si el contacto ya existe, NO se sobrescribe el historial
 *                   financiero (total_compras, fecha_ultima_compra, precio_venta,
 *                   estado comercial) ni la etiqueta `convertido`.
 *
 * DECISIONES DE DISEÑO (y por qué):
 *
 * - **Cero hardcoding de IDs.** Los Custom Field IDs de GHL son POR LOCATION: el
 *   mismo campo tiene un ID distinto en la Central y en cada sede. Hardcodearlos
 *   los rompe ante cualquier recreación de campo. El middleware los DESCUBRE en
 *   runtime vía `GET /locations/{id}/customFields` y los cachea. Se puede
 *   sobrescribir con `GHL_FIELD_<nombre>` si el negocio quiere fijarlos.
 *
 * - **La Central NO rutea.** Recibe el 100% de los contactos como Data Warehouse,
 *   pero el motor no crea oportunidades ni asigna asesores ahí. El ruteo vive en
 *   la subcuenta operativa, lo que evita el cruce de sedes.
 *
 * - **Teléfono prioritario: `homephone`.** Medido en vivo sobre 60 contactos de
 *   Palacios: 100% tienen teléfono y el 100% está SOLO en `homephone`;
 *   `phone` y `mobile` están vacíos. Usar `phone` como primera opción descartaría
 *   todos los registros reales.
 *
 * - **Rate limit.** No se implementa un limitador propio: `ghlFetch` ya pasa por
 *   el `TokenBucketQueue` global y aplica backoff por subcuenta ante 429. Un
 *   segundo limitador duplicaría la throttlación.
 * ==============================================================================
 */

import { SEDES_GATEWAY, resolveSedeContext } from '../config/index.js';
import { ghlFetch } from '../utils/ghl_http_client.js';
import { normalizeToE164, buildSanitizedGeoFields, splitCityAndState, isUsStateCode, isUsStateName, normalizeUsState } from '../utils/geo_phone_sanitizer.js';
import { normalizeTreatment } from '../domain/clinical_vocabulary.js';
import { aplicarContratoEtiquetas, etiquetaProveedor, etiquetaPagina, etiquetaCanal, etiquetaProducto, TAGS_ESTADO } from '../domain/ghl_tags.js';
import { PAGE_MATRIX, esParPaginaProveedorValido, getProveedorTagPorPaginaTag } from '../config/page_matrix.js';
import { clasificarCliente } from '../domain/segmentacion.js';
import { recordAuditEvent } from './audit_logger.js';
import { detectarSedeEnTexto } from './contact_collision_service.js';
import { readSecret } from '../config/secrets.js';
import { deberiaSaltar, deberiaSaltarVtiger } from './payload_hash_gate.js';
import { marcarAtendido } from './lead_activity_memory.js';

// ------------------------------------------------------------------------------
// 1. CONFIGURACIÓN (todo por entorno; nada hardcodeado)
// ------------------------------------------------------------------------------
const CENTRAL_LOCATION_ID = readSecret('GHL_LOCATION_ID_CENTRAL');
const CENTRAL_API_KEY = readSecret('GHL_API_KEY_CENTRAL');

// [FIX 28/10] La Cuenta Empresa (Central) fue ELIMINADA de la operación. El motor
// trabaja 100% en las 4 subcuentas de sedes. Se conserva la función para no romper a
// los llamadores, pero SIEMPRE devuelve false: no hay sync hacia Central.
export function isCentralConfigured() {
  return false;
}

/**
 * Nombres lógicos de campo que el middleware necesita resolver a IDs reales.
 *
 * Los nombres provienen del diccionario REAL de la sede (verificado en vivo):
 *   "vTiger Total Compras"        -> contact.vtiger_total_compras      (NUMERICAL)
 *   "vTiger Fecha Última Compra"  -> contact.vtiger_fecha_ltima_compra (typo en la key)
 *   "vTiger Sede / Tienda Compra" -> contact.vtiger_sede__tienda_compra
 *   "Precio venta"                -> contact.precio_venta
 *   "Ultima Interaccion"          -> contact.ultima_interaccion
 * Las claves traen acentos, dobles guiones y erratas, por eso el matching
 * normaliza (minusculas, sin acentos, sin puntuacion) en lugar de comparar literal.
 */
export const CAMPOS_REQUERIDOS = {
  // [SIN PREFIJO "vTiger"] Decision de negocio: los campos en GHL se renombran a su
  // nombre limpio. El alias LIMPIO va PRIMERO (maxima prioridad); el alias "v tiger"
  // se conserva AL FINAL como respaldo durante la transicion, para que un campo que
  // aun no se renombro siga resolviendo sin romper la sincronizacion.
  oficinaOrigen: ['sede asignada', 'sede origen', 'oficina origen', 'oficina_origen', 'v tiger sede tienda compra'],
  totalCompras: ['total compras', 'numero de compras', 'num compras', 'v tiger total compras'],
  fechaUltimaCompra: ['fecha ultima compra', 'ultima compra', 'v tiger fecha ultima compra'],
  fechaPrimeraCompra: ['fecha primera compra', 'v tiger fecha primera compra'],
  precioVenta: ['precio venta', 'monto invertido', 'v tiger precio venta'],
  // La Cuenta Empresa expone campos comerciales mas ricos que las sedes
  // (verificado en vivo): el gasto historico acumulado del cliente.
  totalHistorico: ['total historico gastado', 'total historico', 'v tiger total historico gastado usd'],
  ultimaInteraccion: ['ultima interaccion'],
  campanaOrigen: ['campana origen', 'utm campaign', 'origen lead', 'v tiger campana origen'],
  idClienteVt: ['id cliente', 'id de cliente', 'v tiger id cliente'],
  // RELACION DE ORIGEN: vTiger ya la trae armada en `cf_3472` con el formato
  // SEDE-PROVEEDOR-CANAL-PADECIMIENTO (verificado identico en 20/20 contactos
  // de Palacios y en todos los de Benavides). Se lee directo, no se compone.
  origenLead: ['origen lead', 'origen del lead'],
  // [FIX 29/10] Origen de COMPRA (vTiger): campo separado del origen de chat.
  // cf_3472 va aquí; "Origen Lead" queda exclusivo del router (origen de CHAT/Meta).
  origenCompra: ['origen compra', 'origen compra vtiger', 'v tiger origen compra'],
  // SEXO: vTiger lo guarda en cf_2821 con valores "Mujer" / "Hombre" / "TERCER".
  // Se publica TAL CUAL viene para no alterar el dato. Cuando no exista el campo
  // en GHL, el descubrimiento no lo resuelve y simplemente no se envía.
  sexo: ['sexo', 'ssexo', 'genero', 'g nero'],
  // --- Campos de negocio que el comprador debe llevar completo ---
  proveedor: ['proveedor', 'v tiger proveedor'],
  canalCaptacion: ['canal captacion', 'canal', 'v tiger canal captacion'],
  tratamientoComprado: ['tratamiento comprado', 'tratamiento', 'v tiger tratamiento comprado'],
  estadoComercial: ['estado comercial', 'v tiger estado comercial'],
  // [IMPORTANTE - NO USAR "Estado de Compra"] Ese campo es DEL NEGOCIO y usa el
  // vocabulario Comprador / No Comprador, con el que ya estan construidas sus
  // Smart Lists. Escribir ahi la etapa de vTiger mezclaba dos vocabularios
  // incompatibles y ROMPIA los filtros: un cliente que si compro pero figuraba
  // como "EN LLAMADA" no aparecia al filtrar por "Comprador".
  // La etapa de vTiger va a su PROPIO campo para no contaminar el del negocio.
  etapaComercial: ['etapa comercial', 'estado venta', 'v tiger etapa comercial', 'v tiger estado venta'],
  contactoNo: ['contact no', 'numero de contacto', 'v tiger contact no'],
  asesorAsignado: ['asesor asignado', 'v tiger asesor asignado'],
  fechaCreacion: ['fecha creacion', 'v tiger fecha creacion'],
  // [SEGMENTACIÓN 27/11] "Fecha Creación (Fecha)" es el campo DATE que sí permite
  // filtrar por RANGO en las Listas Inteligentes de GHL. El TEXT no sirve para
  // "entre el 1 y el 31": se publican los dos, cada uno a su campo.
  // El alias por `fieldKey` es el contrato estable: en las 4 subcuentas el campo es
  // literalmente `contact.contactfecha_creacion_fecha` (verificado en vivo), así que
  // aunque alguien lo renombre, se sigue resolviendo por la clave.
  fechaCreacionFecha: ['contact.contactfecha_creacion_fecha', 'fecha creacion fecha', 'fecha de creacion fecha'],
  // "Fuente Última Orden" (Mi Re-Orden / Primera Compra). Existía en GHL al 0%
  // porque ningún servicio la escribía: aquí se le da semántica y se publica.
  fuenteUltimaOrden: ['fuente ultima orden', 'v tiger fuente ultima orden'],
  // Comprador / No Comprador (vocabulario del negocio, distinto de "Estado Comercial").
  estadoCompra: ['estado de compra', 'estado compra'],
  anotacionesRedes: ['anotaciones redes', 'v tiger anotaciones redes'],
  // Campo LARGE_TEXT que aloja el detalle de órdenes.
  historialCompleto: ['historial completo', 'v tiger historial completo'],
  // --- [FASE 3] Datos de la ULTIMA orden como campos FILTRABLES (customer service
  // y remarketing). Hoy viven solo dentro de la nota de texto, por eso no se podian
  // filtrar en Smart Lists. Se publican desde la ultima orden del contacto.
  estadoEntrega: ['estado de entrega', 'v tiger estado de entrega'],
  conformidad: ['conformidad', 'v tiger conformidad'],
  formaPago: ['forma de pago', 'metodo de pago', 'v tiger forma de pago'],
  transportista: ['transportista', 'v tiger transportista'],
  tracking: ['tracking', 'numero de guia', 'guia de envio', 'v tiger tracking'],
  ultimoProducto: ['ultimo producto', 'v tiger ultimo producto', 'v tiger ultima compra producto'],
  // --- [ATRIBUCION VISIBLE] Campos de lectura clara para la tarjeta de contacto ---
  // Los UTM nativos de GHL (utm_content/campaign/term) estan BLOQUEADOS por GHL:
  // no se pueden renombrar. Estos campos paralelos se resuelven POR NOMBRE para que
  // el dealer vea "Nombre del Anuncio / Campaña / Conjunto" en lugar de UTM técnicos.
  nombreAnuncio: ['nombre del anuncio', 'anuncio meta', 'anuncio origen'],
  campanaMeta: ['campana meta', 'campana del anuncio', 'campana de origen'],
  conjuntoAnuncios: ['conjunto de anuncios', 'conjunto meta', 'ad set meta'],
  // --- [FILL ATRIBUCIÓN — 2026-11-18] Campos que antes solo escribía el router
  // (Meta) o el reverse-sync (vtiger_sync_agent), dejando VACÍOS a los compradores
  // del backfill/sales-bridge. Ahora el dual sync los resuelve y escribe también,
  // para que TODAS las vías llenen el mismo juego de campos.
  idAnuncio: ['id de anuncio', 'id anuncio'],
  adIdAlt: ['ad id'],
  utmCampaign: ['utm campaign', 'campana origen'],
  utmSource: ['utm source'],
  utmMedium: ['utm medium'],
  utmContent: ['utm content'],
  utmTerm: ['utm term'],
  adsetId: ['conjunto de anuncios', 'ad set meta'],
  tieneTelefono: ['tiene telefono', 'tiene teléfono'],
  statusContacto: ['status del contacto', 'estado del contacto'],
  fechaAsignacion: ['fecha ultima asignacion', 'fecha asignacion'],
  fechaCompra: ['fecha de compra'],
  fechaUltimaFactura: ['fecha ultima factura'],
  sedeTiendaCompra: ['sede tienda compra', 'v tiger sede tienda compra']
};

/**
 * Campos opcionales que solo existen en algunas subcuentas (ej. `fechaCompra` legado
 * en Benavides o `totalHistorico` de la antigua Central). Se resuelven si existen,
 * pero su ausencia NO invalida la caché permanente de las 47 claves estándar.
 */
const CAMPOS_OPCIONALES_POR_SUBCUENTA = new Set(['fechaCompra', 'totalHistorico', 'oficinaOrigen']);
const CAMPOS_OBLIGATORIOS = Object.keys(CAMPOS_REQUERIDOS).filter(k => !CAMPOS_OPCIONALES_POR_SUBCUENTA.has(k));

// ------------------------------------------------------------------------------
// 2. DESCUBRIMIENTO Y CACHÉ DE CUSTOM FIELDS POR LOCATION
// ------------------------------------------------------------------------------
const fieldCache = new Map(); // locationId -> { nombreNormalizado: fieldId }

/**
 * Tiempo tras el cual se reintenta el descubrimiento de custom fields cuando el
 * mapa quedo INCOMPLETO o vacio. Evita tanto la cache envenenada permanente
 * (el defecto corregido) como martillar la API en cada contacto.
 */
const FIELDS_RETRY_MS = 5 * 60 * 1000;

/**
 * Credenciales que GHL rechazó, por location: { locationId: statusHttp }.
 * Permite que el orquestador reporte una credencial inválida como causa raíz en
 * lugar de dejar que el fallo aparezca como un error genérico de upsert.
 */
const credentialErrors = new Map();

/** ¿Falló la credencial de esa location? Devuelve el status o null. */
export function getCredentialError(locationId) {
  return credentialErrors.has(locationId) ? credentialErrors.get(locationId) : null;
}

/**
 * PRUEBA REAL de la credencial de la Cuenta Empresa contra GHL.
 *
 * POR QUÉ: `apiKeyPresente: true` NO significa que el token sirva. Un PIT
 * revocado está "presente" y falla igual. Esta función hace una llamada real y
 * devuelve el veredicto, para poder verificar la credencial sin leer logs.
 *
 * @returns {Promise<{configurada:boolean, valida:boolean|null, status:number|null, detalle:string}>}
 */
export async function verificarCredencialEmpresa() {
  if (!isCentralConfigured()) {
    return { configurada: false, valida: null, status: null, detalle: 'sin credenciales configuradas' };
  }
  try {
    const res = await ghlFetch(
      `https://services.leadconnectorhq.com/locations/${CENTRAL_LOCATION_ID}`,
      { headers: { Authorization: `Bearer ${CENTRAL_API_KEY}`, Version: '2021-07-28', Accept: 'application/json' } },
      1,
      'Health Central'
    );
    if (res.status === 200) {
      return { configurada: true, valida: true, status: 200, detalle: 'la credencial autentica correctamente' };
    }
    if (res.status === 401) {
      return { configurada: true, valida: false, status: 401, detalle: 'PIT invalido o revocado: el token no autentica' };
    }
    if (res.status === 403) {
      return { configurada: true, valida: false, status: 403, detalle: 'PIT sin permisos: revisar los scopes de la Private Integration' };
    }
    return { configurada: true, valida: null, status: res.status, detalle: `respuesta inesperada de GHL (HTTP ${res.status})` };
  } catch (err) {
    return { configurada: true, valida: null, status: null, detalle: `no se pudo verificar: ${err.message}` };
  }
}

function normalizar(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')      // quita acentos: "Última" -> "ultima"
    .replace(/^contact\./, '')            // quita el prefijo de fieldKey de GHL
    .replace(/[^a-z0-9]+/g, ' ')          // puntuacion y dobles guiones -> espacio
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Elige el mejor campo candidato para un alias, con desambiguación por
 * especificidad: "fecha ultima compra" NO debe resolverse a "fecha compra".
 *
 * @param {Array} campos lista de custom fields de la location
 * @param {string[]} alias nombres aceptados, del más específico al más genérico
 * @returns {object|null}
 */
function elegirCampo(campos, alias) {
  let mejor = null;
  let mejorPuntaje = 0;

  for (const c of campos) {
    const nombre = normalizar(c.name);
    const clave = normalizar(c.fieldKey);
    for (let i = 0; i < alias.length; i++) {
      const a = normalizar(alias[i]);
      if (!a) continue;
      // Preferencia por orden de alias (los primeros son los más específicos)
      const pesoAlias = alias.length - i;

      // Coincidencia exacta: máxima prioridad
      if (nombre === a || clave === a) {
        const puntaje = 1000 * pesoAlias;
        if (puntaje > mejorPuntaje) { mejorPuntaje = puntaje; mejor = c; }
        continue;
      }
      // Coincidencia parcial: el alias está contenido en el nombre/clave
      if (nombre.includes(a) || clave.includes(a)) {
        // Penaliza cuando el nombre real contiene palabras extra no pedidas
        // (ej. "fecha compra" cuando buscamos "fecha ultima compra").
        const extra = Math.abs(nombre.length - a.length);
        const puntaje = 500 * pesoAlias - extra;
        if (puntaje > mejorPuntaje) { mejorPuntaje = puntaje; mejor = c; }
      }
    }
  }

  return mejorPuntaje > 0 ? mejor : null;
}

/**
 * Obtiene el mapa { nombreLogico: fieldId } de una location.
 *
 * [DEFECTO CORREGIDO — CACHE ENVENENADA] Antes se cacheaba SIEMPRE el resultado,
 * incluso el mapa vacio que queda tras un fallo de red o un 401/403/500:
 *
 *     } catch (err) { console.warn(...); }
 *     fieldCache.set(locationId, mapa);   // <- se cachea aunque este vacio
 *     return mapa;
 *
 * Como el hit de cache es incondicional, UNA sola respuesta fallida dejaba esa
 * location SIN RESOLVER CAMPOS PARA TODA LA VIDA DEL PROCESO: `push()` descarta
 * todo por `mapa[logico]` falsy y el upsert se reportaba `ok:true` con CERO campos
 * personalizados. Es decir: degradacion total y silenciosa de la sincronizacion
 * (tratamiento, fechas de compra, total de compras, canal, sexo, contacto No) en
 * las 3 cuentas, sin un solo error visible.
 *
 * AHORA:
 *  - Un mapa COMPLETO se cachea de forma permanente (el caso normal y barato).
 *  - Un mapa INCOMPLETO o vacio NO se cachea de forma permanente: se reintenta
 *    tras `FIELDS_RETRY_MS` (5 min), para que un fallo transitorio se recupere solo
 *    sin martillar la API en cada contacto.
 *  - La cobertura se audita para que la degradacion sea VISIBLE.
 *
 * @param {string} locationId
 * @param {object} headers
 */
export async function resolveCustomFieldIds(locationId, headers) {
  const cacheado = fieldCache.get(locationId);
  if (cacheado) {
    const completo = CAMPOS_OBLIGATORIOS.every(k => Boolean(cacheado[k]));
    // Solo el mapa con todos los campos obligatorios es definitivo. El parcial/vacio caduca y se reintenta.
    if (completo || (Date.now() - (cacheado.__cacheadoEn || 0)) < FIELDS_RETRY_MS) {
      return cacheado;
    }
  }

  const mapa = {};
  try {
    const res = await ghlFetch(
      `https://services.leadconnectorhq.com/locations/${locationId}/customFields`,
      { headers },
      1,
      'Dual Sync'
    );
    if (res.status === 200) {
      const data = await res.json();
      const campos = data.customFields || [];
      for (const [logico, alias] of Object.entries(CAMPOS_REQUERIDOS)) {
        // Permite fijar el ID por entorno: GHL_FIELD_OFICINAORIGEN=xxxx
        const override = readSecret(`GHL_FIELD_${logico.toUpperCase()}`);
        if (override) { mapa[logico] = override; continue; }

        const encontrado = elegirCampo(campos, alias);
        if (encontrado?.id) mapa[logico] = encontrado.id;
      }
      console.log(`[Dual Sync] [FIELDS] Location ${String(locationId).slice(0, 8)}...: ${Object.keys(mapa).length}/${Object.keys(CAMPOS_REQUERIDOS).length} campos resueltos.`);
    } else {
      // [DIAGNOSTICO DE CREDENCIAL] Un 401 aquí significa que el PIT es inválido
      // o fue revocado. Antes solo se imprimía un warn y el descubrimiento
      // degradaba en silencio: la sincronización seguía intentándose sin campos y
      // el fallo real (credencial) quedaba enterrado entre los errores del upsert.
      console.warn(`[Dual Sync] [FIELDS-WARN] No se pudieron leer los custom fields de ${locationId}: HTTP ${res.status}. Se continuará sin mapeo de campos.`);
      if (res.status === 401 || res.status === 403) {
        credentialErrors.set(locationId, res.status);
        recordAuditEvent({
          type: 'GHL_CREDENTIAL_INVALID',
          severity: 'critical',
          locationId,
          status: res.status,
          reason: res.status === 401
            ? 'PIT invalido o revocado: el token no autentica contra GHL'
            : 'PIT sin permisos suficientes: revisar los scopes de la Private Integration'
        });
        console.error(`[Dual Sync] [CREDENCIAL] HTTP ${res.status} en ${locationId}: el PIT no es valido. La sincronizacion hacia esa cuenta fallara.`);
      }
    }
  } catch (err) {
    console.warn(`[Dual Sync] [FIELDS-WARN] Descubrimiento de campos falló: ${err.message}`);
  }

  // [CACHE A PRUEBA DE FALLOS] Se marca la marca de tiempo y se audita la
  // cobertura de campos obligatorios. Un mapa incompleto caduca y se reintenta; uno completo es definitivo.
  const resueltos = Object.keys(mapa).length;
  const faltantesObligatorios = CAMPOS_OBLIGATORIOS.filter(k => !mapa[k]);
  mapa.__cacheadoEn = Date.now();
  fieldCache.set(locationId, mapa);

  if (faltantesObligatorios.length > 0) {
    recordAuditEvent({
      type: 'GHL_FIELDS_INCOMPLETE',
      severity: resueltos === 0 ? 'critical' : 'warn',
      locationId,
      resueltos,
      requeridos: CAMPOS_OBLIGATORIOS.length,
      faltantes: faltantesObligatorios.slice(0, 10),
      reason: resueltos === 0
        ? 'no se resolvio NINGUN campo: el contacto se sincronizara sin datos personalizados. Se reintentara.'
        : `cobertura parcial (${CAMPOS_OBLIGATORIOS.length - faltantesObligatorios.length}/${CAMPOS_OBLIGATORIOS.length} obligatorios): faltan ${faltantesObligatorios.join(', ')}. Se reintentara.`
    });
  }

  return mapa;
}

/** Limpia la caché (pruebas / recreación de campos). */
export function clearFieldCache() {
  fieldCache.clear();
}

// ------------------------------------------------------------------------------
// 3. CLASIFICACIÓN DE CAMPOS: HISTORIAL FINANCIERO PROTEGIDO
// ------------------------------------------------------------------------------
/**
 * Nombres de campo (lógicos o reales) que NO deben sobrescribirse en un
 * reingreso. La protección es por NOMBRE porque el ID varía por location.
 */
export const CAMPOS_HISTORIAL_PROTEGIDOS = [
  'total_compras', 'numero_de_compras', 'num_compras',
  'fecha_ultima_compra', 'fecha_primera_compra', 'fecha_compra',
  'precio_venta', 'monto_invertido',
  'estado_comercial', 'estado_compra_lista'
];

/**
 * Etiquetas de estatus que antes se preservaban en un reingreso.
 * [DEPURACIÓN 27/11] La lista queda VACÍA: las etiquetas de estado ya no existen en
 * el sistema; el estado vive en el custom field "Estado de Compra". Se mantiene la
 * exportación para no romper a quien la importe.
 */
export const TAGS_ESTATUS_PROTEGIDAS = [];

// [AUDITORÍA 27/11] Aquí vivía `TAGS_GESTIONADAS`, una lista que NUNCA se usaba y
// que decía que el motor "gestiona" `vtiger`/`vtiger-sincronizado`. El reemplazo es
// el contrato único (domain/ghl_tags.js), que sí retira ese ruido en cada merge.

/**
 * Limpia un componente del nombre.
 *
 * En vTiger el campo `salutationtype` vale `"."` y a veces ese punto termina en
 * el nombre, produciendo tarjetas como ". PEREZ". También hay valores con
 * espacios sobrantes que generan "ANA     LOPEZ". Se sanea para que la tarjeta
 * del contacto se lea correctamente.
 *
 * @param {string} valor
 * @returns {string} el valor limpio, o '' si no aporta nada
 */
/**
 * ¿El texto de nombre contiene marcadores basura ("LEAD", teléfonos, horarios, vacío)?
 * @param {*} valor
 * @returns {boolean}
 */
export function esNombreBasura(valor = '') {
  if (valor === null || valor === undefined || typeof valor === 'boolean') return true;
  const raw = String(valor).trim();
  if (!raw) return true;
  if (limpiarNombre(raw) === '') return true;
  if (/\bl+e+a+d+s?\b/i.test(raw)) return true;
  if (/\d/.test(raw)) return true;
  return false;
}

export function limpiarNombre(valor = '') {
  if (valor === null || valor === undefined) return '';
  if (typeof valor === 'boolean') return '';
  let s = String(valor).replace(/\s+/g, ' ').trim();
  if (!s || /^[.\-_*]+$/.test(s)) return '';

  // Si hay múltiples tokens cortos mezclados con dígitos dentro de las palabras (ej. "5 5 55nn B5 N5b. 5n"), descartar.
  const mixedTokens = s.split(/\s+/).filter(t => /[A-Za-z]/.test(t) && /\d/.test(t) && !/\d{1,2}(?:[:.]\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)$/i.test(t));
  if (mixedTokens.length >= 2) return '';

  // 1. Cortar anotaciones de callcenter tras barra o guión ("ANA/ 23/10...", "VIDAL - MUESTRA")
  s = s.replace(/\/\s*(?:\d|lunes|martes|miercoles|miércoles|jueves|viernes|sabado|sábado|domingo|hora|llamar|lead|contestadora).*$/i, '');
  s = s.replace(/\s+-\s*(?:muestra|lead|contestadora|llamar|no\s+contesta).*$/i, '');

  // 2. Quitar horas ("6:00Pm", "4PM", "8.30 p.m", "HORA 6") y fechas ("23/10", "16-06")
  s = s.replace(/\d{1,2}(?:[:.]\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\b/gi, ' ');
  s = s.replace(/\bhora\s*\d+(?:[:.]\d{2})?\b/gi, ' ');
  s = s.replace(/\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g, ' ');

  // 3. Corregir cero tipeado por letra O dentro de palabra ("LEONARD0O" -> "LEONARDO") y quitar resto de números
  s = s.replace(/([A-Za-zÁÉÍÓÚÜÑáéíóúüñ])0+([A-Za-zÁÉÍÓÚÜÑáéíóúüñ])/g, (_, a, b) => (
    a.toUpperCase() === 'O' || b.toUpperCase() === 'O' ? `${a}${b}` : `${a}O${b}`
  ));
  s = s.replace(/\d+/g, ' ');

  // 4. Retirar placeholders de vTiger / callcenter ("LEAD", "LEEAD", "CONTESTADORA", "SIN NOMBRE", etc.)
  s = s.replace(/\b(?:l+e+a+d+s?|llamar|contestadora|buzon|buzón|sin\s+nombre|sin\s+apellido|no\s+name|noname|unknown|desconocid[oa]?|null|none|n\/a)\b/gi, ' ');

  // 5. Limpiar puntuación colgante (preservando apóstrofes internos como O'BRIEN)
  s = s.replace(/^[.\-_,/:;+*#@\s]+|[.\-_,/:;+*#@\s]+$/g, '');
  s = s.replace(/\s{2,}/g, ' ').trim();
  if (!s || /^[.\-_*]+$/.test(s)) return '';

  // Rechazar códigos sueltos de 2 letras de callcenter
  if (['NA', 'SN', 'NC', 'XX', 'PM', 'AM'].includes(s.toUpperCase())) return '';
  if (!/[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/.test(s)) return '';

  return s;
}

/**
 * Construye los tres campos de nombre que GHL usa, ya saneados.
 * @returns {{firstName: string, lastName: string, name: string|undefined}}
 */
export function buildNombreFields(vContact = {}) {
  const firstName = limpiarNombre(vContact.firstname);
  const lastName = limpiarNombre(vContact.lastname);
  const nombre = [firstName, lastName].filter(Boolean).join(' ').trim();
  return { firstName, lastName, name: nombre || undefined };
}

/**
 * [REGLA DE NEGOCIO - INNEGOCIABLE] Sólo se sincronizan COMPRADORES.
 *
 * Un contacto de vTiger sin compras es un LEAD, y los leads NO se mudan a GHL
 * por este conducto: entran cuando el negocio lo necesita o cuando hay un
 * RECONTACTO (que es otro flujo). Lo que es obligatorio tener sincronizado es la
 * cartera de compradores.
 *
 * Sin esta barrera, cualquier llamada directa (el webhook o un `soloCompradores:
 * false`) podía meter leads en GHL, y el filtro de la consulta no protege eso.
 */
export const SOLO_COMPRADORES = true;

/** ¿El registro de vTiger representa a un comprador? */
export function esRegistroComprador(vContact = {}) {
  return (parseInt(vContact.spl_num_compras || '0', 10) || 0) > 0;
}

/**
 * ¿El campo pertenece al historial financiero protegido?
 * @param {string} nombreCampo nombre lógico o real del campo
 */
export function esCampoHistorialProtegido(nombreCampo = '') {
  const n = normalizar(nombreCampo);
  return CAMPOS_HISTORIAL_PROTEGIDOS.some(p => n.includes(normalizar(p)));
}

/**
 * [MERGE SOP] Separa los custom fields en "seguros de actualizar" y "protegidos".
 *
 * @param {Array<{id:string, field_value:*, nombre?:string}>} campos
 * @param {boolean} contactoExiste si el contacto ya existe, se protege el historial
 * @returns {{ seguros: Array, protegidos: Array }}
 */
export function partitionFields(campos = [], contactoExiste = false) {
  if (!contactoExiste) return { seguros: campos, protegidos: [] };
  const seguros = [];
  const protegidos = [];
  for (const c of campos) {
    if (esCampoHistorialProtegido(c.nombre || c.id)) protegidos.push(c);
    else seguros.push(c);
  }
  return { seguros, protegidos };
}

// ------------------------------------------------------------------------------
// NORMALIZACIÓN DE VALORES MONÓTONOS
// ------------------------------------------------------------------------------
/**
 * Convierte a marca de tiempo cualquier formato de fecha que GHL devuelva.
 * Un campo DATE de GHL se lee como epoch en milisegundos (ej. 1763942400000);
 * vTiger entrega 'YYYY-MM-DD'. Sin normalizar, no se pueden comparar y cualquier
 * comparación daría un resultado falso.
 * @returns {number|null}
 */
export function parseFechaGhl(valor) {
  if (valor === null || valor === undefined || valor === '') return null;
  const s = String(valor).trim();
  // Epoch en ms (lo que devuelve GHL para sus campos DATE)
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    const ms = s.length === 10 ? n * 1000 : n;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.getTime();
  }
  // ISO / YYYY-MM-DD (lo que entrega vTiger)
  const d = new Date(s.length === 10 ? `${s}T00:00:00Z` : s);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

/**
 * [AVANCE MONÓTONO] Decide si el dato de vTiger debe ESCRIBIRSE sobre el que ya
 * tiene GHL.
 *
 * POR QUÉ: la protección de historial original era "si el contacto existe, no
 * toques sus campos de compra". Eso impedía que un cliente que VUELVE A COMPRAR
 * actualizara su `Fecha Ultima Compra` -> los campos quedaban congelados en el
 * valor de la primera sincronización. Consecuencia real: el 50% de los contactos
 * en GHL no tenía fecha de última compra, y una Smart List de "compras de la
 * última semana" (base de una campaña de SMS) no podía funcionar.
 *
 * La regla correcta NO es "no tocar", sino "no retroceder":
 *   - si el contacto no tiene el dato -> se escribe;
 *   - si el dato de vTiger es MÁS RECIENTE -> se escribe (hubo compra nueva);
 *   - si es más antiguo o igual -> NO se escribe (se protege lo que ya hay).
 *
 * @param {*} valorVtiger valor entrante (YYYY-MM-DD)
 * @param {*} valorGhl    valor actual en GHL (epoch ms o YYYY-MM-DD)
 * @returns {boolean} true si se debe escribir
 */
export function debeAvanzarFecha(valorVtiger, valorGhl) {
  const nuevo = parseFechaGhl(valorVtiger);
  if (nuevo === null) return false;            // sin dato válido no se escribe nada
  const actual = parseFechaGhl(valorGhl);
  if (actual === null) return true;            // GHL no tiene el dato: se escribe
  return nuevo > actual;                       // sólo avanza, nunca retrocede
}

/**
 * [REGLA DE MERGE — LA SEDE MAS RECIENTE GANA]
 *
 * En la CUENTA EMPRESA un mismo teléfono (una misma persona) puede haber comprado
 * en DOS sedes. La Empresa es la cuenta de inteligencia: ahí el contacto debe ser
 * UNO, con los datos de la sede cuya última compra es MAS RECIENTE.
 *
 * Este helper decide si el registro ENTRANTE es ESTRICTAMENTE más antiguo que el
 * que ya está en la Empresa. Si lo es, la sincronización de la Empresa se omite para
 * no REBAJAR el dato de la sede más reciente (p. ej. no volver "Artritis" a un
 * contacto que en la otra sede compró "Potencia" después).
 *
 * [CORRECCION IMPORTANTE] La comparación es ESTRICTA (`<`), NO `<=`. Con `<=` se
 * omitía también cuando la fecha era IGUAL, es decir, al re-sincronizar el MISMO
 * contacto. Medido en producción: 518 de 526 sincronizaciones a la Empresa se
 * omitían, así que la Empresa quedaba CONGELADA y nunca recibía los campos nuevos
 * (Sexo, Proveedor, Etapa Comercial, Asesor Asignado). Ahora sólo se protege contra
 * un dato realmente más antiguo; si la fecha es igual, se ESCRIBE y se refrescan
 * los campos.
 *
 * Las SUBCUENTAS DE SEDE NO participan de esta regla: cada una conserva su propio
 * contacto aislado. El merge es EXCLUSIVO de la Empresa.
 *
 * @param {object|null} existenteCentral contacto actual en la Empresa
 * @param {object} fieldsCentral          mapa de IDs resueltos de la Empresa
 * @param {object} vContact               registro de vTiger entrante
 * @returns {boolean} true si la Empresa ya tiene un dato MAS RECIENTE (no rebajar)
 */
export function sedeMasRecienteYaSincronizada(existenteCentral, fieldsCentral, vContact) {
  const fechaVtiger = String(vContact.spl_fecha_ultima_compra || '').trim();
  if (!fechaVtiger) return false; // sin fecha de compra no se puede comparar: se escribe
  if (!existenteCentral || typeof existenteCentral !== 'object') return false;
  if (!fieldsCentral?.fechaUltimaCompra) return false;

  const campoId = fieldsCentral.fechaUltimaCompra;
  const existente = (existenteCentral.customFields || []).find(f => f.id === campoId || f.key === campoId);
  const fechaEmpresa = existente?.value ?? existente?.field_value;
  if (!fechaEmpresa) return false; // la Empresa no tiene fecha aún: se escribe

  // Sólo se omite si el registro entrante es ESTRICTAMENTE más antiguo. Si la fecha
  // es IGUAL (mismo contacto re-sincronizado en una corrección o al rellenar campos
  // nuevos), se escribe para no dejar la Empresa congelada.
  const nuevo = parseFechaGhl(fechaVtiger);
  const actual = parseFechaGhl(fechaEmpresa);
  if (nuevo === null || actual === null) return false;
  return nuevo < actual;
}

/**
 * Aplica la regla monótona a una lista de campos ya construidos.
 * `existentes` es el mapa { nombreLogico: valorActualEnGhl } del contacto.
 * Los campos sin valor actual en GHL pasan siempre (son un alta de dato).
 *
 * @param {Array} campos
 * @param {object} existentes
 * @returns {{ avanzan: Array, congelados: Array }}
 */
export function splitCamposMonotonos(campos = [], existentes = {}) {
  const avanzan = [];
  const congelados = [];
  for (const c of campos) {
    const actual = existentes?.[c.nombre];
    if (actual === undefined || actual === null || actual === '') { avanzan.push(c); continue; }
    const entrante = c.field_value;
    // Se comparan como fechas sólo los campos que lo son; el resto (contadores)
    // avanza si el valor entrante es mayor numéricamente.
    const esFecha = /^\d{4}-\d{2}-\d{2}/.test(String(entrante));
    if (esFecha) {
      if (debeAvanzarFecha(entrante, actual)) avanzan.push(c); else congelados.push(c);
    } else {
      // Sólo los CONTADORES se comparan numéricamente (total de compras, monto,
      // gasto histórico). Un campo que no es número en ninguno de los dos lados
      // (ids, textos, códigos) NO es comparable: se deja pasar para que el dato
      // se mantenga al día en lugar de quedar bloqueado por un NaN.
      const n = parseFloat(String(entrante).replace(/[^0-9.-]/g, ''));
      const a = parseFloat(String(actual).replace(/[^0-9.-]/g, ''));
      const soloDigitos = (v) => /^[0-9]+([.,][0-9]+)?$/.test(String(v).trim());
      if (/^-?\d+(\.\d+)?$/.test(String(entrante).trim()) && /^-?\d+(\.\d+)?$/.test(String(actual).trim())
          && Number.isFinite(n) && Number.isFinite(a)) {
        if (soloDigitos(entrante) && !soloDigitos(actual)) { avanzan.push(c); }
        else if (n > a) avanzan.push(c);
        else congelados.push(c);
      } else {
        avanzan.push(c);   // no comparable: se deja pasar
      }
    }
  }
  return { avanzan, congelados };
}

/**
 * [MERGE SOP] Combina las etiquetas actuales con las nuevas preservando el estatus.
 *
 * @param {string[]} actuales etiquetas que ya tiene el contacto en GHL
 * @param {string[]} nuevas etiquetas que el middleware quiere añadir
 * @returns {{ tags: string[], preservadas: string[], removidas: string[] }}
 */
export function mergeTagsPreservingStatus(actuales = [], nuevas = [], { tratamiento = '' } = {}) {
  // [BLINDAJE NIVEL 1 vs NIVEL 2/3] Si el contacto en GHL YA porta una etiqueta
  // de alguna familia del contrato (`prov-*`, `pagina-*`, `canal-*`, `producto-*` real)
  // puesta por Nivel 1 (Meta), Nivel 2/3 NUNCA la pisa ni la duplica.
  // Solo rellena las familias AUSENTES (ej. leads de formulario creados primero por vTiger)
  // o promueve `producto-desconocido` -> `producto-<padecimiento>`.
  const arrActuales = Array.isArray(actuales) ? actuales : [];
  const normAct = arrActuales.map(t => String(t).trim().toLowerCase());
  const provActual = normAct.find(t => /^prov-[a-z0-9-]+$/.test(t)) || null;
  const pagActual = normAct.find(t => /^pagina-[a-z0-9-]+$/.test(t)) || null;
  const yaTieneProv = Boolean(provActual);
  const yaTienePag = Boolean(pagActual);
  const yaTieneCanal = normAct.some(t => /^canal-[a-z0-9-]+$/.test(t));
  const yaTieneProdReal = normAct.some(t => /^producto-[a-z0-9-]+$/.test(t) && t !== 'producto-desconocido');

  const arrNuevas = Array.isArray(nuevas) ? nuevas : [];
  let provReemplazoPorPagina = null;
  const nuevasFiltradas = arrNuevas.filter(raw => {
    const t = String(raw || '').trim().toLowerCase();
    if (!t) return false;
    if (yaTieneProv && t.startsWith('prov-')) return false;
    if (yaTienePag && t.startsWith('pagina-')) return false;
    if (yaTieneCanal && t.startsWith('canal-')) return false;
    if (yaTieneProdReal && t.startsWith('producto-')) return false;
    if (yaTieneProv && !yaTienePag && t.startsWith('pagina-')) {
      return esParPaginaProveedorValido(t, provActual);
    }
    if (yaTienePag && !yaTieneProv && t.startsWith('prov-')) {
      if (!esParPaginaProveedorValido(pagActual, t)) {
        provReemplazoPorPagina = getProveedorTagPorPaginaTag(pagActual);
        return false;
      }
    }
    return true;
  });
  if (provReemplazoPorPagina && !nuevasFiltradas.some(t => String(t).trim().toLowerCase().startsWith('prov-'))) {
    nuevasFiltradas.push(provReemplazoPorPagina);
  }

  const prodPromovido = (!yaTieneProdReal && tratamiento && String(tratamiento).toLowerCase() !== 'desconocido')
    ? tratamiento
    : null;
  const { tags, removidas } = aplicarContratoEtiquetas({
    actuales: arrActuales,
    producto: prodPromovido,
    agregar: nuevasFiltradas
  });
  const preservadas = TAGS_ESTATUS_PROTEGIDAS.filter(t => tags.includes(t));
  return { tags, preservadas, removidas };
}

/**
 * Resuelve `pagina-*` desde PAGE_MATRIX SOLO cuando (sedeId, proveedor[, canal])
 * identifica de forma unívoca una única fanpage (nunca adivina si hay ambigüedad).
 */
function resolverPaginaUnicaPorSedeProveedor(sedeId, proveedorRaw, canalVtigerRaw) {
  const s = String(sedeId || '').trim().toUpperCase();
  const provTag = etiquetaProveedor(proveedorRaw);
  if (!s || !provTag) return null;
  const entries = Object.values(PAGE_MATRIX).filter(
    e => e.sede === s && etiquetaProveedor(e.proveedor) === provTag
  );
  if (entries.length === 1) return etiquetaPagina(entries[0].pageName);
  const canalUpper = String(canalVtigerRaw || '').trim().toUpperCase();
  if (entries.length > 1 && canalUpper) {
    const porCanal = entries.filter(e => String(e.canal || '').toUpperCase() === canalUpper);
    if (porCanal.length === 1) return etiquetaPagina(porCanal[0].pageName);
  }
  return null;
}

// ------------------------------------------------------------------------------
// 4. CONSTRUCCIÓN DEL PAYLOAD DESDE vTiger
// ------------------------------------------------------------------------------
/**
 * Extrae el teléfono de un registro de vTiger.
 * PRIORIDAD MEDIDA EN VIVO: `homephone` es donde está el 100% de los números
 * reales de los clientes con compra; `mobile`/`phone` suelen venir vacíos.
 */
export function pickPhone(vContact = {}) {
  return normalizeToE164(
    vContact.homephone || vContact.mobile || vContact.phone || vContact.otherphone || ''
  );
}

/**
 * Normaliza el nombre de sede de vTiger (`cf_3451`) al `sedeId` del gateway.
 * @returns {string|null}
 */
export function resolveSedeFromVtiger(vContact = {}) {
  // [OFICINA ACTUAL — 2026-11-18] La sede de DESTINO en GHL se determina por la
  // Oficina Actual (`cf_3590` = ACTUAL_OFICINA), que refleja a dónde fue reasignado
  // el contacto. `cf_3451` (OFICINA) queda SOLO como fallback para registros
  // históricos que aún no tengan cf_3590 poblado.
  const raw = String(vContact.cf_3590 || vContact.cf_3451 || vContact.sede || '').toUpperCase().replace(/[^A-Z]/g, '');
  const conf = SEDES_GATEWAY[raw];
  if (!conf) return null;
  return conf.sedeId;
}

/**
 * Construye las dos cargas del upsert (macro y operativa) a partir del registro
 * de vTiger, ya saneadas.
 *
 * @param {object} vContact   registro de vTiger
 * @param {object} [opts]
 * @param {boolean} [opts.incluirHistorial=true] si el contacto es nuevo, el historial viaja
 * @param {object} [opts.fieldIdsCentral] mapa de IDs descubiertos de la Central
 * @param {object} [opts.fieldIdsSede]    mapa de IDs descubiertos de la sede
 * @param {object} [opts.ghlExistenteCentral] contacto actual en la Central
 * @param {object} [opts.ghlExistenteSede]    contacto actual en la sede
 */
export function buildUpsertPayloads(vContact = {}, opts = {}) {
  const {
    incluirHistorial = true,
    fieldIdsCentral = {},
    fieldIdsSede = {},
    ghlExistenteCentral = null,
    ghlExistenteSede = null
  } = opts;

  const phone = pickPhone(vContact);
  const sedeId = resolveSedeFromVtiger(vContact);
  const sedeConf = sedeId ? SEDES_GATEWAY[sedeId] : null;

  // --- Geografía saneada (ciudad vs estado) ---
  const geo = buildSanitizedGeoFields(vContact, {}, {});

  // --- Tratamiento canónico ---
  const tratamiento = normalizeTreatment(vContact.cf_2610) || '';

  const nombre = [vContact.firstname, vContact.lastname].filter(Boolean).join(' ').trim();
  // Nombre saneado: vTiger trae basura como salutationtype "." o espacios dobles.
  const nombreLimpio = buildNombreFields(vContact);
  const compras = parseInt(vContact.spl_num_compras || '0', 10) || 0;
  const esComprador = compras > 0;

  // ==========================================================================
  // MAPEO COMPLETO vTiger -> GHL (solo se publica en campos que EXISTEN)
  // ==========================================================================
  // Inventario verificado en vivo. vTiger expone 93 campos del contacto (40 con
  // valor). La Cuenta Empresa tiene 41 personalizados y las sedes 29. Se mapea
  // todo lo que tiene destino real; lo que no lo tiene se OMITE en vez de
  // inventar campos o escribir datos en el lugar equivocado.
  //
  // | vTiger                       | GHL                                    |
  // |------------------------------|----------------------------------------|
  // | firstname / lastname         | firstName / lastName (nativos)         |
  // | email                        | email (nativo)                         |
  // | homephone (prioritario)      | phone (nativo)                         |
  // | cf_2572 proveedor            | Proveedor (pendiente de crear)         |
  // | cf_2610 padecimiento         | Tratamiento comprado                   |
  // | cf_3507 canal                | vTiger Canal Captacion                 |
  // | cf_3472 campana              | vTiger Campana Origen / UTM Campaign   |
  // | splareacodes_state(_code)    | state (nativo, saneado)                |
  // | cf_1157 ciudad               | city (nativo)                          |
  // | spl_fecha_ultima_compra      | vTiger Fecha Ultima Compra             |
  // | spl_fecha_primera_compra     | vTiger Fecha Primera Compra            |
  // | spl_num_compras              | vTiger Total Compras                   |
  // | cf_3392 gasto ACUMULADO      | vTiger Total Historico Gastado USD     |
  // | cf_994 estado de venta       | Estado de Compra                       |
  // | cf_1876 estado del embudo    | vTiger Estado Comercial                |
  // | contact_no                   | vTiger Contact No                      |
  // | wcf_acf_atf_3390 asesor      | vTiger Asesor Asignado (solo Empresa)  |
  // | createdtime                  | vTiger Fecha Creacion (solo Empresa)   |
  // | Splash: sin campo destino    | cf_3561 (valor "49", no es anotacion)  |
  // |                              | se DESCARTA: no aporta informacion     |
  // ==========================================================================

  /** Valores comerciales ya normalizados, compartidos por ambas cargas. */
  // [ANTI-ALUCINACION] El estado SÓLO se publica si es un estado real de EE.UU.,
  // validado contra la lista oficial. Antes existía un fallback que escribía el
  // valor crudo sin validar y colaba códigos inválidos (se detectó "VI", que
  // además ni es Virginia: es VA). Es preferible dejar el campo vacío que
  // escribir un valor que no corresponde.
  const estadoResuelto = (() => {
    const codigo = String(vContact.splareacodes_state_code || '').trim().toUpperCase();
    const nombre = String(vContact.splareacodes_state || '').trim();
    if (isUsStateCode(codigo)) return codigo;
    if (isUsStateName(nombre)) return normalizeUsState(nombre);
    if (isUsStateName(codigo)) return normalizeUsState(codigo);
    if (isUsStateCode(nombre)) return nombre.toUpperCase();
    // Nada válido: se OMITE el estado (nunca se escribe un valor sin validar).
    return '';
  })();
  // La zona horaria de vTiger viene como "ESTE"/"PACIFICO"/"CENTRO"/"MONTAÑA" y
  // NO se publica en ningún campo: GHL gestiona su propio `timezone` y escribir
  // una zona inventada es precisamente lo que no debe hacerse.

  // --- Carga MACRO (Cuenta Empresa / Data Warehouse) ---
  const camposMacro = [];
  const push = (mapa, logico, valor) => {
    if (mapa?.[logico] && valor !== undefined && valor !== null && valor !== '') {
      camposMacro.push({ id: mapa[logico], nombre: logico, field_value: valor });
    }
  };

  // Identificación y origen (siempre, para que el contacto quede completo)
  push(fieldIdsCentral, 'oficinaOrigen', sedeId || vContact.cf_3451 || '');
  push(fieldIdsCentral, 'campanaOrigen', vContact.cf_3472 || '');
  // [FIX 29/10 — SEPARACIÓN DE ORÍGENES] El origen de COMPRA de vTiger (cf_3472) va a
  // su PROPIO campo "Origen Compra". "Origen Lead" queda EXCLUSIVO del router (chat).
  push(fieldIdsCentral, 'origenCompra', vContact.cf_3472 || '');
  push(fieldIdsCentral, 'canalCaptacion', vContact.cf_3507 || '');
  push(fieldIdsCentral, 'tratamientoComprado', tratamiento || vContact.cf_2610 || '');
  push(fieldIdsCentral, 'contactoNo', vContact.contact_no || '');
  // SEXO: se publica EXACTAMENTE el valor de vTiger ("Mujer" / "Hombre" /
  // "TERCER"), sin normalizar mayusculas ni traducir, para no alterar el dato.
  push(fieldIdsCentral, 'sexo', String(vContact.cf_2821 || '').trim());
  push(fieldIdsCentral, 'etapaComercial', vContact.cf_994 || '');
  const estadoComercialSaneado = compras > 0
    ? 'CONVERTIDO'
    : (String(vContact.cf_1876 || '').trim().toUpperCase() === 'CONVERTIDO' ? 'SIN VENTA' : (vContact.cf_1876 || 'SIN VENTA'));
  push(fieldIdsCentral, 'estadoComercial', estadoComercialSaneado);
  push(fieldIdsCentral, 'asesorAsignado', vContact.wcf_acf_atf_3390 || '');
  push(fieldIdsCentral, 'fechaCreacion', String(vContact.createdtime || '').slice(0, 10));
  // [SEGMENTACIÓN] Misma fecha en el campo DATE (filtrable por rango).
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(vContact.createdtime || '').slice(0, 10))) {
    push(fieldIdsCentral, 'fechaCreacionFecha', String(vContact.createdtime).slice(0, 10));
  }
  // [SEGMENTACIÓN] Comprador / No Comprador y recompra. El order history los
  // recalcula con el nº REAL de órdenes (más fiable que spl_num_compras), así que
  // este valor es el de arranque y aquel manda al final del flujo.
  {
    const clasif = clasificarCliente({ numCompras: compras });
    push(fieldIdsCentral, 'estadoCompra', clasif.esComprador ? 'Comprador' : 'No Comprador');
    if (clasif.fuenteUltimaOrden) push(fieldIdsCentral, 'fuenteUltimaOrden', clasif.fuenteUltimaOrden);
  }
  if (vContact.cf_2572) {
    let prov = String(vContact.cf_2572).trim().toUpperCase();
    if (/pikalex|pikales/i.test(prov)) prov = 'CLICK2RING';
    push(fieldIdsCentral, 'proveedor', prov);
  }
  push(fieldIdsCentral, 'ultimaInteraccion', new Date().toISOString());

  if (incluirHistorial) {
    // [AVANCE MONÓTONO] El historial se construye SIEMPRE, aunque el contacto ya
    // exista. Antes se omitía para "proteger" el historial, pero eso CONGELABA
    // `Fecha Ultima Compra`: un cliente que volvía a comprar nunca actualizaba su
    // fecha, y la mitad de los contactos en GHL quedó sin ella. Ahora el filtro
    // `soloAvances` decide campo por campo: escribe si GHL no lo tiene o si el
    // dato de vTiger es más reciente, y lo omite si retrocedería.
    push(fieldIdsCentral, 'totalCompras', String(compras));
    push(fieldIdsCentral, 'fechaUltimaCompra', vContact.spl_fecha_ultima_compra || '');
    push(fieldIdsCentral, 'fechaPrimeraCompra', vContact.spl_fecha_primera_compra || '');
    // [PRECIO VENTA — CORRECCIÓN] Ya NO se escribe desde cf_3392 (gasto acumulado,
    // "0.00000" para compradores recientes). El "Precio venta" real lo publica el
    // order history desde el total de la ÚLTIMA orden (hdnGrandTotal), que nunca es
    // cero para una compra confirmada.
    push(fieldIdsCentral, 'idClienteVt', vContact.id || '');
    // `cf_3392` fue VERIFICADO en vivo como el GASTO TOTAL ACUMULADO (queda para el
    // campo "Total Historico Gastado USD", que sí representa el acumulado).
    if (vContact.cf_3392) push(fieldIdsCentral, 'totalHistorico', String(vContact.cf_3392));
  }

  const macro = {
    locationId: CENTRAL_LOCATION_ID,
    phone,
    firstName: nombreLimpio.firstName,
    lastName: nombreLimpio.lastName,
    name: nombreLimpio.name,
    email: vContact.email || undefined,
    // La ciudad sale de cf_1157 (la operativa real); el estado de splareacodes_*
    // porque mailingcity/mailingstate están restringidos por rol.
    city: geo.find(g => g.key === 'city')?.field_value || undefined,
    state: geo.find(g => g.key === 'state')?.field_value || estadoResuelto || undefined,
    source: 'vTiger',
    customFields: camposMacro
  };

  // --- Carga OPERATIVA (subcuenta de la sede) ---
  const camposSede = [];
  const pushSede = (logico, valor) => {
    if (fieldIdsSede?.[logico] && valor !== undefined && valor !== null && valor !== '') {
      camposSede.push({ id: fieldIdsSede[logico], nombre: logico, field_value: valor });
    }
  };

  pushSede('oficinaOrigen', sedeId || '');
  pushSede('campanaOrigen', vContact.cf_3472 || '');
  // [FIX 29/10] La sede recibe el origen de COMPRA en "Origen Compra" (separado del chat).
  pushSede('origenCompra', vContact.cf_3472 || '');
  pushSede('canalCaptacion', vContact.cf_3507 || '');
  pushSede('tratamientoComprado', tratamiento || vContact.cf_2610 || '');
  pushSede('contactoNo', vContact.contact_no || '');
  // La sede tambien recibe el sexo (es dato de atencion al cliente).
  pushSede('sexo', String(vContact.cf_2821 || '').trim());
  pushSede('etapaComercial', vContact.cf_994 || '');
  pushSede('estadoComercial', estadoComercialSaneado);
  if (vContact.cf_2572) {
    let prov = String(vContact.cf_2572).trim().toUpperCase();
    if (/pikalex|pikales/i.test(prov)) prov = 'CLICK2RING';
    pushSede('proveedor', prov);
  }
  pushSede('ultimaInteraccion', new Date().toISOString());
  // [FILL SEDE — 2026-11-18] Antes estos 3 campos SOLO iban a la Cuenta Empresa,
  // dejando vacías en las subcuentas de sede las Smart Lists de SMS: monto total
  // (cf_3392), asesor asignado (wcf_acf_atf_3390) y fecha de creación.
  pushSede('totalHistorico', vContact.cf_3392 || '');
  pushSede('asesorAsignado', vContact.wcf_acf_atf_3390 || '');
  pushSede('fechaCreacion', String(vContact.createdtime || '').slice(0, 10));
  // [SEGMENTACIÓN] Los mismos campos derivados en la subcuenta de la sede: es ahí
  // donde marketing crea las Listas Inteligentes y lanza los SMS.
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(vContact.createdtime || '').slice(0, 10))) {
    pushSede('fechaCreacionFecha', String(vContact.createdtime).slice(0, 10));
  }
  {
    const clasif = clasificarCliente({ numCompras: compras });
    pushSede('estadoCompra', clasif.esComprador ? 'Comprador' : 'No Comprador');
    if (clasif.fuenteUltimaOrden) pushSede('fuenteUltimaOrden', clasif.fuenteUltimaOrden);
  }
  // [FILL ATRIBUCIÓN — 2026-11-18] Campos que antes solo escribía el router (Meta)
  // o el reverse-sync, dejando VACÍOS a los compradores del backfill/sales-bridge.
  pushSede('idAnuncio', vContact.cf_2850 || '');
  pushSede('adIdAlt', vContact.cf_2850 || '');
  pushSede('utmCampaign', vContact.cf_3472 || '');
  // Todo contacto sincronizado tiene teléfono (es la llave única): se marca "Sí".
  pushSede('tieneTelefono', 'Sí');
  pushSede('sedeTiendaCompra', sedeId || '');
  pushSede('fechaCompra', vContact.spl_fecha_ultima_compra || '');

  if (incluirHistorial) {
    pushSede('totalCompras', String(compras));
    pushSede('fechaUltimaCompra', vContact.spl_fecha_ultima_compra || '');
    pushSede('fechaPrimeraCompra', vContact.spl_fecha_primera_compra || '');
    // [PRECIO VENTA] Igual que en macro: ya no desde cf_3392; lo escribe el order
    // history desde el total de la última orden confirmada.
    pushSede('idClienteVt', vContact.id || '');
  }

  const operativa = {
    locationId: sedeConf?.ghl?.locationId || null,
    phone,
    firstName: nombreLimpio.firstName,
    lastName: nombreLimpio.lastName,
    name: nombreLimpio.name,
    email: vContact.email || undefined,
    city: geo.find(g => g.key === 'city')?.field_value || undefined,
    state: geo.find(g => g.key === 'state')?.field_value || estadoResuelto || undefined,
    source: vContact.cf_3472 || 'vTiger',
    customFields: camposSede
  };

  // [MERGE SOP -> AVANCE MONÓTONO] Ya NO se bloquea el historial cuando el
  // contacto existe. Bloquearlo congelaba `Fecha Ultima Compra` en el valor de la
  // primera sincronización, así que un cliente que VOLVÍA A COMPRAR nunca
  // actualizaba su fecha: el 50% de los contactos en GHL quedó sin fecha, y la
  // Smart List "compras de la última semana" (base de una campaña de SMS) no
  // podía funcionar. La regla correcta es "no retroceder", no "no tocar".
  //
  // `ghlExistente*` puede venir como objeto de contacto (con customFields) o como
  // simple booleano. Se extrae el valor actual de cada campo para compararlo.
  // Mapa { idDeCampoGHL: valorActual } a partir del contacto que ya existe en GHL.
  // Se indexa por ID porque es lo único estable entre las tres cuentas (los campos
  // lógicos se resuelven a IDs distintos en cada location).
  const valoresActuales = (existente) => {
    const mapa = {};
    if (!existente || typeof existente !== 'object') return mapa;
    for (const f of (existente.customFields || [])) {
      const valor = f.value ?? f.field_value;
      if (valor !== undefined && valor !== null && valor !== '') mapa[f.id] = valor;
    }
    return mapa;
  };
  const porIdMacro = valoresActuales(ghlExistenteCentral);
  const porIdSede = valoresActuales(ghlExistenteSede);

  // [SOBERANÍA DE ATRIBUCIÓN NIVEL 1] Si el contacto en GHL ya tiene atribución viva
  // escrita por Meta/Nivel 1 (`utmCampaign`, `campanaOrigen`, `canalCaptacion`), Nivel 2/3
  // NO la sobreescribe con `cf_3472`/`cf_3507` de vTiger (evita degradar `FB-MSGR-FORM`
  // a `FORM` o pisar el nombre real de la campaña Meta `🔵INHOUSE--PALACIOS -FM`).
  const CAMPOS_ATRIBUCION_N1 = new Set(['utmCampaign', 'campanaOrigen', 'canalCaptacion']);
  operativa.customFields = operativa.customFields.filter(c => {
    if (!CAMPOS_ATRIBUCION_N1.has(c.nombre)) return true;
    const actualGhl = porIdSede[c.id];
    return actualGhl === undefined || actualGhl === null || String(actualGhl).trim() === '';
  });
  if (ghlExistenteSede && /^(PALACIOS|BENAVIDES|ROOSEVELT|PIURA)-/i.test(String(ghlExistenteSede.source || '').trim())) {
    delete operativa.source;
  }

  /**
   * Deja pasar SÓLO los campos que aportan avance. Un campo cuyo valor actual en
   * GHL ya es igual o más reciente que el de vTiger se descarta del payload, así
   * no se pisa información buena con información vieja.
   */
  const soloAvances = (campos, porId) => campos.filter(c => {
    const actual = porId[c.id];
    if (actual === undefined) return true;   // GHL no tiene el dato: se escribe
    const r = splitCamposMonotonos([c], { [c.nombre]: actual });
    return r.avanzan.length > 0;
  });

  /**
   * [SEDE-SHIELD — FUGA REAL DETECTADA] Neutraliza todo dato comercial que
   * pertenezca a OTRA sede.
   *
   * Se verificó con un comprador de Palacios que, si el registro llegara
   * etiquetado con otra sede, el payload escribía en la subcuenta de destino:
   *   campanaOrigen = "PALACIOS-CLICK2RING-FB-MSGR-Artritis"
   *   contactoNo    = "CON6501"    (código de cliente de Palacios)
   *   idClienteVt   = "12x35433"   (id de vTiger de Palacios)
   *   source        = "PALACIOS-..."
   * Es decir: la subcuenta de Benavides habría recibido datos de Palacios.
   *
   * El motor enruta por `cf_3451`, pero un solo dato mal etiquetado bastaba para
   * arrastrar la sede ajena. Aquí se comprueba el CONTENIDO, no la etiqueta: si
   * un campo nombra una sede distinta a la del destino, se VACÍA en lugar de
   * propagarse. Se prefiere el campo vacío a un dato de otra sede.
   */
  const sedeDestino = String(sedeId || '').toUpperCase().trim();
  const neutralizarSedeAjena = (campos = []) => campos.map(c => {
    const sedeEnValor = detectarSedeEnTexto(c.field_value);
    if (sedeEnValor && sedeEnValor !== sedeDestino) {
      console.warn(`[Dual Sync] [SEDE-SHIELD] Campo "${c.nombre}" contenía la sede ${sedeEnValor} y el destino es ${sedeDestino}: se vacía para no filtrar datos de otra sede.`);
      return { ...c, field_value: '' };
    }
    return c;
  });

  // Se aplica ANTES del filtro monótono: un valor de sede ajena no debe ni
  // compararse contra el actual, porque no corresponde a esta subcuenta.
  macro.customFields = neutralizarSedeAjena(macro.customFields);
  operativa.customFields = neutralizarSedeAjena(operativa.customFields);

  // El campo nativo `source` también puede arrastrar el nombre de la sede ajena.
  const sourceEnMacro = detectarSedeEnTexto(macro.source);
  if (sourceEnMacro && sourceEnMacro !== sedeDestino) macro.source = 'vTiger';
  const sourceEnSede = detectarSedeEnTexto(operativa.source);
  if (sourceEnSede && sourceEnSede !== sedeDestino) operativa.source = 'vTiger';

  // ---------------------------------------------------------------------------
  // [SEDE-SHIELD ESTRUCTURAL] Verificación de origen, no de contenido.
  //
  // La detección por texto cubre los campos que NOMBRAN la sede (campaña, source,
  // origen). Pero `contactoNo` e `idClienteVt` son IDENTIFICADORES de vTiger: no
  // contienen el nombre de la sede, así que una comprobación de texto no puede
  // verlos. Su protección es distinta y más fuerte: el registro de vTiger del que
  // salen debe pertenecer a la sede de DESTINO.
  //
  // Medición real: en 200 compradores, el 100% tiene `cf_3451` y NINGUNO tiene
  // una campaña que nombre otra sede. Por tanto hoy la fuga no es alcanzable. Esta
  // guarda existe para que, si algún día el dato se corrompe en origen, los
  // identificadores de una sede no viajen a la subcuenta de otra: se prefiere
  // dejar el campo vacío antes que escribir un id que no corresponde.
  // ---------------------------------------------------------------------------
  const sedeOrigenRegistro = String(vContact.cf_3590 || vContact.cf_3451 || '').toUpperCase().trim();
  const origenCoincide = Boolean(sedeDestino) && sedeOrigenRegistro === sedeDestino;
  if (!origenCoincide) {
    recordAuditEvent({
      type: 'SEDE_SHIELD_ORIGIN_MISMATCH',
      severity: 'critical',
      vTigerId: vContact.id || null,
      sedeOrigenRegistro: sedeOrigenRegistro || '(vacía)',
      sedeDestino: sedeDestino || '(vacía)',
      reason: 'el registro de vTiger no pertenece a la sede de destino: se purgan sus identificadores'
    });
    const purgar = (campos = []) => campos.map(c =>
      (c.nombre === 'idClienteVt' || c.nombre === 'contactoNo') ? { ...c, field_value: '' } : c
    );
    macro.customFields = purgar(macro.customFields);
    operativa.customFields = purgar(operativa.customFields);
    console.error(`[Dual Sync] [SEDE-SHIELD] Registro ${vContact.id} es de ${sedeOrigenRegistro || '(sin sede)'} y el destino es ${sedeDestino || '(sin sede)'}: se purgan idClienteVt y contactoNo.`);
  }

  // ==========================================================================
  // [MODO ESPEJO — 27/11/2026] "Todo lo de vTiger debe verse reflejado en GHL y
  // cada cosa debe poder actualizarse".
  //
  // ANTES (filtro monótono): un contador sólo se escribía si era MAYOR y una fecha
  // sólo si era MÁS RECIENTE. Efecto medido: si vTiger corregía una compra (3 → 1),
  // anulaba una orden o corregía una fecha hacia atrás, **GHL quedaba con el dato
  // viejo para siempre**. El filtro existía para protegerse de payloads atrasados,
  // pero hoy el registro SIEMPRE se relee de vTiger antes de escribir (backfill,
  // sales bridge y Nivel 3), así que ese riesgo no aplica.
  //
  // AHORA (por defecto): se publica el ESTADO ACTUAL de vTiger. Se conserva una
  // única protección: los vaciados deliberados del Sede-Shield (campo = '') siguen
  // viajando, para que un dato de otra sede no quede pegado.
  //
  // Para volver al comportamiento anterior: GHL_MODO_ESPEJO=false.
  // ==========================================================================
  const MODO_ESPEJO = String(process.env.GHL_MODO_ESPEJO ?? 'true').toLowerCase() !== 'false';
  if (MODO_ESPEJO) {
    // Única protección que se conserva: un CONTADOR que llega en 0 no debe borrar un
    // valor positivo ya conocido. En este vTiger `spl_num_compras` queda en 0 en
    // compradores recientes aunque exista la orden (documentado y medido), así que
    // "0" es un centinela de "no calculado", no una corrección real. Las
    // correcciones reales (3 → 1) sí se publican.
    const CONTADORES = new Set(['totalCompras', 'totalHistorico', 'numCompras', 'precioVenta']);
    const protegerCentinelaCero = (campos = [], porId = {}) => campos.filter(c => {
      if (!CONTADORES.has(c.nombre)) return true;
      const entrante = parseFloat(String(c.field_value ?? '').replace(/[^0-9.-]/g, ''));
      const actual = parseFloat(String(porId[c.id] ?? '').replace(/[^0-9.-]/g, ''));
      const llegaCero = !Number.isFinite(entrante) || entrante === 0;
      const actualPositivo = Number.isFinite(actual) && actual > 0;
      return !(llegaCero && actualPositivo);
    });
    macro.customFields = protegerCentinelaCero(macro.customFields, porIdMacro);
    operativa.customFields = protegerCentinelaCero(operativa.customFields, porIdSede);
    if (macro.customFields.length === 0 && operativa.customFields.length === 0) {
      recordAuditEvent({ type: 'DUAL_SYNC_EMPTY_PAYLOAD', severity: 'warn', vTigerId: vContact.id || null });
    }
  } else {
    macro.customFields = soloAvances(macro.customFields, porIdMacro);
    operativa.customFields = soloAvances(operativa.customFields, porIdSede);
  }

  const particionMacro = { protegidos: [] };
  const particionSede = { protegidos: [] };

  // [19/10 — REDUCCIÓN DE ETIQUETAS] 'vtiger' y 'vtiger-sincronizado' eran ruido
  // redundante: cliente-vtiger/convertido/compro ya resumen el estado comercial.
  // [AUDITORÍA 27/11] Las etiquetas se construyen con el CONTRATO ÚNICO
  // (domain/ghl_tags.js): un solo vocabulario para N1 y N2. Antes se repetían aquí
  // los mapas de proveedor/canal y se generaba `producto-<texto libre>` con
  // `toLowerCase()` (podía producir `producto-tetosterona` o `producto--`).
  // [CONTRATO ÚNICO — 27/11] El equipo de redes trabaja SOLO con `prov-*` y
  // `pagina-*`. Ya NO se escriben `sede-*`, `canal-*` ni `producto-*`: el canal, la
  // sede y el tratamiento viven en sus custom fields. Cada etiqueta de más era
  // ruido que ensuciaba las vistas de chat.
  // [CONTRATO ÚNICO 4 FAMILIAS] Cuando un lead de formulario/WhatsApp entra primero por
  // vTiger (Nivel 3) antes que por Meta Leadgen, emitimos sus etiquetas del contrato
  // (`prov-*`, `canal-*`, `producto-*` y `pagina-*` si es unívoca) para que sea visible
  // de inmediato en las vistas de GHL. `mergeTagsPreservingStatus` garantiza que NUNCA
  // se pise una etiqueta ya asignada por Nivel 1 (Meta).
  const tagsNuevas = [];
  const provTag = etiquetaProveedor(vContact.cf_2572);
  if (provTag) tagsNuevas.push(provTag);
  const pagTag = resolverPaginaUnicaPorSedeProveedor(sedeId, vContact.cf_2572, vContact.cf_3507);
  if (pagTag) tagsNuevas.push(pagTag);
  const canalTag = etiquetaCanal(vContact.cf_3507);
  if (canalTag) tagsNuevas.push(canalTag);
  const prodTag = (tratamiento && String(tratamiento).toLowerCase() !== 'desconocido')
    ? etiquetaProducto(tratamiento)
    : null;
  if (prodTag) tagsNuevas.push(prodTag);

  return {
    phone,
    sedeId,
    esComprador,
    tratamiento,
    macro,
    operativa,
    protegidos: {
      macro: particionMacro.protegidos,
      sede: particionSede.protegidos
    },
    tagsNuevas
  };
}

// ------------------------------------------------------------------------------
// 5. BÚSQUEDA PREVIA (necesaria para decidir si se protege el historial)
// ------------------------------------------------------------------------------
/**
 * Busca un contacto por teléfono dentro de una location.
 *
 * CORRECCIÓN VERIFICADA EN VIVO: `/contacts/search` responde **HTTP 400** en esta
 * cuenta, por lo que la búsqueda devolvía `null` siempre y el motor concluía
 * "no existe" aunque el contacto sí existiera. El endpoint correcto es
 * `/contacts/?locationId=...&query=...`.
 *
 * @returns {object|null} contacto existente o null
 */
export async function findContactByPhone(locationId, phone, headers) {
  if (!locationId || !phone) return null;
  const limpio = String(phone).replace(/\D/g, '');
  if (limpio.length < 7) return null;
  const last10 = limpio.slice(-10);
  const e164 = normalizeToE164(phone) || (limpio.length === 10 ? `+1${limpio}` : `+${limpio}`);

  // 1. [LLAVE PRIMARIA — CERO RETRASO DE INDEXACIÓN]
  // `/contacts/search/duplicate` consulta directo la base por teléfono (50ms) sin esperar
  // al índice full-text `?query=`. Evita falsos `null` en leads recién llegados de Meta.
  try {
    const dupRes = await ghlFetch(
      `https://services.leadconnectorhq.com/contacts/search/duplicate?locationId=${locationId}&number=${encodeURIComponent(e164)}`,
      { headers },
      1,
      'Dual Sync'
    );
    if (dupRes.status === 200) {
      const dupData = await dupRes.json().catch(() => ({}));
      if (dupData?.contact?.id) return dupData.contact;
    }
  } catch (err) {
    console.warn(`[Dual Sync] [DUP-SEARCH-WARN] ${locationId}: ${err.message}`);
  }

  // 2. Respaldo por buscador de texto con los últimos 10 dígitos (sin el prefijo '1').
  try {
    const res = await ghlFetch(
      `https://services.leadconnectorhq.com/contacts/?locationId=${locationId}&query=${last10}`,
      { headers },
      1,
      'Dual Sync'
    );
    if (res.status !== 200) {
      console.warn(`[Dual Sync] [SEARCH-WARN] Búsqueda de contacto HTTP ${res.status} en ${locationId}.`);
      return null;
    }
    const data = await res.json();
    const contactos = data.contacts || [];
    return contactos.find(c => String(c.phone || '').replace(/\D/g, '').endsWith(last10)) || contactos[0] || null;
  } catch (err) {
    console.warn(`[Dual Sync] [SEARCH-WARN] ${locationId}: ${err.message}`);
    return null;
  }
}

// ------------------------------------------------------------------------------
// 6. UPSERT CON PROTECCIÓN DE HISTORIAL
// ------------------------------------------------------------------------------
/**
 * Ejecuta un upsert hacia una location aplicando el MERGE SOP.
 *
 * @param {object} payload carga base (con locationId, phone, customFields…)
 * @param {object} ctx
 * @param {string} ctx.apiKey
 * @param {object} ctx.headers
 * @param {object|null} ctx.existente contacto ya existente en esa location
 * @param {string[]} ctx.tagsNuevas
 * @returns {Promise<{ok:boolean, created:boolean, contactId:string|null, status:number, error?:string, tagsPreservadas:string[]}>}
 */
export async function upsertWithHistoryProtection(payload, ctx = {}) {
  const { headers, existente = null, tagsNuevas = [], tratamiento = '' } = ctx;

  const body = { ...payload };
  if (!body.locationId) {
    return { ok: false, created: false, contactId: null, status: 0, error: 'locationId ausente', tagsPreservadas: [] };
  }

  // [SOBERANÍA DE ETIQUETAS NIVEL 1 vs NIVEL 2/3]
  // En GHL API v2, enviar `tags` dentro de `POST /contacts/upsert` REEMPLAZA toda la lista.
  // - Si `existente` fue confirmado (leído por llave primaria), solo enviamos `body.tags`
  //   cuando hay un cambio real (ej. promover producto-desconocido o agregar prov-* faltante),
  //   conservando intactas `pagina-*`, `canal-*`, `producto-*`, `prov-*` y `sms-enviado`.
  // - Si `existente` es null, JAMÁS enviamos `body.tags` en el upsert (evita borrar tags de
  //   Nivel 1 ante cualquier carrera de milisegundos). Si GHL confirma `created === true`,
  //   se añaden aditivamente con `POST /contacts/{id}/tags`.
  const tagsActuales = Array.isArray(existente?.tags) ? existente.tags : [];
  const merged = mergeTagsPreservingStatus(tagsActuales, tagsNuevas, { tratamiento });
  if (existente?.id && merged.tags.length > 0) {
    const setAct = new Set(tagsActuales.map(t => String(t).trim().toLowerCase()));
    const setNew = new Set(merged.tags.map(t => String(t).trim().toLowerCase()));
    const cambioReal = setAct.size !== setNew.size || [...setNew].some(t => !setAct.has(t));
    if (cambioReal) body.tags = merged.tags;
  } else {
    delete body.tags;
  }

  delete body.postalCode;

  // [SOBERANÍA DE FUENTE DE CONTACTO — ORIGEN MÁS RECIENTE DE LOA ENGINE]
  // `contact.source` en GHL debe conservar siempre el origen estructurado más reciente
  // generado por LOA Engine (ej. "PALACIOS-ERNESTO-FB-MSGR-Potencia"). Nivel 2/3 (vTiger)
  // escribe su origen histórico en el CF "Origen Compra" / "Campaña Origen" sin pisar `source`.
  const sourceActualGhl = String(existente?.source || '').trim();
  const tieneOrigenEstructuradoN1 = /^(PALACIOS|BENAVIDES|ROOSEVELT|PIURA)-[A-Z0-9_]+-/i.test(sourceActualGhl);
  if (tieneOrigenEstructuradoN1) {
    delete body.source;
  }

  // [BLINDAJE NOMBRES LEAD / DÍGITOS]
  // - GHL API v2 ignora `""` en firstName/lastName pero SÍ borra con `null`.
  // - Si vTiger no trae nombre real (`""`) y GHL tiene basura ("LEAD", dígitos), enviamos `null` para limpiarlo.
  // - Si vTiger no trae nombre real (`""`) y GHL YA tiene un nombre real limpio (ej. de Facebook), omitimos el campo para NO pisarlo.
  const cleanFn = limpiarNombre(body.firstName);
  const cleanLn = limpiarNombre(body.lastName);
  const ghlFnActual = existente?.firstName ?? '';
  const ghlLnActual = existente?.lastName ?? '';

  if (cleanFn) {
    body.firstName = cleanFn;
  } else if (existente && ghlFnActual && esNombreBasura(ghlFnActual)) {
    body.firstName = null;
  } else {
    delete body.firstName;
  }

  if (cleanLn) {
    body.lastName = cleanLn;
  } else if (existente && ghlLnActual && esNombreBasura(ghlLnActual)) {
    body.lastName = null;
  } else {
    delete body.lastName;
  }

  const finalFn = body.firstName || (!esNombreBasura(ghlFnActual) ? limpiarNombre(ghlFnActual) : '');
  const finalLn = body.lastName || (!esNombreBasura(ghlLnActual) ? limpiarNombre(ghlLnActual) : '');
  const fullClean = [finalFn, finalLn].filter(Boolean).join(' ').trim();
  if (fullClean) {
    body.name = fullClean;
  } else if (existente && ((ghlFnActual && esNombreBasura(ghlFnActual)) || (ghlLnActual && esNombreBasura(ghlLnActual)))) {
    body.name = null;
  } else {
    delete body.name;
  }

  const res = await ghlFetch('https://services.leadconnectorhq.com/contacts/upsert', {
    method: 'POST',
    headers: { ...headers, 'Version': '2021-07-28' },
    body: JSON.stringify(body)
  }, 1, 'Dual Sync');

  if (res.status === 200 || res.status === 201) {
    const data = await res.json().catch(() => ({}));
    const contactId = data?.contact?.id || data?.id || null;
    if (contactId) {
      // [ANTI-BUCLE] Marca el contacto como atendido para evitar que el Radar Nivel 1
      // lo vuelva a rutear cuando detecte que su date_updated cambió por esta escritura.
      marcarAtendido(contactId, 0);
    }
    // [FUENTE DE VERDAD] La respuesta del upsert trae `new: true` cuando CREA el
    // contacto y `new: false` cuando lo ACTUALIZA (verificado en vivo). Antes se
    // inferia de la busqueda previa, que falla por el retraso de indexacion de
    // GHL: recien creado el contacto, la busqueda devuelve vacio y el motor
    // reportaba `created: true` en cada corrida aunque ya existiera.
    //
    // [ROBUSTEZ] Se comprueba tambien `contact.new` porque GHL ha anidado el dato
    // dentro del objeto `contact` en algunas respuestas. Si no viene en ninguna de
    // las dos formas, se cae al fallback por busqueda previa. El backfill ADEMAS
    // mide el avance real por diferencia de conteo de contactos
    // (`contarContactosGhl`), que no depende de esta respuesta.
    const created = typeof data?.new === 'boolean'
      ? data.new
      : typeof data?.contact?.new === 'boolean'
        ? data.contact.new
        : !existente;
    // Si es un contacto genuinamente nuevo creado por vTiger (no existía en GHL),
    // añadimos `tagsNuevas` por vía aditiva (`POST /contacts/{id}/tags`) sin riesgo de pisar nada.
    if (created && contactId && !existente?.id && merged.tags.length > 0) {
      try {
        await ghlFetch(`https://services.leadconnectorhq.com/contacts/${contactId}/tags`, {
          method: 'POST',
          headers: { ...headers, 'Version': '2021-07-28' },
          body: JSON.stringify({ tags: merged.tags })
        }, 1, 'Dual Sync');
      } catch { /* no crítico: el contacto ya fue creado */ }
    }
    return {
      ok: true,
      created,
      contactId,
      status: res.status,
      tagsPreservadas: merged.preservadas
    };
  }

  const errorText = await res.text().catch(() => '');
  return {
    ok: false,
    created: false,
    contactId: null,
    status: res.status,
    error: errorText.slice(0, 300),
    tagsPreservadas: merged.preservadas
  };
}

// ------------------------------------------------------------------------------
// 7. ORQUESTADOR: SINCRONIZACIÓN DUAL
// ------------------------------------------------------------------------------
/**
 * Procesa UN registro de vTiger y lo distribuye a las cuentas configuradas.
 *
 * @param {object} vContact
 * @returns {Promise<object>} resultado discriminado
 */
export async function syncVtigerContactDual(vContact = {}, { permitirLead = false } = {}) {
  const phone = pickPhone(vContact);
  const nombre = `${vContact.firstname || ''} ${vContact.lastname || ''}`.trim();

  // --- [REGLA DE NEGOCIO] Sólo compradores ---
  // Los leads no se mudan por este conducto: entran por necesidad del negocio o
  // por RECONTACTO (otro flujo). `permitirLead` existe únicamente para ese caso
  // explícito; nunca se activa por defecto.
  if (SOLO_COMPRADORES && !permitirLead && !esRegistroComprador(vContact)) {
    recordAuditEvent({
      type: 'DUAL_SYNC_SKIPPED_NOT_BUYER',
      severity: 'info',
      vTigerId: vContact.id || null,
      nombre: nombre.slice(0, 60),
      sede: vContact.cf_3451 || null,
      compras: parseInt(vContact.spl_num_compras || '0', 10) || 0,
      reason: 'sólo se sincronizan compradores; los leads entran por recontacto'
    });
    console.log(`[Dual Sync] [SKIP-LEAD] ${nombre || vContact.id} no tiene compras: no se muda (regla: sólo compradores).`);
    return { ok: false, skipped: true, reason: 'no es comprador (los leads no se sincronizan)' };
  }

  // --- VALIDACIÓN (Drop Rule) ---
  if (!phone) {
    recordAuditEvent({
      type: 'DUAL_SYNC_DROPPED_NO_PHONE',
      severity: 'warn',
      vTigerId: vContact.id || null,
      nombre: nombre.slice(0, 60),
      sede: vContact.cf_3451 || null,
      reason: 'sin teléfono válido en formato E.164'
    });
    return { ok: false, skipped: true, reason: 'sin teléfono válido' };
  }

  const sedeId = resolveSedeFromVtiger(vContact);
  if (!sedeId) {
    recordAuditEvent({
      type: 'DUAL_SYNC_DROPPED_NO_SEDE',
      severity: 'warn',
      vTigerId: vContact.id || null,
      nombre: nombre.slice(0, 60),
      sedeRecibida: vContact.cf_3451 || '(vacío)',
      reason: 'sede no reconocida en cf_3451'
    });
    return { ok: false, skipped: true, reason: 'sede no reconocida' };
  }

  // La sede debe estar registrada en el gateway (para conocer su identidad), pero
  // puede NO tener subcuenta GHL propia todavía (Roosevelt/Piura). En ese caso NO
  // se descarta el contacto: se espeja SOLO hacia la Cuenta Empresa, que es la
  // copia fiel de vTiger para medicion. Solo se omite si ADEMAS la Empresa no esta
  // configurada (no habria ningun destino).
  const sedeSinSubcuenta = SEDES_GATEWAY[sedeId].isConfigured === false;
  if (sedeSinSubcuenta && !isCentralConfigured()) {
    recordAuditEvent({
      type: 'DUAL_SYNC_DROPPED_SEDE_UNCONFIGURED',
      severity: 'error',
      vTigerId: vContact.id || null,
      sede: sedeId,
      reason: 'sede sin credenciales y Empresa no configurada: sin destino'
    });
    return { ok: false, skipped: true, reason: `sede ${sedeId} sin credenciales y Empresa no configurada` };
  }

  // [PRE-GATE DE VTIGER] Si los datos COMERCIALES no cambiaron desde la última vez,
  // se salta TODA la sincronización (0 GET + 0 PUT en GHL). Reduce el tráfico del
  // Reverse Sync/reactivo cuando vTiger mueve `modifiedtime` por cambios
  // administrativos que no afectan a los ~33 campos que importan a GHL.
  if (await deberiaSaltarVtiger(`${sedeId}:${phone}`, vContact)) {
    return { ok: true, skipped: true, reason: 'NO_CHANGES_VTIGER', phone, sedeId };
  }

  const resultado = { ok: true, phone, sedeId, macro: null, operativa: null, contactId: null };

  // --- API KEY de cada destino (cada subcuenta usa la suya) ---
  const sedeHeaders = {
    'Authorization': `Bearer ${SEDES_GATEWAY[sedeId].ghl.apiKey}`,
    'Version': '2021-07-28',
    'Content-Type': 'application/json',
    'Accept': 'application/json'
  };

  // ====== LLAMADA 1: MACRO (Cuenta Empresa) ======
  if (isCentralConfigured()) {
    const centralHeaders = {
      'Authorization': `Bearer ${CENTRAL_API_KEY}`,
      'Version': '2021-07-28',
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    };
    const fieldsCentral = await resolveCustomFieldIds(CENTRAL_LOCATION_ID, centralHeaders);
    const existenteCentral = await findContactByPhone(CENTRAL_LOCATION_ID, phone, centralHeaders);

    // [REGLA DE MERGE — LA SEDE MAS RECIENTE GANA]
    // En la Empresa, si el mismo teléfono ya existe con una fecha de última compra
    // MAS RECIENTE (de la otra sede), se omite el upsert para no rebajar el dato.
    // Las sedes siguen su curso normal: esto sólo protege la cuenta de inteligencia.
    if (sedeMasRecienteYaSincronizada(existenteCentral, fieldsCentral, vContact)) {
      resultado.macro = { ok: true, skipped: true, reason: 'la sede mas reciente ya esta sincronizada en la Empresa' };
      recordAuditEvent({
        type: 'DUAL_SYNC_MACRO_OLDER_SEDE_SKIPPED',
        severity: 'info',
        vTigerId: vContact.id,
        sede: sedeId,
        reason: 'la Empresa ya tiene una fecha de ultima compra mas reciente (de otra sede): no se rebaja'
      });
    } else {
      const construido = buildUpsertPayloads(vContact, {
        // [DEFECTO CORREGIDO — CAUSA DE ~37% DE CONTACTOS SIN FECHA DE COMPRA]
        // ANTES: `incluirHistorial: !existenteCentral`. Si el contacto YA existia en
        // GHL (caso normal: entro como LEAD por el router y DESPUES aparece como
        // COMPRADOR en vTiger), el historial NO viajaba: se omitian totalCompras,
        // Fecha Ultima Compra, Fecha Primera Compra, precioVenta e idClienteVt.
        // Resultado real medido: contactos con 4 compras en vTiger quedaban en GHL
        // como "No Comprador", sin fecha y sin monto, para siempre.
        //
        // AHORA: el historial viaja SIEMPRE. Es seguro porque `soloAvances` filtra
        // campo por campo: escribe si GHL no lo tiene, o si el dato de vTiger es
        // mas reciente; jamas pisa informacion buena con informacion vieja.
        incluirHistorial: true,
        fieldIdsCentral: fieldsCentral,
        ghlExistenteCentral: existenteCentral
      });

      // [DIFFING GATE] Si el payload hacia Central no cambió, se salta (0 llamadas).
      const saltaMacro = await deberiaSaltar(`central:${phone}`, construido.macro);
      resultado.macro = saltaMacro
        ? { ok: true, skipped: true, reason: 'NO_CHANGES', contactId: existenteCentral?.id || null }
        : await upsertWithHistoryProtection(construido.macro, {
            headers: centralHeaders,
            existente: existenteCentral,
            tagsNuevas: construido.tagsNuevas
          });

      // [DEFECTO CORREGIDO] El audit leia `construido.macro` (el PAYLOAD) en vez de
      // `resultado.macro` (el RESULTADO del upsert). El payload no tiene `ok`, asi
      // que la condicion caia SIEMPRE en MACRO_FAIL: el sistema reportaba 335
      // fallos consecutivos hacia la Cuenta Empresa aunque el upsert funcionara.
      // Ademas `status` y `error` salian `undefined`, de modo que el audit no
      // registraba el motivo real y era imposible diagnosticar la credencial.
      recordAuditEvent({
        type: resultado.macro?.ok ? 'DUAL_SYNC_MACRO_OK' : 'DUAL_SYNC_MACRO_FAIL',
        severity: resultado.macro?.ok ? 'info' : 'error',
        vTigerId: vContact.id,
        sede: sedeId,
        created: Boolean(resultado.macro?.created),
        status: resultado.macro?.status ?? null,
        error: resultado.macro?.error ? String(resultado.macro.error).slice(0, 200) : null
      });
    }
  } else {
    const pausada = String(process.env.PAUSE_CUENTA_EMPRESA || readSecret('PAUSE_CUENTA_EMPRESA') || '').toLowerCase() === 'true';
    const motivo = pausada
      ? 'Cuenta Empresa pausada (PAUSE_CUENTA_EMPRESA=true)'
      : 'Cuenta Empresa no configurada (GHL_LOCATION_ID_CENTRAL / GHL_API_KEY_CENTRAL ausentes)';
    console.log(`[Dual Sync] [MACRO-SKIP] ${motivo}. Se sincroniza exclusivamente la subcuenta de sede.`);
  }

  // ====== LLAMADA 2: OPERATIVA (subcuenta de la sede) ======
  // Si la sede NO tiene subcuenta propia (Roosevelt/Piura), se omite este paso:
  // el contacto ya quedo espejado en la Empresa (LLAMADA 1) y no hay otro destino
  // comercial. No es un fallo: es el flujo "solo Empresa".
  if (sedeSinSubcuenta) {
    resultado.operativa = { ok: true, skipped: true, reason: 'sede sin subcuenta propia: espejada solo a la Empresa' };
    recordAuditEvent({
      type: 'DUAL_SYNC_MACRO_ONLY_SEDE',
      severity: 'info',
      vTigerId: vContact.id,
      sede: sedeId,
      reason: 'sede sin subcuenta GHL: sincronizada solo a la Cuenta Empresa'
    });
  } else {
    const sedeLocId = SEDES_GATEWAY[sedeId].ghl.locationId;
    const fieldsSede = await resolveCustomFieldIds(sedeLocId, sedeHeaders);
    const existenteSede = await findContactByPhone(sedeLocId, phone, sedeHeaders);

    const construidoSede = buildUpsertPayloads(vContact, {
      // [MISMO DEFECTO CORREGIDO QUE EN LA EMPRESA] Si el contacto ya existia en
      // la subcuenta (entro como LEAD y luego compro), el historial NO viajaba y
      // el comprador quedaba sin Fecha Ultima Compra, sin monto y sin numero de
      // compras. Ahora viaja SIEMPRE; `soloAvances` protege contra retrocesos.
      incluirHistorial: true,
      fieldIdsSede: fieldsSede,
      ghlExistenteSede: existenteSede
    });

    // [DIFFING GATE] Si el payload hacia la Sede no cambió, se salta (0 llamadas).
    const saltaSede = await deberiaSaltar(`${sedeLocId}:${phone}`, construidoSede.operativa);
    resultado.operativa = saltaSede
      ? { ok: true, skipped: true, reason: 'NO_CHANGES', contactId: existenteSede?.id || null }
      : await upsertWithHistoryProtection(construidoSede.operativa, {
          headers: sedeHeaders,
          existente: existenteSede,
          tagsNuevas: construidoSede.tagsNuevas,
          tratamiento: construidoSede.tratamiento
        });
    resultado.contactId = resultado.operativa.contactId;
    resultado.created = resultado.operativa.created;

    recordAuditEvent({
      type: resultado.operativa.ok ? 'DUAL_SYNC_SEDE_OK' : 'DUAL_SYNC_SEDE_FAIL',
      severity: resultado.operativa.ok ? 'info' : 'error',
      vTigerId: vContact.id,
      sede: sedeId,
      locationId: sedeLocId,
      created: resultado.operativa.created,
      status: resultado.operativa.status,
      error: resultado.operativa.error,
      historialProtegido: resultado.operativa.tagsPreservadas
    });
  }

  // ====== PASO 3: HISTORIAL DE COMPRAS (detalle de órdenes) ======
  // Se ejecuta DESPUÉS de crear/actualizar el contacto: el historial necesita que
  // el contacto ya exista para poder encontrar su id por teléfono.
  //
  // [AHORRO DE CUOTA — 27/11/2026] Antes se pedían órdenes para TODOS los contactos,
  // incluidos los leads sin compras: 1 llamada a vTiger + 1-2 a GHL por lead, sin
  // nada que publicar. Con miles de leads (backfill de leads y Nivel 3) eso era un
  // consumo enorme. Ahora, si el registro no tiene compras NI monto acumulado, se
  // omite el paso (no hay historial que publicar). El día que compre, el cambio de
  // `modifiedtime` dispara el Nivel 3 y el historial se publica.
  //   ORDER_HISTORY_SOLO_COMPRADORES=false → vuelve a pedir órdenes siempre.
  const tieneCompras = (parseInt(vContact.spl_num_compras || '0', 10) || 0) > 0
    || (parseFloat(String(vContact.cf_3392 || '0').replace(/[^0-9.]/g, '')) || 0) > 0;
  const historialSoloCompradores = String(process.env.ORDER_HISTORY_SOLO_COMPRADORES ?? 'true').toLowerCase() !== 'false';

  if (!tieneCompras && historialSoloCompradores) {
    resultado.historial = { ok: true, skipped: true, reason: 'sin compras: no hay órdenes que publicar' };
  } else if (resultado.operativa.ok || (sedeSinSubcuenta && resultado.macro?.ok)) {
    try {
      const { syncContactOrderHistory } = await import('./vtiger_order_history_service.js');
      // Se pasan los ids que devolvió el upsert: evita depender del índice de
      // búsqueda de GHL, que tarda en reflejar un contacto recién creado.
      const historial = await syncContactOrderHistory({
        vContact,
        contactIdSede: sedeSinSubcuenta ? null : resultado.operativa.contactId,
        contactIdMacro: resultado.macro?.contactId || null
      });
      resultado.historial = {
        ok: Boolean(historial?.operativa?.nota?.ok || historial?.macro?.nota?.ok),
        ordenes: historial?.ordenes || 0,
        motivo: historial?.skipped ? historial.reason : null
      };
    } catch (err) {
      // El historial es un enriquecimiento: su fallo NO debe invalidar el alta
      // del contacto, que es el dato crítico.
      console.warn(`[Dual Sync] [HISTORIAL-WARN] No se pudo publicar el historial de ${vContact.id}: ${err.message}`);
      resultado.historial = { ok: false, error: err.message };
    }
  }

  // [CONTRATO DE SALIDA] Se normalizan `ok` y `skipped` a nivel RAIZ.
  // DEFECTO CORREGIDO: antes el camino de exito devolvia solo `resultado`
  // (con ok dentro de macro/operativa), asi que `syncVtigerBatchDual` no
  // encontraba `r.ok` y contaba TODO contacto sincronizado como FALLIDO.
  // El criterio de exito es la SUBCUENTA DE LA SEDE (el destino comercial);
  // la Cuenta Empresa es enriquecimiento y su fallo no invalida el alta.
  // EXCEPCION: para sedes sin subcuenta propia, el exito lo define la EMPRESA.
  resultado.ok = sedeSinSubcuenta
    ? Boolean(resultado.macro?.ok)
    : Boolean(resultado.operativa?.ok);
  resultado.skipped = false;
  resultado.created = sedeSinSubcuenta
    ? Boolean(resultado.macro?.created)
    : Boolean(resultado.operativa?.created);
  return resultado;
}

/**
 * Procesa un lote de registros de vTiger secuencialmente (respeta el rate limit
 * del cliente GHL compartido) y devuelve el resumen del lote.
 */
export async function syncVtigerBatchDual(registros = [], { pausaMs = 250 } = {}) {
  const resumen = { total: registros.length, creados: 0, actualizados: 0, descartados: 0, fallidos: 0, detalle: [] };

  for (const vContact of registros) {
    const nombre = `${vContact?.firstname || ''} ${vContact?.lastname || ''}`.trim();
    const telefono = pickPhone(vContact);
    const sede = String(vContact?.cf_3451 || '').toUpperCase().trim();
    try {
      const r = await syncVtigerContactDual(vContact);
      let accion;
      if (r.skipped) { resumen.descartados++; accion = 'descartado'; }
      else if (r.ok) {
        if (r.created) { resumen.creados++; accion = 'creado'; }
        else { resumen.actualizados++; accion = 'actualizado'; }
      } else { resumen.fallidos++; accion = 'fallido'; }

      // Detalle por contacto: permite auditar QUE paso con cada uno.
      resumen.detalle.push({
        accion,
        sede: sede || null,
        vTigerId: vContact?.id || null,
        nombre,
        telefono: telefono || null,
        macroOk: Boolean(r.macro?.ok),
        historialOk: Boolean(r.historial?.ok),
        motivo: r.reason || r.operativa?.reason || r.macro?.error || null
      });
    } catch (err) {
      resumen.fallidos++;
      resumen.detalle.push({
        accion: 'fallido', sede: sede || null, vTigerId: vContact?.id || null,
        nombre, telefono: telefono || null, motivo: err.message
      });
      recordAuditEvent({
        type: 'DUAL_SYNC_EXCEPTION',
        severity: 'error',
        vTigerId: vContact?.id || null,
        message: err.message
      });
    }
    if (pausaMs > 0) await new Promise(r => setTimeout(r, pausaMs));
  }

  console.log(`[Dual Sync] [BATCH] ${JSON.stringify({ ...resumen, detalle: resumen.detalle.length + ' contactos' })}`);
  return resumen;
}
