# TRASPASO TÉCNICO INTEGRAL — LOA ENGINE NIVEL 1 (FACEBOOK SMART VIEWS & ATRIBUCIÓN META)

**Fecha:** 2026-12-02  
**Repositorio:** `https://github.com/gabrielloayzamartinez-spec/loa-engine-LABORATORIOSNATURALES.git` (rama `main`)  
**Servicio Render N1:** `loa-engine-LABORATORIOSNATURALES` (`id: srv-dag6ec6k1f9s7386hum0`, `https://loa-engine-laboratoriosnaturales.onrender.com`)  
**Estado Operativo Objetivo:** Solo **Nivel 1 en vivo** (Facebook Messenger, Messenger Forms y Lead Ads) en las 4 sedes (`PALACIOS`, `BENAVIDES`, `ROOSEVELT`, `PIURA`). **SMS y WhatsApp son omitidos por LOA Engine** (los gestionan workflows nativos de GHL). **`assignedTo: null` en Facebook** (bandeja compartida por sede con usuario visor **`USER MIXTO`** y Smart Views basadas en 4 familias de etiquetas).

---

## 1. LEYES DE GOBERNANZA NO NEGOCIABLES
1. **vTiger es 100% SOLO LECTURA (`vTiger -> LOA Engine -> GHL`):** Prohibido ejecutar `create`, `update` o `delete` sobre vTiger.
2. **Llave Única = Teléfono E.164 (`normalizeToE164` en `src/utils/geo_phone_sanitizer.js`):** Jamás emparejar contactos GHL o registros `leadgen` por `Nombre`, `Email` o `Tags` (evita homonimia).
3. **Aislamiento de Canales (Solo Meta en LOA Engine):**
   - Canales permitidos (`CANALES_PERMITIDOS` en `src/utils/system_message_filter.js`): `'FB-MSGR'`, `'FB-MSGR-FORM'`, `'FORM'`, `'IG-DM'`.
   - Transportes descartados antes de rutear (`chat_router_agent.js`, `app.js`): `SMS`, `WHATSAPP`, `TYPE_CUSTOM_PROVIDER` (WhatsApp en GHL), `EMAIL`.
   - Historial SMS protegido: nunca borrar la etiqueta `'sms-enviado'`.
4. **Propiedad en Bandeja Facebook:** Todos los leads de Facebook quedan con `assignedTo = null` (equipo atiende desde usuario compartido `USER MIXTO` por sede usando Smart Views).
5. **Hermetismo de Sedes:** Cada sede tiene su propio `locationId`, `apiKey`, Custom Fields y `SEDE_GATEWAY` (`src/config/sedes_gateway.js`). Central (`EMPRESA`) es réplica analítica únicamente si no está pausada (`PAUSE_CUENTA_EMPRESA`).

---

## 2. INVENTARIO DE INFRAESTRUCTURA (IDS REALES — SIN SECRETOS)

### A. Subcuentas GoHighLevel (env vars en `.env` y Render + Env Groups)
| Sede | Env Key (`apiKey` / `locationId`) | Location ID | Field ID `id_form_clipo` (`src/config/meta_forms.js`) | Estado |
| :--- | :--- | :--- | :--- | :--- |
| `PALACIOS` | `GHL_API_KEY_PALACIOS` / `GHL_LOCATION_ID_PALACIOS` | `5NqOaPYqWyIw2FPBfoRg` | `ZGcmoMyhX0pHvat8ipHo` | Activa |
| `BENAVIDES` | `GHL_API_KEY_BENAVIDES` / `GHL_LOCATION_ID_BENAVIDES` | `QXcNBK6XCgpQaZ81Z8pv` | `5qMMopb8iibIrZaHosDQ` | Activa |
| `ROOSEVELT` | `GHL_API_KEY_ROOSEVELT` / `GHL_LOCATION_ID_ROOSEVELT` | `SETlaGKhBpbqfBSzzpIB` | `85bkwByKFuaDosLZI4kq` | Activa |
| `PIURA` | `GHL_API_KEY_PIURA` / `GHL_LOCATION_ID_PIURA` | `9J4pKs5f7OcaokdhyurW` | `be7qvRzNKYzxB36NGAll` | Activa |

