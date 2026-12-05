/**
 * ==============================================================================
 * LOA ENGINE - VTIGER CLIENT (AUTENTICACIÓN CENTRALIZADA + REINTENTOS SEGUROS)
 * ==============================================================================
 * MODELO DE ACCESO VIGENTE:
 * UNA (1) cuenta de Administrador con acceso global. La datación se separa por
 * el campo nativo de sede (`cf_3451`), no por credenciales distintas.
 *
 * RESPONSABILIDADES DE ESTE MÓDULO:
 * 1. Leer las credenciales EXCLUSIVAMENTE de `process.env` (cero hardcoding).
 * 2. Validarlas en el arranque SIN matar el proceso (fail-safe de Render):
 *    si faltan, el motor arranca degradado y vTiger queda "no configurado".
 * 3. Ejecutar `operation=query` con 3 reintentos y backoff exponencial + jitter.
 * 4. Registrar cada fallo en un log de auditoría estructurado (JSONL).
 * 5. Exponer el diccionario NATIVO de vTiger (módulos y campos `cf_`), para que
 *    ningún otro módulo invente nombres intermedios.
 *
 * La capa de sanitización es obligatoria: `sanitizeForVtigerQuery` / `digitsOnly`.
 * ==============================================================================
 */

import crypto from 'crypto';
import { readSecret, envInt } from '../config/secrets.js';
import { sanitizeForVtigerQuery, digitsOnly } from '../utils/sanitize.js';
import { recordAuditEvent } from './audit_logger.js';

// ------------------------------------------------------------------------------
// 0. CANDADO DE SOLO LECTURA (INNEGOCIABLE)
// ------------------------------------------------------------------------------
/**
 * ==============================================================================
 * LOA ENGINE **NO ESCRIBE, NO MODIFICA Y NO INYECTA** DATOS EN VTIGER. NUNCA.
 * ==============================================================================
 * vTiger es un SENSOR CONSULTIVO: el motor lo lee (ver y oír) y jamás lo altera.
 * Esa regla NO puede depender de la disciplina del desarrollador: se impone en
 * tres capas, de modo que una escritura sea ESTRUCTURALMENTE IMPOSIBLE.
 *
 *   CAPA 1 — Método HTTP : sólo GET (lecturas). POST se admite ÚNICAMENTE para
 *                          el handshake de login. PUT/PATCH/DELETE: prohibidos.
 *   CAPA 2 — Operación   : allow-list estricta (`query`, `getchallenge`, `login`).
 *                          `create`, `update`, `delete`, `revise`, `save`, etc.
 *                          se rechazan antes de tocar la red.
 *   CAPA 3 — Sentencia   : toda consulta debe empezar con SELECT. `UPDATE`,
 *                          `DELETE`, `INSERT`, `DROP`, `ALTER`, `TRUNCATE` y
 *                          cualquier `INTO` se bloquean en el borde.
 *
 * HALLAZGO QUE ORIGINÓ ESTE CANDADO: el gate de aislamiento sólo verificaba la
 * presencia de `cf_3451`, así que `DELETE FROM Contacts WHERE cf_3451 = 'PALACIOS'`
 * pasaba como "consulta válida". La regla estaba documentada, no impuesta.
 * ==============================================================================
 */

// ------------------------------------------------------------------------------
// 1. DICCIONARIO NATIVO DE VTIGER (modulos y campos reales del CRM)
// ------------------------------------------------------------------------------

/** Operaciones de vTiger PERMITIDAS (allow-list, no deny-list). */
export const VTIGER_ALLOWED_OPERATIONS = ['query', 'getchallenge', 'login'];

/** Verbos SQL de escritura/DDL que jamás deben salir del motor. */
const SQL_WRITE_VERBS = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|REPLACE|MERGE|GRANT|REVOKE|EXEC|EXECUTE|CALL)\b/i;

/** Excepción de violación del candado de solo lectura. */
export class VtigerReadOnlyViolation extends Error {
  constructor(message, { stage = null, detail = null } = {}) {
    super(message);
    this.name = 'VtigerReadOnlyViolation';
    this.code = 'VTIGER_READ_ONLY_VIOLATION';
    this.stage = stage;
    this.detail = detail;
  }
}

/** Contador de intentos de escritura bloqueados (observabilidad / alerta). */
export const readOnlyGuardStats = { blocked: 0, lastBlockedAt: null, lastReason: null };

function reportViolation(stage, reason, detail) {
  readOnlyGuardStats.blocked++;
  readOnlyGuardStats.lastBlockedAt = new Date().toISOString();
  readOnlyGuardStats.lastReason = reason;
  console.error(`[vTiger] [READ-ONLY-VIOLATION] Etapa ${stage}: ${reason}`);
  recordAuditEvent({
    type: 'VTIGER_READ_ONLY_VIOLATION',
    severity: 'critical',
    stage,
    reason,
    detail: detail ? String(detail).slice(0, 200) : null,
    message: 'Intento de escritura/modificación sobre vTiger BLOQUEADO. LOA Engine es solo lectura.'
  });
}

/**
 * CAPA 1: valida el método HTTP. Sólo GET, o POST exclusivamente para login.
 */
export function assertReadOnlyHttpMethod(method = 'GET', { isLogin = false } = {}) {
  const m = String(method).toUpperCase();
  if (m === 'GET') return true;
  if (m === 'POST' && isLogin) return true;

  reportViolation('HTTP_METHOD', `Método HTTP '${m}' no permitido sobre vTiger (solo lectura).`, isLogin ? 'POST solo para login' : null);
  throw new VtigerReadOnlyViolation(`vTiger es solo lectura: método '${m}' prohibido.`, { stage: 'HTTP_METHOD', detail: m });
}

/**
 * CAPA 2: valida la operación solicitada a la Webservice API.
 */
export function assertAllowedOperation(operation = '') {
  const op = String(operation).toLowerCase().trim();
  if (VTIGER_ALLOWED_OPERATIONS.includes(op)) return true;

  reportViolation('OPERATION', `Operación '${op}' no permitida sobre vTiger (allow-list: ${VTIGER_ALLOWED_OPERATIONS.join(', ')}).`, op);
  throw new VtigerReadOnlyViolation(`Operación vTiger '${op}' prohibida: el motor no escribe en el CRM.`, { stage: 'OPERATION', detail: op });
}

/**
 * CAPA 3: valida que la sentencia sea de LECTURA.
 * Se aplica a toda consulta antes de salir a la red.
 */
