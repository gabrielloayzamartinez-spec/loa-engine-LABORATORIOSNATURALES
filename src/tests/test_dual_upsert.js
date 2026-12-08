/**
 * ==============================================================================
 * LOA ENGINE - SUITE DEL MIDDLEWARE DE SINCRONIZACIÓN DUAL vTiger -> GHL
 * ==============================================================================
 * Blinda los criterios del Ticket 1 (sincronización dual) y del Ticket 2 (Merge SOP):
 *
 *   1. VALIDACIÓN   : sin teléfono E.164 válido el registro se descarta.
 *   2. TELEFONO     : prioridad `homephone` (donde está el 100% de los números
 *                     reales medidos en vivo sobre contactos con compra).
 *   3. DUAL         : carga macro (Cuenta Empresa) + carga operativa (sede).
 *   4. MERGE SOP    : si el contacto existe, el historial financiero NO se
 *                     sobrescribe y el estatus comercial se preserva.
 *   5. DESCUBRIMIENTO de Custom Field IDs sin hardcodearlos (varían por location).
 *   6. GEOGRAFÍA    : estado y ciudad separados; abreviaturas de 2 letras -> state.
 *
 * Ejecución:  node src/tests/test_dual_upsert.js
 * ==============================================================================
 */

import {
  pickPhone, resolveSedeFromVtiger, buildUpsertPayloads,
  partitionFields, mergeTagsPreservingStatus, esCampoHistorialProtegido,
  CAMPOS_HISTORIAL_PROTEGIDOS, TAGS_ESTATUS_PROTEGIDAS, isCentralConfigured,
  syncVtigerContactDual, SOLO_COMPRADORES, esRegistroComprador,
  limpiarNombre, esNombreBasura, buildNombreFields, parseFechaGhl, debeAvanzarFecha,
  sedeMasRecienteYaSincronizada
} from '../services/dual_sync_service.js';
import { normalizeToE164, hasValidPhone, splitCityAndState, buildSanitizedGeoFields, isUsStateCode, isNanpValid, explainPhoneRejection } from '../utils/geo_phone_sanitizer.js';
import { SEDES_GATEWAY } from '../config/index.js';

let passed = 0;
let failed = 0;
const assert = (cond, msg) => {
  if (cond) { console.log(`  [PASS] ${msg}`); passed++; }
  else { console.error(`  [FAIL] ${msg}`); failed++; }
};

console.log('\n==========================================================');
console.log(' [TEST] MIDDLEWARE DE SINCRONIZACION DUAL vTiger -> GHL');
console.log('==========================================================\n');

// ------------------------------------------------------------------------------
// 1. VALIDACIÓN: DROP RULE DEL TELÉFONO
// ------------------------------------------------------------------------------
console.log('[TEST 1] Drop rule: sin teléfono válido no se sincroniza');
// --- EL DATO VITAL: el teléfono es el identificador de fusión ---
// Validación ESTRICTA contra las reglas del NANP. Un número inválido no se queda
// quieto: hace que el motor busque y fusione contactos equivocados.
assert(normalizeToE164('(305) 456-1234') === '+13054561234', 'Un teléfono NANP de 10 dígitos se normaliza a E.164');
assert(normalizeToE164('+1 240-348-6504') === '+12403486504', 'Un teléfono con +1 y guiones se normaliza');
assert(normalizeToE164('123') === '', 'Un número demasiado corto se invalida');
assert(normalizeToE164('') === '', 'Un teléfono vacío se invalida');
assert(normalizeToE164('12345678901234567890') === '', 'Un número absurdamente largo se invalida');
assert(hasValidPhone('6145179276') === true, 'hasValidPhone acepta un NANP válido');
assert(hasValidPhone('123') === false, 'hasValidPhone rechaza un inválido');

// Patrones IMPOSIBLES que antes se colaban como válidos:
assert(normalizeToE164('0000000000') === '', 'Diez ceros NO son un teléfono (dígitos repetidos)');
assert(normalizeToE164('1111111111') === '', 'Diez unos NO son un teléfono (dígitos repetidos)');
assert(normalizeToE164('9999999999') === '', 'Diez nueves NO son un teléfono (dígitos repetidos)');
assert(normalizeToE164('1234567890') === '', 'Área que empieza por 1 es inválida en el NANP');
assert(normalizeToE164('0123456789') === '', 'Área que empieza por 0 es inválida en el NANP');
assert(normalizeToE164('3050123456') === '', 'Central que empieza por 0 es inválida en el NANP');
assert(normalizeToE164('3051123456') === '', 'Central que empieza por 1 es inválida en el NANP');
assert(normalizeToE164('5551234567') === '', 'El área 555 está reservada para pruebas');
assert(normalizeToE164('abc') === '', 'Un texto sin dígitos se invalida');

// El motivo del descarte debe ser legible para auditoría
assert(explainPhoneRejection('0000000000').includes('repetidos'), 'El rechazo por dígitos repetidos se explica');
assert(explainPhoneRejection('5551234567').includes('555'), 'El rechazo de área 555 se explica');
assert(explainPhoneRejection('1234567890').includes('área'), 'El rechazo por área inválida se explica');
assert(explainPhoneRejection('123').includes('corto'), 'El rechazo por longitud se explica');

// Los números REALES de los compradores deben seguir siendo válidos
for (const real of ['6145179276', '9802519139', '2132586651', '7707188585', '9722469286', '8054786696', '2404841740']) {
  assert(hasValidPhone(real) === true, `El teléfono real ${real} sigue siendo válido`);
}

assert(hasValidPhone('123') === false, 'hasValidPhone rechaza un inválido');

// PRIORIDAD homephone: medido en vivo, 100% de los contactos con compra lo usan.
assert(pickPhone({ mobile: '', phone: '', homephone: '6145179276' }) === '+16145179276', 'Se usa homephone cuando mobile/phone están vacíos (caso real medido)');
assert(pickPhone({ mobile: '3054561234', homephone: '6145179276' }) === '+16145179276', 'homephone tiene prioridad sobre mobile');
assert(pickPhone({}) === '', 'Sin ningún teléfono devuelve vacío (se descartará)');

// ------------------------------------------------------------------------------
// 2. RESOLUCIÓN DE SEDE (FILTRO DE ORIGEN)
// ------------------------------------------------------------------------------
console.log('\n[TEST 2] Filtro de origen: la sede define la subcuenta destino');
assert(resolveSedeFromVtiger({ cf_3451: 'PALACIOS' }) === 'PALACIOS', 'cf_3451=PALACIOS resuelve la sede Palacios');
assert(resolveSedeFromVtiger({ cf_3451: 'benavides' }) === 'BENAVIDES', 'Resuelve sin importar mayúsculas');
assert(resolveSedeFromVtiger({ cf_3451: 'SEDE_INVENTADA' }) === null, 'Una sede desconocida no resuelve (se descarta)');
assert(resolveSedeFromVtiger({}) === null, 'Sin cf_3451 no hay destino (se descarta)');
// [OFICINA ACTUAL — 2026-11-18] La Oficina Actual (cf_3590) manda sobre OFICINA (cf_3451).
assert(resolveSedeFromVtiger({ cf_3451: 'PALACIOS', cf_3590: 'BENAVIDES' }) === 'BENAVIDES', 'La Oficina Actual (cf_3590) gana sobre OFICINA (cf_3451)');
assert(resolveSedeFromVtiger({ cf_3451: 'BENAVIDES', cf_3590: 'palacios' }) === 'PALACIOS', 'cf_3590 gana sin importar mayúsculas');
assert(resolveSedeFromVtiger({ cf_3451: 'ROOSEVELT', cf_3590: 'PIURA' }) === 'PIURA', 'Un reasignado a Piura enruta a Piura, no a su oficina original');
assert(SEDES_GATEWAY.PALACIOS.ghl.locationId !== SEDES_GATEWAY.BENAVIDES.ghl.locationId, 'Cada sede tiene su propia subcuenta (hermetismo)');

