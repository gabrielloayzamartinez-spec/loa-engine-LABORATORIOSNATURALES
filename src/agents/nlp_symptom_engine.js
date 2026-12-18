import { learningBrain } from '../services/learning_brain.js';
import { resolveChannelFromEvent } from '../utils/system_message_filter.js';
import { normalizeTreatment, UNKNOWN_TREATMENT } from '../domain/clinical_vocabulary.js';
import { getSedeByPageId, getProveedorByPageId, PROVEEDORES_PERMITIDOS_POR_PAGINA, esProveedorPermitidoEnPagina } from '../config/page_matrix.js';

/**
 * NLP Symptom Engine & Entity Extractor (Laboratorios Naturales)
 * 
 * Extrae de forma semántica y algorítmica:
 * 1. Condición / Tratamiento médico según síntomas expresados en lenguaje cotidiano.
 * 2. Teléfonos y direcciones de envío en el texto del chat (Detección de Lead Caliente).
 * 3. Nomenclatura estructurada de origen estilo vTiger: [SEDE]-[PROVEEDOR]-[CANAL]-[TRATAMIENTO].
 */

// Diccionario de síntomas clínicos mapeados a tratamientos
const SYMPTOM_DICTIONARY = {
  'Artritis': [
    'artritis', 'articulacion', 'articulaciones', 'rodilla', 'rodillas', 'cartilago', 'cartilagos',
    'hueso', 'huesos', 'reuma', 'reumatismo', 'crujido', 'crujidos', 'crujen', 'inflamacion articulaciones',
    'dolor de rodilla', 'dolor en las rodillas', 'dolor de hombro', 'dolor en las manos', 'artrosis'
  ],
  'Diabetes': [
    'diabetes', 'azucar', 'azucar alta', 'glucosa', 'insulina', 'sed constante', 'mucha sed',
    'orinar mucho', 'orina frecuente', 'hormigueo en pies', 'hormigueo pies', 'pies hinchados',
    'nopal', 'nopal plus', 'diabetico', 'diabetica'
  ],
  'Prostata': [
    'prostata', 'chorro debil', 'dificultad para orinar', 'levantarse en la noche', 'levantarse a orinar',
    'inflamacion de prostata', 'ardor al orinar', 'prostatico', 'prostata inflamada'
  ],
  'Potencia': [
    'potencia', 'vigor', 'ereccion', 'sexual', 'libido', 'cansancio intimo', 'rendimiento',
    'testosterona', 'tetosterona', 'energia masculina', 'deseo sexual', 'fuerza intima', 'poder interior',
    'texto men', 'textomen', 'pajarito', 'duro el pajarito', 'se ponga duro', 'ponga duro',
    'se me para', 'no se me para', 'se pare', 'disfuncion', 'disfuncion erectil', 'problemas en la cama'
  ],
  'Colageno': [
    'colageno', 'piel', 'arrugas', 'caida de cabello', 'unas', 'regenerador celular', 'elasticidad'
  ],
  'Vision': [
    'vision', 'vista', 'catarata', 'cataratas', 'ojos rojos', 'vista cansada', 'vision borrosa',
    'borroso', 'ardor en los ojos', 'degeneracion macular'
  ],
  'Gastro': [
    'gastritis', 'reflujo', 'acidez', 'colon', 'estomago', 'digestion', 'pesadez estomacal',
    'dolor de estomago', 'colitis', 'estreñimiento'
  ],
  'Hongos': [
    'hongo', 'hongos', 'pie de atleta', 'onicomicosis', 'unas amarillas', 'comezon pies'
  ],
  'Gummies': [
    'gummies', 'gomitas', 'gummy', 'gomita', 'gomas', 'colageno en gomitas', 'vitaminas gomitas', 'suplemento gomitas'
  ]
};

/**
 * Normaliza texto eliminando tildes y caracteres especiales
 */