export function assertReadOnlyStatement(sql = '') {
  const statement = String(sql).trim();

  if (!/^\s*SELECT\b/i.test(statement)) {
    reportViolation('STATEMENT', 'La sentencia no comienza con SELECT.', statement);
    throw new VtigerReadOnlyViolation('Solo se permiten sentencias SELECT sobre vTiger.', { stage: 'STATEMENT', detail: redactQuery(statement) });
  }

  const writeMatch = SQL_WRITE_VERBS.exec(statement);
  if (writeMatch) {
    reportViolation('STATEMENT', `Verbo SQL de escritura detectado: ${writeMatch[1].toUpperCase()}.`, statement);
    throw new VtigerReadOnlyViolation(`Sentencia con verbo de escritura '${writeMatch[1].toUpperCase()}' bloqueada: vTiger es solo lectura.`, { stage: 'STATEMENT', detail: redactQuery(statement) });
  }

  // `SELECT ... INTO` crea tablas: también es escritura.
  if (/\bINTO\b/i.test(statement)) {
    reportViolation('STATEMENT', 'Sentencia SELECT ... INTO detectada (crea objetos).', statement);
    throw new VtigerReadOnlyViolation('SELECT ... INTO está prohibido: crea objetos en el CRM.', { stage: 'STATEMENT', detail: redactQuery(statement) });
  }

  return true;
}

/**
 * Envoltorio único de TODAS las llamadas HTTP a vTiger.
 * Ninguna otra parte del código debe llamar a `fetch()` contra el CRM.
 */
async function vtigerFetch(url, options = {}, meta = {}) {
  assertReadOnlyHttpMethod(options.method || 'GET', { isLogin: Boolean(meta.isLogin) });

  if (meta.operation) assertAllowedOperation(meta.operation);

  return fetchWithTimeout(url, options, meta.timeoutMs || REQUEST_TIMEOUT_MS);
}

/**
 * LÍMITES DEL PARSER DE LA WEBSERVICE API DE VTIGER (verificados en vivo)
 * ==============================================================================
 * Estos comportamientos NO son documentados por vTiger y cada uno provocó un bug
 * real de sincronización silenciosa. Respetarlos es obligatorio:
 *
 * 1. SIN PARÉNTESIS en el WHERE:
 *    `WHERE (a = '1' OR b = '1')` -> "Syntax Error: token '(' Unexpected PARENOPEN"
 *    Las condiciones compuestas deben ser PLANAS: `WHERE a = '1' OR b = '1' AND c = 'x'`.
 *
 * 2. SIN `WHERE 1=1`:
 *    -> "Permission to access 1 attribute denied" (lo interpreta como un atributo).
 *    El WHERE debe empezar siempre por una condición real.
 *
 * 3. `cf_3451` (Sede) NO EXISTE en todos los módulos:
 *    En `SalesOrder` / `Invoice` da "Permission to access cf_3451 attribute denied".
 *    El aislamiento de esos módulos se hereda del contacto (`contact_id`), que sí
 *    fue seleccionado bajo Sede-Lock. Ver `TENANT_ISOLATION_STRATEGY`.
 *
 * 4. Campos con permiso denegado para el rol de API:
 *    `cf_noticias` -> "Permission to access '.cf_noticias.' attribute denied".
 *    No incluirlo en ningún SELECT.
 *
 * 5. `contactid` NO es el nombre del vínculo: el correcto es `contact_id`.
 *
 * MORALEJA: un `catch` que devuelve `[]` convierte cualquier error de la API en
 * "no hay datos" y el motor deja de aprender/comercializar EN SILENCIO. Por eso
 * `query()` audita todo fallo en el log estructurado antes de propagarlo.
 */
/**
 * Módulos nativos de vTiger que el motor consulta o escribe.
 * NUNCA inventar nombres: la API REST responde "module does not exist" y el dato
 * se pierde silenciosamente.
 */
export const VTIGER_MODULES = {
  CONTACTS: 'Contacts',
  LEADS: 'Leads',
  POTENTIALS: 'Potentials',
  SALES_ORDER: 'SalesOrder',
  INVOICE: 'Invoice',
  ACCOUNTS: 'Accounts',
  USERS: 'Users'
};

/**
 * Campos nativos y personalizados (`cf_`) en uso. Fuente única de verdad para
 * evitar strings mágicos dispersos. `cf_` = custom field del diccionario vTiger.
 */
export const VTIGER_FIELDS = {
  // Nativos
  ID: 'id',
  FIRST_NAME: 'firstname',
  LAST_NAME: 'lastname',
  EMAIL: 'email',
  PHONE: 'phone',
  MOBILE: 'mobile',
  HOME_PHONE: 'homephone',
  OTHER_PHONE: 'otherphone',
  MAILING_CITY: 'mailingcity',
  CREATED_TIME: 'createdtime',
  MODIFIED_TIME: 'modifiedtime',
  CONTACT_ID: 'contact_id',
  // Personalizados operativos
  SEDE: 'cf_3451',              // Sede ORIGINAL del contacto (oficina de registro/compra inicial)
  SEDE_ACTUAL: 'cf_3590',       // Oficina ACTUAL (fuente de verdad de enrutamiento desde 2026-11-18)
  TRATAMIENTO: 'cf_2610',       // Padecimiento / producto
  CIUDAD: 'cf_1157',            // Ciudad operativa real de la empresa
  PROVEEDOR: 'cf_2572',         // Proveedor de pauta declarado
  CANAL: 'cf_3507',             // Canal de captación (FB-MSGR, FORM, ...)
  CAMPANA: 'cf_3472',           // Campaña / origen estructurado
  NUM_COMPRAS: 'spl_num_compras',
  // Fechas de compra: alimentan la antigüedad y el ciclo de recompra del cliente.
  FECHA_PRIMERA_COMPRA: 'spl_fecha_primera_compra',
  FECHA_ULTIMA_COMPRA: 'spl_fecha_ultima_compra',
  // Identificadores y estado comercial
  CONTACT_NO: 'contact_no',           // Código legible del cliente (ej. CON6501)
  ESTADO_CRM: 'cf_1876',              // CONVERTIDO / ... (estado del embudo)
  ASESOR: 'wcf_acf_atf_3390',         // Asesor que atendió (ej. MARIBEL)
  ASESOR_ID: 'wcf_acf_atf_3240',      // Id interno del asesor asignado
  ANOTACIONES_REDES: 'cf_3561',       // Anotaciones de redes (si viniera texto)
  ESTADO_REPARTICION: 'cf_2758',      // 1-SIN REPARTIR / reparto del lead
  SEMANA: 'cf_3388',                  // Semana del año (ej. 2019-47)
  REASIGNACIONES: 'spl_reassign_count', // Veces que se reasignó el lead
  // SEXO: campo verificado en vivo. Vocabulario real medido en 200 compradores:
  // "Mujer", "Hombre" y "TERCER" (asi, en mayusculas y sin tilde).
  // OJO: la cobertura es MUY desigual entre sedes (Palacios ~24% informado,
  // Benavides ~96%), y el valor viene con capitalizacion mixta.
  SEXO: 'cf_2821',
  // Geografía operativa: `mailingcity`/`mailingstate` están restringidos por rol,
  // por lo que el estado se toma de estos campos que SÍ son legibles.
  ESTADO_GEO: 'splareacodes_state',
  ESTADO_CODIGO: 'splareacodes_state_code',
  ZONA_HORARIA: 'splareacodes_timezone',
  // MONTO_INVERTIDO: VERIFICADO EN VIVO como GASTO TOTAL ACUMULADO, no la última
  // compra. La suma de todas las órdenes del contacto coincide exactamente
  // (MIGUEL REVILLA: órdenes [160,100] = 260 = cf_3392; OLGA CANAS: 5 órdenes
  // [190,110,100,20,170] = 590 = cf_3392). Se publica como gasto histórico.
  MONTO_INVERTIDO: 'cf_3392',
  ESTADO_VENTA: 'cf_994',
  AD_ID_REAL: 'cf_2850'
  // NOTA: `cf_noticias` (historial clínico) fue ELIMINADO de este diccionario.
  //   1. Su uso previsto era ESCRIBIR la nota de mudanza en vTiger: PROHIBIDO.
  //      LOA Engine es un sensor de SOLO LECTURA y no altera el CRM.
  //   2. Además está denegado para el rol de API ("Permission to access
  //      '.cf_noticias.' attribute denied"), por lo que ni siquiera es legible.
  //   3. El caso de negocio está cubierto por el custom field **de GHL**
  //      `contact.vtiger_historial_completo` (ver routing_tables.js), que es el
  //      lugar correcto porque GHL es la trinchera de atención.
};

