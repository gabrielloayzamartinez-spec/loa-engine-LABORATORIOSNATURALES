/**
 * ==============================================================================
 * CONTRATO ÚNICO DE ETIQUETAS DE GHL — FUENTE DE VERDAD PARA N1 Y N2
 * ==============================================================================
 * [VISTAS DE CHATS OPTIMIZADAS — MULTI-PÁGINA / MULTI-PROVEEDOR POR SEDE]
 * Para las vistas inteligentes de Facebook (USER MIXTO, assignedTo = null), el
 * contacto porta exactamente UNA etiqueta activa por cada una de las 4 dimensiones:
 *
 *   prov-<proveedor> · pagina-<nombre-de-pagina> · canal-<canal> · producto-<padecimiento>
 *
 * Además se conservan únicamente las etiquetas operativas protegidas (`sms-enviado`,
 * `alerta-reingreso-pauta`, `doble-ingreso-publicitario`, workflows GHL, etc.).
 * Todo lo demás (`sede-*`, `form-id-*`, `cola-*`, `vtiger*`, `revisar-ruteo`,
 * `facebook-messenger`, `meta-ads`, `compro`, `no-compro`, `lead-caliente`…) es
 * ruido de vista y se retira (esos datos viven en los Custom Fields).
 * ==============================================================================
 */

import { toProductTag, isProductTag } from './clinical_vocabulary.js';

/**
 * Etiquetas de estado comercial. [DEPURACIÓN 27/11] YA NO SE ESCRIBEN NI SE
 * CONSERVAN: el estado vive en el custom field "Estado de Compra". Se mantiene el
 * catálogo solo para que los módulos antiguos que las referencian no rompan
 * (antes, al quitarlas, quedaban en `undefined` y escribían la etiqueta "undefined").
 */
export const TAGS_ESTADO = {
  CLIENTE: 'cliente-vtiger',
  PROSPECTO: 'prospecto-vtiger',
  COMPRO: 'compro',
  NO_COMPRO: 'no-compro',
  CONVERTIDO: 'convertido',
  CON_TELEFONO: 'con-telefono',
  SIN_TELEFONO: 'sin-telefono',
  CLIENTE_COMPRADOR: 'cliente-comprador',
  VENTA_CERRADA: 'venta-cerrada'
};

/** Etiquetas de estado que el CONTRATO ya NO conserva (se depuran). */
export const ESTADO_DEPURADO = new Set(Object.values(TAGS_ESTADO));

/**
 * [ETIQUETAS PROTEGIDAS — 27/11] NO son del contrato de vistas, pero el CÓDIGO las
 * escribe y las lee: si se borran, se rompen flujos reales.
 *   · alerta-duplicado-clic / alerta-duplicado-crm → los pone el router al detectar
 *     doble clic de pauta; master_processor los consulta.
 *   · doble-ingreso-publicitario / alerta-reingreso-pauta → ad_attribution_engine,
 *     master_processor e historial_healer los usan para decidir reingresos.
 *   · ia-jimena-atendiendo / workflow1-rescate-redes → los usa el workflow de GHL.
 * Se pueden ampliar por entorno con GHL_TAGS_PROTEGIDAS=a,b,c
 */
const PROTEGIDAS_POR_DEFECTO = [
  'sms-enviado',
  'alerta-duplicado-clic',
  'alerta-duplicado-crm',
  'doble-ingreso-publicitario',
  'alerta-reingreso-pauta',
  'ia-jimena-atendiendo',
  'workflow1-rescate-redes'
];