export function normalizeText(text) {
  if (!text) return '';
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

/**
 * 1. Infiere la condición/tratamiento y todas las etiquetas médicas detectadas.
 * Utiliza el Cerebro de Autoaprendizaje Estadístico (LearningBrain) con respaldo algorítmico.
 */
export function analyzeSymptoms(text, campaignName = '', utmMedium = '') {
  const norm = normalizeText(text);
  if (!norm && !campaignName && !utmMedium) {
    return { primaryTreatment: null, matchedTreatments: [], tags: [], productTags: [], confidence: 0 };
  }

  // 1. Inferencia del Cerebro de Autoaprendizaje (Statistical Learning Brain)
  const brainResult = learningBrain.predictTreatment(text, campaignName, utmMedium);

  // 2. Detección directa de títulos publicitarios ("MUESTRA GRATIS [PRODUCTO]")
  const directAdMatches = [
    { regex: /muestra gratis potencia|muestra gratis tetosterona|muestra gratis testosterona/i, treatment: 'Potencia' },
    { regex: /muestra gratis artritis/i, treatment: 'Artritis' },
    { regex: /muestra gratis diabetes/i, treatment: 'Diabetes' },
    { regex: /muestra gratis prostata/i, treatment: 'Prostata' },
    { regex: /muestra gratis colageno/i, treatment: 'Colageno' },
    { regex: /muestra gratis vision/i, treatment: 'Vision' },
    { regex: /muestra gratis gastro/i, treatment: 'Gastro' },
    { regex: /muestra gratis hongos/i, treatment: 'Hongos' },
    { regex: /muestra gratis gummies|muestra gratis gomitas/i, treatment: 'Gummies' },
    { regex: /poder interior|pajarito|ponga duro|se me pare|no se me para/i, treatment: 'Potencia' }
  ];

  const scores = {};
  for (const treatment of Object.keys(SYMPTOM_DICTIONARY)) {
    // Reducimos el peso del cerebro estadístico para que solo actúe como desempate (x0.1)
    scores[treatment] = (brainResult.scores && brainResult.scores[treatment]) ? (brainResult.scores[treatment] * 0.1) : 0;
  }

  // Puntuación por título directo publicitario (Prioridad Máxima = 1000 puntos)
  for (const dam of directAdMatches) {
    if (dam.regex.test(norm)) {
      scores[dam.treatment] += 1000;
    }
  }

  // Puntuación por síntomas clásicos en el texto (Prioridad Alta = 500 puntos)
  for (const [treatment, keywords] of Object.entries(SYMPTOM_DICTIONARY)) {
    for (const kw of keywords) {
      if (norm.includes(kw)) {
        scores[treatment] += 500;
      }
    }
  }

  // [16/10] Fuente canónica (TREATMENT_ALIASES) también puntúa: antes el chat solo
  // usaba SYMPTOM_DICTIONARY (lista aparte) y un padecimiento reconocido por el adset
  // podía NO reconocerse en el chat. 750 = entre síntoma (500) y título directo (1000).
  const canonicoChat = normalizeTreatment(text) || inferTreatmentFromCampaignOrUtm(campaignName) || inferTreatmentFromCampaignOrUtm(utmMedium);
  if (canonicoChat && canonicoChat !== UNKNOWN_TREATMENT && scores[canonicoChat] !== undefined) {
    scores[canonicoChat] += 750;
  }

  // Filtrar tratamientos con puntuación > 0 y ordenar de mayor a menor
  const sortedTreatments = Object.entries(scores)
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([treatment]) => treatment);

  // Solo consideramos un diagnóstico válido si superó el umbral de ruido conversacional (> 100 puntos)
  const topScore = sortedTreatments.length > 0 ? scores[sortedTreatments[0]] : 0;
  const primaryTreatment = topScore >= 100 ? sortedTreatments[0] : null;
  const productTags = sortedTreatments
    .filter(t => scores[t] >= 300 && (scores[t] >= topScore * 0.5 || t === primaryTreatment))
    .map(t => `producto-${t.toLowerCase()}`);

  return {
    primaryTreatment,
    matchedTreatments: sortedTreatments,
    productTags,
    confidence: brainResult.confidence || (primaryTreatment ? 80 : 0)
  };
}

