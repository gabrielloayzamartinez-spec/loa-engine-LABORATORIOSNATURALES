/**
 * TEST — CONTRATO ÚNICO DE ETIQUETAS Y MULTI-PROVEEDOR FACEBOOK (src/domain/ghl_tags.js)
 *
 * Valida, sin red, las reglas de vistas inteligentes de Facebook (USER MIXTO):
 *   · 4 dimensiones activas: prov-*, pagina-*, canal-*, producto-*
 *   · Reasignación dinámica (reemplaza la etiqueta previa de cada familia)
 *   · Protección de etiquetas operativas (incl. sms-enviado)
 *   · Retiro de ruido (sede-*, form-id-*, cola-*, estados, legadas)
 *   · Multi-proveedor en misma fanpage + extracción de pSid + canal -FM
 */
import {
  etiquetaCanal, etiquetaProveedor, etiquetaSede, etiquetaProducto,
  esEtiquetaRuido, aplicarContratoEtiquetas, canalVtigerDesdeTag, CANALES_VALIDOS, TAGS_ESTADO
} from '../domain/ghl_tags.js';
import { resolveLeadProvider } from '../agents/nlp_symptom_engine.js';
import { resolveChannelFromEvent, extractMessengerFormSubmission } from '../utils/system_message_filter.js';
import { extraerPsidDeContacto } from '../services/ad_id_resolver.js';
import { extractFormInfoFromCreative } from '../services/meta_api_service.js';
import { mergeTagsPreservingStatus } from '../services/dual_sync_service.js';
import { esParPaginaProveedorValido } from '../config/page_matrix.js';
import { processAdIdCorrection } from '../agents/agent4_tag_corrector.js';
import { processMetaWebhook } from '../agents/meta_webhook_agent.js';
import { getMetaReferralByPsid } from '../services/meta_referral_store.js';

let pasadas = 0;
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
  pasadas++;
}

console.log('[TEST] Contrato único de etiquetas GHL…');

// 1. CANAL: el valor CRUDO de vTiger (cf_3507) y el transporte de Meta se
//    normalizan a la MISMA etiqueta canónica.
assert(etiquetaCanal('FB-MSGR') === 'canal-messenger', 'FB-MSGR -> canal-messenger');
assert(etiquetaCanal('FB-MESSENGER') === 'canal-messenger', 'FB-MESSENGER -> canal-messenger');
assert(etiquetaCanal('FB-MSGR-FORM') === 'canal-messenger-form', 'FB-MSGR-FORM -> canal-messenger-form');
assert(etiquetaCanal('FORM') === 'canal-forms', 'FORM -> canal-forms');
assert(etiquetaCanal('canal-form') === 'canal-forms', 'la variante legada canal-form se normaliza');
assert(etiquetaCanal('WHATSAPP') === 'canal-whatsapp', 'WHATSAPP -> canal-whatsapp');
assert(etiquetaCanal('wsp') === 'canal-whatsapp', 'wsp -> canal-whatsapp');
assert(etiquetaCanal('SMS') === 'canal-sms', 'SMS -> canal-sms');
assert(etiquetaCanal('instagram') === 'canal-instagram', 'instagram -> canal-instagram');
assert(etiquetaCanal('') === null, 'un canal vacío no inventa etiqueta');
assert(etiquetaCanal('OTRA-COSA') === null, 'un canal desconocido NO produce canal-otra-cosa');
for (const c of CANALES_VALIDOS) {
  assert(etiquetaCanal(c) === c, `la canónica ${c} es idempotente`);
}

// 2. PROVEEDOR
assert(etiquetaProveedor('ERNESTO') === 'prov-ernesto', 'ERNESTO -> prov-ernesto');
assert(etiquetaProveedor('IN_HOUSE') === 'prov-in-house', 'IN_HOUSE -> prov-in-house');
assert(etiquetaProveedor('Click2Ring') === 'prov-click2ring', 'Click2Ring -> prov-click2ring');
assert(etiquetaProveedor('REDES 2 BENAVIDES') === 'prov-redes-2-benavides', 'REDES 2 BENAVIDES -> prov-redes-2-benavides');
assert(etiquetaProveedor('') === null, 'proveedor vacío no produce etiqueta');

// 3. SEDE: allow-list dura (nunca inventa una sede)
assert(etiquetaSede('palacios') === 'sede-palacios', 'sede en minúsculas');
assert(etiquetaSede(' ROOSEVELT ') === 'sede-roosevelt', 'sede con espacios');
assert(etiquetaSede('LIMA') === null, 'una sede desconocida no produce etiqueta');