/** Sedes válidas para el aislamiento multi-tenant (allow-list dura). */
export const VTIGER_SEDES_VALIDAS = ['PALACIOS', 'BENAVIDES', 'ROOSEVELT', 'PIURA'];

/** Campos que se solicitan siempre en una lectura de contacto. */
export const VTIGER_CONTACT_SELECT = [
  VTIGER_FIELDS.ID,
  VTIGER_FIELDS.FIRST_NAME,
  VTIGER_FIELDS.LAST_NAME,
  // [PERMISO REVOCADO EN VTIGER — 12/10] El rol de la API dejó de tener acceso al
  // campo `email` ("Permission to access '.email.' attribute denied"). Como TODAS
  // las consultas lo incluían, TODAS fallaban (backfill y ruteo en vivo detenidos).
  // El email NO es la llave de emparejamiento (esa es el TELÉFONO) ni es crítico
  // para el negocio, así que se retira del SELECT. Si en vTiger se restaura el
  // permiso y se quiere volver a sincronizar el email, basta con re-añadir esta
  // línea. NO dejar este comentario desactualizado: si el error vuelve con otro
  // campo, la vigilancia de producción lo reportará como liveness caído.
  // VTIGER_FIELDS.EMAIL,
  VTIGER_FIELDS.PHONE,
  VTIGER_FIELDS.MOBILE,
  VTIGER_FIELDS.HOME_PHONE,
  VTIGER_FIELDS.OTHER_PHONE,
  VTIGER_FIELDS.SEDE,
  VTIGER_FIELDS.SEDE_ACTUAL,
  VTIGER_FIELDS.TRATAMIENTO,
  VTIGER_FIELDS.PROVEEDOR,
  VTIGER_FIELDS.SEXO,
  // --- Datos comerciales del comprador (enriquecimiento completo) ---
  VTIGER_FIELDS.CANAL,
  VTIGER_FIELDS.CAMPANA,
  VTIGER_FIELDS.CIUDAD,
  VTIGER_FIELDS.NUM_COMPRAS,
  VTIGER_FIELDS.MONTO_INVERTIDO,
  VTIGER_FIELDS.FECHA_PRIMERA_COMPRA,
  VTIGER_FIELDS.FECHA_ULTIMA_COMPRA,
  VTIGER_FIELDS.ESTADO_VENTA,
  VTIGER_FIELDS.CONTACT_NO,
  VTIGER_FIELDS.ESTADO_CRM,
  VTIGER_FIELDS.ASESOR,
  VTIGER_FIELDS.ANOTACIONES_REDES,
  VTIGER_FIELDS.ESTADO_REPARTICION,
  VTIGER_FIELDS.SEMANA,
  VTIGER_FIELDS.REASIGNACIONES,
  VTIGER_FIELDS.ESTADO_GEO,
  VTIGER_FIELDS.ESTADO_CODIGO,
  VTIGER_FIELDS.ZONA_HORARIA,
  VTIGER_FIELDS.CREATED_TIME,
  VTIGER_FIELDS.MODIFIED_TIME
].join(', ');

/** Módulos sobre los que el motor tiene PROHIBIDO escribir (solo lectura estricta). */
export const VTIGER_READ_ONLY_MODULES = [
  VTIGER_MODULES.CONTACTS,
  VTIGER_MODULES.LEADS,
  VTIGER_MODULES.POTENTIALS,
  VTIGER_MODULES.SALES_ORDER,
  VTIGER_MODULES.INVOICE,
  VTIGER_MODULES.ACCOUNTS
];

/**
 * Módulos con datos de cliente sujetos al Sede-Lock, con su ESTRATEGIA de
 * aislamiento REAL (verificada contra la API de vTiger):
 *
 *  - `direct`      : el módulo tiene el campo `cf_3451`. La consulta DEBE filtrarlo.
 *  - `contactLink` : el módulo NO tiene sede propia (verificado: `SalesOrder` no
 *                    posee `cf_3451`). Su aislamiento se hereda del contacto, que
 *                    ya fue seleccionado bajo Sede-Lock. La consulta DEBE estar
 *                    acotada por el vínculo `contact_id`, y debe declararse
 *                    explícitamente con `inheritedSede` al invocar `query()`.
 *
 * Inventar un filtro inexistente rompía la consulta con "Permission to access
 * cf_3451 attribute denied": el aislamiento correcto en estos módulos es el
 * vínculo al contacto, no un campo que el módulo no tiene.
 */
export const TENANT_ISOLATION_STRATEGY = {
  [VTIGER_MODULES.CONTACTS]: { mode: 'direct', field: VTIGER_FIELDS.SEDE },
  [VTIGER_MODULES.LEADS]: { mode: 'direct', field: VTIGER_FIELDS.SEDE },
  [VTIGER_MODULES.POTENTIALS]: { mode: 'direct', field: VTIGER_FIELDS.SEDE },
  [VTIGER_MODULES.SALES_ORDER]: { mode: 'contactLink', linkField: 'contact_id' },
  [VTIGER_MODULES.INVOICE]: { mode: 'contactLink', linkField: 'contact_id' }
};

/** Módulos que requieren aislamiento (derivados de la estrategia). */
export const TENANT_SCOPED_MODULES = Object.keys(TENANT_ISOLATION_STRATEGY);