### B. Custom Fields Activos por Sede (`src/config/routing_tables.js`)
- `SEDE_CUSTOM_FIELDS` contiene exactamente **32 llaves simétricas** por sede (incluye `idAnuncio`, `adIdAlt`, `tratamientoComprado`, `proveedor`, `utmCampaign`, `utmSource`, `utmMedium`, `utmContent`, `utmTerm`, `adsetId`, `sedeAsignada`, `origenLead`, `tieneTelefono`, `ultimaInteraccion`, `estadoComercial`, `statusContacto`, fechas/precios de compra, `anotacionesRedes`, `canalCaptacion`, `contactNo`, `idCliente`, `historialCompleto`, `paginaUltimoChat`, `canalUltimoChat`).
- **INVARIANTE CRÍTICA:** La prueba `Regla 23` en `src/tests/test_audit_engine.js` exige que todas las sedes en `SEDE_CUSTOM_FIELDS` tengan exactamente las mismas llaves que Palacios (`32`). Por eso, los campos visibles adicionales (`nombreAnuncio`, `campanaMeta`, `conjuntoAnuncios`) se registraron en el mapa separado **`SEDE_ATTRIBUTION_VISIBLE_FIELDS`** (no dentro de `SEDE_CUSTOM_FIELDS`).
- Custom Fields en `ROOSEVELT` (`SETlaGKhBpbqfBSzzpIB`) y `PIURA` (`9J4pKs5f7OcaokdhyurW`) quedaron mapeados al 100% (IDs reales descubiertos vía API `/locations/{id}/customFields`).

### C. Meta Graph API y Webhook Maestro (`PALACIOS - MAAPI-LABNAT`)
- **App Maestra:** `1056780273419484` (`PALACIOS - MAAPI-LABNAT`), System User: `ADMIN-LABNAT` (`122106662643488507`, token permanente `META_ACCESS_TOKEN_PALACIOS`).
- **Callback URL en App:** `https://loa-engine-laboratoriosnaturales.onrender.com/webhook/meta/leadgen` (en `src/app.js` despacha tanto `entry[].messaging` hacia `processMetaWebhook` / Agente 4 como `entry[].changes[field=leadgen]` hacia `procesarLeadgen`).
- **14 Páginas visibles suscritas y verificadas (`POST` + `GET /{pageId}/subscribed_apps` con `messages`, `messaging_postbacks`, `messaging_referrals`, `leadgen`):**
  `1422379957628845` (BioHealth Natural), `1438600545996758` (BioNatural Salud), `1087387677802467` (BIO Vida Natural), `1075001465705985` (BioNatural Plus), `1057863707412893` (BioNatural), `1147742788423762` (BioNatural Fuerza), `1147257965133802` (Natural Bio), `718150351371765` (Laboratorios Naturales BIO), `568453466348355` (Bio Naturales), `566501466542620` (Naturales BioNatural), `510617778807469` (Naturales Bio Corp), `180536758476362` (Bio Natural Salud), `126154270581792` (Bio Natural), `111906554968800` (BioNatural - Ultra).
- **3 Páginas BLOQUEADAS por permiso Meta (`HTTP 400`, `#10`, `inMeAccounts: false` en los 4 tokens):**
  1. `1223518870833689` — **BioNatural Diabetes (Benavides)**
  2. `1397629783430897` — **BioNatural Testosterona (Benavides)**
  3. `1366688306523831` — **BioNatural Piura Inhouse (Piura)**
  *No pueden auto-asignarse por API. Requieren asignación manual al System User `ADMIN-LABNAT` desde Meta Business Manager UI y luego ejecutar `POST /{pageId}/subscribed_apps`.*

### D. Variables de Control en Render (`srv-dag6ec6k1f9s7386hum0`)
- Flags directos del servicio: `RADAR_ENABLED=true`, `RADAR_INTERVALO_MS=60000`, `N2_MANTENIMIENTO_ENABLED=false`, `N2_HISTORICO_ENABLED=false`, `NIVEL3_ENABLED=false`, `N2_HASTA_AYER=true`, `META_API_VERSION=v20.0`, `PERSISTENCE_DRIVER=file`.
- Env Groups vinculados en Render: `SEDE PALACIOS` (`evg-dapauisja7ms73alnf5g`), `SEDE BENAVIDES` (`evg-dapavc2d0e5s73f6pn0g`), `SEDE PIURA` (`evg-db1t2hnavr4c73de6op0`), `SEDE ROOSEVELT` (`evg-db1t4ie0tbcc73cbbfo0`), `CENTRAL EMPRESA` (`evg-daulicp42hec73euo470`). Ahí residen los `GHL_LOCATION_ID_*` y `META_APP_ID_*`.