/**
 * Infiere la condición/tratamiento a partir de textos de UTM (utmCampaign, utmMedium,
 * utmContent, nombre de campaña) o del NOMBRE DEL CONJUNTO de anuncios (adset).
 *
 * [16/10] Fuente ÚNICA de verdad: delega en `normalizeTreatment()` (domain/clinical_vocabulary)
 * en lugar de mantener una lista de regex propia. Antes había TRES listas de vocabulario
 * divergentes (SYMPTOM_DICTIONARY, inferTreatmentFromCampaignOrUtm y TREATMENT_ALIASES):
 * un padecimiento reconocido en una lista no lo estaba en otra, y el origen del adset
 * se resolvía con una lista vieja. Ahora un solo vocabulario.
 */
export function inferTreatmentFromCampaignOrUtm(text) {
  if (!text) return null;
  const canonico = normalizeTreatment(text);
  return (canonico && canonico !== UNKNOWN_TREATMENT) ? canonico : null;
}

/**
 * Determina si una cadena de texto califica como nombre de conjunto de anuncios (AdSet)
 * y no como un medio/parámetro genérico (cpc, paid social, messenger, etc.).
 * Debe contener palabras clave de Dolencia, Proveedor, o tener estructura de pauta ("DOLENCIA - PROVEEDOR - ...").
 */
export function isAdsetCandidate(str) {
  if (!str || typeof str !== 'string') return false;
  const s = str.trim();
  if (s.length < 3) return false;

  // Descartar palabras genéricas o vacías
  if (/^(cpc|cpm|paid|paid\s*social|social|messenger|facebook|fb|organic|organico|referral|direct|none|\(not set\)|n\/a|--)$/i.test(s)) {
    return false;
  }

  // 1. Si contiene una dolencia/tratamiento identificable
  if (inferTreatmentFromCampaignOrUtm(s)) {
    return true;
  }

  // 2. Si contiene un proveedor publicitario identificable
  if (/ERNESTO|CLIC?K?2RING|IN[\s_-]*HOUSE|UP[\s_-]*IDEAS|ENZO|DIURNAY|C[EÉ]SAR/i.test(s)) {
    return true;
  }

  // 3. Estructura con guiones o separadores de pauta (longitud representativa >= 8)
  if (/[-_]/.test(s) && s.length >= 8) {
    return true;
  }

  return false;
}

import { getGeoFromPhone, parseFullUsAddress } from '../utils/us_geo_data.js';

/**
 * 2. Extrae teléfono y dirección de envío desde el texto de la conversación
 * Desglosa la información para la sección "General Info" de GHL:
 * { phone, address1, city, state, postalCode, country: "United States", timezone }
 */