// ------------------------------------------------------------------------------
// 2. GATE DE AISLAMIENTO (SEDE-LOCK) A NIVEL DE API — INVARIANTE DE SISTEMA
// ------------------------------------------------------------------------------
/**
 * Verifica que una consulta saliente respete el Sede-Lock.
 *
 * REGLA: si la consulta toca un módulo con datos de cliente, DEBE contener el
 * filtro `cf_3451 = '<SEDE>'`. De lo contrario leería las 2 sedes mezcladas.
 *
 * Esta guarda existe porque el bug de fuga se repitió 3 veces por el mismo
 * patrón: construir la consulta a mano en `vtiger_api_service.js` y olvidar la
 * cláusula. Centralizarla en el borde de la API cierra la CLASE de bug, no el caso.
 *
 * @returns {{ safe: boolean, module: string|null, reason: string|null }}
 */
export function assertTenantIsolation(sql = '', { inheritedSede = null, allowRoutingLookup = false } = {}) {
  const statement = String(sql);
  const match = /FROM\s+([A-Za-z_]+)/i.exec(statement);
  const module = match ? match[1] : null;

  if (!module || !TENANT_SCOPED_MODULES.includes(module)) {
    return { safe: true, module, reason: null }; // módulos globales (ej. Users): sin sede
  }

  // [NIVEL 3 ORDER TAIL — METADATOS DE ENRUTAMIENTO SIN PII NI MONTOS]
  // Permite exclusivamente leer cursores de SalesOrder (id, contact_id, modifiedtime)
  // y resolver la sede (id, cf_3451, cf_3590) de esos contact_id para despacharlos a
  // su worker aislado por subcuenta. Cualquier SELECT * o campo financiero sigue bloqueado.
  if (allowRoutingLookup) {
    const esCursorOrden = module === VTIGER_MODULES.SALES_ORDER
      && /^\s*SELECT\s+(?:id\s*,\s*contact_id\s*,\s*)?modifiedtime\s+FROM\s+SalesOrder\b/i.test(statement);
    const esLookupSedeContacto = module === VTIGER_MODULES.CONTACTS
      && /^\s*SELECT\s+id\s*,\s*cf_3451\s*,\s*cf_3590\s+FROM\s+Contacts\s+WHERE\s+id\s*=/i.test(statement);
    if (esCursorOrden || esLookupSedeContacto) {
      return { safe: true, module, reason: null, routingLookup: true };
    }
  }

  const strategy = TENANT_ISOLATION_STRATEGY[module];

  // --- Estrategia 1: el módulo tiene el campo de sede ---
  if (strategy.mode === 'direct') {
    // [SEDE ACTUAL — 27/11] En `Contacts` se aceptan DOS cláusulas de aislamiento:
    //   · cf_3451 (oficina de REGISTRO) — controles históricos/auditoría
    //   · cf_3590 (oficina ACTUAL)     — la que manda para la subcuenta destino
    // Ambas acotan a UNA sede; ninguna permite leer toda la base.
    const porSedeOriginal = new RegExp(`${strategy.field}\\s*=`, 'i').test(statement);
    const porSedeActual = module === VTIGER_MODULES.CONTACTS
      && new RegExp(`${VTIGER_FIELDS.SEDE_ACTUAL}\\s*=`, 'i').test(statement);
    if (!porSedeOriginal && !porSedeActual) {
      return {
        safe: false,
        module,
        reason: `Consulta a ${module} sin cláusula de aislamiento ${strategy.field} ni ${VTIGER_FIELDS.SEDE_ACTUAL}: se leerían datos de todas las sedes (violación del Sede-Lock).`
      };
    }
    return { safe: true, module, reason: null };
  }

  // --- Estrategia 2: módulo sin campo de sede; aislamiento por vínculo al contacto ---
  // Se exige (a) que la consulta esté acotada por el vínculo y (b) que la sede se
  // herede EXPLÍCITAMENTE del contacto seleccionado bajo Sede-Lock.
  // El vínculo se acepta con '=', 'IN' u operadores de comparación: el gate debe
  // reconocer las formas válidas de acotar, no sólo la igualdad.
  const linkPattern = new RegExp(`${strategy.linkField}\\s*(=|IN\\s*\\(|LIKE|!=|<>|>=|<=|>|<)`, 'i');
  if (!linkPattern.test(statement)) {
    return {
      safe: false,
      module,
      reason: `Consulta a ${module} sin acotar por ${strategy.linkField}: no hay forma de garantizar el aislamiento de sede (${module} no posee ${VTIGER_FIELDS.SEDE}).`
    };
  }
  if (!inheritedSede) {
    return {
      safe: false,
      module,
      reason: `Consulta a ${module} acotada por ${strategy.linkField} pero sin sede heredada declarada: el aislamiento no puede verificarse (pase inheritedSede).`
    };
  }
  if (!VTIGER_SEDES_VALIDAS.includes(String(inheritedSede).toUpperCase())) {
    return {
      safe: false,
      module,
      reason: `Sede heredada inválida ("${String(inheritedSede).slice(0, 24)}") para ${module}: no pertenece a la allow-list.`
    };
  }

  return { safe: true, module, reason: null, inheritedFrom: inheritedSede };
}

/** Excepción específica del Sede-Lock (permite manejarla de forma diferenciada). */
export class SedeLockViolation extends Error {
  constructor(message, { module = null, sql = '' } = {}) {
    super(message);
    this.name = 'SedeLockViolation';
    this.code = 'SEDE_LOCK_VIOLATION';
    this.module = module;
    this.query = redactQuery(sql);
  }
}

function redactQuery(q) {
  return String(q).replace(/'[^']*'/g, "'***'").slice(0, 200);
}

// ------------------------------------------------------------------------------
// 3. VALIDACIÓN DE ENTORNO (SANITY CHECK SIN MATAR EL PROCESO)
// ------------------------------------------------------------------------------
/**
 * Estado de configuración de vTiger. Se evalúa en el arranque y se expone en
 * `/api/health`. NUNCA lanza: el motor debe seguir vivo aunque vTiger falte.
 */
export function getVtigerConfigStatus() {
  const url = readSecret('VTIGER_URL');
  const username = readSecret('VTIGER_USERNAME');
  const accessKey = readSecret('VTIGER_ACCESS_KEY');

  const missing = [];
  if (!url) missing.push('VTIGER_URL');
  if (!username) missing.push('VTIGER_USERNAME');
  if (!accessKey) missing.push('VTIGER_ACCESS_KEY');

  return {
    configured: missing.length === 0,
    missing,
    mode: 'GLOBAL_ADMIN',
    urlHost: url ? safeHost(url) : null,
    usernameHint: username ? `${username.slice(0, 2)}****` : null,
    accessKey: accessKey ? `****(${accessKey.length})` : '(vacío)'
  };
}