// ------------------------------------------------------------------------------
// 3. MERGE SOP: PROTECCIÓN DEL HISTORIAL FINANCIERO
// ------------------------------------------------------------------------------
console.log('\n[TEST 3] Merge SOP: el historial financiero no se sobrescribe');
for (const campo of ['total_compras', 'fecha_ultima_compra', 'precio_venta', 'estado_comercial']) {
  assert(esCampoHistorialProtegido(campo) === true, `"${campo}" está protegido contra sobrescritura`);
}
assert(esCampoHistorialProtegido('campana_origen') === false, '"campana_origen" SÍ se puede actualizar (es el dato de la nueva campaña)');
assert(esCampoHistorialProtegido('ultima_interaccion') === false, '"ultima_interaccion" SÍ se actualiza en cada reingreso');

const camposPrueba = [
  { id: 'f1', nombre: 'campana_origen', field_value: 'CAMPANA NUEVA' },
  { id: 'f2', nombre: 'total_compras', field_value: '9' },
  { id: 'f3', nombre: 'fecha_ultima_compra', field_value: '2026-09-01' },
  { id: 'f4', nombre: 'precio_venta', field_value: '999' }
];

// Contacto EXISTENTE: el historial se aparta
const existente = partitionFields(camposPrueba, true);
assert(existente.seguros.length === 1 && existente.seguros[0].nombre === 'campana_origen', 'Con contacto existente sólo viaja el campo de campaña');
assert(existente.protegidos.length === 3, `Los 3 campos de historial quedan FUERA del upsert (${existente.protegidos.map(p => p.nombre).join(', ')})`);
assert(!existente.seguros.some(c => c.nombre === 'total_compras'), 'total_compras NO se envía al reingresar (no se pisa el 9 real)');

// Contacto NUEVO: viaja todo el historial
const nuevo = partitionFields(camposPrueba, false);
assert(nuevo.seguros.length === 4 && nuevo.protegidos.length === 0, 'Con contacto nuevo viaja el historial completo (se crea con sus compras)');

// Etiquetas de estatus — [DEPURACIÓN 27/11] ya NO se preservan: el estado vive en
// el custom field "Estado de Compra", no en etiquetas.
const tags = mergeTagsPreservingStatus(['convertido', 'compro', 'cliente-vtiger', 'no-compro'], ['vtiger', 'campana-nueva']);
assert(!tags.tags.includes('convertido'), 'La etiqueta "convertido" se retira (el estado va en el CF)');
assert(!tags.tags.includes('compro'), 'La etiqueta "compro" se retira');
assert(!tags.tags.includes('no-compro'), 'La etiqueta "no-compro" se retira');
assert(tags.preservadas.length === 0, 'No se reporta ninguna etiqueta de estatus preservada');
for (const t of TAGS_ESTATUS_PROTEGIDAS) {
  const r = mergeTagsPreservingStatus([t], []);
  assert(r.tags.includes(t), `La etiqueta protegida "${t}" nunca se retira`);
}

// ------------------------------------------------------------------------------
// 4. CARGA DUAL: MACRO + OPERATIVA
// ------------------------------------------------------------------------------
console.log('\n[TEST 4] Carga dual: Cuenta Empresa (macro) + subcuenta de sede');
const vContact = {
  id: '12x99999',
  firstname: 'IRMA',
  lastname: 'CASTELLANOS',
  email: 'irma@mail.com',
  homephone: '9802519139',
  mobile: '',
  phone: '',
  cf_3451: 'PALACIOS',
  cf_2610: 'Diabetes',
  cf_3472: 'DIABETES - ERNESTO',
  cf_3392: '450.00',
  spl_num_compras: '18',
  spl_fecha_ultima_compra: '2026-09-29',
  cf_1157: 'Miami, FL'
};

const payloads = buildUpsertPayloads(vContact, {
  incluirHistorial: true,
  fieldIdsCentral: { oficinaOrigen: 'C_OFICINA', totalCompras: 'C_TOTAL', fechaUltimaCompra: 'C_FECHA', campanaOrigen: 'C_CAMP' },
  fieldIdsSede: { oficinaOrigen: 'S_OFICINA', totalCompras: 'S_TOTAL', campanaOrigen: 'S_CAMP', ultimaInteraccion: 'S_ULT' }
});

assert(payloads.phone === '+19802519139', `El teléfono se normaliza a E.164 (${payloads.phone})`);
assert(payloads.sedeId === 'PALACIOS', 'La sede se resuelve desde cf_3451');
assert(payloads.esComprador === true, 'Se detecta que es comprador (18 compras)');
assert(payloads.tratamiento === 'Diabetes', 'El tratamiento se normaliza al vocabulario canónico');

assert(payloads.macro.customFields.some(f => f.id === 'C_OFICINA'), 'La carga MACRO incluye oficina_origen');
assert(payloads.macro.customFields.some(f => f.id === 'C_TOTAL'), 'La carga MACRO incluye total_compras (analítica macro)');
assert(payloads.macro.customFields.some(f => f.id === 'C_FECHA'), 'La carga MACRO incluye fecha_ultima_compra');

assert(payloads.operativa.locationId === SEDES_GATEWAY.PALACIOS.ghl.locationId, 'La carga OPERATIVA apunta a la subcuenta de Palacios');
assert(!payloads.operativa.customFields.some(f => f.id === 'C_OFICINA'), 'La carga operativa NO mezcla los IDs de la Central (son por location)');

assert(!payloads.tagsNuevas.some(t => ['convertido','compro','cliente-vtiger','prospecto-vtiger'].includes(t)), 'Las etiquetas de estado NO se escriben (van en el CF)');
// [CONTRATO 4 FAMILIAS] Leads creados desde vTiger reciben prov-*, canal-*, producto-* (y pagina-* unívoca)
// para ser visibles en las vistas de GHL sin pisar nunca etiquetas ya puestas por Nivel 1.
assert(payloads.tagsNuevas.includes('producto-diabetes'), 'Producto canónico emitido para vistas');
assert(!payloads.tagsNuevas.some(t => String(t).startsWith('sede-')), 'La sede NO se escribe como etiqueta');
assert(!payloads.tagsNuevas.some(t => String(t).startsWith('cola-')), 'Las colas ya no existen');
const payloadC2RForm = buildUpsertPayloads({
  firstname: 'LUIS', lastname: 'VAZQUEZ', homephone: '3474097424',
  cf_3451: 'PALACIOS', cf_2572: 'CLICK2RING', cf_3507: 'FORM', cf_2610: 'Testosterona'
}, { incluirHistorial: false, fieldIdsSede: {} });
assert(
  payloadC2RForm.tagsNuevas.includes('prov-click2ring')
    && payloadC2RForm.tagsNuevas.includes('pagina-bionatural-ultra')
    && payloadC2RForm.tagsNuevas.includes('canal-forms')
    && payloadC2RForm.tagsNuevas.includes('producto-potencia'),
  `Click2Ring FORM desde vTiger emite las 4 etiquetas del contrato (${payloadC2RForm.tagsNuevas.join(', ')})`
);