export const TAGS_PROTEGIDAS = new Set([
  ...PROTEGIDAS_POR_DEFECTO,
  ...String(process.env.GHL_TAGS_PROTEGIDAS || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
]);

/**
 * [PROVEEDORES VÁLIDOS — 27/11] La matriz de páginas solo conoce los proveedores
 * que TIENEN página. Pero vTiger trae proveedores que no tienen fanpage propia
 * (UP IDEAS, ENZO, TIKTOK UPID): son reales y sus leads existen.
 * Sin esta lista, el contrato los borraría como si fueran basura.
 * Se amplía por entorno con GHL_PROVEEDORES_VALIDOS=a,b,c
 */
const PROVEEDORES_POR_DEFECTO = [
  'ernesto',
  'in-house',
  'click2ring',
  'click2ring-tiktok',
  'en-casa-g',
  'redes-2-benavides',
  'enzo',
  'up-ideas',
  'tiktok-upid',
  'diurnay'
];

export const PROVEEDORES_VALIDOS = new Set([
  ...PROVEEDORES_POR_DEFECTO,
  ...String(process.env.GHL_PROVEEDORES_VALIDOS || '')
    .split(',')
    .map(s => s.trim().toLowerCase().replace(/^prov-/, ''))
    .filter(Boolean)
]);

/** Devuelve la etiqueta canónica `producto-*` solo si la etiqueta ya es canónica. */
function productoCanonico(tag) {
  const t = String(tag || '').trim().toLowerCase();
  if (!t.startsWith('producto-')) return null;
  const canon = toProductTag(t);
  return canon && t === canon ? canon : null;
}

/**
 * ¿Esta etiqueta pertenece al contrato (se conserva) o es basura (se retira)?
 * @param {string} tag
 * @returns {boolean}
 */
export function esEtiquetaDelContrato(tag) {
  const t = String(tag || '').trim().toLowerCase();
  if (!t) return false;
  if (/^pagina-[a-z0-9-]+$/.test(t)) return true;
  if (/^prov-[a-z0-9-]+$/.test(t)) {
    // Solo los proveedores que existen de verdad (matriz + vTiger).
    return PROVEEDORES_VALIDOS.has(t.slice(5));
  }
  if (CANALES_VALIDOS.includes(t)) return true;
  if (productoCanonico(t)) return true;
  if (TAGS_PROTEGIDAS.has(t)) return true;
  return false;
}

/** Compatibilidad: todo lo que NO es del contrato es ruido. */
export function esEtiquetaRuido(tag) {
  const t = String(tag || '').trim().toLowerCase();
  if (!t) return false;
  return !esEtiquetaDelContrato(t);
}

/** Etiqueta de página: `pagina-<slug>`. */
export function etiquetaPagina(nombrePagina) {
  const slug = String(nombrePagina || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug ? `pagina-${slug}` : null;
}

/**
 * Canales válidos. Es la lista cerrada que usan las Smart Views de chat.
 * Cualquier valor fuera de esta lista es LEGADO y debe normalizarse o retirarse.
 */
export const CANALES_VALIDOS = [
  'canal-messenger',
  'canal-messenger-form',
  'canal-forms',
  'canal-whatsapp',
  'canal-sms',
  'canal-tiktok',
  'canal-instagram'
];

/** Vocabulario CRUDO de vTiger (cf_3507) y de Meta -> etiqueta canónica. */
const CANAL_POR_VTIGER = {
  'FB-MSGR': 'canal-messenger',
  'FB-MESSENGER': 'canal-messenger',
  'MESSENGER': 'canal-messenger',
  'MSGR': 'canal-messenger',
  'FB-MSGR-FORM': 'canal-messenger-form',
  'MSGR-FORM': 'canal-messenger-form',
  'MESSENGER-FORM': 'canal-messenger-form',
  'FORM': 'canal-forms',
  'FORMS': 'canal-forms',
  'FORMULARIO': 'canal-forms',
  'WHATSAPP': 'canal-whatsapp',
  'WSP': 'canal-whatsapp',
  'WHATS': 'canal-whatsapp',
  'SMS': 'canal-sms',
  'TIKTOK': 'canal-tiktok',
  'INSTAGRAM': 'canal-instagram',
  'IG': 'canal-instagram'
};

/** Transporte del mensaje de GHL/Meta -> etiqueta canónica. */
const CANAL_POR_TRANSPORTE = {
  'messenger': 'canal-messenger',
  'facebook': 'canal-messenger',
  'facebook-messenger': 'canal-messenger',
  'messenger-form': 'canal-messenger-form',
  'fb-msgr-form': 'canal-messenger-form',
  'instagram': 'canal-instagram',
  'ig': 'canal-instagram',
  'whatsapp': 'canal-whatsapp',
  'wsp': 'canal-whatsapp',
  'sms': 'canal-sms',
  'tiktok': 'canal-tiktok',
  'form': 'canal-forms',
  'forms': 'canal-forms'
};

/** Etiquetas canónicas de proveedor (page_matrix.proveedor -> tag). */
const PROVEEDOR_TAG = {
  'ERNESTO': 'prov-ernesto',
  'CLICK2RING': 'prov-click2ring',
  'IN_HOUSE': 'prov-in-house',
  'INHOUSE': 'prov-in-house',
  'REDES 2 BENAVIDES': 'prov-redes-2-benavides',
  'REDES2': 'prov-redes-2-benavides',
  'EN CASA G': 'prov-en-casa-g',
  'ENZO': 'prov-enzo',
  'UP_IDEAS': 'prov-up-ideas',
  'UP IDEAS': 'prov-up-ideas'
};

/** Sedes válidas (el slug de la etiqueta es `sede-<minusculas>`). */
export const SEDES_VALIDAS = ['PALACIOS', 'BENAVIDES', 'ROOSEVELT', 'PIURA'];

/**
 * Etiquetas de RUIDO: TODO lo que no es del contrato se retira.
 * La definición vive arriba (`esEtiquetaRuido`); esta nota queda como referencia
 * de lo que históricamente se generó y hoy se purga:
 *   cola-* · canal-* · sede-* · producto-* · revisar-ruteo · vtiger* ·
 *   facebook-messenger · meta-ads · sin-telefono · no-compro · lead-caliente …
 */

/**
 * Normaliza un canal CRUDO (cf_3507 de vTiger o transporte de Meta) a la etiqueta
 * canónica. Devuelve `null` si el valor no pertenece a ningún canal conocido:
 * preferimos NO etiquetar antes que inventar `canal-<basura>`.
 *
 * @param {string} raw
 * @returns {string|null}
 */
export function etiquetaCanal(raw) {
  const v = String(raw || '').trim();
  if (!v) return null;
  if (CANALES_VALIDOS.includes(v.toLowerCase())) return v.toLowerCase();
  const up = v.toUpperCase().replace(/\s+/g, ' ').trim();
  if (CANAL_POR_VTIGER[up]) return CANAL_POR_VTIGER[up];
  const low = v.toLowerCase().replace(/^canal[-_]/, '').replace(/_/g, '-').trim();
  if (CANAL_POR_TRANSPORTE[low]) return CANAL_POR_TRANSPORTE[low];
  const norm = low.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (CANAL_POR_TRANSPORTE[norm]) return CANAL_POR_TRANSPORTE[norm];
  return null;
}

/**
 * Normaliza un proveedor CRUDO a `prov-<slug>` canónico.
 * @param {string} raw
 * @returns {string|null}
 */
export function etiquetaProveedor(raw) {
  const v = String(raw || '').trim();
  if (!v) return null;
  const up = v.toUpperCase().replace(/\s+/g, ' ').trim();
  if (PROVEEDOR_TAG[up]) return PROVEEDOR_TAG[up];
  const slug = v.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/^prov[-_]/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug ? `prov-${slug}` : null;
}

/**
 * Etiqueta de sede. Devuelve `null` para una sede desconocida (nunca inventa).
 * @param {string} sede
 * @returns {string|null}
 */
export function etiquetaSede(sede) {
  const s = String(sede || '').toUpperCase().trim();
  return SEDES_VALIDAS.includes(s) ? `sede-${s.toLowerCase()}` : null;
}

/**
 * Etiqueta de producto. Delega en el vocabulario clínico canónico (incluye la
 * etiqueta de triage `producto-desconocido` para tratamientos no clasificados).
 * @param {string} tratamiento
 * @returns {string|null}
 */
export function etiquetaProducto(tratamiento) {
  if (!tratamiento) return null;
  return toProductTag(tratamiento) || null;
}

/** Etiqueta canónica -> vocabulario CRUDO que usa vTiger en `cf_3507`. */
const VTIGER_POR_CANAL = {
  'canal-messenger': 'FB-MSGR',
  'canal-messenger-form': 'FB-MSGR-FORM',
  'canal-forms': 'FORM',
  'canal-whatsapp': 'WHATSAPP',
  'canal-sms': 'SMS',
  'canal-tiktok': 'TIKTOK',
  'canal-instagram': 'INSTAGRAM'
};

/**
 * Inverso de `etiquetaCanal`: de la etiqueta canónica al valor CRUDO de vTiger.
 *
 * POR QUÉ: el Nivel 1 conocía el canal (por el transporte del mensaje) pero NO
 * escribía el custom field "Canal Captación" (sólo `Origen Lead` compuesto). Así
 * los leads de Meta quedaban sin el CF que el Nivel 2 sí llena desde `cf_3507`, y
 * la auditoría de contrato medía 0% de cobertura en esa dimensión.
 *
 * @param {string} tagOrigen etiqueta canónica o valor crudo
 * @returns {string|null} 'FB-MSGR' | 'FORM' | 'WHATSAPP' | 'SMS' | 'TIKTOK' | 'INSTAGRAM'
 */
export function canalVtigerDesdeTag(tagOrigen) {
  const canon = etiquetaCanal(tagOrigen);
  return canon ? (VTIGER_POR_CANAL[canon] || null) : null;
}

/**
 * Aplica el contrato a un conjunto de etiquetas: retira ruido y variantes
 * legadas, y garantiza que solo exista UNA etiqueta por familia (canal,
 * proveedor, pagina, producto) cuando el llamador declara la ganadora.
 * Preserva las etiquetas operativas en TAGS_PROTEGIDAS (incl. sms-enviado).
 * No conserva sede-*, form-id-*, cola-*, ni estados comerciales (viven en CFs).
 *
 * @param {object} params
 * @param {string[]} params.actuales etiquetas que ya tiene el contacto
 * @param {string|null} [params.canal] etiqueta canónica ganadora
 * @param {string|null} [params.proveedor] etiqueta canónica ganadora
 * @param {string|null} [params.pagina] etiqueta canónica ganadora
 * @param {string|null} [params.producto] etiqueta canónica ganadora
 * @param {string[]} [params.agregar] etiquetas extra a añadir
 * @returns {{tags: string[], removidas: string[]}}
 */
export function aplicarContratoEtiquetas({
  actuales = [],
  proveedor = null,
  pagina = null,
  canal = null,
  producto = null,
  agregar = []
} = {}) {
  const removidas = [];
  const set = new Set();

  const ganadorProv = proveedor ? etiquetaProveedor(proveedor) : null;
  const ganadorPag = pagina
    ? etiquetaPagina(String(pagina).trim().replace(/^pagina-/i, '')) || String(pagina).trim().toLowerCase()
    : null;
  const ganadorCanal = canal ? etiquetaCanal(canal) : null;
  const ganadorProd = producto ? etiquetaProducto(producto) : null;

  // 1. Solo sobrevive lo que pertenece al contrato: prov-*, pagina-*, canal-*, producto-*
  //    y TAGS_PROTEGIDAS. Cuando se declara una ganadora para la familia, se reasigna
  //    reemplazando cualquier etiqueta previa de esa misma familia.
  for (const raw of [...(actuales || []), ...(agregar || [])]) {
    const t = String(raw || '').trim();
    if (!t) continue;
    const low = t.toLowerCase();

    if (low.startsWith('prov-')) {
      if (ganadorProv) {
        if (low !== ganadorProv) { removidas.push(t); continue; }
        set.add(low);
        continue;
      }
      if (!PROVEEDORES_VALIDOS.has(low.slice(5))) { removidas.push(t); continue; }
      set.add(low);
      continue;
    }

    if (low.startsWith('pagina-')) {
      if (ganadorPag && low !== ganadorPag) { removidas.push(t); continue; }
      if (/^pagina-[a-z0-9-]+$/.test(low)) { set.add(low); continue; }
      removidas.push(t);
      continue;
    }

    if (low.startsWith('canal-')) {
      if (CANALES_VALIDOS.includes(low)) {
        if (ganadorCanal && low !== ganadorCanal) { removidas.push(t); continue; }
        set.add(low);
        continue;
      }
      // Variantes legadas (canal-form, canal-fb-msgr, canal-wsp...) se retiran
      removidas.push(t);
      continue;
    }

    if (low.startsWith('producto-')) {
      const canon = productoCanonico(low);
      if (!canon) {
        // Alias legados (producto-tetosterona) o basura se retiran
        removidas.push(t);
        continue;
      }
      if (ganadorProd && canon !== ganadorProd) { removidas.push(t); continue; }
      set.add(canon);
      continue;
    }

    if (TAGS_PROTEGIDAS.has(low)) { set.add(low); continue; }

    // Cualquier otra etiqueta (cola-*, sede-*, form-id-*, vtiger*, revisar-ruteo,
    // facebook-messenger, meta-ads, sin-telefono, compro, no-compro, lead-caliente…) es basura.
    removidas.push(t);
  }

  if (ganadorProv) set.add(ganadorProv);
  if (ganadorPag) set.add(ganadorPag);
  if (ganadorCanal) set.add(ganadorCanal);
  if (ganadorProd) set.add(ganadorProd);

  return { tags: [...set], removidas: [...new Set(removidas)] };
}
