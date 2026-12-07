import { normalizeToE164 } from './geo_phone_sanitizer.js';

/**
 * ==============================================================================
 * LOA ENGINE - FILTRO DE MENSAJES DE SISTEMA (EARLY DROP)
 * ==============================================================================
 * INCIDENTE QUE ORIGINA ESTE MÓDULO:
 * Un SMS transaccional con un código OTP de WhatsApp
 * ("Your WhatsApp code: 825-319") proveniente de +1 240-348-6504 disparó TODO el
 * pipeline del motor: creó un contacto fantasma, una Oportunidad y una Tarjeta
 * Forense con atribución publicitaria FALSA.
 *
 * REGLA: los mensajes automatizados/transaccionales (OTP, verificación, opt-out,
 * avisos de operador, plantillas de sistema) NO son leads. Se descartan con un
 * `200 OK` inmediato y NO deben tocar la base de datos ni el CRM.
 *
 * Es defensa en PROFUNDIDAD: aunque el mensaje llegue y no se detecte aquí, el
 * aprendizaje del Cerebro ya no entrena con transcripts crudos (ver
 * `LEARNING_NOISE_TERMS` en learning_brain.js).
 * ==============================================================================
 */

/**
 * Patrones de mensajes automatizados / transaccionales.
 * Se evalúan sobre el texto NORMALIZADO (sin tildes, en minúsculas).
 */
export const SYSTEM_MESSAGE_PATTERNS = [
  // --- Códigos de verificación (OTP) ---
  /\b(whatsapp|verification|security|confirmation|access|login|auth(?:entication)?)\s+code\b/,
  /\bcode\b[:\s]*\d{3,}[- ]?\d{2,}/,
  /\b\d{3}[- ]\d{3}\b.*\b(code|otp|pin)\b/,
  /\b(otp|one[-\s]?time\s?(?:password|code|pin)|codigo de verificacion|codigo de seguridad)\b/,
  /\bdo not share\b/,
  /\bno compartas?\b.*\b(codigo|code)\b/,
  /\b(tu|your)\s+(codigo|code)\s+(de\s+)?(whatsapp|verificacion|verification)\b/,

  // --- Opt-out / cumplimiento (TCPA) ---
  /\breply\s+stop\b/,
  /\btext\s+stop\b/,
  /\bstop\s+to\s+(unsubscribe|opt[-\s]?out)\b/,
  /\b(unsubscribe|opt[-\s]?out|optout)\b/,
  /^\s*(stop|baja|cancelar|salir)\s*$/,

  // --- Avisos de operador / sistema GHL-Meta ---
  /\b(msg&data rates|message and data rates|standard rates may apply)\b/,
  /\bthis (?:is )?an automated (?:message|response|system)\b/,
  /\bautomated (?:assistant|message|reply)\b/,
  /\bdelivery (?:receipt|report|failed|status)\b/,
  /\bmissed (?:call|voice ?mail)\b/,
  /\bappointment (?:reminder|confirmation)\b/,
  /\byour (?:order|package|shipment|appointment) (?:has|is|was)\b/,
  /\b(hsm|template)\s+(message|notification)\b/,
  /\bdo not reply to this (?:message|number)\b/,

  // --- Ruido de plataforma ---
  /\bopportunity (?:created|updated|moved|won|lost)\b/,
  /^\s*\[?(auditoria|audit|save process|loa engine)\]?/
];

/**
 * ¿Es un mensaje automatizado/de sistema que debe descartarse?
 *
 * Fail-safe por diseño: ante texto vacío o no concluyente devuelve `false`
 * (se procesa el lead), porque perder un lead real es peor que procesar ruido.
 * El ruido se corrige con el resto de defensas; el lead perdido no se recupera.
 *
 * @param {string} body texto del mensaje entrante
 * @returns {{ isSystem: boolean, matched: string|null }}
 */