export function extractShippingData(text, existingPhone = null) {
  if (!text && !existingPhone) {
    return {
      hasPhone: false,
      phone: null,
      hasAddress: false,
      address: null,
      address1: null,
      city: null,
      state: null,
      postalCode: null,
      country: 'United States',
      timezone: null,
      isHotLead: false
    };
  }

  // Detección de Teléfono (ESTRICTAMENTE ESTADOS UNIDOS: 10 dígitos con código de área válido)
  let phone = existingPhone || null;
  if (!phone && text) {
    const usPhonePatterns = [
      /(?:\+?1\s*(?:[.-]\s*)?)?(?:\(\s*([2-9]\d{2})\s*\)|([2-9]\d{2}))\s*(?:[.-]\s*)?([2-9]\d{2})\s*(?:[.-]\s*)?(\d{4})\b/,
      /\b(?:\+?1\s*)?([2-9]\d{9})\b/
    ];

    for (const pattern of usPhonePatterns) {
      const match = text.match(pattern);
      if (match) {
        const cleanNumber = match[0].replace(/\D/g, '');
        if (cleanNumber.length === 10 && cleanNumber[0] >= '2') {
          phone = `+1${cleanNumber}`;
          break;
        } else if (cleanNumber.length === 11 && cleanNumber.startsWith('1') && cleanNumber[1] >= '2') {
          phone = `+${cleanNumber}`;
          break;
        }
      }
    }
  }

  // Detección de Dirección FÍSICA USA (Street, Ave, Blvd, Dr, Rd, Ct, Apt, Suite, Unit, ZIP Code 5 dígitos, Estados US)
  let rawAddress = null;

  if (text) {
    // 1. Detección por frase introductoria
    const introMatch = text.match(/(?:vivo en|mi direcci[oó]n(?: es)?|my address is|address:?)\s+([^,.\n]+(?:,\s*[^,.\n]+)*(?:\s+\d{5}(?:-\d{4})?)?)/i);
    if (introMatch && introMatch[1]) {
      rawAddress = introMatch[1]
        .replace(/(?:\s+(?:y|mi)\s+(?:cel|celular|tel|telefono|teléfono|numero|número).*|\s+[2-9]\d{9}.*)$/i, '')
        .trim();
    }

    // 2. Detección directa de formato de calle estadounidense si no hubo match por frase
    if (!rawAddress) {
      const usDirectPattern = /\b\d{1,5}\s+[A-Za-z0-9#\s.-]+?\s+(?:street|st|avenue|ave|blvd|boulevard|drive|dr|road|rd|lane|ln|way|court|ct|circle|cir|terrace|ter|place|pl|trail|trl|parkway|pkwy|highway|hwy|suite|ste|apt|unit)\b(?:[A-Za-z0-9#\s,.-]+?\b(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|Florida|California|Texas|New York|New Jersey|Illinois)\b)?(?:\s+\d{5}(?:-\d{4})?)?/i;
      const directMatch = text.match(usDirectPattern);
      if (directMatch && directMatch[0] && directMatch[0].trim().length >= 8) {
        rawAddress = directMatch[0].trim();
      }
    }

    // 3. Fallback a líneas con código postal US (5 dígitos)
    if (!rawAddress) {
      const usZipRegex = /\b\d{5}(?:-\d{4})?\b/;
      const usAddressKeywords = /\b(address|direccion|dirección|street|st|avenue|ave|blvd|boulevard|drive|dr|road|rd|lane|ln|way|court|ct|suite|ste|apt|apartment|unit|zip|zipcode|código postal|codigo postal|po box|p\.o\.\s*box)\b/i;
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        if ((usAddressKeywords.test(line) && usZipRegex.test(line)) || (usZipRegex.test(line) && /\d+\s+[A-Za-z]/.test(line))) {
          rawAddress = line.trim().replace(/^(mi direccion es|mi dirección es|my address is|address:|direccion:|dirección:)\s*/i, '');
          break;
        }
      }
    }

    // 4. Filtro de exclusión: Si menciona un país o ciudad fuera de Estados Unidos, se descarta
    if (rawAddress) {
      const nonUsPattern = /\b(peru|perú|lima|callao|arequipa|trujillo|mexico|méxico|colombia|bogota|bogotá|medellin|medellín|argentina|buenos aires|chile|santiago|venezuela|caracas|ecuador|quito|guayaquil|bolivia|la paz|guatemala|honduras|el salvador|españa|spain)\b/i;
      if (nonUsPattern.test(rawAddress)) {
        rawAddress = null;
      }
    }
  }

  // 5. Desglose detallado de la dirección
  const parsedAddress = rawAddress ? parseFullUsAddress(rawAddress) : null;

  // 6. Inferencia Geográfica a partir del Teléfono de USA
  const phoneGeo = phone ? getGeoFromPhone(phone) : null;
  const finalState = parsedAddress?.state || phoneGeo?.state || null;
  const finalTimezone = parsedAddress?.timezone || phoneGeo?.timezone || null;

  const isHotLead = Boolean(phone || rawAddress);

  return {
    hasPhone: Boolean(phone),
    phone,
    hasAddress: Boolean(parsedAddress?.address1 || rawAddress),
    address: rawAddress,
    address1: parsedAddress?.address1 || rawAddress || null,
    city: parsedAddress?.city || null,
    state: finalState,
    postalCode: parsedAddress?.postalCode || null,
    country: 'United States',
    timezone: finalTimezone,
    isHotLead
  };
}

/**
 * 3. Determina el Proveedor Publicitario Oficial conforme a la matriz de sedes y pauta.
/**
 * Resuelve la Sede Oficial según Nombre de Campaña (Prioridad 1) y Fanpage (Prioridad 2)
 */
