import { GHL_CONFIG, SEDES_GATEWAY, resolveSedeContext, getGhlHeaders } from '../config/index.js';
import { normalizeTreatment } from '../domain/clinical_vocabulary.js';
import { recordMetaReferral } from '../services/meta_referral_store.js';
import { buscarAdIdProfundo } from '../services/ad_id_resolver.js';
import { recordAuditEvent } from '../services/audit_logger.js';

/**
 * Agente 4: Captura de Origen Publicitario en Segundo 0 (El Respaldo Clave)
 *
 * FLUJOGRAMA OPERATIVO (SEGUNDO 0-1):
 * Cuando el lead hace clic en el anuncio y abre Messenger o WhatsApp, Meta
 * dispara el webhook al motor con: page_id, PSID, ad_id (referral) y campaña.
 *
 * El Agente 4 captura el ad_id + campaña DE INMEDIATO (incluyendo variantes
 * anidadas en `postback.referral`, `message.referral` y `ads_context_data`
 * típicas de clics `source:web`) y lo persiste en memoria/estado
 * (`meta_referral_store`), SIN esperar a GHL.
 */
export async function processAdIdCorrection(event, pageId = '') {
  try {
    let referral = event.referral
      || event.message?.referral
      || event.postback?.referral
      || event.optin?.referral
      || null;

    const adId = referral?.ad_id
      || referral?.adId
      || referral?.ads_context_data?.ad_id
      || buscarAdIdProfundo(referral || event)
      || '';

    if (!referral && !adId) return; // Sin referral ni ad_id en el evento

    const refParam = referral?.ref || '';
    const isEchoFromPage = Boolean(event.message?.is_echo)
      || (Boolean(pageId) && String(event.sender?.id || '').trim() === String(pageId).trim());
    const senderPsid = isEchoFromPage
      ? (event.recipient?.id || '')
      : (event.sender?.id || '');
    const adTitle = referral?.ad_title || referral?.ads_context_data?.ad_title || '';
    const source = referral?.source || 'ADS';
    const type = referral?.type || 'OPEN_THREAD';

    if (!adId) {
      // Meta envió referral sin ad_id (caso ocasional en source:web); dejar traza diagnóstica
      console.log(`[AGENTE_4] [REFERRAL-SIN-AD-ID] PSID: ${senderPsid || 'N/A'} | Page: ${pageId} | Source: ${source} | Type: ${type}`);
      recordAuditEvent({
        type: 'META_REFERRAL_SIN_AD_ID',
        severity: 'warn',
        pageId,
        psid: senderPsid || null,
        source,
        refType: type
      });
      return;
    }

    // [SEGUNDO 0 — RESPALDO INMEDIATO EN MEMORIA / ESTADO]
    const record = recordMetaReferral({
      psid: senderPsid,
      pageId,
      adId,
      ref: refParam,
      adTitle,
      source,
      type
    });

    if (record) {
      recordAuditEvent({
        type: 'META_REFERRAL_CAPTURADO',
        severity: 'info',
        pageId,
        psid: senderPsid || null,
        adId,
        source,
        refType: type
      });
      const msg = `[AGENTE_4] [RESPALDO-CAPTURADO] Ad ID: ${adId} | PSID: ${senderPsid || 'N/A'} | Page: ${pageId} | Ref: ${refParam || 'N/A'}`;
      console.log(msg);
      if (global.pushLiveLog) global.pushLiveLog(msg);
    }
  } catch (err) {
    console.error('[Agente 4 Error]:', err.message);
  }
}