// 4. PRODUCTO: vocabulario clínico canónico
assert(etiquetaProducto('Tetosterona') === 'producto-potencia', 'el alias legado Tetosterona se normaliza');
assert(etiquetaProducto('Diabetes') === 'producto-diabetes', 'Diabetes -> producto-diabetes');
assert(etiquetaProducto('') === null, 'tratamiento vacío no produce etiqueta');

// 4b. INVERSO: etiqueta canónica -> vocabulario CRUDO de vTiger (cf_3507).
//     Es lo que permite que el Nivel 1 escriba "Canal Captación" igual que el N2.
assert(canalVtigerDesdeTag('canal-messenger') === 'FB-MSGR', 'canal-messenger -> FB-MSGR');
assert(canalVtigerDesdeTag('canal-messenger-form') === 'FB-MSGR-FORM', 'canal-messenger-form -> FB-MSGR-FORM');
assert(canalVtigerDesdeTag('canal-forms') === 'FORM', 'canal-forms -> FORM');
assert(canalVtigerDesdeTag('canal-form') === 'FORM', 'una variante legada también resuelve');
assert(canalVtigerDesdeTag('') === null, 'sin canal no hay valor de vTiger');

// 5. RUIDO declarado — solo prov-*, pagina-*, canal-* canónico, producto-* canónico (+ protegidas)
for (const t of ['vtiger', 'vtiger-sincronizado', 'vtiger-status-vendido', 'form', 'organico',
                 'canal-form', 'canal-fb-msgr', 'producto-tetosterona', 'sede-palacios', 'form-id-123456',
                 'cola-redes-1', 'cola-forms', 'revisar-ruteo', 'facebook-messenger', 'meta-ads',
                 'sin-telefono', 'no-compro', 'lead-caliente']) {
  assert(esEtiquetaRuido(t), `"${t}" debe considerarse ruido`);
}
for (const t of ['cliente-vtiger', 'prospecto-vtiger', 'compro', 'sin-telefono', 'lead-caliente', 'convertido',
                 'doble-ingreso-publicitario', 'alerta-reingreso-pauta', 'ia-jimena-atendiendo',
                 'sms-enviado', 'workflow1-rescate-redes', 'alerta-duplicado-clic', 'alerta-duplicado-crm']) {
  assert(esEtiquetaRuido(t), `"${t}" debe considerarse ruido (fuera de las 4 principales)`);
}
for (const t of ['prov-ernesto', 'pagina-naturales-bionatural', 'canal-messenger', 'canal-messenger-form', 'canal-forms', 'producto-diabetes']) {
  assert(!esEtiquetaRuido(t), `"${t}" NO es ruido (es una de las 4 etiquetas principales)`);
}

// 6. CONTRATO: sobreviven las 4 dimensiones declaradas (prov, pagina, canal, producto) + sms-enviado, con reasignación limpia.
const caso = aplicarContratoEtiquetas({
  actuales: [
    'canal-form', 'canal-forms', 'canal-fb-msgr',
    'prov-in-house', 'prov-ernesto',
    'sede-palacios', 'sede-benavides',
    'producto-tetosterona', 'producto-diabetes',
    'vtiger', 'vtiger-sincronizado', 'vtiger-status-vendido',
    'lead-caliente', 'form-id-4385767568340402', 'compro', 'no-compro',
    'cola-redes-1', 'revisar-ruteo', 'sms-enviado',
    'pagina-naturales-bionatural', 'pagina-bio-natural'
  ],
  proveedor: 'prov-in-house',
  pagina: 'pagina-naturales-bionatural',
  canal: 'canal-messenger',
  producto: 'producto-diabetes'
});
const tiene = t => caso.tags.includes(t);
assert(tiene('prov-in-house') && !tiene('prov-ernesto'), 'un solo proveedor ganador');
assert(tiene('pagina-naturales-bionatural') && !tiene('pagina-bio-natural'), 'una sola página ganadora');
assert(tiene('canal-messenger') && !tiene('canal-forms') && !tiene('canal-form'), 'un solo canal canónico ganador');
assert(tiene('producto-diabetes') && !tiene('producto-tetosterona'), 'un solo producto canónico ganador');
assert(!tiene('sms-enviado') && caso.tags.length === 4, 'solo sobreviven exactamente las 4 etiquetas principales (sin sms-enviado ni extras)');
assert(!caso.tags.some(t => t.startsWith('sede-')), 'la sede no va en etiqueta (va en el CF)');
assert(!caso.tags.some(t => t.startsWith('cola-')), 'las colas ya no existen');
assert(!tiene('vtiger') && !tiene('vtiger-sincronizado') && !tiene('vtiger-status-vendido'), 'el ruido de vTiger se retira');
assert(!tiene('lead-caliente') && !tiene('form-id-4385767568340402'), 'las etiquetas extra fuera del contrato se retiran');
assert(!tiene('revisar-ruteo'), 'revisar-ruteo se retira');
assert(!tiene('compro') && !tiene('no-compro'), 'las etiquetas de estado se retiran (viven en el CF)');
assert(caso.removidas.includes('vtiger') && caso.removidas.includes('canal-form'), 'se reporta qué se retiró');

