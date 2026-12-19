// Adaptador LLM con dos proveedores intercambiables:
//   - gemini: free tier de Google (250K TPM) → sin pacer
//   - groq:   plan gratis (8K TPM)           → con pacer TPM_BUDGET
// El proveedor se resuelve por llamada (no al importar) para que los tests
// y los cambios de env en runtime no queden congelados.
// Fallback en modo auto: un 429 de Gemini tras agotar reintentos reenvía el
// call a Groq (cuota independiente); ver chat().

const chatWindow = [];
// Presupuesto de tokens por minuto SOLO para groq free (8000 TPM reales).
const TPM_BUDGET = Number(process.env.TPM_BUDGET || 7000);

function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 3.5);
}

function estimateMessagesTokens(messages) {
  return messages.reduce((n, m) => n + estimateTokens(m.content) + 8, 0);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Pacer de ventana deslizante (solo groq). Rechaza de inmediato pedidos que
 * no entran en el presupuesto de un minuto y espera antes de mandar otros.
 */
async function paceGroq(messages, maxTokens) {
  const estimated = estimateMessagesTokens(messages) + maxTokens;
  if (estimated > TPM_BUDGET) {
    throw new Error(`Pedido demasiado grande (${estimated} tokens); hay que dividir la transcripción`);
  }
  for (;;) {
    const now = Date.now();
    while (chatWindow.length && now - chatWindow[0].at > 60_000) chatWindow.shift();
    const used = chatWindow.reduce((n, u) => n + u.tokens, 0);
    if (used + estimated <= TPM_BUDGET) {
      chatWindow.push({ at: now, tokens: estimated });
      return;
    }
    const wait = 60_000 - (now - chatWindow[0].at) + 500;
    await sleep(Math.max(wait, 1000));
  }
}

// --- Pacer RPM (Gemini free tier) -------------------------------------------
// Google no corta por tokens sino por CONTAR pedidos: el error real de
// LecMap es quotaId GenerateRequestsPerMinute...FreeTier, quotaValue 15.
// Un pacer de TPM no lo alcanzaría NUNCA: cada chunk son pocos miles de
// tokens, la ventana siempre tiene lugar y se mandan los 15 seguidos.
const rpmWindow = [];

/**
 * Ventana deslizante de pedidos por minuto (no de tokens). Reserva el lugar
 * ANTES de mandar: si el chequeo esperase adentro, varios calls concurrentes
 * entrarían juntos y revientan igual. `GEMINI_RPM <= 0` desactiva el pacer.
 */
async function paceRpm() {
  const limit = Number(process.env.GEMINI_RPM ?? 15);
  if (!(limit > 0)) return;
  const windowMs = Number(process.env.RPM_WINDOW_MS || 60_000);
  for (;;) {
    const now = Date.now();
    while (rpmWindow.length && now - rpmWindow[0] >= windowMs) rpmWindow.shift();
    if (rpmWindow.length < limit) {
      rpmWindow.push(now);
      return;
    }
    await sleep(Math.max(windowMs - (now - rpmWindow[0]) + 50, 50));
  }
}

// Hasta 2 reintentos con delay declarado: con esperas de ~38 s un `chat()`
// de ask no se pasa de ~80 s y el runner de jobs (backoff 1/2/3 min) queda
// como segunda red de seguridad. Nunca esperamos a ciegas: sin retryDelay,
// afuera — quien decide reintentar es el runner.
const RETRY_AFTER_ATTEMPTS = 2;
const RETRY_DELAY_CAP_MS = 45_000;

/**
 * Cuánto esperar tras un 429. Google lo dice exacto en RetryInfo.retryDelay
 * ("38.779069383s", dentro del cuerpo) o en el header Retry-After (segundos).
 * Devuelve 0 cuando no hay con qué esperar.
 */
function retryDelayMs(res, bodyText) {
  const header = res.headers?.get?.('retry-after');
  const headerSec = Number(header);
  if (header && Number.isFinite(headerSec) && headerSec > 0) {
    return Math.min(headerSec * 1000, RETRY_DELAY_CAP_MS);
  }
  const m = /"retryDelay"\s*:\s*"?([0-9]+(?:\.[0-9]+)?)s?/.exec(String(bodyText || ''));
  if (!m) return 0;
  // Piso de 250 ms: un delay chico no nos sirve si de todos modos no entra
  // en la ventana; techo de 45 s para no colgar el request de preguntas.
  return Math.min(Math.max(Number(m[1]) * 1000, 250), RETRY_DELAY_CAP_MS);
}

/**
 * Elige el modelo según el tier del call.
 *
 * La cuota free de Gemini es POR MODELO, no global: gemini-3.6-flash da
 * 20 req/día y gemini-3.5-flash-lite da 500 req/día, en buckets separados.
 * Así que el pipeline reparte: 'main' (calidad) va al modelo caro y
 * 'default' (volumen: chunks, condensado, mindmap, preguntas) al barato.
 *
 * Si no hay tier específico configurado, ambos caen a LLM_MODEL — comportamiento
 * idéntico al anterior para quien no setee las variables nuevas.
 */
function modelForTier(baseModel, tier) {
  const specific = tier === 'main' ? process.env.LLM_MODEL_MAIN : process.env.LLM_MODEL_BULK;
  const chosen = (specific || '').trim() || baseModel;
  return chosen;
}

/** Resuelve el proveedor actual. Lanza si falta la clave. */
function resolveProvider(tier = 'default', { forceGroq = false } = {}) {
  const explicit = forceGroq ? 'groq' : (process.env.LLM_PROVIDER || '').trim().toLowerCase();
  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
  const groqKey = (process.env.OPENAI_API_KEY || '').trim();

  let provider = explicit;
  if (!provider) provider = geminiKey ? 'gemini' : 'groq';

  if (provider === 'gemini') {
    if (!geminiKey) throw new Error('Falta GEMINI_API_KEY (o setee LLM_PROVIDER=groq con OPENAI_API_KEY)');
    const base = (process.env.LLM_MODEL || 'gemini-2.5-flash').trim();
    return {
      name: 'gemini',
      baseUrl: (process.env.LLM_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/$/, ''),
      key: geminiKey,
      model: modelForTier(base, tier),
      maxTokensField: 'max_tokens',
      paced: false,
    };
  }
  if (provider !== 'groq') {
    throw new Error(`LLM_PROVIDER desconocido: "${provider}" (use "gemini" o "groq")`);
  }
  if (!groqKey) throw new Error('Falta OPENAI_API_KEY (o setee LLM_PROVIDER=gemini con GEMINI_API_KEY)');
  // En el fallback desde Gemini los tiers traen nombres de modelo de Gemini
  // (configs mixtas): se usa LLM_MODEL_GROQ (o el default de Groq), sin tiers.
  if (forceGroq) {
    return {
      name: 'groq',
      baseUrl: (process.env.LLM_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, ''),
      key: groqKey,
      model: (process.env.LLM_MODEL_GROQ || 'openai/gpt-oss-120b').trim(),
      maxTokensField: 'max_completion_tokens',
      paced: true,
    };
  }
  const base = (process.env.LLM_MODEL || process.env.CHAT_MODEL || 'openai/gpt-oss-120b').trim();
  return {
    name: 'groq',
    baseUrl: (process.env.LLM_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, ''),
    key: groqKey,
    model: modelForTier(base, tier),
    maxTokensField: 'max_completion_tokens',
    paced: true,
  };
}

/** ¿Hay un proveedor LLM configurado? (para chequeos de endpoints) */
export function llmAvailable() {
  try {
    resolveProvider();
    return true;
  } catch {
    return false;
  }
}

/** Info para GET /health. */
export function llmInfo() {
  try {
    const p = resolveProvider('default');
    const main = resolveProvider('main');
    return {
      ok: true,
      provider: p.name,
      model: p.model,
      // Modelo 'main' (sólo el call final del resumen) cuando difiere del
      // bulk: permite verificar en /health que el enrutamiento por cuota
      // está activo sin mirar el .env.
      ...(main.model !== p.model ? { modelMain: main.model } : {}),
    };
  } catch (e) {
    return { ok: false, provider: null, model: null, error: e.message };
  }
}

// Estados de Gemini que activan el fallback a Groq: cuota agotada (429) o
// indisponibilidad transitoria del modelo (502/503/504 — "high demand").
// Un500 queda fuera: puede ser un error de nuestro request y el fallback lo
// enmascararía.
const FALLBACK_STATUSES = [429, 502, 503, 504];

/**
 * Chat completion multi-proveedor. Misma firma que el openaiChat anterior:
 * devuelve el string de content.
 *
 * `tier`: 'main' (calidad — resumen final) o 'default' (volumen). Ver
 * modelForTier(): controla qué modelo responde según la cuota free por modelo.
 *
 * Fallback: en modo auto, si Gemini responde con un estado de
 * [FALLBACK_STATUSES] tras agotar sus reintentos, el call se reenvía a
 * Groq — cuota y disponibilidad independientes. Excepción: si el pedido no
 * entra en el presupuesto TPM de Groq (el pacer lo rechazaría sin salir),
 * se propaga el error real — quien reintenta es el runner de jobs, con su
 * backoff. Con LLM_PROVIDER explícito no se salta: el proveedor es una
 * decisión de config.
 */
export async function chat(messages, { json = false, maxTokens = 3000, tier = 'default' } = {}) {
  const primary = resolveProvider(tier);
  try {
    return await chatWith(primary, messages, { json, maxTokens });
  } catch (e) {
    const explicit = (process.env.LLM_PROVIDER || '').trim().toLowerCase();
    const groqKey = (process.env.OPENAI_API_KEY || '').trim();
    // Mismo cálculo que usa paceGroq: si no entra, el fallback moriría en
    // el pacer de Groq sin aportar nada (pedido de18k tokens, p. ej. el
    // resumen final de una clase larga — la cuota de Groq no lo absorbe).
    const estimated = estimateMessagesTokens(messages) + maxTokens;
    const fallbackOk = !explicit && !!groqKey && estimated <= TPM_BUDGET;
    if (primary.name === 'gemini' && FALLBACK_STATUSES.includes(e.status) && fallbackOk) {
      const fallback = resolveProvider(tier, { forceGroq: true });
      return await chatWith(fallback, messages, { json, maxTokens });
    }
    throw e;
  }
}

async function chatWith(p, messages, { json = false, maxTokens = 3000 } = {}) {
  const body = {
    model: p.model,
    messages,
    [p.maxTokensField]: maxTokens,
    ...(json ? { response_format: { type: 'json_object' } } : {}),
    // Gemini cuenta los tokens de pensamiento dentro de max_tokens: con el
    // presupuesto por defecto el corte llega a truncar la respuesta visible
    // entera (resumen de71 min guardado en643 chars a mitad de frase).
    ...(p.name === 'gemini' ? { reasoning_effort: 'low' } : {}),
  };

  const timeoutMs = Number(process.env.LLM_TIMEOUT_MS || 150_000);
  for (let attempt = 0; ; attempt++) {
    // El pacer corre en cada intento: un retry también es un pedido y consume
    // lugar de la misma ventana de un minuto.
    if (p.paced) await paceGroq(messages, maxTokens);
    if (p.name === 'gemini') await paceRpm();

    let res;
    try {
      res = await fetch(`${p.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      const err = new Error(
        timedOut ? `AI chat: timeout tras ${timeoutMs} ms` : `AI chat: ${e.message}`,
      );
      err.upstream = true;
      throw err;
    }
    if (res.ok) {
      const j = await res.json();
      return j.choices[0].message.content;
    }
    const bodyText = await res.text();
    const waitMs = res.status === 429 ? retryDelayMs(res, bodyText) : 0;
    if (waitMs > 0 && attempt < RETRY_AFTER_ATTEMPTS) {
      // El proveedor nos dijo cuánto esperar: esperamos y volvemos a mandar.
      await sleep(waitMs);
      continue;
    }
    const err = new Error(`AI chat error: ${res.status} ${bodyText}`);
    err.status = res.status;
    throw err;
  }
}