export function resolveLeadSede({ pageId = '', pageName = '', campaignName = '' } = {}) {
  const cUpper = (campaignName || '').toUpperCase();
  const pUpper = (pageName || '').toUpperCase();
  const pId = String(pageId || '').trim();

  // 1. Prioridad Máxima: Detección a nivel Nombre de Campaña
  if (/\bPIURA\b/i.test(cUpper) || cUpper.includes('CÉSAR - PIURA') || cUpper.includes('CESAR - PIURA') || cUpper.includes('CSAR - PIURA')) {
    return 'PIURA';
  }
  if (/\bBENAVIDES\b/i.test(cUpper)) {
    return 'BENAVIDES';
  }
  if (/\bROOSEVELT\b|\bROOSVELT\b/i.test(cUpper)) {
    return 'ROOSEVELT';
  }
  if (/\bPALACIOS\b|\bULTRA\b/i.test(cUpper)) {
    return 'PALACIOS';
  }

  // 2. Mapeo Oficial por Page ID de Fanpage (FUENTE ÚNICA: page_matrix.js)
  // Antes los 10 page ids estaban hardcodeados aquí y en 4 archivos más.
  const sedePorPageId = getSedeByPageId(pId);
  if (sedePorPageId) return sedePorPageId;

  // 3. Fallback por Nombre de Fanpage
  // (BENAVIDES_2 no es sede válida: todo lo de Benavides es 'BENAVIDES')
  if (pUpper.includes('BENAVIDES 2') || pUpper.includes('BENAVIDES_2')) {
    return 'BENAVIDES';
  }
  if (pUpper.includes('BENAVIDES') || pUpper.includes('CORP') || pUpper.includes('FUERZA')) {
    return 'BENAVIDES';
  }
  if (pUpper.includes('ROOSEVELT') || pUpper.includes('ROOSVELT') || pUpper.includes('PLUS')) {
    return 'ROOSEVELT';
  }
  if (pUpper.includes('PIURA')) {
    return 'PIURA';
  }
  if (pUpper.includes('ULTRA') || pUpper.includes('PALACIOS') || pUpper.includes('NATURALES BIONATURAL') || pUpper.includes('LABORATORIOS NATURALES BIO')) {
    return 'PALACIOS';
  }
  if (pUpper.includes('NATURAL BIO BENAVIDES') || pUpper === 'BIO NATURAL' || pUpper.includes('BIO NATURAL')) {
    return 'BENAVIDES';
  }

  // Si no hay evidencia de campaña o fanpage, no forzar una sede a ciegas.
  // La subcuenta física de GHL o el llamante define la soberanía de la sede.
  return null;
}

/**
 * Resuelve el Canal de Captación a partir de los metadatos del evento.
 *
 * CORRECCIÓN (ticket - falso positivo del radar de entrada): antes esta función
 * devolvía `'FB-MSGR'` por defecto, así que un SMS nativo de Twilio/GHL se
 * etiquetaba como Messenger y contaminaba la atribución publicitaria.
 * Ahora el canal por defecto es `'DESCONOCIDO'` y el transporte real del evento
 * tiene prioridad. La lógica vive en `src/utils/system_message_filter.js` para
 * tener UNA sola fuente de verdad.
 */
export function resolveLeadChannel({ campaignName = '', formId = null, isForm = false, type = '', source = '', hasMetaPage = false } = {}) {
  return resolveChannelFromEvent({ type, source, campaignName, isForm, formId, hasMetaPage });
}

/**
 * 3. Determina el Proveedor Publicitario Oficial conforme a Campaña y Matriz de Fanpages
 */
/**
 * Extrae proveedor explícito desde texto de campaña / conjunto / anuncio Meta.
 * Retorna null si no se declara ningún proveedor explícito.
 */