// 7. Reasignación dinámica + idempotencia
const reasignado = aplicarContratoEtiquetas({
  actuales: caso.tags,
  proveedor: 'prov-ernesto',
  pagina: 'pagina-laboratorios-naturales-bio',
  canal: 'canal-forms',
  producto: 'producto-potencia'
});
assert(reasignado.tags.includes('prov-ernesto') && !reasignado.tags.includes('prov-in-house'), 'reasigna proveedor');
assert(reasignado.tags.includes('pagina-laboratorios-naturales-bio') && !reasignado.tags.includes('pagina-naturales-bionatural'), 'reasigna página');
assert(reasignado.tags.includes('canal-forms') && !reasignado.tags.includes('canal-messenger'), 'reasigna canal');
assert(reasignado.tags.includes('producto-potencia') && !reasignado.tags.includes('producto-diabetes'), 'reasigna producto');
assert(!reasignado.tags.includes('sms-enviado') && reasignado.tags.length === 4, 'mantiene exactamente las 4 etiquetas principales tras reasignación');

const segunda = aplicarContratoEtiquetas({
  actuales: reasignado.tags,
  proveedor: 'prov-ernesto',
  pagina: 'pagina-laboratorios-naturales-bio',
  canal: 'canal-forms',
  producto: 'producto-potencia'
});
assert(segunda.tags.sort().join(',') === reasignado.tags.sort().join(',') && segunda.removidas.length === 0, 'el contrato es idempotente');

// 8. Sin ganador declarado, se conservan familias canónicas válidas y se retira sede/ruido.
const sinGanador = aplicarContratoEtiquetas({ actuales: ['canal-messenger', 'prov-ernesto', 'producto-artritis', 'sede-piura'] });
assert(sinGanador.tags.includes('prov-ernesto') && sinGanador.tags.includes('canal-messenger') && sinGanador.tags.includes('producto-artritis') && !sinGanador.tags.includes('sede-piura'),
  'sin ganador conserva las dimensiones canónicas válidas y retira sede-piura');

// 9. El contrato retira todas las etiquetas de estado comercial.
const estado = aplicarContratoEtiquetas({ actuales: [TAGS_ESTADO.CLIENTE, TAGS_ESTADO.PROSPECTO, TAGS_ESTADO.COMPRO] });
assert(estado.tags.length === 0 && estado.removidas.length === 3, 'las etiquetas de estado se retiran (el estado va en el CF)');

// 10. Multi-proveedor en la misma fanpage + anti-contaminación por existingSource viejo
assert(resolveLeadProvider({ pageId: '566501466542620', campaignName: 'INHOUSE - Naturales BioNatural', isPaidAd: true }) === 'IN_HOUSE',
  'INHOUSE en Naturales BioNatural gana sobre la matriz de página');
assert(resolveLeadProvider({ pageId: '566501466542620', campaignName: 'Ernesto - PALACIOS - Messenger', isPaidAd: true }) === 'ERNESTO',
  'Ernesto en Naturales BioNatural resuelve ERNESTO');
assert(resolveLeadProvider({ pageId: '568453466348355', campaignName: 'POTENCIA - ROOSEVELT - (David)', isPaidAd: true }) === 'ERNESTO',
  'David en Roosevelt resuelve a ERNESTO sobre matriz IN_HOUSE');
assert(resolveLeadProvider({ pageId: '1147257965133802', campaignName: 'Campaña Genérica', existingSource: 'PIURA-CLICK2RING-FB-MSGR-Diabetes', isPaidAd: true }) === 'IN_HOUSE',
  'existingSource antiguo CLICK2RING no contamina página IN_HOUSE');