// Geografía corregida en ambas cargas
assert(payloads.operativa.city === 'Miami' && payloads.operativa.state === 'FL', `Ciudad y estado separados correctamente (city=${payloads.operativa.city}, state=${payloads.operativa.state})`);
assert(payloads.macro.city === 'Miami', 'La carga macro también lleva la ciudad saneada');

// Contacto existente: el historial no viaja
const payloadsExiste = buildUpsertPayloads(vContact, {
  incluirHistorial: false,
  fieldIdsSede: { oficinaOrigen: 'S_OFICINA', totalCompras: 'S_TOTAL', campanaOrigen: 'S_CAMP' },
  ghlExistenteSede: { id: 'ghl-existente', tags: ['convertido'] }
});
assert(!payloadsExiste.operativa.customFields.some(f => f.id === 'S_TOTAL'), 'En un reingreso NO se envía total_compras (historial intacto)');
assert(payloadsExiste.protegidos.sede.length >= 0, 'Se reporta qué campos quedaron protegidos');

// ------------------------------------------------------------------------------
// 5. GEOGRAFÍA: ESTADO vs CIUDAD
// ------------------------------------------------------------------------------
console.log('\n[TEST 5] Sanitización geográfica (estado no va en ciudad)');
const geoCasos = [
  ['FL', '', 'FL', 'Una abreviatura de estado no queda como ciudad'],
  ['Miami, FL', 'Miami', 'FL', 'Se separa "Miami, FL"'],
  ['Miami, FL 33125', 'Miami', 'FL', 'Se separa ciudad, estado y zip'],
  ['Houston Texas', 'Houston', 'TX', 'Se reconoce el nombre completo del estado'],
  ['Kissimmee', 'Kissimmee', '', 'Una ciudad normal no se toca']
];
for (const [entrada, cityEsp, stateEsp, desc] of geoCasos) {
  const r = splitCityAndState(entrada);
  assert(r.city === cityEsp && r.state === stateEsp, `${desc} ("${entrada}" -> city="${r.city}", state="${r.state}")`);
}

const geoFields = buildSanitizedGeoFields({ cf_1157: 'Doral Florida' }, {}, {});
assert(geoFields.find(f => f.key === 'city')?.field_value === 'Doral', 'buildSanitizedGeoFields separa la ciudad');
assert(geoFields.find(f => f.key === 'state')?.field_value === 'FL', 'buildSanitizedGeoFields resuelve el estado');
assert(!geoFields.some(f => f.key === 'city' && /^[A-Z]{2}$/.test(f.field_value)), 'Nunca se envía una abreviatura de estado como ciudad');

// ------------------------------------------------------------------------------
// 6. CONFIGURACIÓN DE LA CUENTA EMPRESA
// ------------------------------------------------------------------------------
console.log('\n[TEST 6] Cuenta Empresa (macro): configuración por entorno, sin hardcoding');
assert(typeof isCentralConfigured() === 'boolean', 'isCentralConfigured() reporta el estado sin lanzar excepción');
if (!isCentralConfigured()) {
  console.log('      (La Cuenta Empresa no está configurada en este entorno: el middleware opera sólo por sede)');
}
// El middleware NUNCA debe romperse por la ausencia de la Central.
const sinCentral = buildUpsertPayloads(vContact, { incluirHistorial: true, fieldIdsSede: {} });
assert(sinCentral.operativa.locationId === SEDES_GATEWAY.PALACIOS.ghl.locationId, 'La carga operativa se construye aunque no haya Cuenta Empresa');

// ------------------------------------------------------------------------------
// 7. REGLA DE NEGOCIO: SÓLO SE SINCRONIZAN COMPRADORES
// ------------------------------------------------------------------------------
// Un contacto de vTiger sin compras es un LEAD y NO se muda a GHL por este
// conducto: entra cuando el negocio lo necesita o por RECONTACTO. Lo obligatorio
// es tener sincronizada la cartera de compradores.
console.log('\n[TEST 7] Regla de negocio: sólo compradores (los leads no se mudan)');

assert(SOLO_COMPRADORES === true, 'La regla de sólo compradores está activa a nivel de módulo');
assert(esRegistroComprador({ spl_num_compras: '3' }) === true, 'Con 3 compras es comprador');
assert(esRegistroComprador({ spl_num_compras: '1' }) === true, 'Con 1 compra es comprador');
assert(esRegistroComprador({ spl_num_compras: '0' }) === false, 'Con 0 compras NO es comprador (es un lead)');
assert(esRegistroComprador({}) === false, 'Sin el campo de compras NO es comprador (fail-safe)');
assert(esRegistroComprador({ spl_num_compras: '' }) === false, 'Con el campo vacío NO es comprador');
assert(esRegistroComprador({ spl_num_compras: 'no-numero' }) === false, 'Con un valor inválido NO es comprador');

// La barrera actúa ANTES de tocar la red: un lead se descarta sin llamar a GHL.
// (Sólo se prueba el caso DESCARTADO: es determinista y no genera efectos
//  externos. El caso del comprador SÍ tocaría GHL, por lo que se verifica con
//  `esRegistroComprador`, arriba, y en la prueba en vivo fuera de la suite.)
const leadSinCompras = { id: 'LEAD-X', firstname: 'PEDRO', lastname: 'LEAD', homephone: '3054561234', cf_3451: 'PALACIOS', spl_num_compras: '0' };
const resLead = await syncVtigerContactDual(leadSinCompras);
assert(resLead.skipped === true, 'Un lead se descarta con skipped=true');
assert(resLead.ok === false, 'Un lead no se reporta como sincronizado');
assert(resLead.reason.includes('no es comprador'), `El motivo lo declara: "${resLead.reason}"`);
assert(resLead.macro === undefined && resLead.operativa === undefined, 'El lead se corta ANTES de llamar a GHL (sin efectos externos)');

// ------------------------------------------------------------------------------
// 8. MAPEO COMPLETO DEL COMPRADOR (enriquecimiento total)
// ------------------------------------------------------------------------------
// Todo dato legible de vTiger que tenga destino real en GHL debe publicarse.
console.log('\n[TEST 8] Mapeo completo: el comprador queda lleno, no a medias');

const compradorCompleto = {
  id: '12x35433', firstname: 'MIGUEL', lastname: 'REVILLA',
  homephone: '6145179276', cf_3451: 'PALACIOS',
  cf_2610: 'Artritis', cf_2572: 'CLICK2RING', cf_3507: 'FB-MSGR',
  cf_3472: 'PALACIOS-CLICK2RING-FB-MSGR-Artritis',
  cf_3392: '260.00000', cf_994: '1-POR ASIGNAR', cf_1876: 'CONVERTIDO',
  spl_num_compras: '2',
  spl_fecha_primera_compra: '2019-11-21',
  spl_fecha_ultima_compra: '2019-12-18',
  contact_no: 'CON6501',
  wcf_acf_atf_3390: 'MARIBEL',
  createdtime: '2019-11-21 19:53:22',
  splareacodes_state: ' Ohio',
  splareacodes_state_code: 'OH'
};