export function resolveExplicitProviderFromMetaText(text = '') {
  const txt = String(text || '').toUpperCase();
  if (!txt) return null;
  if (/IN[\s_-]*HOUSE|IN[\s_-]*HO\b/.test(txt)) return 'IN_HOUSE';
  if (/EN[\s_-]*CASA[\s_-]*G/.test(txt)) return 'EN CASA G';
  if (/ERNESTO|\bDAVID\b/.test(txt)) return 'ERNESTO';
  if (/CLIC?K?2RING|C[EÉ]SAR|PIKALEX|PIKALES/.test(txt)) return 'CLICK2RING';
  if (/UP[\s_-]*IDEAS/.test(txt)) return 'UP_IDEAS';
  if (/ENZO/.test(txt)) return 'ENZO';
  if (/DIURNAY/.test(txt)) return 'DIURNAY';
  return null;
}

// Únicas fanpages donde conviven campañas de más de un proveedor (ej. INHOUSE en Naturales BioNatural
// o David/ERNESTO en Bio Naturales Roosevelt). En TODAS las demás páginas de PAGE_MATRIX (Ultra,
// BioNatural Salud, Laboratorios Naturales BIO, BioHealth Natural, Bio Natural, BioNatural Fuerza, etc.)
// la fanpage es 100% exclusiva de un solo proveedor y NINGUNA campaña vieja o UTM puede cambiarlo.
export const PAGINAS_MULTI_PROVEEDOR = new Set(Object.keys(PROVEEDORES_PERMITIDOS_POR_PAGINA));

export function resolveLeadProvider({
  pageId = '',
  pageName = '',
  campaignName = '',
  adsetName = '',
  adName = '',
  isPaidAd = true,
  existingSource = ''
} = {}) {
  const cleanPageName = (pageName || '').toUpperCase();
  const cleanPageId = String(pageId || '').trim();
  const provPorPageId = getProveedorByPageId(cleanPageId);

  // 1. Si la fanpage es EXCLUSIVA en PAGE_MATRIX (Ultra=CLICK2RING, BioNatural Salud=IN_HOUSE,
  //    Laboratorios Naturales BIO=IN_HOUSE, etc.), su proveedor oficial es INMUTABLE.
  if (provPorPageId && !PAGINAS_MULTI_PROVEEDOR.has(cleanPageId)) {
    return provPorPageId;
  }

  // 2. En fanpages multi-proveedor (o sin pageId), campaña/adset/anuncio fresco define proveedor
  //    SOLO si el proveedor explícito está permitido para esa página (ej. bloquea CLICK2RING en Naturales BioNatural).
  const freshExplicit = resolveExplicitProviderFromMetaText(`${campaignName} ${adsetName} ${adName}`);
  if (freshExplicit) {
    if (!provPorPageId || esProveedorPermitidoEnPagina(cleanPageId, freshExplicit)) {
      return freshExplicit;
    }
    return provPorPageId;
  }

  // 3. Mapeo Oficial por FANPAGE (PAGE_MATRIX)
  if (provPorPageId) return provPorPageId;

  // 3. Fallback por NOMBRE de fanpage (solo cuando no hay page id mapeado)
  if (cleanPageName.includes('ULTRA')) return 'CLICK2RING';
  if (cleanPageName.includes('NATURALES BIONATURAL')) return 'ERNESTO';
  if (cleanPageName.includes('LABORATORIOS NATURALES BIO')) return 'IN_HOUSE';
  if (cleanPageName === 'BIO NATURAL' || cleanPageName.includes('NATURAL BIO BENAVIDES') || cleanPageName.includes('BIO NATURAL BENAVIDES')) return 'CLICK2RING';
  if (cleanPageName.includes('BIO CORP')) return 'ERNESTO';
  if (cleanPageName.includes('FUERZA')) return 'IN_HOUSE';

  // 3b. Solo si no hubo campaña NI página conocida, mirar el origen histórico
  const oldExplicit = resolveExplicitProviderFromMetaText(existingSource);
  if (oldExplicit) return oldExplicit;

  // 4. Fallback solo para tráfico no clasificado sin fanpage ni campaña mapeada
  return isPaidAd ? 'CLICK2RING' : 'IN_HOUSE';
}

/**
 * 4. Genera la Fuente Estructurada Estilo vTiger: [SEDE]-[PROVEEDOR]-[CANAL]-[TRATAMIENTO]
 */