---

## 3. AUDITORÍA DE FALLAS ENCONTRADAS Y SOLUCIONES APLICADAS

### 3.1 Contrato de Etiquetas y Smart Views (`src/domain/ghl_tags.js`)
- **Problema:** Se acumulaban etiquetas obsoletas (`sede-*`, `form-id-*`, `cola-*`, `compro`, `no-compro`, `lead-caliente`, `revisar-ruteo`, `canal-fb-msgr`, `canal-form`, `producto-tetosterona`, `vtiger*`) y cuando un contacto reingresaba por otra página/anuncio conservaba las etiquetas previas, rompiendo los filtros de Smart Views. Además `sms-enviado` estaba en riesgo o bloqueaba erróneamente el re-etiquetado de Facebook (`chat_router_agent.js` antes devolvía salida temprana si existía `sms-enviado`).
- **Solución:**
  - Contrato cerrado de **4 dimensiones activas** (`aplicarContratoEtiquetas` y `esEtiquetaDelContrato`):
    1. `prov-<proveedor>` (`PROVEEDORES_VALIDOS`, incl. `ernesto`, `in-house`, `click2ring`, `click2ring-tiktok`, `en-casa-g`, `redes-2-benavides`, `enzo`, `up-ideas`, `tiktok-upid`, `diurnay`)
    2. `pagina-<slug-de-pagina>`
    3. `canal-<canonico>` (`CANALES_VALIDOS`: `canal-messenger`, **`canal-messenger-form`**, `canal-forms`, `canal-whatsapp`, `canal-sms`, `canal-tiktok`, `canal-instagram`)
    4. `producto-<padecimiento>` (`toProductTag` en `clinical_vocabulary.js`)
  - **Reasignación dinámica:** Si llega una nueva ganadora por familia, la etiqueta anterior de esa misma familia se añade a `removidas` y se sustituye atómicamente. Se protegen `sms-enviado` y alertas operativas (`TAGS_PROTEGIDAS`).
  - Se retiró en `chat_router_agent.js` el bloqueo ciego por `sms-enviado`, manteniendo el corte estricto por transporte no-Meta (`SMS`/`WHATSAPP`/`TYPE_CUSTOM_PROVIDER`/`EMAIL`).

### 3.2 Multi-Proveedor por Página y Marca `(David)` (`src/agents/nlp_symptom_engine.js`)
- **Problema:** La matriz de página (`PAGE_MATRIX`) asignaba un único proveedor fijo por fanpage aunque convivieran campañas de InHouse y Ernesto (o `(David)` -> Ernesto en Roosevelt/Benavides), y el `existingSource` histórico contaminaba reingresos nuevos si no había pauta explícita.
- **Solución:**
  - Helper compartido `resolveExplicitProviderFromMetaText()` (reconoce `ERNESTO|\bDAVID\b` -> `ERNESTO`, `EN CASA G`, `IN_HOUSE`, `CLICK2RING`, etc.).
  - Prioridad de `resolveLeadProvider()`: **Texto explícito en Campaña / AdSet / AdName > Matriz de Página > `existingSource` histórico (solo si no hubo campaña ni página)**.

### 3.3 Cobertura Real Multi-Sede (`src/app.js`, `src/server.js`, `src/agents/chat_router_agent.js`)
- **Problema:** Solo Palacios y Benavides tenían full wiring en webhooks, hidratación de cursores, fallback `403/404`, poller, extracción de `pSid`, detección de `-FM` y campos de formulario. Además el radar hacía reintento infinito cada 90s cuando devolvía `'SUCCESS'` sin tag `prov-*` y el `DELETE /tags` estaba ubicado ANTES del guard `!hasChanges` y `!isDryRun` (riesgo de mutación en Dry-Run o contactos sin cambios).
- **Solución:**
  - `detectedSede` soporta las 4 sedes en webhooks (`app.js`); `hydrateCursorStates(['PALACIOS', 'BENAVIDES', 'ROOSEVELT', 'PIURA'])` en `src/server.js`.
  - Radar y `reprocesarConversacionesDesde` (`src/app.js`) omiten `SMS`/`WHATSAPP`/`TYPE_CUSTOM_PROVIDER`/`EMAIL` a nivel de lista de conversaciones antes de llamar `routeChatByContact`.
  - `retryBackoff` corta al recibir `'SUCCESS'` o `'SKIPPED_SYSTEM_MESSAGE'`.
  - `DELETE /contacts/:id/tags` movido estrictamente DESPUÉS de `if (!hasChanges)` y `if (isDryRun)`.
  - `extraerPsidDeContacto()` añadido en `src/services/ad_id_resolver.js` (`lastAttributionSource.pSid`, `attributionSource.pSid`, `mediumId`, `attributions[]`) y cableado en `resolverAdId()`.
  - `resolveChannelFromEvent()` en `src/utils/system_message_filter.js` detecta `\bFM\b` para campañas `-FM` de Lead Ads.
  - `getMetaAdDetails()` en `src/services/meta_api_service.js` ya no inventa `'Campaña Meta'`, `'Conjunto de Anuncios'`, `'Creativo'` (devuelve `null` si faltan).
  - En `chat_router_agent.js` se corrigió la lectura de `pagina-*` existentes, detección de `attrFormId` en `attributions[]`, prioridad unificada de proveedor, y se eliminó el bloque legado muerto de `exactFormTags` (`cola-forms`/`form-id-*`) que precedía a `aplicarContratoEtiquetas`.