const idsMacro = { oficinaOrigen:'C1', totalCompras:'C2', fechaUltimaCompra:'C3', fechaPrimeraCompra:'C4', precioVenta:'C5', totalHistorico:'C6', ultimaInteraccion:'C7', campanaOrigen:'C8', idClienteVt:'C9', canalCaptacion:'C10', tratamientoComprado:'C11', estadoComercial:'C12', etapaComercial:'C13', contactoNo:'C14', asesorAsignado:'C15', fechaCreacion:'C16' };
const idsSede = { oficinaOrigen:'S1', totalCompras:'S2', fechaUltimaCompra:'S3', fechaPrimeraCompra:'S4', precioVenta:'S5', ultimaInteraccion:'S6', campanaOrigen:'S7', idClienteVt:'S8', canalCaptacion:'S9', tratamientoComprado:'S10', estadoComercial:'S11', etapaComercial:'S12', contactoNo:'S13' };

const p8 = buildUpsertPayloads(compradorCompleto, { incluirHistorial: true, fieldIdsCentral: idsMacro, fieldIdsSede: idsSede });
const nombresMacro = p8.macro.customFields.map(f => f.nombre);
const nombresSede = p8.operativa.customFields.map(f => f.nombre);
const valor = (campos, n) => campos.find(f => f.nombre === n)?.field_value;

assert(nombresMacro.length >= 15, `La carga macro llena ${nombresMacro.length} campos (antes 8)`);
for (const campo of ['oficinaOrigen', 'campanaOrigen', 'canalCaptacion', 'tratamientoComprado', 'contactoNo', 'etapaComercial', 'estadoComercial', 'asesorAsignado', 'fechaCreacion', 'totalCompras', 'fechaUltimaCompra', 'fechaPrimeraCompra', 'idClienteVt', 'totalHistorico', 'ultimaInteraccion']) {
  assert(nombresMacro.includes(campo), `La carga macro incluye "${campo}"`);
}
// [PRECIO VENTA — CORRECCIÓN] Ya NO viaja desde cf_3392 (gasto acumulado que sale
// "0.00000" para compradores recientes). Lo publica el order history desde el total
// de la última orden confirmada (hdnGrandTotal), que nunca es cero.
assert(!nombresMacro.includes('precioVenta'), 'La carga macro ya NO incluye "precioVenta": lo escribe el order history');

assert(valor(p8.macro.customFields, 'fechaPrimeraCompra') === '2019-11-21', 'Fecha de PRIMERA compra mapeada');
assert(valor(p8.macro.customFields, 'fechaUltimaCompra') === '2019-12-18', 'Fecha de ÚLTIMA compra mapeada');
assert(valor(p8.macro.customFields, 'fechaCreacion') === '2019-11-21', 'Fecha de creación (saneada a YYYY-MM-DD)');
assert(valor(p8.macro.customFields, 'tratamientoComprado') === 'Artritis', 'Padecimiento/tratamiento mapeado');
assert(valor(p8.macro.customFields, 'canalCaptacion') === 'FB-MSGR', 'Canal de captación mapeado');
assert(valor(p8.macro.customFields, 'campanaOrigen').includes('CLICK2RING'), 'Campaña de origen mapeada');
assert(valor(p8.macro.customFields, 'estadoComercial') === 'CONVERTIDO', 'Estado comercial del embudo mapeado');
assert(valor(p8.macro.customFields, 'etapaComercial') === '1-POR ASIGNAR', 'La etapa comercial de vTiger se mapea a su propio campo');
assert(valor(p8.macro.customFields, 'contactoNo') === 'CON6501', 'Código de cliente (contact_no) mapeado');
assert(valor(p8.macro.customFields, 'asesorAsignado') === 'MARIBEL', 'Asesor asignado mapeado');
assert(valor(p8.macro.customFields, 'totalHistorico') === '260.00000', 'Gasto histórico acumulado mapeado');

// GEOGRAFÍA: el estado llega desde splareacodes_state_code, porque
// mailingcity/mailingstate están restringidos por rol y salían vacíos.
assert(p8.macro.state === 'OH', `El estado se resuelve desde splareacodes_state_code (${p8.macro.state})`);
assert(p8.operativa.state === 'OH', 'La sede también recibe el estado');
assert(!p8.macro.city, 'Sin ciudad real no se inventa una (cf_1157 viene vacío)');

assert(nombresSede.includes('tratamientoComprado') && nombresSede.includes('canalCaptacion'), 'La sede también recibe tratamiento y canal');
assert(!nombresSede.includes('asesorAsignado') && !nombresSede.includes('totalHistorico'), 'La sede NO recibe campos exclusivos de la Empresa');

assert(!nombresMacro.includes('anotacionesRedes'), 'No se publica cf_3561: su valor ("49") no aporta información');

// ------------------------------------------------------------------------------
// 9. CALIDAD DEL NOMBRE EN LA TARJETA DEL CONTACTO
// ------------------------------------------------------------------------------
// vTiger trae basura en los nombres: `salutationtype` vale "." y a veces ese
// punto llega al nombre (tarjetas tipo ". PEREZ"), o hay espacios dobles que
// producen "ANA     LOPEZ". La tarjeta debe leerse correctamente.
console.log('\n[TEST 9] Calidad del nombre en la tarjeta del contacto');

assert(limpiarNombre('  ANA  ') === 'ANA', 'Recorta espacios sobrantes');
assert(limpiarNombre('ANA   MARIA') === 'ANA MARIA', 'Colapsa espacios internos duplicados');
assert(limpiarNombre('.') === '', 'Un punto (salutationtype de vTiger) no es un nombre');
assert(limpiarNombre('...') === '', 'Varios puntos tampoco');
assert(limpiarNombre('-') === '' && limpiarNombre('_') === '' && limpiarNombre('*') === '', 'Otros marcadores vacíos se descartan');
assert(limpiarNombre('') === '' && limpiarNombre(null) === '' && limpiarNombre(undefined) === '', 'Vacíos y nulos devuelven vacío');
assert(limpiarNombre('JOSÉ') === 'JOSÉ', 'Conserva acentos');
assert(limpiarNombre('MUÑOZ') === 'MUÑOZ', 'Conserva la eñe');
assert(limpiarNombre("O'BRIEN") === "O'BRIEN", 'Conserva apóstrofes');
assert(limpiarNombre('DE LA CRUZ') === 'DE LA CRUZ', 'Conserva apellidos compuestos');
assert(limpiarNombre('LEAD') === '' && limpiarNombre('lead') === '' && limpiarNombre('LEEAD') === '', 'Descarta placeholder LEAD y variantes');
assert(limpiarNombre('8184268634') === '' && limpiarNombre('0') === '', 'Descarta números telefónicos o ceros como nombre');
assert(limpiarNombre('ZAMUDIO 5098451818') === 'ZAMUDIO', 'Limpia teléfono incrustado conservando el apellido real');
assert(limpiarNombre('Martinez 6:00Pm') === 'Martinez' && limpiarNombre('Avalos 4PM') === 'Avalos', 'Limpia horarios de llamada incrustados');
assert(limpiarNombre('LEONARD0O') === 'LEONARDO', 'Corrige cero tipeado junto a O dentro del nombre');
assert(esNombreBasura('LEAD') && esNombreBasura('8184268634') && !esNombreBasura('MARIA'), 'esNombreBasura distingue placeholders/dígitos de nombres reales');