export function detectSystemMessage(body = '') {
  const raw = String(body || '').trim();
  if (!raw) return { isSystem: false, matched: null };

  const norm = raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')   // quita tildes
    .replace(/\s+/g, ' ')
    .trim();

  for (const rx of SYSTEM_MESSAGE_PATTERNS) {
    if (rx.test(norm)) {
      return { isSystem: true, matched: rx.source.slice(0, 60) };
    }
  }

  // Regla heurística: un mensaje que es casi sólo dígitos/guiños y muy corto
  // (ej. "825-319", "123456") no es una consulta comercial.
  // [EXCEPCIÓN CRÍTICA — TELÉFONO NANP REAL] En Messenger/Instagram el lead suele
  // responder al bot enviando únicamente su teléfono de EE.UU. de 10 u 11 dígitos
  // (ej. "9706188038", "(305) 718-9922", "+1 786-412-9988"). Un teléfono NANP válido
  // sin palabras de OTP JAMÁS es un código de verificación: es un lead caliente.
  const digitsOnly = norm.replace(/[^0-9]/g, '');
  if ((digitsOnly.length === 10 || (digitsOnly.length === 11 && digitsOnly.startsWith('1'))) && normalizeToE164(raw)) {
    return { isSystem: false, matched: null };
  }
  const alnumCount = norm.replace(/[^a-z0-9]/g, '').length;
  if (digitsOnly.length >= 4 && alnumCount > 0 && digitsOnly.length / alnumCount >= 0.7 && norm.length <= 24) {
    return { isSystem: true, matched: 'cuerpo predominantemente numérico (posible OTP/código)' };
  }

  return { isSystem: false, matched: null };
}

/** Alias booleano para uso directo en condicionales. */
export function isSystemMessage(body = '') {
  return detectSystemMessage(body).isSystem;
}

/**
 * Canal de captación a partir de los metadatos REALES del evento.
 *
 * BUG QUE CORRIGE: `resolveLeadChannel()` devolvía `'FB-MSGR'` por defecto, así
 * que un SMS nativo de Twilio/GHL se etiquetaba como Messenger y contaminaba la
 * atribución. El canal por defecto ahora es `'DESCONOCIDO'`.
 *
 * @param {object} ctx
 * @param {string} [ctx.type]        `message_type` de GHL: SMS, Email, WhatsApp, FB, IG...
 * @param {string} [ctx.source]      fuente/transport del payload
 * @param {string} [ctx.campaignName]
 * @param {boolean} [ctx.isForm]
 * @param {string|null} [ctx.formId]
 * @param {boolean} [ctx.hasMetaPage] hay `page_id`/atribución de Meta en el evento
 */
export function resolveChannelFromEvent({
  type = '',
  source = '',
  campaignName = '',
  isForm = false,
  isMessengerForm = false,
  formId = null,
  hasMetaPage = false
} = {}) {
  const t = String(type || '').toLowerCase();
  const s = String(source || '').toLowerCase();
  const c = String(campaignName || '').toUpperCase();

  if (isMessengerForm) return 'FB-MSGR-FORM';
  if (isForm || formId || /FORMULARIO|\bFORM\b|\bFM\b/.test(c)) return 'FORM';

  // Metadatos explícitos del transporte (máxima prioridad)
  // [15/10] GHL usa `message_type` nativos: TYPE_SMS, TYPE_EMAIL, TYPE_FACEBOOK,
  // TYPE_IG_DM, y TYPE_CUSTOM_PROVIDER para WhatsApp. Antes TYPE_CUSTOM_PROVIDER no
  // se reconocía y el mensaje de WSP caía a DESCONOCIDO/FB-MSGR: se mezclaba con Meta
  // y se le asignaba un dueño de REDES. Ahora se mapean los tipos nativos de GHL.
  if (/sms|twilio|type_sms/.test(t) || /sms|twilio/.test(s)) return 'SMS';
  if (/whatsapp|wsp|type_custom_provider|custom[-_ ]?provider|waba/.test(t) || /whatsapp|wsp|waba/.test(s) || /WHATSAPP|\bWSP\b/.test(c)) return 'WHATSAPP';
  if (/email|mail|type_email/.test(t)) return 'EMAIL';
  if (/instagram|ig[-_ ]?dm|type_ig/.test(t)) return 'IG-DM';
  if (/facebook|messenger|\bfb\b|type_facebook/.test(t)) return 'FB-MSGR';

  // Sin transporte explícito: sólo es Messenger si hay evidencia real de Meta.
  if (hasMetaPage || /MESSENGER|FB-?MSGR/.test(c)) return 'FB-MSGR';

  return 'DESCONOCIDO';
}

