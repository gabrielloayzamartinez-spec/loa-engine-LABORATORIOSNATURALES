/**
 * ==============================================================================
 * REGISTRO ÚNICO DE IDs DE META (FORMULARIOS LEAD ADS) Y CAMPOS GHL ASOCIADOS
 * ==============================================================================
 * PROBLEMA QUE RESUELVE (auditoría 30/10):
 * El form_id '4385767568340402' (clientes potenciales InHouse Testosterona) y el
 * ID del custom field "id_form_clipo" ('ZGcmoMyhX0pHvat8ipHo') estaban hardcodeados
 * en 3 archivos (page_matrix.js, chat_router_agent.js, meta_leadgen_service.js).
 * Un cambio en un archivo no se propagaba y el form_id / campo se desincronizaba.
 *
 * REGLA: todo módulo que necesite resolver un form_id de Meta o el custom field
 * "id form clipo" debe leer de AQUÍ y de ningún otro sitio.
 * ==============================================================================
 */

/**
 * Nombre del custom field de GHL que guarda el form_id de Meta ("id form clipo").
 * El operador lo creó en GHL y aparece en la TARJETA DEL LEAD a la vista del
 * equipo de chat. Es un campo PERSONALIZADO que YA EXISTE: este módulo NO lo crea,
 * solo resuelve su ID para escribirle.
 */
export const NOMBRE_FIELD_FORM_ID = process.env.GHL_FORM_ID_FIELD_NAME || 'id_form_clipo';

/**
 * IDs del custom field "id form clipo" por SEDE / LOCATION ID.
 * Determinista y cero latencia (no consulta la API de GHL).
 * Para sedes aún sin ID registrado, el motor cae al descubrimiento dinámico
 * por nombre (ver meta_leadgen_service.js).
 */
export const GHL_FORM_ID_FIELD_IDS = {
  PALACIOS: 'ZGcmoMyhX0pHvat8ipHo',
  '5NqOaPYqWyIw2FPBfoRg': 'ZGcmoMyhX0pHvat8ipHo',
  BENAVIDES: '5qMMopb8iibIrZaHosDQ',
  'QXcNBK6XCgpQaZ81Z8pv': '5qMMopb8iibIrZaHosDQ',
  ROOSEVELT: '85bkwByKFuaDosLZI4kq',
  'SETlaGKhBpbqfBSzzpIB': '85bkwByKFuaDosLZI4kq',
  PIURA: 'be7qvRzNKYzxB36NGAll',
  '9J4pKs5f7OcaokdhyurW': 'be7qvRzNKYzxB36NGAll'
};

/**
 * Resuelve el ID del custom field "id form clipo" para una sede/locationId.
 * Prioridad:
 *   1. Variable de entorno explícita GHL_FORM_ID_FIELD (override del operador)
 *   2. Mapa determinista por locationId / sede (cero latencia)
 * Devuelve '' si no hay ID registrado (el llamante puede caer al descubrimiento
 * dinámico por nombre o simplemente omitir la inyección).
 *
 * @param {{ sede?: string, locationId?: string }} ctx
 * @returns {string}
 */
export function resolveFormIdFieldId({ sede = '', locationId = '' } = {}) {
  if (process.env.GHL_FORM_ID_FIELD) return process.env.GHL_FORM_ID_FIELD;
  if (locationId && GHL_FORM_ID_FIELD_IDS[locationId]) return GHL_FORM_ID_FIELD_IDS[locationId];
  if (sede && GHL_FORM_ID_FIELD_IDS[sede]) return GHL_FORM_ID_FIELD_IDS[sede];
  return '';
}

/**
 * Catálogo de formularios Meta Lead Ads conocidos. La clave es el form_id de Meta
 * (cadena numérica). `padecimiento` es el nombre CANÓNICO del catálogo clínico
 * (clinical_vocabulary.js), no el label de vTiger.
 */