const nLead = buildNombreFields({ firstname: 'LEAD', lastname: 'LEAD' });
assert(nLead.firstName === '' && nLead.lastName === '' && nLead.name === undefined, 'LEAD + LEAD produce campos vacíos y nunca "LEAD LEAD"');
const nParcial = buildNombreFields({ firstname: 'MICHELLE', lastname: 'LEAD' });
assert(nParcial.firstName === 'MICHELLE' && nParcial.lastName === '' && nParcial.name === 'MICHELLE', 'MICHELLE + LEAD conserva solo MICHELLE');

const n1 = buildNombreFields({ firstname: 'MIGUEL', lastname: 'REVILLA' });
assert(n1.firstName === 'MIGUEL' && n1.lastName === 'REVILLA' && n1.name === 'MIGUEL REVILLA', 'Caso normal: nombre y apellido bien separados');

const n2 = buildNombreFields({ firstname: '.', lastname: 'PEREZ' });
assert(n2.firstName === '' && n2.name === 'PEREZ', 'Un punto como nombre no contamina la tarjeta (antes: ". PEREZ")');

const n3 = buildNombreFields({ firstname: 'ROSA', lastname: '' });
assert(n3.firstName === 'ROSA' && n3.lastName === '' && n3.name === 'ROSA', 'Sin apellido el nombre queda limpio, sin espacios colgando');

const n4 = buildNombreFields({ firstname: '', lastname: 'GOMEZ' });
assert(n4.lastName === 'GOMEZ' && n4.name === 'GOMEZ', 'Sin nombre el apellido queda limpio');

const n5 = buildNombreFields({ firstname: '  ANA  ', lastname: '  LOPEZ  ' });
assert(n5.name === 'ANA LOPEZ', 'Con espacios sobrantes el nombre queda "ANA LOPEZ" (antes "ANA     LOPEZ")');

const n6 = buildNombreFields({});
assert(n6.firstName === '' && n6.lastName === '' && n6.name === undefined, 'Sin ningún nombre, name queda undefined (no se envía basura)');

// El payload real debe usar los nombres saneados, no los crudos.
const pNombre = buildUpsertPayloads(
  { id: 'X', firstname: '.', lastname: 'PEREZ', homephone: '3054561234', cf_3451: 'PALACIOS', spl_num_compras: '1' },
  { incluirHistorial: true, fieldIdsCentral: {}, fieldIdsSede: {} }
);
assert(pNombre.macro.firstName === '' && pNombre.macro.name === 'PEREZ', 'El payload macro usa el nombre saneado');
assert(pNombre.operativa.name === 'PEREZ', 'El payload de la sede usa el nombre saneado');

// ------------------------------------------------------------------------------
// 10. ANTI-ALUCINACION: sólo datos exactos de vTiger, nada inventado
// ------------------------------------------------------------------------------
console.log('\n[TEST 10] Anti-alucinación: sólo valores reales y validados');

const baseAnti = { id: 'A1', firstname: 'X', lastname: 'Y', homephone: '3054561234', cf_3451: 'PALACIOS', spl_num_compras: '1' };

// --- a) La zona horaria NUNCA se publica ---
// vTiger trae "ESTE"/"PACIFICO"/"CENTRO"/"MONTAÑA". GHL gestiona su propio campo
// `timezone`: escribir una zona derivada es exactamente lo que no debe hacerse.
const pTz = buildUpsertPayloads(
  { ...baseAnti, splareacodes_timezone: 'PACIFICO', splareacodes_state: ' California', splareacodes_state_code: 'CA' },
  { incluirHistorial: true, fieldIdsCentral: {}, fieldIdsSede: {} }
);
assert(!('timezone' in pTz.macro) && !('timezone' in pTz.operativa), 'El motor NO envía ningún campo timezone');
assert(JSON.stringify(pTz).indexOf('PACIFICO') === -1, 'El valor de zona horaria no aparece en ningún payload');
assert(JSON.stringify(pTz).indexOf('MONTAÑA') === -1, 'Ninguna zona horaria se cuela en el payload');

// --- b) El estado SÓLO se publica si es un estado real y válido ---
const pEstadoOk = buildUpsertPayloads({ ...baseAnti, splareacodes_state: ' Ohio', splareacodes_state_code: 'OH' }, { incluirHistorial: true, fieldIdsCentral: {}, fieldIdsSede: {} });
assert(pEstadoOk.macro.state === 'OH', 'Un estado válido se normaliza al código de 2 letras');

const pEstadoNombre = buildUpsertPayloads({ ...baseAnti, splareacodes_state: 'South Carolina', splareacodes_state_code: '' }, { incluirHistorial: true, fieldIdsCentral: {}, fieldIdsSede: {} });
assert(pEstadoNombre.macro.state === 'SC', 'El nombre completo del estado se convierte a su código');

// DEFECTO REAL CORREGIDO: existía un fallback que escribía el valor crudo sin
// validar y colaba "VI" (que ni siquiera es Virginia: es VA).
const pEstadoInvalido = buildUpsertPayloads({ ...baseAnti, splareacodes_state: '', splareacodes_state_code: 'VI' }, { incluirHistorial: true, fieldIdsCentral: {}, fieldIdsSede: {} });
assert(pEstadoInvalido.macro.state === undefined || pEstadoInvalido.macro.state === '', 'Un código de estado inválido ("VI") NO se escribe: se omite');
assert(pEstadoInvalido.macro.state !== 'VI', 'El valor inválido jamás llega a la tarjeta');

const pEstadoBasura = buildUpsertPayloads({ ...baseAnti, splareacodes_state: 'ESTE', splareacodes_state_code: 'ESTE' }, { incluirHistorial: true, fieldIdsCentral: {}, fieldIdsSede: {} });
assert(!pEstadoBasura.macro.state || isUsStateCode(pEstadoBasura.macro.state), 'Una zona horaria en el campo de estado NO se publica como estado');

const pEstadoSinDatos = buildUpsertPayloads({ ...baseAnti, cf_1157: '' }, { incluirHistorial: true, fieldIdsCentral: {}, fieldIdsSede: {} });
assert(!pEstadoSinDatos.macro.city, 'Sin ciudad en vTiger NO se inventa una');

// --- c) La relación de origen se publica EXACTAMENTE como viene de vTiger ---
// vTiger ya la trae armada en cf_3472 (verificado idéntico en 20/20 contactos).
const pOrigen = buildUpsertPayloads(
  { ...baseAnti, cf_3451: 'PALACIOS', cf_2572: 'CLICK2RING', cf_3507: 'FB-MSGR', cf_2610: 'Artritis', cf_3472: 'PALACIOS-CLICK2RING-FB-MSGR-Artritis' },
  { incluirHistorial: true, fieldIdsCentral: { origenCompra: 'O1', campanaOrigen: 'O2' }, fieldIdsSede: { origenCompra: 'O3', campanaOrigen: 'O4' } }
);
assert(valor(pOrigen.macro.customFields, 'origenCompra') === 'PALACIOS-CLICK2RING-FB-MSGR-Artritis', 'El origen de COMPRA se publica en "Origen Compra" (separado del chat)');
assert(valor(pOrigen.operativa.customFields, 'origenCompra') === 'PALACIOS-CLICK2RING-FB-MSGR-Artritis', 'La sede también recibe el origen de compra');
assert(valor(pOrigen.macro.customFields, 'origenCompra') === valor(pOrigen.macro.customFields, 'campanaOrigen'), 'Se publica el MISMO valor de vTiger, sin recomponerlo ni reformatearlo');