/**
 * [REGLA DEFINITIVA] El motor opera únicamente canales META (Facebook normal,
 * Formulario dentro de Messenger, Lead Ads Forms e Instagram). WSP/SMS/Email se omiten.
 */
export const CANALES_PERMITIDOS = ['FB-MSGR', 'FB-MSGR-FORM', 'FORM', 'IG-DM'];

export function esCanalPermitido(channel) {
  return CANALES_PERMITIDOS.includes(String(channel || ''));
}

/**
 * Detecta mensajes automáticos de formularios abiertos DENTRO de Messenger
 * (inglés/español y bloques clave-valor) y extrae teléfono E.164, nombre y formId.
 *
 * @param {Array<object>} messages
 * @returns {{
 *   isFormMessage: boolean,
 *   isMessengerFormMsg: boolean,
 *   phone: string|null,
 *   fullName: string|null,
 *   formId: string|null,
 *   matchedBody: string|null
 * }}
 */
export function extractMessengerFormSubmission(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const introRx = /filled\s+out\s+your\s+form|complet[eé]\s+tu\s+formulario|llen[eé]\s+tu\s+formulario|respond[ií]\s+(?:a\s+)?tus?\s+preguntas|sent\s+you\s+their\s+contact\s+info/i;
  const phoneLineRx = /(?:phone(?:\s*number)?|tel[eé]fono|n[uú]mero(?:\s+de\s+tel[eé]fono)?|celular|m[oó]vil)\s*:\s*([^\r\n]+)/i;
  const fullNameRx = /(?:full\s*name|nombre\s*completo|nombre)\s*:\s*([^\r\n]+)/i;
  const firstNameRx = /(?:first\s*name|primer\s*nombre)\s*:\s*([^\r\n]+)/i;
  const lastNameRx = /(?:last\s*name|apellidos?)\s*:\s*([^\r\n]+)/i;
  const formIdRx = /form[_\-\s]*id[:=\s]+(\d{10,20})/i;

  let isFormMessage = false;
  let isMessengerFormMsg = false;
  let phone = null;
  let fullName = null;
  let formId = null;
  let matchedBody = null;

  for (const m of list) {
    if (!m || m.direction === 'outbound') continue;
    const body = String(m.body || '').trim();
    if (!body) continue;

    const msgType = String(m.messageType || m.type || '').toLowerCase();
    const isFbMsg = /facebook|messenger|type_facebook/.test(msgType) || Boolean(m?.meta?.fb?.pageId || m?.meta?.fb);
    const hasIntro = introRx.test(body);
    const pMatch = body.match(phoneLineRx);
    const fMatch = body.match(fullNameRx);
    const firstMatch = body.match(firstNameRx);
    const lastMatch = body.match(lastNameRx);
    const hasStructuredKv = Boolean(pMatch && (fMatch || firstMatch || lastMatch) && /\n/.test(body));

    if (!hasIntro && !hasStructuredKv) continue;

    isFormMessage = true;
    if (isFbMsg) isMessengerFormMsg = true;
    if (!matchedBody) matchedBody = body;

    if (!phone && pMatch?.[1]) {
      const normalized = normalizeToE164(pMatch[1]) || normalizeToE164(pMatch[1], { estricto: false });
      if (normalized) phone = normalized;
    }

    if (!fullName) {
      if (fMatch?.[1]) {
        fullName = fMatch[1].trim();
      } else if (firstMatch?.[1] || lastMatch?.[1]) {
        fullName = `${firstMatch?.[1] || ''} ${lastMatch?.[1] || ''}`.trim();
      }
    }

    if (!formId) {
      const idMatch = body.match(formIdRx);
      if (idMatch?.[1]) formId = idMatch[1];
    }
  }

  return { isFormMessage, isMessengerFormMsg, phone, fullName, formId, matchedBody };
}