export function buildVtigerSource({
  sedeName = '',
  campaignName = '',
  pageId = '',
  provider = 'CLICK2RING',
  channel = 'FB-MSGR',
  treatment = 'General'
}) {
  let cleanSede = resolveLeadSede({ pageId, pageName: sedeName, campaignName });

  let cleanProvider = provider;
  if (/pikalex|pikales/i.test(cleanProvider)) {
    cleanProvider = 'CLICK2RING';
  }

  let cleanTreatment = treatment || 'General';
  // Si por error viene un código de 2 letras o menor a 3 caracteres, fallback a 'General'
  if (cleanTreatment.length <= 2) {
    cleanTreatment = 'General';
  } else {
    cleanTreatment = cleanTreatment.charAt(0).toUpperCase() + cleanTreatment.slice(1).toLowerCase();
  }

  return `${cleanSede}-${cleanProvider}-${channel}-${cleanTreatment}`;
}

/**
 * [ARMADO DE ORIGEN DE CONTACTO — 15/10]
 * Consolida la relación SEDE-PROVEEDOR-CANAL-PADECIMIENTO en UN solo punto de verdad.
 * Cada componente se resuelve con su fuente de mayor prioridad y se devuelve la
 * TRAZABILIDAD (de dónde salió cada parte), para poder auditar contactos incompletos.
 *
 * Prioridad del PADECIMIENTO:
 *   1. Nombre del CONJUNTO de anuncios (adset)  ← la fuente real del anuncio
 *   2. Tratamiento explícito ya resuelto
 *   3. 'General' (sin padecimiento identificable)
 */
export function buildOrigenDeContacto({
  pageId = '',
  pageName = '',
  campaignName = '',
  adsetName = '',
  adName = '',
  channel = '',
  treatment = '',
  sede = '',
  proveedor = ''
}) {
  // [FIX 28/10] El llamador (chat_router_agent) ya resolvió SEDE y PROVEEDOR con la
  // fuente AUTORITATIVA (PAGE_MATRIX page-first + hermetismo de subcuenta). Antes se
  // RECALCULABAN aquí con prioridad por nombre de campaña/adset: el origen podía
  // contradecir al dueño asignado (o quedar "null-SEDE" en páginas sin mapear).
  const sedeFinal = sede || resolveLeadSede({ pageId, pageName, campaignName });
  const proveedorFinal = proveedor || resolveLeadProvider({ pageId, pageName, campaignName, adsetName, adName });
  const canal = (channel || '').toUpperCase() || 'DESCONOCIDO';

  const adsetTreatment = inferTreatmentFromCampaignOrUtm(adsetName);
  const padecimiento = adsetTreatment
    || (treatment && String(treatment).length > 2 ? String(treatment) : null)
    || 'General';

  const origen = `${sedeFinal}-${proveedorFinal}-${canal}-${padecimiento}`;

  return {
    origen,
    sede: sedeFinal,
    proveedor: proveedorFinal,
    canal,
    padecimiento,
    fuentes: {
      sede: sede ? 'resuelta-por-llamador' : (pageId ? 'page-id' : (campaignName ? 'campana' : 'default')),
      proveedor: proveedor ? 'resuelto-por-llamador' : ((adsetName || adName) ? 'adset-anuncio' : (pageId ? 'page-id' : 'default')),
      canal: canal === 'DESCONOCIDO' ? 'sin-evidencias' : 'transporte-evento',
      padecimiento: adsetTreatment ? 'adset' : (treatment ? 'tratamiento' : 'general')
    },
    completo: canal !== 'DESCONOCIDO' && padecimiento !== 'General'
  };
}

/**
 * Valida si un valor corresponde a un identificador numérico de anuncio de Meta Ads.
 * Meta Ad IDs son secuencias numéricas de 8 a 25 dígitos (ej: 120226588408570607).
 * Rechaza cadenas de origen o texto como "PALACIOS-ERNESTO-FB-MSGR-Artritis", "N/A", etc.
 * @param {any} val
 * @returns {boolean}
 */
export function isValidMetaAdId(val) {
  if (!val) return false;
  const str = String(val).trim();
  return /^\d{8,25}$/.test(str);
}