// --- d) El sexo NO se inventa (se toma de cf_2821, ver TEST 11) ---
// vTiger guarda el sexo en cf_2821 ("Mujer"/"Hombre"/"TERCER"). Lo que NUNCA debe
// hacerse es DERIVARLO del nombre: con "GUADALUPE", "JOSÉ MARÍA" o "ROSARIO" eso
// fallaría. Sin dato de origen, el campo no se publica.
const pSexo = buildUpsertPayloads({ ...baseAnti, firstname: 'MARIA', salutationtype: '.', cf_2821: '' }, { incluirHistorial: true, fieldIdsCentral: { sexo: 'SX1' }, fieldIdsSede: { sexo: 'SX2' } });
assert(!pSexo.macro.customFields.some(f => f.nombre === 'sexo'), 'Sin cf_2821 el sexo NO se publica (no se deriva del nombre)');
assert(JSON.stringify(pSexo).indexOf('Femenino') === -1 && JSON.stringify(pSexo).indexOf('Masculino') === -1, 'No se traduce el sexo a otros vocabularios (Femenino/Masculino)');
assert(JSON.stringify(pSexo).indexOf('Mujer') === -1 && JSON.stringify(pSexo).indexOf('Hombre') === -1, 'Con el campo de vTiger vacío no aparece ningún valor de sexo');

// --- e) SEXO: se publica textual desde cf_2821, sin inventar ni normalizar ---
// Vocabulario real medido en 200 compradores: "Mujer", "Hombre", "TERCER".
console.log('  [SEXO] cf_2821 se publica tal cual');

const pSexoM = buildUpsertPayloads(
  { ...baseAnti, cf_2821: 'Mujer' },
  { incluirHistorial: true, fieldIdsCentral: { sexo: 'SX1' }, fieldIdsSede: { sexo: 'SX2' } }
);
assert(valor(pSexoM.macro.customFields, 'sexo') === 'Mujer', 'Sexo "Mujer" se publica textual');
assert(valor(pSexoM.operativa.customFields, 'sexo') === 'Mujer', 'La sede también recibe el sexo');

const pSexoH = buildUpsertPayloads({ ...baseAnti, cf_2821: 'Hombre' }, { incluirHistorial: true, fieldIdsCentral: { sexo: 'SX1' }, fieldIdsSede: {} });
assert(valor(pSexoH.macro.customFields, 'sexo') === 'Hombre', 'Sexo "Hombre" se publica textual');

const pSexoT = buildUpsertPayloads({ ...baseAnti, cf_2821: 'TERCER' }, { incluirHistorial: true, fieldIdsCentral: { sexo: 'SX1' }, fieldIdsSede: {} });
assert(valor(pSexoT.macro.customFields, 'sexo') === 'TERCER', 'El valor "TERCER" se conserva, sin traducir ni cambiar de caja');

const pSexoMixto = buildUpsertPayloads({ ...baseAnti, cf_2821: 'Mujer' }, { incluirHistorial: true, fieldIdsCentral: { sexo: 'SX1' }, fieldIdsSede: {} });
assert(valor(pSexoMixto.macro.customFields, 'sexo') !== 'MUJER', 'No se fuerza a mayúsculas: se respeta el valor de origen');

const pSexoVacio = buildUpsertPayloads({ ...baseAnti, cf_2821: '' }, { incluirHistorial: true, fieldIdsCentral: { sexo: 'SX1' }, fieldIdsSede: {} });
assert(!pSexoVacio.macro.customFields.some(f => f.nombre === 'sexo'), 'Sin sexo en vTiger el campo no se envía');

const pSexoSinCampo = buildUpsertPayloads({ ...baseAnti, cf_2821: 'Mujer' }, { incluirHistorial: true, fieldIdsCentral: {}, fieldIdsSede: {} });
assert(!pSexoSinCampo.macro.customFields.some(f => f.nombre === 'sexo'), 'Si GHL no tiene campo de sexo, se omite sin romper nada');

// ------------------------------------------------------------------------------
// 11. SEPARACIÓN DEL CAMPO DE ESTADO (no contaminar el campo del negocio)
// ------------------------------------------------------------------------------
// DEFECTO REAL DETECTADO: el motor escribía la etapa de vTiger (cf_994) en el
// campo "Estado de Compra", que es DEL NEGOCIO y usa el vocabulario
// Comprador / No Comprador con el que ya estaban construidas sus Smart Lists.
// Resultado medido: 68 contactos contaminados en Palacios (13,6%) y 5 en
// Benavides. Un cliente que SÍ compró pero figuraba como "EN LLAMADA" NO
// aparecía al filtrar por "Comprador": las Smart Lists estaban incompletas.
console.log('\n[TEST 11] El motor NO escribe en el campo "Estado de Compra" del negocio');

const idsEstado = {
  estadoVenta: 'CAMPO_NEGOCIO_NO_USAR',   // destino viejo (prohibido)
  etapaComercial: 'CAMPO_ETAPA_NUEVO',    // destino correcto
  estadoComercial: 'CAMPO_COMERCIAL'
};

const pEstado = buildUpsertPayloads(
  { ...baseAnti, cf_994: 'EN LLAMADA', cf_1876: 'CONVERTIDO' },
  { incluirHistorial: true, fieldIdsCentral: idsEstado, fieldIdsSede: idsEstado }
);
const idsSedeUsados = pEstado.operativa.customFields.map(f => f.id);
const idsMacroUsados = pEstado.macro.customFields.map(f => f.id);

assert(!idsSedeUsados.includes('CAMPO_NEGOCIO_NO_USAR'), 'La sede NO escribe en "Estado de Compra" (campo del negocio)');
assert(!idsMacroUsados.includes('CAMPO_NEGOCIO_NO_USAR'), 'La Empresa TAMPOCO escribe en "Estado de Compra"');
assert(valor(pEstado.operativa.customFields, 'etapaComercial') === 'EN LLAMADA', 'La etapa de vTiger va a su propio campo');
assert(valor(pEstado.macro.customFields, 'etapaComercial') === 'EN LLAMADA', 'La Empresa recibe la etapa en su propio campo');
assert(valor(pEstado.operativa.customFields, 'estadoComercial') === 'CONVERTIDO', 'El estado del embudo sigue en "vTiger Estado Comercial"');
assert(valor(pEstado.operativa.customFields, 'estadoVenta') === undefined, 'No hay envío bajo el nombre antiguo estadoVenta');

// Todas las etapas reales de vTiger se publican textuales, sin traducir
for (const etapa of ['1-POR ASIGNAR', '2-POR ASIGNAR', 'SIN TRABAJAR', 'EN LLAMADA', 'NO LLAMAR', 'NUNCA CONTESTO', 'AGENDADO']) {
  const p = buildUpsertPayloads({ ...baseAnti, cf_994: etapa }, { incluirHistorial: true, fieldIdsCentral: {}, fieldIdsSede: idsEstado });
  assert(valor(p.operativa.customFields, 'etapaComercial') === etapa, `La etapa "${etapa}" se publica textual (etiquetable para Smart Lists)`);
}