function safeHost(rawUrl) {
  try {
    return new URL(rawUrl).host;
  } catch {
    return '(URL inválida)';
  }
}

/** Lanza un error explícito sólo cuando se INTENTA usar vTiger sin configurar. */
function assertConfigured() {
  const status = getVtigerConfigStatus();
  if (!status.configured) {
    throw new Error(`vTiger no configurado. Faltan variables de entorno: ${status.missing.join(', ')}`);
  }
  return status;
}

/**
 * Credenciales listas para usar (url/username/accessKey).
 * ERROR HISTÓRICO: `query()` desestructuraba `url` de `assertConfigured()`, que
 * devuelve el ESTADO (no las credenciales). Eso dejaba `url === undefined` y hacía
 * fallar TODAS las consultas a vTiger con un TypeError que quedaba enmascarado
 * por el `catch` del llamante (parecía "no hay datos"). Se separa explícitamente
 * el chequeo de configuración del acceso a las credenciales.
 */
function assertCredentials() {
  assertConfigured();
  return {
    url: readSecret('VTIGER_URL'),
    username: readSecret('VTIGER_USERNAME'),
    accessKey: readSecret('VTIGER_ACCESS_KEY')
  };
}

// ------------------------------------------------------------------------------
// 4. REINTENTOS CON BACKOFF EXPONENCIAL
// ------------------------------------------------------------------------------
const MAX_ATTEMPTS = envInt('VTIGER_MAX_ATTEMPTS', 3);
const BASE_DELAY_MS = envInt('VTIGER_RETRY_BASE_MS', 500);
const MAX_DELAY_MS = envInt('VTIGER_RETRY_MAX_MS', 8000);
// [TIMEOUT SUBIDO — 12/10] vTiger respondía más lento que el límite de 12 s y las
// consultas se ABORTABAN ("This operation was aborted") en cadena, dejando el backfill
// sin avanzar. Se sube a 30 s como medida TEMPORAL: deja que la consulta lenta termine
// en vez de cortarse. La solución DEFINITIVA son los índices de vTiger (12 s -> <1 s),
// tras lo cual conviene bajar esto de nuevo. Ajustable por entorno con VTIGER_TIMEOUT_MS.
const REQUEST_TIMEOUT_MS = envInt('VTIGER_TIMEOUT_MS', 30000);

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ==============================================================================
// [LIMITE DE CONCURRENCIA HACIA VTIGER]
//
// PROBLEMA OBSERVADO EN PRODUCCION: 252 fallos `VTIGER_QUERY_FAILED` ("This
// operation was aborted") en rafagas de segundos, afectando a la VEZ a consultas
// de todo tipo (busqueda por telefono, SalesOrder, reverse sync) y de las DOS
// sedes. Ese patron no es una consulta lenta: es SATURACION.
//
// CAUSA: vTiger usa UNA SOLA sesion global de Administrador y NO habia ningun
// limite de concurrencia. Varias tareas corren en paralelo (las colas de GHL estan
// aisladas por subcuenta, el backfill procesa 2 sedes a la vez, y Agente 3 resuelve
// telefonos en vivo), asi que podian dispararse decenas de consultas simultaneas
// contra la MISMA sesion. Latencia en cola -> se supera el timeout -> aborto ->
// reintento -> mas carga. Efecto "thundering herd".
//
// SOLUCION: una compuerta de concurrencia (semaforo FIFO). Las consultas se encolan
// y se ejecutan como maximo N a la vez. La latencia deja de dispararse y el timeout
// vuelve a ser holgado.
//
// El limite es por PROCESO (una instancia de Render = un proceso).
// ==============================================================================
// [RECALIBRADO A LA BAJA] Se probo con 6 concurrentes y vTiger se SATURO: 20+
// consultas en cola, espera de 11.6s y 30 abortos (timeout), con el ritmo cayendo.
// vTiger es el cuello real: su punto estable es 3 concurrentes (espera 2.8s, 0
// abortos). Se vuelve a 3; el caudal se gana por la cola GHL (200 ms), no por
// mas concurrencia contra vTiger. Ajustable con VTIGER_MAX_CONCURRENT.
const VTIGER_MAX_CONCURRENT = Math.max(envInt('VTIGER_MAX_CONCURRENT', 3), 1);
const VTIGER_QUEUE_MAX_WAIT_MS = envInt('VTIGER_QUEUE_MAX_WAIT_MS', 60000);
const VTIGER_QUEUE_MAX_LEN = envInt('VTIGER_QUEUE_MAX_LEN', 200);

const vtigerGate = {
  activas: 0,
  cola: [],
  stats: { ejecutadas: 0, esperas: 0, esperaTotalMs: 0, rechazadas: 0 }
};

/** Ejecuta `fn` respetando el limite de concurrencia hacia vTiger. */
async function conCompuerta(fn) {
  if (vtigerGate.activas < VTIGER_MAX_CONCURRENT) {
    vtigerGate.activas++;
    try {
      return await fn();
    } finally {
      vtigerGate.activas--;
      liberarCompuerta();
    }
  }

  return new Promise((resolve, reject) => {
    if (vtigerGate.cola.length >= VTIGER_QUEUE_MAX_LEN) {
      vtigerGate.stats.rechazadas++;
      reject(new Error(`Cola de vTiger saturada (${vtigerGate.cola.length} en espera). Se descarta para no bloquear el ciclo.`));
      return;
    }
    vtigerGate.cola.push({ fn, resolve, reject, encoladaEn: Date.now() });
    vtigerGate.stats.esperas++;
  });
}

function liberarCompuerta() {
  while (vtigerGate.activas < VTIGER_MAX_CONCURRENT && vtigerGate.cola.length > 0) {
    const item = vtigerGate.cola.shift();
    const espera = Date.now() - item.encoladaEn;
    if (espera > VTIGER_QUEUE_MAX_WAIT_MS) {
      vtigerGate.stats.rechazadas++;
      item.reject(new Error(`Espera excesiva en la cola de vTiger (${Math.round(espera / 1000)}s). Se descarta.`));
      continue;
    }
    vtigerGate.activas++;
    vtigerGate.stats.ejecutadas++;
    vtigerGate.stats.esperaTotalMs += espera;
    Promise.resolve()
      .then(item.fn)
      .then(item.resolve)
      .catch(item.reject)
      .finally(() => {
        vtigerGate.activas--;
        liberarCompuerta();
      });
  }
}

/** Metricas de la compuerta (para /api/health). */
export function getVtigerGateMetrics() {
  const s = vtigerGate.stats;
  return {
    maxConcurrent: VTIGER_MAX_CONCURRENT,
    activas: vtigerGate.activas,
    enEspera: vtigerGate.cola.length,
    ejecutadas: s.ejecutadas,
    esperas: s.esperas,
    esperaMediaMs: s.esperas ? Math.round(s.esperaTotalMs / s.esperas) : 0,
    rechazadas: s.rechazadas
  };
}