### 3.4 Separación de Formularios dentro de Messenger (`canal-messenger-form`) y Recuperación Dual de `form_id` + `ad_id`
- **Hallazgo empírico en Meta + GHL:**
  Al auditar contactos reales de Benavides (`fyBBkaUaudquVUPwXOEh`, `NFyXc4Ym2TgNtB6owU4q`, `ewOrLd5sw9nC0LNTWyO8`), Meta emite **dos eventos independientes**:
  1. Un lead en `/{form_id}/leads` **con `form_id`, `ad_id`, `ad_name`, `adset_name`, `campaign_name` y `phone_number`**.
  2. El mensaje en Messenger `TYPE_FACEBOOK` (`"Hello! I filled out your form and would like to know more about your business.\nPhone number: ...\nFull name: ..."`) 8–19 segundos después hacia GHL, donde **GHL deja `adId = null` y `formId = undefined`**.
  *Nota comprobada en 4 páginas:* `inbox_url` aparece en `field_data` de TODOS los formularios Meta (incluidos Lead Ads externos), por lo que **no** sirve para diferenciar Messenger Forms; el discriminador real es la presencia del envío/hilo de formulario dentro de `TYPE_FACEBOOK` de Messenger.
- **Solución implementada:**
  - **Nuevo canal canónico `'canal-messenger-form'`** (`vtiger_canal_captacion: 'FB-MSGR-FORM'`, `canal_ultimo_chat: 'Messenger Form'`), separado de `'canal-messenger'` (chat normal) y `'canal-forms'` (Lead Ads puro externo).
  - **`extractMessengerFormSubmission()` (`src/utils/system_message_filter.js`):** detecta mensajes de formulario en **inglés y español**, normaliza teléfono E.164 (`normalizeToE164`), extrae `fullName` y `formId` textual si viene.
  - **Cruce automático por llave Teléfono en Meta (`src/services/meta_api_service.js` + `src/services/meta_referral_store.js`):**
    - `recordMetaLeadPhoneMatch()` / `getMetaLeadByPhone()`: índice RAM + archivo (`data/state_meta_lead_matches.json`, TTL 24h) poblado desde `meta_leadgen_service.js` en Segundo 0.
    - `findMetaLeadByPhoneForPage()`: consulta en **1 sola ola paralela single-flight** los top-4 forms por volumen + top-4 más recientes de `/{pageId}/leadgen_forms` (`limit=20` por form, caché 3m en RAM), normalizando nombres de campos sin tildes (`número_de_teléfono` / `nombre_y_apellidos`) y cruzando **estrictamente por teléfono E.164**.
  - **Extracción inversa desde Creativo (`extractFormInfoFromCreative()` en `src/services/meta_api_service.js`):** `getMetaAdDetails()` solicita `creative{id,title,body,object_story_spec}` (con fallback automático si `#100`) y parsea `lead_gen_form_id`, `original_lead_form_id`, `ctm_lead_gen_template_id` y `landing_screen_type` (`ctm_lead_gen_new`).
  - **Leadgen Service (`src/services/meta_leadgen_service.js`):** `consultarLeadgenDetalle()` y `backfillLeadgen()` ahora solicitan `ad_name,adset_name,campaign_id,campaign_name` directo al endpoint del lead, propagan a `SEDE_CUSTOM_FIELDS` + `SEDE_ATTRIBUTION_VISIBLE_FIELDS` + `id_form_clipo`, y en `vincularEnSede()` conservan `'canal-messenger-form'` si el contacto ya lo portaba en GHL.
  - **Protección en Nivel 2 (`src/agents/vtiger_sync_agent.js`, `master_processor.js`, `owner_guardian.js`, `first_level_audit.js`, `routing_audit.js`):** `vtiger_sync_agent.js` preserva `'canal-messenger-form'` cuando vTiger trae el genérico `'FORM'` o `'FB-MSGR'`, y los guardianes de dueño respetan `'canal-messenger-form'` junto con `'canal-forms'`.