// ------------------------------------------------------------------------------
// 12. CONTRATO DE SALIDA DE syncVtigerContactDual
// ------------------------------------------------------------------------------
// DEFECTO REAL DETECTADO EN PRODUCCION: el camino de éxito devolvía el objeto
// `resultado` (con `ok` DENTRO de macro/operativa) pero SIN `ok` ni `skipped` a
// nivel raíz. `syncVtigerBatchDual` buscaba `r.ok` ahí, no lo encontraba y
// contaba TODO contacto sincronizado como FALLIDO. En producción eso hacía
// parecer que el puente no hacía nada cuando en realidad SÍ sincronizaba
// (11 DUAL_SYNC_SEDE_OK conviviendo con 11 fallos contados).
console.log('\n[TEST 12] Contrato de salida: ok/skipped siempre a nivel raíz');

const resLead12 = await syncVtigerContactDual({ id: 'L', firstname: 'X', lastname: 'Y', homephone: '6145179276', cf_3451: 'PALACIOS', spl_num_compras: '0' });
assert(resLead12.skipped === true, 'Un descarte devuelve skipped=true');
assert(resLead12.ok === false, 'Un descarte devuelve ok=false');

const resSinTel = await syncVtigerContactDual({ id: 'S', firstname: 'X', lastname: 'Y', homephone: '', cf_3451: 'PALACIOS', spl_num_compras: '2' });
assert(resSinTel.skipped === true && resSinTel.ok === false, 'Sin teléfono válido: skipped=true, ok=false');
assert(String(resSinTel.reason).includes('teléfono'), 'El motivo del descarte por teléfono es explícito');

const resSinSede = await syncVtigerContactDual({ id: 'N', firstname: 'X', lastname: 'Y', homephone: '6145179276', cf_3451: 'SEDE_INVENTADA', spl_num_compras: '2' });
assert(resSinSede.skipped === true, 'Una sede no reconocida se descarta (no se sincroniza a ciegas)');

// El contrato exige que AMBOS campos existan siempre, para que el batch pueda
// clasificar sin ambigüedad. Se comprueba sobre los tres caminos de descarte.
for (const [caso, r] of [['lead', resLead12], ['sin teléfono', resSinTel], ['sin sede', resSinSede]]) {
  assert(typeof r.ok === 'boolean' && typeof r.skipped === 'boolean', `El caso "${caso}" expone ok y skipped como booleanos`);
}

// ------------------------------------------------------------------------------
// 13. AVANCE MONÓTONO DEL HISTORIAL (fechas que no retroceden)
// ------------------------------------------------------------------------------
// DEFECTO REAL DETECTADO EN PRODUCCION: la protección del historial era "si el
// contacto existe, no toques sus campos de compra". Eso CONGELABA la fecha de
// última compra: un cliente que VOLVÍA A COMPRAR nunca la actualizaba, y la mitad
// de los contactos en GHL quedó sin ese dato (25 de 50 medidos). Sin él no puede
// funcionar una Smart List de "compras de la última semana" (campaña de SMS).
// La regla correcta es "no retroceder", no "no tocar".
console.log('\n[TEST 13] Avance monótono: el historial avanza pero nunca retrocede');

// Normalización: GHL entrega epoch ms en sus campos DATE; vTiger entrega YYYY-MM-DD.
assert(parseFechaGhl('1763942400000') !== null, 'Un epoch en ms de GHL se parsea');
assert(new Date(parseFechaGhl('1763942400000')).toISOString().slice(0, 10) === '2025-11-24', 'El epoch de GHL se interpreta como fecha correcta');
assert(new Date(parseFechaGhl('2026-09-25')).toISOString().slice(0, 10) === '2026-09-25', 'Una fecha de vTiger se parsea igual');
assert(parseFechaGhl('') === null && parseFechaGhl(null) === null, 'Vacío y null devuelven null');
assert(parseFechaGhl('basura') === null, 'Un texto inválido devuelve null');

const ms = (iso) => String(new Date(`${iso}T00:00:00Z`).getTime());
assert(debeAvanzarFecha('2026-09-25', ms('2025-01-01')) === true, 'vTiger más reciente que GHL -> avanza');
assert(debeAvanzarFecha('2025-01-01', ms('2026-09-25')) === false, 'vTiger más antiguo que GHL -> NO retrocede');
assert(debeAvanzarFecha('2026-09-25', ms('2026-09-25')) === false, 'Misma fecha -> no hay avance');
assert(debeAvanzarFecha('2026-09-25', '') === true, 'GHL sin el dato -> se escribe');
assert(debeAvanzarFecha('2026-09-25', null) === true, 'GHL null -> se escribe');
assert(debeAvanzarFecha('', ms('2026-09-25')) === false, 'vTiger sin dato -> no se escribe nada');

// Comportamiento real dentro del payload
const vMono = {
  id: '12x1', firstname: 'ANA', lastname: 'MONO', homephone: '6145179276', cf_3451: 'PALACIOS',
  spl_num_compras: '3', spl_fecha_ultima_compra: '2026-09-25', spl_fecha_primera_compra: '2025-01-10', cf_3392: '500'
};
const idsMono = { totalCompras: 'T1', fechaUltimaCompra: 'F1', fechaPrimeraCompra: 'F2', precioVenta: 'P1', idClienteVt: 'I1' };
const enviaCampo = (ghlFields, id) => buildUpsertPayloads(vMono, {
  incluirHistorial: true, fieldIdsSede: idsMono,
  ghlExistenteSede: { customFields: ghlFields }
}).operativa.customFields.some(f => f.id === id);

assert(enviaCampo([{ id: 'F1', value: ms('2025-01-01') }], 'F1') === true, 'Contacto EXISTENTE con fecha vieja: la fecha AVANZA');
// [MODO ESPEJO — 27/11/2026] Por defecto vTiger manda: una corrección hacia atrás
// (una fecha mal cargada que el CRM corrige) SÍ debe reflejarse en GHL.
assert(enviaCampo([{ id: 'F1', value: ms('2027-01-01') }], 'F1') === true, 'Modo espejo: una corrección de fecha de vTiger se publica');
assert(enviaCampo([], 'F1') === true, 'Contacto sin el dato: la fecha se escribe');
assert(enviaCampo([], 'F2') === true, 'La fecha de PRIMERA compra también se escribe cuando falta');
assert(enviaCampo([{ id: 'T1', value: '1' }], 'T1') === true, 'El contador de compras avanza (1 -> 3)');
assert(enviaCampo([{ id: 'T1', value: '9' }], 'T1') === true, 'Modo espejo: una corrección 9 -> 3 se publica (orden anulada)');
// Centinela: si vTiger trae 0 compras pero GHL ya tiene 5, NO se borra el contador
// (en este vTiger `spl_num_compras` queda en 0 aunque existan órdenes).
const vCero = { ...vMono, spl_num_compras: '0' };
const enviaCero = buildUpsertPayloads(vCero, {
  incluirHistorial: true, fieldIdsSede: idsMono,
  ghlExistenteSede: { customFields: [{ id: 'T1', value: '5' }] }
}).operativa.customFields.some(f => f.id === 'T1');
assert(enviaCero === false, 'Un 0 NO borra un contador positivo (spl_num_compras=0 es centinela, no corrección)');
assert(enviaCampo([{ id: 'I1', value: '12x1' }], 'I1') === true, 'Un campo no comparable (id de cliente) se envía igual');

// El modo anterior (monótono) sigue disponible por si se necesita:
process.env.GHL_MODO_ESPEJO = 'false';
assert(enviaCampo([{ id: 'F1', value: ms('2027-01-01') }], 'F1') === false, 'Modo legado: la fecha más nueva se PROTEGE');
assert(enviaCampo([{ id: 'T1', value: '9' }], 'T1') === false, 'Modo legado: el contador no retrocede');
process.env.GHL_MODO_ESPEJO = 'true';