/**
 * Backoff exponencial con JITTER completo.
 * El jitter evita que las 2 sedes reintenten sincronizadas y vuelvan a saturar
 * la misma instancia de vTiger (efecto "thundering herd").
 * El resultado SIEMPRE queda acotado por `max`.
 */
export function computeBackoffDelay(attempt, base = BASE_DELAY_MS, max = MAX_DELAY_MS) {
  const exponential = Math.min(base * Math.pow(2, Math.max(0, attempt - 1)), max);
  const jitter = Math.random() * exponential * 0.3; // hasta +30%
  return Math.min(Math.round(exponential + jitter), max);
}

/** ¿El error merece reintento? Un dato inválido NO se reintenta (falla rápido). */
export function isRetryableError(err) {
  if (!err) return false;
  const msg = String(err.message || '').toLowerCase();
  // 4xx de negocio: el payload o el dato está mal, reintentar no ayuda.
  if (/invalid|does not exist|permission|denied|no access|not found|mandatory|missing/i.test(msg)) return false;
  if (/\b401\b|\b403\b|\b404\b|\b422\b/.test(msg)) return false;
  // Red, timeout, 429 y 5xx: reintentables.
  return true;
}

// ------------------------------------------------------------------------------
// 5. SESIÓN GLOBAL ÚNICA (ADMIN API KEY)
// ------------------------------------------------------------------------------
let globalSession = null;
let sessionIssuedAt = 0;

/**
 * [SINGLE-FLIGHT] Promesa del login en curso.
 *
 * PROBLEMA DETECTADO AL PROBAR LA COMPUERTA: al renovar la sesion, varias consultas
 * concurrentes lanzaban SU PROPIO `login()` a la vez. vTiger responde
 * "Invalid username or password" a los logins simultaneos (el challenge se consume
 * una sola vez), asi que 4 de 12 consultas fallaban por esta carrera — un fallo que
 * NO tenia nada que ver con la saturacion.
 *
 * SOLUCION: single-flight. Si ya hay un login en curso, las demas consultas esperan
 * ESA MISMA promesa en lugar de iniciar otro. Un solo login, una sola sesion.
 */
let loginEnCurso = null;

/**
 * Inicia sesión con la cuenta de Administrador global.
 * `operation=getchallenge` + MD5(token + accessKey) es el flujo nativo de vTiger.
 */
export async function login() {
  // Si ya hay un login en vuelo, se reutiliza (evita la carrera de challenges).
  if (loginEnCurso) return loginEnCurso;

  loginEnCurso = (async () => {
    const { url, username, accessKey } = assertCredentials();
    const endpoint = `${url.replace(/\/$/, '')}/webservice.php`;

    const challengeRes = await vtigerFetch(
      `${endpoint}?operation=getchallenge&username=${encodeURIComponent(username)}`,
      { method: 'GET' },
      { operation: 'getchallenge' }
    );
    const challengeData = await challengeRes.json();
    if (!challengeData.success) {
      throw new Error(`getchallenge falló: ${challengeData.error?.message || 'respuesta inválida'}`);
    }

    const generatedKey = crypto
      .createHash('md5')
      .update(challengeData.result.token + accessKey)
      .digest('hex');

    const loginRes = await vtigerFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ operation: 'login', username, accessKey: generatedKey })
    }, { isLogin: true, operation: 'login' });

    const loginData = await loginRes.json();
    if (!loginData.success) {
      throw new Error(`login falló: ${loginData.error?.message || 'respuesta inválida'}`);
    }

    globalSession = loginData.result.sessionName;
    sessionIssuedAt = Date.now();
    // Se registra SÓLO el prefijo de sesión, nunca la credencial.
    console.log(`[vTiger] [AUTH] Sesión global de Administrador iniciada. session=${globalSession.substring(0, 6)}...`);
    return globalSession;
  })();

  try {
    return await loginEnCurso;
  } finally {
    // Se libera SIEMPRE: si el login falló, la proxima consulta debe poder reintentar.
    loginEnCurso = null;
  }
}

/** Indica si hay sesión vigente (se renueva cada 12 h por precaución). */
export function hasSession() {
  return Boolean(globalSession) && (Date.now() - sessionIssuedAt) < 12 * 60 * 60 * 1000;
}

export function clearSession() {
  globalSession = null;
  sessionIssuedAt = 0;
}