assert(resolveChannelFromEvent({ campaignName: '🟢INHOUSE--PIURA-FM (AUTO)', type: 'TYPE_FACEBOOK' }) === 'FORM',
  'campaña con -FM detecta canal FORM');
assert(extraerPsidDeContacto({ lastAttributionSource: { pSid: '29314465938233604', medium: 'facebook' } }) === '29314465938233604',
  'extrae pSid desde lastAttributionSource de GHL');

// 11. Separación de Formularios dentro de Messenger (canal-messenger-form) + extracción de form_id desde Creative
assert(resolveChannelFromEvent({ type: 'TYPE_FACEBOOK', isForm: true, isMessengerForm: true, hasMetaPage: true }) === 'FB-MSGR-FORM',
  'formulario dentro de Messenger resuelve FB-MSGR-FORM');

const msgrEn = extractMessengerFormSubmission([{
  direction: 'inbound',
  messageType: 'TYPE_FACEBOOK',
  meta: { fb: { pageId: '1147742788423762' } },
  body: 'Hello! I filled out your form and would like to know more about your business.\nPhone number: (305) 689-1234\nFull name: Jose Rubio'
}]);
assert(msgrEn.isFormMessage && msgrEn.isMessengerFormMsg, 'detecta formulario dentro de Messenger en inglés');
assert(msgrEn.phone === '+13056891234', 'extrae y normaliza teléfono de formulario en inglés');
assert(msgrEn.fullName === 'Jose Rubio', 'extrae nombre de formulario en inglés');

const msgrEs = extractMessengerFormSubmission([{
  direction: 'inbound',
  messageType: 'TYPE_FACEBOOK',
  meta: { fb: { pageId: '1147742788423762' } },
  body: '¡Hola! Completé tu formulario:\nNombre completo: Ana María Pérez\nNúmero de teléfono: 786 432 9876\nForm ID: 1559494862101613'
}]);
assert(msgrEs.isFormMessage && msgrEs.isMessengerFormMsg, 'detecta formulario dentro de Messenger en español');
assert(msgrEs.phone === '+17864329876', 'extrae y normaliza teléfono en español');
assert(msgrEs.fullName === 'Ana María Pérez', 'extrae nombre completo en español');
assert(msgrEs.formId === '1559494862101613', 'extrae Form ID cuando viene explícito');

const msgrNormal = extractMessengerFormSubmission([{
  direction: 'inbound',
  messageType: 'TYPE_FACEBOOK',
  meta: { fb: { pageId: '568453466348355' } },
  body: 'MUESTRA GRATIS POTENCIA'
}]);
assert(!msgrNormal.isFormMessage && !msgrNormal.isMessengerFormMsg, 'chat normal de Messenger NO se marca como formulario');

const creativeParsed = extractFormInfoFromCreative({
  object_story_spec: {
    video_data: {
      call_to_action: { value: { lead_gen_form_id: '1559494862101613' } },
      page_welcome_message: JSON.stringify({
        landing_screen_type: 'ctm_lead_gen_new',
        ctm_lead_gen_template_id: '1326719860526053',
        original_lead_form_id: '1559494862101613'
      })
    }
  }
});
assert(creativeParsed.formId === '1559494862101613', 'extrae lead_gen_form_id desde creative.object_story_spec');
assert(creativeParsed.isMessengerLeadGen === true, 'detecta ctm_lead_gen_new en page_welcome_message');

const reasigMsgrForm = aplicarContratoEtiquetas({
  actuales: ['canal-messenger', 'prov-ernesto', 'pagina-bionatural-fuerza', 'producto-diabetes'],
  canal: 'canal-messenger-form',
  proveedor: 'prov-in-house',
  pagina: 'pagina-bionatural-fuerza',
  producto: 'producto-potencia'
});
assert(reasigMsgrForm.tags.includes('canal-messenger-form') && !reasigMsgrForm.tags.includes('canal-messenger') && !reasigMsgrForm.tags.includes('canal-forms'),
  'reasigna limpiamente hacia canal-messenger-form sin duplicar canal');

// 12. Blindaje Nivel 1 vs Nivel 2/3: vTiger no pisa ni duplica el prov-* vivo de Nivel 1
const mergeConN1 = mergeTagsPreservingStatus(
  ['prov-ernesto', 'pagina-naturales-bionatural', 'canal-messenger-form', 'producto-potencia', 'sms-enviado'],
  ['prov-in-house']
);
assert(mergeConN1.tags.includes('prov-ernesto') && !mergeConN1.tags.includes('prov-in-house'),
  'N2/N3 respeta prov-* vivo de Nivel 1 sin duplicar proveedor');