export const META_FORMS = {
  '4385767568340402': {
    sede: 'PALACIOS',
    pageId: '718150351371765',
    pageName: 'Laboratorios Naturales BIO',
    proveedor: 'IN_HOUSE',
    padecimiento: 'Potencia'          // Testosterona -> Potencia (canónico)
  },
  // [31/10] Formulario Testosterona de ERNESTO (Palacios). Página Naturales BioNatural.
  '2176611659872040': {
    sede: 'PALACIOS',
    pageId: '566501466542620',
    pageName: 'Naturales BioNatural',
    proveedor: 'ERNESTO',
    padecimiento: 'Potencia'          // Testosterona -> Potencia (canónico)
  },
  // [31/10] Formulario Diabetes de IN_HOUSE (Palacios). Página BIO Vida Natural.
  '2302022633889678': {
    sede: 'PALACIOS',
    pageId: '1087387677802467',
    pageName: 'BIO Vida Natural',
    proveedor: 'IN_HOUSE',
    padecimiento: 'Diabetes'
  },

  // [02/11] Nomenclatura vTiger (cf_2610): Tetosterona->Potencia, Diabetes, Gastro.
  // ── IN_HOUSE — Laboratorios Naturales BIO (718150351371765) ──
  '2342185023288488': { sede: 'PALACIOS', pageId: '718150351371765', pageName: 'Laboratorios Naturales BIO', proveedor: 'IN_HOUSE', padecimiento: 'Potencia' },   // FM-PALACIOS-10SEC TESTO
  '2296357334545423': { sede: 'PALACIOS', pageId: '718150351371765', pageName: 'Laboratorios Naturales BIO', proveedor: 'IN_HOUSE', padecimiento: 'Potencia' },   // FM-PALACIOS-10SEC-REY
  '2146251806100987': { sede: 'PALACIOS', pageId: '718150351371765', pageName: 'Laboratorios Naturales BIO', proveedor: 'IN_HOUSE', padecimiento: 'Potencia' },   // FORM TESTO - MOFU BOFU
  '1111913794867198': { sede: 'PALACIOS', pageId: '718150351371765', pageName: 'Laboratorios Naturales BIO', proveedor: 'IN_HOUSE', padecimiento: 'Diabetes' },   // FORM DIABETES - MOFU BOFU
  '2154841282126585': { sede: 'PALACIOS', pageId: '718150351371765', pageName: 'Laboratorios Naturales BIO', proveedor: 'IN_HOUSE', padecimiento: 'Diabetes' },   // FORM DIABETES - MOFU BOFU-copy
  '1810787629946487': { sede: 'PALACIOS', pageId: '718150351371765', pageName: 'Laboratorios Naturales BIO', proveedor: 'IN_HOUSE', padecimiento: 'Diabetes' },   // FORM DIABETES - MOFU BOFU-copy-copy

  // ── ERNESTO — Naturales BioNatural (566501466542620) ──
  '1566964822138935': { sede: 'PALACIOS', pageId: '566501466542620', pageName: 'Naturales BioNatural', proveedor: 'ERNESTO', padecimiento: 'Potencia' },   // Formulario Testo 2
  '1433446265371044': { sede: 'PALACIOS', pageId: '566501466542620', pageName: 'Naturales BioNatural', proveedor: 'ERNESTO', padecimiento: 'Potencia' },   // FORM TESTO - MUESTRA GRATIS - FILTRO denso
  '1810672013700534': { sede: 'PALACIOS', pageId: '566501466542620', pageName: 'Naturales BioNatural', proveedor: 'ERNESTO', padecimiento: 'Potencia' },   // FORM TESTO - MUESTRA GRATIS
  '4450918055053659': { sede: 'PALACIOS', pageId: '566501466542620', pageName: 'Naturales BioNatural', proveedor: 'ERNESTO', padecimiento: 'Diabetes' },   // Formulario Dia 2
  '1107994822130413': { sede: 'PALACIOS', pageId: '566501466542620', pageName: 'Naturales BioNatural', proveedor: 'ERNESTO', padecimiento: 'Diabetes' },   // Formulario-DIA
  '1122032007486836': { sede: 'PALACIOS', pageId: '566501466542620', pageName: 'Naturales BioNatural', proveedor: 'ERNESTO', padecimiento: 'Gastro' },     // Formulario Gastro 2
  '1148288814307438': { sede: 'PALACIOS', pageId: '566501466542620', pageName: 'Naturales BioNatural', proveedor: 'ERNESTO', padecimiento: 'Gastro' },     // Formulario Gastro

  // ── CLICK2RING — BioNatural - Ultra (111906554968800) ──
  '1354871859460939': { sede: 'PALACIOS', pageId: '111906554968800', pageName: 'BioNatural - Ultra', proveedor: 'CLICK2RING', padecimiento: 'Potencia' },    // Formulario Testo NSG
  '1903817814330377': { sede: 'PALACIOS', pageId: '111906554968800', pageName: 'BioNatural - Ultra', proveedor: 'CLICK2RING', padecimiento: 'Potencia' },    // TESTO - FORM nuevo 1 - Muestra gratis
  '1693698212271581': { sede: 'PALACIOS', pageId: '111906554968800', pageName: 'BioNatural - Ultra', proveedor: 'CLICK2RING', padecimiento: 'Potencia' },    // TESTO - Doble Verf - Muestra gratis
  '1239901822161257': { sede: 'PALACIOS', pageId: '111906554968800', pageName: 'BioNatural - Ultra', proveedor: 'CLICK2RING', padecimiento: 'Potencia' },    // FORM nuevo 1 - Muestra gratis
  '1957427481485253': { sede: 'PALACIOS', pageId: '111906554968800', pageName: 'BioNatural - Ultra', proveedor: 'CLICK2RING', padecimiento: 'Potencia' },    // 3. Formulario Mayor intención SMS NSG
  '1752097801950619': { sede: 'PALACIOS', pageId: '111906554968800', pageName: 'BioNatural - Ultra', proveedor: 'CLICK2RING', padecimiento: 'Potencia' },    // Formulario Máyor intención NSG
  '1778420702797949': { sede: 'PALACIOS', pageId: '111906554968800', pageName: 'BioNatural - Ultra', proveedor: 'CLICK2RING', padecimiento: 'Potencia' },    // Formulario Simple Más volumen NSG

  // ── EN CASA G — BioHealth Natural (1422379957628845) ──
  '2032926874049586': { sede: 'PALACIOS', pageId: '1422379957628845', pageName: 'BioHealth Natural', proveedor: 'EN CASA G', padecimiento: 'Gastro' },   // FORMULARIO INMEDIATO - Gastro Regalo
  '1834476534550252': { sede: 'PALACIOS', pageId: '1422379957628845', pageName: 'BioHealth Natural', proveedor: 'EN CASA G', padecimiento: 'Gastro' },   // FORMULARIO - Gastro Regalo
  '1453487086750635': { sede: 'PALACIOS', pageId: '1422379957628845', pageName: 'BioHealth Natural', proveedor: 'EN CASA G', padecimiento: 'Gastro' },   // FORM - Gastro Regalo

  // ── IN_HOUSE — BioNatural Salud (1438600545996758) ──
  '39583386124639356': { sede: 'PALACIOS', pageId: '1438600545996758', pageName: 'BioNatural Salud', proveedor: 'IN_HOUSE', padecimiento: 'Diabetes' }   // PALACIOS DIABETES PR
};

/**
 * form_id por defecto de cada página (respaldo cuando el evento de formulario
 * no trae form_id explícito en el mensaje/texto).
 */
export const PAGE_DEFAULT_FORM_ID = {
  '718150351371765': '4385767568340402',
  '566501466542620': '2176611659872040',
  '1087387677802467': '2302022633889678'
};

/** Devuelve el form_id por defecto de una página, o null si no está mapeada. */
export function resolveDefaultFormIdByPageId(pageId) {
  return PAGE_DEFAULT_FORM_ID[String(pageId || '').trim()] || null;
}

/** Devuelve la metadata completa de un form_id de Meta, o null si no está registrado. */
export function resolveFormMetaById(formId) {
  return META_FORMS[String(formId || '').trim()] || null;
}