async function ensureSession(force = false) {
  if (force || !hasSession()) await login();
  return globalSession;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------------------
// 6. CONSULTA CON REINTENTOS (NUNCA PIERDE EL DATO EN TRÁNSITO)
// ------------------------------------------------------------------------------
// ==========================================================================
// [CIRCUIT BREAKER vTiger — AUTONOMO 24/7]
// Si vTiger se cae, las consultas se PAUSAN solas (circuito ABIERTO) durante un
// cooldown. Al vencer, se prueba UNA sonda (HALF_OPEN): si responde, el circuito
// se CIERRA y el trabajo reanuda solo. Sin intervencion humana ni endpoints.
//   VTIGER_CB_THRESHOLD      -> fallos seguidos para abrir (default 3)
//   VTIGER_CB_COOLDOWN_MS    -> pausa antes de sondear (default 120000 = 2 min)
// ==========================================================================
const vtigerCircuit = {
  status: 'CLOSED', // CLOSED | OPEN | HALF_OPEN
  fallosConsecutivos: 0,
  abiertoEn: null,
  get umbral() { return parseInt(process.env.VTIGER_CB_THRESHOLD || '3', 10); },
  get cooldownMs() { return parseInt(process.env.VTIGER_CB_COOLDOWN_MS || '120000', 10); }
};

function circuitoPermitir() {
  if (vtigerCircuit.status === 'CLOSED' || vtigerCircuit.status === 'HALF_OPEN') return true;
  // OPEN: solo se permite si vencio el cooldown -> sonda HALF_OPEN
  if (Date.now() - (vtigerCircuit.abiertoEn || 0) >= vtigerCircuit.cooldownMs) {
    vtigerCircuit.status = 'HALF_OPEN';
    console.log('[vTiger] [CIRCUIT] Cooldown vencido: sonda HALF_OPEN para ver si vTiger volvio.');
    return true;
  }
  return false;
}

function circuitoExito() {
  if (vtigerCircuit.status !== 'CLOSED') {
    console.log('[vTiger] [CIRCUIT] vTiger respondio: circuito CERRADO (trabajo reanudado).');
    recordAuditEvent({ type: 'VTIGER_CIRCUIT_CLOSED', severity: 'info', reason: 'vTiger volvio a responder' });
  }
  vtigerCircuit.status = 'CLOSED';
  vtigerCircuit.fallosConsecutivos = 0;
  vtigerCircuit.abiertoEn = null;
}

function circuitoFallo(context) {
  vtigerCircuit.fallosConsecutivos++;
  if (vtigerCircuit.fallosConsecutivos >= vtigerCircuit.umbral && vtigerCircuit.status !== 'OPEN') {
    vtigerCircuit.status = 'OPEN';
    vtigerCircuit.abiertoEn = Date.now();
    recordAuditEvent({
      type: 'VTIGER_CIRCUIT_OPEN',
      severity: 'critical',
      fallos: vtigerCircuit.fallosConsecutivos,
      cooldownSeg: Math.round(vtigerCircuit.cooldownMs / 1000),
      reason: `vTiger fallo ${vtigerCircuit.fallosConsecutivos} veces seguidas: pausando consultas ${Math.round(vtigerCircuit.cooldownMs / 1000)}s.`
    });
    console.error('[vTiger] [CIRCUIT] ABIERTO: vTiger caido. Consultas pausadas, se reintentara solo.');
  }
}

export function getVtigerCircuit() {
  return {
    status: vtigerCircuit.status,
    fallosConsecutivos: vtigerCircuit.fallosConsecutivos,
    abiertoEn: vtigerCircuit.abiertoEn,
    umbral: vtigerCircuit.umbral,
    cooldownSeg: Math.round(vtigerCircuit.cooldownMs / 1000)
  };
}

/**
 * Ejecuta `operation=query` contra vTiger con reintentos seguros.
 *
 * @param {string} queryStr Consulta SELECT. Los valores interpolados DEBEN venir
 *                          de `sanitizeForVtigerQuery()` o `digitsOnly()`.
 * @param {object} [options]
 * @param {string} [options.context] etiqueta para el log de auditoría
 * @param {number} [options.maxAttempts]
 * @param {number} [options.timeoutMs]  timeout por intento. Se usa para consultas
 *        de RECORRIDO MASIVO (backfill), donde una respuesta lenta de vTiger no
 *        debe abortar: el trabajo avanza por cursor y puede permitirse esperar.
 * @returns {Promise<Array>} filas devueltas por vTiger
 */
export async function query(queryStr, { context = 'query', maxAttempts = MAX_ATTEMPTS, allowAggregate = false, allowRoutingLookup = false, inheritedSede = null, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const { url } = assertCredentials();
  const endpoint = `${url.replace(/\/$/, '')}/webservice.php`;
  let cleanQuery = String(queryStr || '').trim();
  if (!cleanQuery) throw new Error('Consulta vTiger vacía');
  if (!cleanQuery.endsWith(';')) cleanQuery += ';';

  // ==========================================================================
  // [SOLO LECTURA] CAPA 3: la sentencia debe ser un SELECT.
  // ==========================================================================
  // Bloquea UPDATE / DELETE / INSERT / DROP / ALTER / TRUNCATE / SELECT ... INTO
  // ANTES de cualquier intento de red. LOA Engine NO escribe en el CRM.
  assertReadOnlyStatement(cleanQuery);

  // ==========================================================================
  // [SEDE-LOCK] GATE OBLIGATORIO: ninguna consulta sale sin aislamiento de sede.
  // ==========================================================================
  // `allowAggregate` sólo se usa para aprendizaje agregado (patrones de
  // tratamiento/campaña), siempre etiquetando el origen por sede y NUNCA para
  // datos que se propaguen a un GHL.
  if (!allowAggregate) {
    const isolation = assertTenantIsolation(cleanQuery, { inheritedSede, allowRoutingLookup });
    if (!isolation.safe) {
      recordAuditEvent({
        type: 'SEDE_LOCK_VIOLATION',
        severity: 'critical',
        context,
        module: isolation.module,
        reason: isolation.reason,
        query: redactQuery(cleanQuery)
      });
      throw new SedeLockViolation(isolation.reason, { module: isolation.module, sql: cleanQuery });
    }
  }

  // [COMPUERTA DE CONCURRENCIA] Todo intento (incluidos los reintentos) pasa por
  // la compuerta. Sin esto, decenas de consultas simultaneas saturan la unica
  // sesion de vTiger y provocan abortos en cadena.
  //
  // [CIRCUIT BREAKER] Si vTiger esta caido (circuito ABIERTO), la consulta se pausa
  // de inmediato sin gastar reintentos. Cuando vTiger vuelve, se reanuda solo.
  if (!circuitoPermitir()) {
    recordAuditEvent({ type: 'VTIGER_CIRCUIT_PAUSED', severity: 'warn', context, reason: 'circuito abierto: vTiger en pausa' });
    throw new Error('VTIGER_CIRCUIT_OPEN: vTiger caido, consulta pausada temporalmente.');
  }
  try {
    const resultado = await conCompuerta(() => ejecutarConReintentos({
      endpoint, cleanQuery, context, maxAttempts, timeoutMs
    }));
    circuitoExito();
    return resultado;
  } catch (err) {
    circuitoFallo(context);
    throw err;
  }
}

/** Bucle de intentos + backoff. Se extrajo para poder envolverlo con la compuerta. */
async function ejecutarConReintentos({ endpoint, cleanQuery, context, maxAttempts, timeoutMs }) {
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const session = await ensureSession(attempt > 1 && !hasSession());
      const res = await vtigerFetch(
        `${endpoint}?operation=query&sessionName=${encodeURIComponent(session)}&query=${encodeURIComponent(cleanQuery)}`,
        { method: 'GET' },
        { operation: 'query', timeoutMs }
      );
      const data = await res.json();

      if (data.success) {
        if (attempt > 1) {
          console.log(`[vTiger] [RETRY-OK] '${context}' recuperado en el intento ${attempt}/${maxAttempts}.`);
        }
        return data.result || [];
      }

      const errMsg = data.error?.message || 'error desconocido de vTiger';

      // Sesión expirada: se renueva y se reintenta de inmediato.
      if (/session|auth/i.test(errMsg) && attempt < maxAttempts) {
        console.warn(`[vTiger] [REAUTH] Sesión rechazada en '${context}'. Renovando...`);
        clearSession();
        continue;
      }

      const error = new Error(errMsg);
      if (!isRetryableError(error) || attempt === maxAttempts) {
        recordAuditEvent({
          type: 'VTIGER_QUERY_FAILED',
          severity: 'error',
          context,
          attempt,
          maxAttempts,
          message: errMsg,
          query: redactQuery(cleanQuery)
        });
        throw error;
      }
      lastError = error;
    } catch (err) {
      lastError = err;
      const retryable = isRetryableError(err);
      if (!retryable || attempt === maxAttempts) {
        recordAuditEvent({
          type: 'VTIGER_QUERY_FAILED',
          severity: retryable ? 'critical' : 'error',
          context,
          attempt,
          maxAttempts,
          message: err.message,
          query: redactQuery(cleanQuery)
        });
        throw err;
      }
    }

    const delay = computeBackoffDelay(attempt);
    console.warn(`[vTiger] [RETRY ${attempt}/${maxAttempts}] '${context}' falló (${lastError?.message}). Reintento en ${delay}ms.`);
    recordAuditEvent({
      type: 'VTIGER_QUERY_RETRY',
      severity: 'warn',
      context,
      attempt,
      maxAttempts,
      delayMs: delay,
      message: lastError?.message
    });
    await sleep(delay);
  }

  throw lastError || new Error(`Consulta vTiger '${context}' agotó los reintentos.`);
}