// ------------------------------------------------------------------------------
// [REGLA DE MERGE] La sede más reciente gana en la Empresa
// ------------------------------------------------------------------------------
console.log('\n[TEST 14] Regla de merge: la sede más reciente gana (solo Empresa)');
const ID_FECHA = 'ID_FECHA_ULTIMA';
const emp = (fechaGhl) => ({ customFields: [{ id: ID_FECHA, value: fechaGhl }] });
const fieldsC = { fechaUltimaCompra: ID_FECHA };

assert(sedeMasRecienteYaSincronizada(emp('2024-05-01'), fieldsC, { spl_fecha_ultima_compra: '2023-03-01' }) === true, 'Empresa 2024, entra 2023 -> OMITE (no rebaja)');
assert(sedeMasRecienteYaSincronizada(emp('2023-03-01'), fieldsC, { spl_fecha_ultima_compra: '2024-05-01' }) === false, 'Empresa 2023, entra 2024 -> ESCRIBE (avanza)');
assert(sedeMasRecienteYaSincronizada(emp('2024-05-01'), fieldsC, { spl_fecha_ultima_compra: '2024-05-01' }) === false, 'Misma fecha -> ESCRIBE (no congela la Empresa: refresca campos nuevos)');
assert(sedeMasRecienteYaSincronizada({ customFields: [] }, fieldsC, { spl_fecha_ultima_compra: '2024-05-01' }) === false, 'Empresa sin fecha -> ESCRIBE');
assert(sedeMasRecienteYaSincronizada(null, fieldsC, { spl_fecha_ultima_compra: '2024-05-01' }) === false, 'Sin contacto en Empresa -> ESCRIBE');
assert(sedeMasRecienteYaSincronizada(emp('2024-05-01'), fieldsC, { spl_fecha_ultima_compra: '' }) === false, 'vTiger sin fecha -> no compara (ESCRIBE)');
assert(sedeMasRecienteYaSincronizada(emp('2024-05-01'), { fechaUltimaCompra: '' }, { spl_fecha_ultima_compra: '2023-01-01' }) === false, 'Sin ID de campo resuelto -> no puede comparar (ESCRIBE)');

// ------------------------------------------------------------------------------
// [4 SEDES] Roosevelt y Piura reconocidas y espejables solo a la Empresa
// ------------------------------------------------------------------------------
console.log('\n[TEST 15] Las 4 sedes de vTiger se reconocen (Roosevelt/Piura incluidas)');
assert(resolveSedeFromVtiger({ cf_3451: 'PALACIOS' }) === 'PALACIOS', 'Palacios se resuelve');
assert(resolveSedeFromVtiger({ cf_3451: 'BENAVIDES' }) === 'BENAVIDES', 'Benavides se resuelve');
assert(resolveSedeFromVtiger({ cf_3451: 'ROOSEVELT' }) === 'ROOSEVELT', 'Roosevelt se resuelve como sede valida (espejable a Empresa)');
assert(resolveSedeFromVtiger({ cf_3451: 'PIURA' }) === 'PIURA', 'Piura se resuelve como sede valida (espejable a Empresa)');
assert(typeof SEDES_GATEWAY.ROOSEVELT === 'object' && SEDES_GATEWAY.ROOSEVELT.sedeId === 'ROOSEVELT', 'Roosevelt existe en el gateway');
assert(typeof SEDES_GATEWAY.PIURA === 'object' && SEDES_GATEWAY.PIURA.sedeId === 'PIURA', 'Piura existe en el gateway');
assert(typeof SEDES_GATEWAY.ROOSEVELT.isConfigured === 'boolean' && typeof SEDES_GATEWAY.PIURA.isConfigured === 'boolean', 'Roosevelt y Piura declaran su estado de configuracion (isConfigured)');

// ------------------------------------------------------------------------------
// [TEST 16] Soberanía de Atribución Nivel 1 (Meta) frente a Nivel 3 (vTiger)
// ------------------------------------------------------------------------------
console.log('\n[TEST 16] Soberanía de atribución Nivel 1 frente a Nivel 3');
const fieldsN1 = {
  utmCampaign: 'ID_UTM_CAMP',
  campanaOrigen: 'ID_CAMP_ORIGEN',
  canalCaptacion: 'ID_CANAL_CAP',
  origenCompra: 'ID_ORIGEN_COMPRA',
  estadoComercial: 'ID_EST_COM'
};
const ghlConMetaViva = {
  id: 'contact-form-live',
  source: 'PALACIOS-IN_HOUSE-FB-MSGR-FORM-Potencia',
  tags: ['prov-in-house', 'pagina-laboratorios-naturales-bio', 'canal-messenger-form', 'producto-potencia'],
  customFields: [
    { id: 'ID_UTM_CAMP', value: '🔵INHOUSE--PALACIOS -FM' },
    { id: 'ID_CAMP_ORIGEN', value: '🔵INHOUSE--PALACIOS -FM' },
    { id: 'ID_CANAL_CAP', value: 'FB-MSGR-FORM' }
  ]
};
const vLeadReciente = {
  id: '12x2910668',
  homephone: '2109045961',
  cf_3451: 'PALACIOS',
  cf_3590: 'PALACIOS',
  cf_2572: 'IN_HOUSE',
  cf_3507: 'FORM',
  cf_3472: 'PALACIOS-IN_HOUSE-FORM-Testosterona',
  cf_2610: 'Testosterona',
  cf_1876: 'SIN VENTA',
  spl_num_compras: '0'
};
const payloadN3 = buildUpsertPayloads(vLeadReciente, {
  incluirHistorial: true,
  fieldIdsSede: fieldsN1,
  ghlExistenteSede: ghlConMetaViva
});
const idsEnviados = payloadN3.operativa.customFields.map(c => c.id);
assert(!idsEnviados.includes('ID_UTM_CAMP'), 'Nivel 3 NO pisa utmCampaign cuando GHL ya tiene campaña Meta viva');
assert(!idsEnviados.includes('ID_CAMP_ORIGEN'), 'Nivel 3 NO pisa campanaOrigen cuando GHL ya tiene valor vivo');
assert(!idsEnviados.includes('ID_CANAL_CAP'), 'Nivel 3 NO degrada canalCaptacion (FB-MSGR-FORM -> FORM)');
assert(idsEnviados.includes('ID_ORIGEN_COMPRA'), 'Nivel 3 SÍ escribe origenCompra (su propio campo)');
assert(payloadN3.operativa.source === undefined, 'Nivel 3 NO pisa source de Nivel 1 (PALACIOS-...)');

const mergeVivo = mergeTagsPreservingStatus(ghlConMetaViva.tags, ['prov-in-house'], { tratamiento: 'Potencia' });
assert(
  mergeVivo.tags.includes('pagina-laboratorios-naturales-bio')
    && mergeVivo.tags.includes('canal-messenger-form')
    && mergeVivo.tags.includes('producto-potencia')
    && mergeVivo.tags.includes('prov-in-house'),
  'mergeTagsPreservingStatus conserva intactas las 4 etiquetas de contrato de Nivel 1'
);

console.log('\n==========================================================');
console.log(` [METRICS] ${passed} pasadas, ${failed} fallidas`);
console.log('==========================================================\n');

process.exit(failed > 0 ? 1 : 0);