assert(mergeConN1.tags.includes('canal-messenger-form') && !mergeConN1.tags.includes('sms-enviado') && mergeConN1.tags.length === 4,
  'N2/N3 conserva las 4 etiquetas de Nivel 1 y depura etiquetas extra');

const mergeSinN1 = mergeTagsPreservingStatus(['sms-enviado'], ['prov-in-house']);
assert(mergeSinN1.tags.includes('prov-in-house') && !mergeSinN1.tags.includes('sms-enviado'),
  'N2/N3 sí inyecta prov-* de vTiger cuando el contacto aún no tiene proveedor en GHL y depura extras');

// 13. Blindaje anti-contaminación Cruzada Página <-> Proveedor (Palacios: Naturales BioNatural vs C2R)
assert(resolveLeadProvider({ pageId: '566501466542620', campaignName: 'CLICK2RING - Palacios - Testo', isPaidAd: true }) === 'ERNESTO',
  'CLICK2RING en campaña NO contamina Naturales BioNatural (resuelve ERNESTO)');
assert(resolveLeadProvider({ pageId: '566501466542620', adName: 'CESAR - Diabetes', isPaidAd: true }) === 'ERNESTO',
  'CESAR en anuncio NO contamina Naturales BioNatural (resuelve ERNESTO)');
assert(esParPaginaProveedorValido('pagina-naturales-bionatural', 'prov-click2ring') === false,
  'pagina-naturales-bionatural + prov-click2ring es inválido');
assert(esParPaginaProveedorValido('pagina-naturales-bionatural', 'prov-ernesto') === true,
  'pagina-naturales-bionatural + prov-ernesto es válido');
assert(esParPaginaProveedorValido('pagina-naturales-bionatural', 'prov-in-house') === true,
  'pagina-naturales-bionatural + prov-in-house es válido');
assert(esParPaginaProveedorValido('pagina-bionatural-ultra', 'prov-click2ring') === true,
  'pagina-bionatural-ultra + prov-click2ring es válido');
assert(esParPaginaProveedorValido('pagina-bionatural-ultra', 'prov-ernesto') === false,
  'pagina-bionatural-ultra + prov-ernesto es inválido');

const mergeEvitaHibridoC2R = mergeTagsPreservingStatus(
  ['prov-click2ring', 'canal-messenger'],
  ['prov-ernesto', 'pagina-naturales-bionatural']
);
assert(!mergeEvitaHibridoC2R.tags.includes('pagina-naturales-bionatural'),
  'N2/N3 NO inyecta pagina-naturales-bionatural sobre contacto que ya porta prov-click2ring');

const mergeEvitaHibridoNatBio = mergeTagsPreservingStatus(
  ['pagina-naturales-bionatural', 'canal-messenger'],
  ['prov-click2ring']
);
assert(!mergeEvitaHibridoNatBio.tags.includes('prov-click2ring') && mergeEvitaHibridoNatBio.tags.includes('prov-ernesto'),
  'N2/N3 bloquea prov-click2ring sobre pagina-naturales-bionatural y resuelve prov-ernesto');

// 14. Captura de referral en eventos is_echo por recipient PSID (nunca bajo pageId)
await processAdIdCorrection({
  sender: { id: '566501466542620' },
  recipient: { id: '999888777666555' },
  message: {
    is_echo: true,
    referral: { ad_id: '120251101038080607', source: 'ADS' }
  }
}, '566501466542620');
assert(getMetaReferralByPsid('999888777666555')?.adId === '120251101038080607',
  'Evento is_echo indexa el referral bajo el recipient PSID del cliente');
assert(getMetaReferralByPsid('566501466542620') === null,
  'Evento is_echo NO indexa el referral bajo el pageId de la fanpage');

// 15. Captura de referral en eventos entry.standby (Handover Protocol)
await processMetaWebhook({
  object: 'page',
  entry: [{
    id: '566501466542620',
    standby: [{
      sender: { id: '777666555444333' },
      recipient: { id: '566501466542620' },
      referral: { ad_id: '120251101038080607', source: 'ADS' }
    }]
  }]
});
assert(getMetaReferralByPsid('777666555444333')?.adId === '120251101038080607',
  'Evento entry.standby (Handover Protocol) captura referral por PSID');

console.log(`[SUCCESS] ${pasadas} aserciones del contrato de etiquetas y Nivel 1 validadas al 100%.`);