// ------------------------------------------------------------------------------
// 7. HELPERS NATIVOS DE CONSTRUCCIÓN DE CONSULTAS
// ------------------------------------------------------------------------------
/**
 * Construye un SELECT seguro sobre un módulo nativo.
 * Escapa el módulo con allow-list para impedir que un nombre arbitrario se cuele
 * en la sentencia (aunque los módulos se declaren en código, no en runtime).
 */
export function buildSelect({ module, fields = '*', where = '', limit = null }) {
  const safeModule = Object.values(VTIGER_MODULES).includes(module) ? module : null;
  if (!safeModule) throw new Error(`Módulo vTiger no reconocido: ${module}`);

  const safeFields = fields === '*'
    ? '*'
    : String(fields).split(',').map(f => f.trim()).filter(f => /^[A-Za-z0-9_]+$/.test(f)).join(', ');

  let sql = `SELECT ${safeFields || '*'} FROM ${safeModule}`;
  if (where) sql += ` WHERE ${where}`;
  if (limit) sql += ` LIMIT ${parseInt(limit, 10) || 1}`;
  return sql;
}

/**
 * Cláusula de aislamiento multi-tenant por el campo nativo de sede.
 * Con UNA cuenta global, ESTE es el único mecanismo que impide el cruce de datos.
 *
 * SEGURIDAD: la sede se valida contra una ALLOW-LIST de sedes reales, no sólo se
 * "limpia". Un valor manipulado que conserve letras (ej. `PALACIOS' OR '1'='1`)
 * produciría `PALACIOSOR` tras el saneado: un nombre plausible pero inválido que
 * consultaría una sede inexistente. La allow-list corta el problema de raíz.
 *
 * @param {string} sede 'PALACIOS' | 'BENAVIDES' | ...
 */
export function sedeClause(sede) {
  const clean = sanitizeForVtigerQuery(sede).toUpperCase().replace(/[^A-Z]/g, '');

  if (!clean || !VTIGER_SEDES_VALIDAS.includes(clean)) {
    console.error(`[vTiger] [TENANT-ISOLATION] Sede inválida o ausente ("${String(sede).slice(0, 24)}"). Consulta bloqueada para evitar fuga entre sedes.`);
    recordAuditEvent({
      type: 'VTIGER_SEDE_INVALID',
      severity: 'warn',
      received: String(sede || '').slice(0, 40),
      normalizado: clean || '(vacío)'
    });
    // Sin sede válida NO se devuelve cláusula vacía: eso consultaría toda la base
    // y filtraría datos entre sedes. Se fuerza un filtro imposible.
    return ` AND ${VTIGER_FIELDS.SEDE} = '__SIN_SEDE__'`;
  }

  return ` AND ${VTIGER_FIELDS.SEDE} = '${clean}'`;
}

/**
 * Cláusula por OFICINA ACTUAL (`cf_3590`): la sede a la que el contacto pertenece HOY.
 *
 * [DECISIÓN 27/11/2026 — "LA LÓGICA ES DE SEDE ACTUAL"]
 * `cf_3451` es la oficina de REGISTRO (donde nació la ficha) y ya no representa la
 * operación: medido en vivo, **139.562 fichas de Palacios fueron reasignadas** a otra
 * oficina. Filtrar por la sede original hacía que:
 *   · Palacios "procesara" 139.562 fichas que ya no son suyas (y las escribiera en la
 *     subcuenta de destino, gastando el doble),
 *   · Benavides/Roosevelt/Piura NUNCA vieran esas fichas (su cartera real es 2–7 veces
 *     mayor que la de registro: 12.907 vs 6.008 compradores en Benavides).
 *
 * Toda consulta cuyo destino sea una subcuenta GHL debe usar ESTA cláusula.
 * `sedeClause()` queda para los controles de aislamiento/auditoría sobre el registro.
 *
 * @param {string} sede
 * @returns {string}
 */
export function sedeActualClause(sede) {
  const clean = sanitizeForVtigerQuery(sede).toUpperCase().replace(/[^A-Z]/g, '');
  if (!clean || !VTIGER_SEDES_VALIDAS.includes(clean)) {
    console.error(`[vTiger] [SEDE-ACTUAL] Sede inválida o ausente ("${String(sede).slice(0, 24)}"). Consulta bloqueada.`);
    recordAuditEvent({
      type: 'VTIGER_SEDE_ACTUAL_INVALID',
      severity: 'warn',
      received: String(sede || '').slice(0, 40),
      normalizado: clean || '(vacío)'
    });
    return ` AND ${VTIGER_FIELDS.SEDE_ACTUAL} = '__SIN_SEDE__'`;
  }
  return ` AND ${VTIGER_FIELDS.SEDE_ACTUAL} = '${clean}'`;
}

/** Cláusula por teléfono normalizado a dígitos (NANP 10 dígitos).
 *
 * [FIX 27/11/2026] El Webservice de vTiger **no admite paréntesis** en el WHERE:
 * una condición como `AND (homephone='x' OR mobile='x')` responde
 * `Syntax Error on line 1: token '(' Unexpected PARENOPEN`. La versión anterior
 * devolvía exactamente eso, así que CUALQUIER consulta por teléfono fallaba, se
 * reintentaba 3 veces y terminaba abriendo el circuit breaker de vTiger.
 *
 * Ahora se devuelve UNA cláusula por campo (sin OR ni paréntesis); el llamador las
 * prueba en orden (homephone primero: es donde vive el 100% de los números reales
 * de los compradores).
 *
 * @param {string} rawPhone
 * @returns {string[]} cláusulas listas para concatenar con AND
 */
export function phoneClauses(rawPhone) {
  const digits = digitsOnly(rawPhone, 15);
  if (digits.length < 7) return [];
  const last10 = digits.slice(-10);
  return [
    ` AND ${VTIGER_FIELDS.HOME_PHONE} = '${last10}'`,
    ` AND ${VTIGER_FIELDS.MOBILE} = '${last10}'`,
    ` AND ${VTIGER_FIELDS.PHONE} = '${last10}'`
  ];
}

/** Compatibilidad: devuelve la primera cláusula (homephone). */
export function phoneClause(rawPhone) {
  return phoneClauses(rawPhone)[0] || '';
}

export { sanitizeForVtigerQuery, digitsOnly };