---

## 4. VERIFICACIÓN, DRY-RUN Y PENDIENTES INMEDIATOS

- **Validación técnica verificada:**
  - `node src/scripts/preflight.js` → **`[RESULT] APTO PARA DEPLOY`** (`34/34` reglas).
  - `node src/scripts/verify_boot.js` → **`83` rutas íntegras**.
  - `src/tests/test_ghl_tags.js` (`104/104`), `test_audit_engine.js` (`34/34`), `test_ingress_filter.js` (`39/39`), `test_dual_upsert.js` (`222/222`), `test_sede_isolation.js` (`5/5`).
  - *(Fallas conocidas pre-existentes en la corrida completa `24/26`: `test_curador_bidireccional.js` espera Benavides pausada; `test_ventana_temporal.js` hardcodea fecha `2026-11-27`; `test_governance_audit.js` T-04 usa cooldown persistido de 10 min en `reactive_cooldown` si se re-ejecuta antes de 10 min).*
  - **Dry-Run en vivo frío (`MUTATION ATTEMPTS IN DRY-RUN: 0`):** En `fyBBkaUaudquVUPwXOEh` y `ewOrLd5sw9nC0LNTWyO8` (Benavides `BioNatural Fuerza`) recuperó automáticamente desde cero `form_id=1559494862101613`, `ad_id=120254392560970039`, `canal-messenger-form`, `prov-in-house`, `pagina-bionatural-fuerza`, `producto-potencia` y `assignedTo=null`.

- **Inventario simulado 3 días / 7 días (observado 2026-12-02, 0 mutaciones):**
  - `PALACIOS`: 100 convs inspeccionadas en última página (95 Meta / 5 SMS-WSP omitidos / 95 sin las 4 tags completas).
  - `BENAVIDES`: 100 convs inspeccionadas (94 Meta / 6 SMS-WSP omitidos / 94 sin las 4 tags completas / 10 hints de Messenger Form).
  - `ROOSEVELT`: 100 convs inspeccionadas (100 Meta / 0 omitidos / 100 sin las 4 tags completas).
  - `PIURA`: 9 convs totales en 7 días (4 en últimos 3 días / 9 Meta sin las 4 tags completas).
  - **DATO TÉCNICO CLAVE PARA BARRIDO HISTÓRICO (>100 convs):** El endpoint GHL `GET /conversations/search?locationId=...&limit=100` **no devuelve `meta.nextPageUrl`**; para paginar más allá de las últimas 100 conversaciones de una sede hay que usar **`startAfterDate=<epochMs_del_ultimo_resultado>`**. Actualmente `reprocesarConversacionesDesde()` en `src/app.js#L2609` usa `d?.meta?.nextPageUrl || null`, por lo que cubre las últimas 100 conversaciones por ciclo (~últimas horas/día). Para ejecutar un backfill de **3 días o 7 días completos** en vivo sobre Palacios, Benavides y Roosevelt, la próxima sesión debe agregar paginación con `startAfterDate` (o correr un script controlado en `scratch/` con `startAfterDate` y `TokenBucketQueue`) tras confirmación del usuario.

- **Pendientes para continuar en la nueva cuenta:**
  1. Asignar en Meta Business Manager UI las **3 páginas faltantes** (`1223518870833689`, `1397629783430897`, `1366688306523831`) al System User `ADMIN-LABNAT` y luego suscribirlas a `messages,messaging_postbacks,messaging_referrals,leadgen` en App `1056780273419484`.
  2. Crear en `USER MIXTO` de GHL la Smart View dedicada con `Tag = canal-messenger-form` (además de `canal-messenger` y `canal-forms`).
  3. Confirmar con el usuario cuántos días (`3d` vs `7d`) regularizar en vivo mediante barrido paginado por `startAfterDate` (con `TokenBucketQueue`).
