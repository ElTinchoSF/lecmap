// Tests del adaptador LLM (S5 de odd/tasks/beta-infra-oracle.md).
// Red con fetch mockeado: verifica URL, auth, modelo y parámetros por
// proveedor, y que el pacer TPM solo aplique a Groq.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const llm = await import('../src/llm.js');

let calls;
let envBackup;

function mockFetchOk(content = 'respuesta-ok') {
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content } }] }),
    };
  };
}

beforeEach(() => {
  calls = [];
  envBackup = { ...process.env };
  // Limpio cualquier resto de entorno de otros tests.
  delete process.env.LLM_PROVIDER;
  delete process.env.GEMINI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.LLM_MODEL;
  delete process.env.LLM_MODEL_MAIN;
  delete process.env.LLM_MODEL_BULK;
  delete process.env.LLM_MODEL_GROQ;
  delete process.env.LLM_BASE_URL;
  delete process.env.RPM_WINDOW_MS;
  // Por defecto el pacer RPM apagado: los tests que no lo estudian no deben
  // esperar 60 s de ventana por compartir el mismo contador de llamadas.
  process.env.GEMINI_RPM = '0';
});

afterEach(() => {
  process.env = { ...envBackup };
  globalThis.fetch = undefined;
});

test('gemini: endpoint, Bearer, max_tokens (no max_completion_tokens)', async () => {
  process.env.LLM_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'gkey-123';
  mockFetchOk();

  const out = await llm.chat([{ role: 'user', content: 'hola' }], { maxTokens: 500 });

  assert.equal(out, 'respuesta-ok');
  assert.equal(calls.length, 1);
  assert.ok(
    calls[0].url.startsWith('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'),
    `endpoint gemini incorrecto: ${calls[0].url}`,
  );
  assert.equal(calls[0].options.headers.Authorization, 'Bearer gkey-123');
  assert.equal(calls[0].body.model, 'gemini-2.5-flash');
  assert.equal(calls[0].body.max_tokens, 500);
  assert.equal(calls[0].body.max_completion_tokens, undefined);
  // Los tokens de pensamiento consumen max_tokens: sin reasoning_effort bajo,
  // el corte trunca la respuesta visible (bug: resumen de71 min en643 chars).
  assert.equal(calls[0].body.reasoning_effort, 'low');
});

test('gemini: flag json agrega response_format', async () => {
  process.env.LLM_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'gkey-123';
  mockFetchOk('{"a":1}');

  await llm.chat([{ role: 'user', content: 'dame json' }], { json: true });

  assert.deepEqual(calls[0].body.response_format, { type: 'json_object' });
});

test('gemini: sin pacer — mensajes enormes pasan sin esperar ni lanzar', async () => {
  process.env.LLM_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'gkey-123';
  mockFetchOk();

  // Mucho mayor que TPM_BUDGET de Groq (7000): con pacer lanzaría error.
  const huge = 'x'.repeat(100_000);
  const start = Date.now();
  await llm.chat([{ role: 'user', content: huge }], { maxTokens: 100 });
  assert.ok(Date.now() - start < 500, 'gemini no debe esperar por pacer');
  assert.equal(calls.length, 1);
});

test('gemini: sin clave lanza error claro', async () => {
  process.env.LLM_PROVIDER = 'gemini';
  delete process.env.GEMINI_API_KEY;
  await assert.rejects(
    () => llm.chat([{ role: 'user', content: 'x' }]),
    /GEMINI_API_KEY/,
  );
});

test('groq: endpoint por defecto, max_completion_tokens, modelo actual', async () => {
  process.env.LLM_PROVIDER = 'groq';
  process.env.OPENAI_API_KEY = 'gsk-test';
  mockFetchOk();

  await llm.chat([{ role: 'user', content: 'hola' }], { maxTokens: 700 });

  assert.ok(calls[0].url.startsWith('https://api.groq.com/openai/v1/chat/completions'));
  assert.equal(calls[0].options.headers.Authorization, 'Bearer gsk-test');
  assert.equal(calls[0].body.model, 'openai/gpt-oss-120b');
  assert.equal(calls[0].body.max_completion_tokens, 700);
  assert.equal(calls[0].body.reasoning_effort, undefined);
});

test('groq: mensaje sobre el presupuesto TPM lanza sin llamar al API', async () => {
  process.env.LLM_PROVIDER = 'groq';
  process.env.OPENAI_API_KEY = 'gsk-test';
  mockFetchOk();

  // ~80k chars / 3.5 ≈ 23k tokens > TPM_BUDGET (7000).
  const huge = 'x'.repeat(80_000);
  await assert.rejects(
    () => llm.chat([{ role: 'user', content: huge }], { maxTokens: 3000 }),
    /demasiado grande/,
  );
  assert.equal(calls.length, 0, 'no debe llamar al API si excede el presupuesto');
});

test('groq: error HTTP se propaga con status', async () => {
  process.env.LLM_PROVIDER = 'groq';
  process.env.OPENAI_API_KEY = 'gsk-test';
  globalThis.fetch = async () => ({
    ok: false,
    status: 429,
    text: async () => 'rate limited',
  });

  await assert.rejects(
    () => llm.chat([{ role: 'user', content: 'hola' }]),
    /429/,
  );
});

test('auto-detección: con GEMINI_API_KEY y sin LLM_PROVIDER elige gemini', async () => {
  delete process.env.LLM_PROVIDER;
  process.env.GEMINI_API_KEY = 'gkey-auto';
  mockFetchOk();

  await llm.chat([{ role: 'user', content: 'hola' }]);

  assert.ok(calls[0].url.includes('generativelanguage.googleapis.com'));
});

test('auto-detección: sin gemini y con OPENAI_API_KEY elige groq', async () => {
  delete process.env.LLM_PROVIDER;
  delete process.env.GEMINI_API_KEY;
  process.env.OPENAI_API_KEY = 'gsk-auto';
  mockFetchOk();

  await llm.chat([{ role: 'user', content: 'hola' }]);

  assert.ok(calls[0].url.includes('api.groq.com'));
});

// --- Enrutamiento por tier (cuota free de Gemini es POR MODELO) -------------
// gemini-3.6-flash: 20 RPD · gemini-3.5-flash-lite: 500 RPD. El resumen final
// va al modelo caro (calidad/longitud) y todo lo demás al barato (volumen).

test('tier main usa LLM_MODEL_MAIN; tier default usa LLM_MODEL_BULK', async () => {
  process.env.LLM_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'gkey-123';
  process.env.LLM_MODEL = 'modelo-base';
  process.env.LLM_MODEL_MAIN = 'modelo-caro';
  process.env.LLM_MODEL_BULK = 'modelo-barato';
  mockFetchOk();

  await llm.chat([{ role: 'user', content: 'a' }], { tier: 'main' });
  await llm.chat([{ role: 'user', content: 'b' }], { tier: 'default' });

  assert.equal(calls[0].body.model, 'modelo-caro');
  assert.equal(calls[1].body.model, 'modelo-barato');
});

test('sin LLM_MODEL_MAIN/BULK ambos tiers caen a LLM_MODEL (retrocompatible)', async () => {
  process.env.LLM_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'gkey-123';
  process.env.LLM_MODEL = 'modelo-unico';
  delete process.env.LLM_MODEL_MAIN;
  delete process.env.LLM_MODEL_BULK;
  mockFetchOk();

  await llm.chat([{ role: 'user', content: 'a' }], { tier: 'main' });
  await llm.chat([{ role: 'user', content: 'b' }], { tier: 'default' });

  assert.equal(calls[0].body.model, 'modelo-unico');
  assert.equal(calls[1].body.model, 'modelo-unico');
});

test('tier default sin LLM_MODEL_BULK no rompe y usa el modelo del proveedor', async () => {
  process.env.LLM_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'gkey-123';
  delete process.env.LLM_MODEL;
  delete process.env.LLM_MODEL_MAIN;
  delete process.env.LLM_MODEL_BULK;
  mockFetchOk();

  await llm.chat([{ role: 'user', content: 'hola' }], { tier: 'default' });

  assert.equal(calls[0].body.model, 'gemini-2.5-flash');
});

test('tier main conserva reasoning_effort low (Gemini cuenta el thinking)', async () => {
  process.env.LLM_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'gkey-123';
  process.env.LLM_MODEL_MAIN = 'modelo-caro';
  mockFetchOk();

  await llm.chat([{ role: 'user', content: 'x' }], { tier: 'main', maxTokens: 4000 });

  assert.equal(calls[0].body.reasoning_effort, 'low');
  assert.equal(calls[0].body.max_tokens, 4000);
});

test('tier aplica también en groq (LLM_MODEL_MAIN/BULK sobre su proveedor)', async () => {
  process.env.LLM_PROVIDER = 'groq';
  process.env.OPENAI_API_KEY = 'gsk-test';
  process.env.LLM_MODEL_MAIN = 'groq/caro';
  process.env.LLM_MODEL_BULK = 'groq/barato';
  mockFetchOk();

  // maxTokens chico: el pacer de groq comparte ventana entre tests y con
  // presupuestos grandes esperaría hasta 60 s sin aportar nada a este caso.
  await llm.chat([{ role: 'user', content: 'a' }], { tier: 'main', maxTokens: 10 });
  await llm.chat([{ role: 'user', content: 'b' }], { tier: 'default', maxTokens: 10 });

  assert.equal(calls[0].body.model, 'groq/caro');
  assert.equal(calls[1].body.model, 'groq/barato');
  assert.equal(calls[0].body.max_completion_tokens, 10);
  assert.equal(calls[1].body.max_completion_tokens, 10);
});

// --- Pacer RPM de Gemini (free tier: 15 req/min por modelo) -----------------
// NO es un pacer de tokens: el muro que corta a LecMap es un CONTADOR de
// pedidos por minuto. Un pacer de TPM no lo alcanzaría nunca porque cada
// chunk son pocos miles de tokens y la ventana siempre tiene lugar.

test('gemini: el pacer RPM espera cuando la ventana llena (techo configurable)', async () => {
  process.env.LLM_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'gkey-123';
  process.env.GEMINI_RPM = '2';
  process.env.RPM_WINDOW_MS = '300';
  mockFetchOk();

  // Espero a que envejezcan las llamadas de los tests anteriores en la
  // ventana compartida del módulo, para medir sólo este bloque.
  await new Promise((r) => setTimeout(r, 350));

  const start = Date.now();
  await llm.chat([{ role: 'user', content: 'a' }]);
  await llm.chat([{ role: 'user', content: 'b' }]);
  await llm.chat([{ role: 'user', content: 'c' }]);
  const elapsed = Date.now() - start;

  assert.equal(calls.length, 3, 'los tres pedidos deben salir');
  assert.ok(
    elapsed >= 250,
    `el 3er pedido (techo 2/min) debía esperar la ventana; tardó ${elapsed} ms`,
  );
});

test('gemini: 429 con retryDelay de Google espera ese tiempo y reintenta', async () => {
  process.env.LLM_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'gkey-123';
  let attempt = 0;
  globalThis.fetch = async (url, options) => {
    attempt += 1;
    calls.push({ url, options, body: JSON.parse(options.body) });
    if (attempt === 1) {
      return {
        ok: false,
        status: 429,
        text: async () => JSON.stringify([
          {
            error: {
              code: 429,
              status: 'RESOURCE_EXHAUSTED',
              details: [{ retryDelay: '0.3s' }],
            },
          },
        ]),
      };
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok-tras-retry' } }] }) };
  };

  const start = Date.now();
  const out = await llm.chat([{ role: 'user', content: 'hola' }]);
  const elapsed = Date.now() - start;

  assert.equal(out, 'ok-tras-retry');
  assert.equal(calls.length, 2, 'debe reintentar una vez tras esperar');
  assert.ok(elapsed >= 250, `debe honrar el retryDelay de Google; esperó ${elapsed} ms`);
});

test('gemini: 429 sin retryDelay se propaga sin reintentar (sin esperas ciegas)', async () => {
  process.env.LLM_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'gkey-123';
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: false,
      status: 429,
      text: async () => 'rate limited, sin delay declarado',
    };
  };

  await assert.rejects(() => llm.chat([{ role: 'user', content: 'hola' }]), /429/);
  assert.equal(calls.length, 1, 'sin retryDelay no hay con qué esperar: un solo intento');
});

// --- Fallback a Groq ante cuota diaria agotada de Gemini --------------------
// En modo auto (sin LLM_PROVIDER explícito) un 429 de Gemini que sobrevive a
// los reintentos cae a Groq: su cuota es independiente de la de Google. Con
// LLM_PROVIDER explícito NO se salta — el proveedor es una decisión de config.

function mockGemini429ThenGroqOk() {
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    if (url.includes('generativelanguage')) {
      return { ok: false, status: 429, text: async () => 'cuota diaria agotada' };
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'desde-groq' } }] }) };
  };
}

test('fallback: gemini 429 persistente → el call sale por Groq', async () => {
  delete process.env.LLM_PROVIDER;
  process.env.GEMINI_API_KEY = 'gkey-123';
  process.env.OPENAI_API_KEY = 'gsk-fb';
  mockGemini429ThenGroqOk();

  const out = await llm.chat([{ role: 'user', content: 'hola' }], { maxTokens: 10 });

  assert.equal(out, 'desde-groq');
  assert.equal(calls.length, 2, 'un intento a gemini y uno a groq');
  assert.ok(calls[0].url.includes('generativelanguage'), 'el primero debe ser gemini');
  assert.ok(calls[1].url.includes('api.groq.com'), 'el segundo debe ser groq');
  assert.equal(calls[1].options.headers.Authorization, 'Bearer gsk-fb');
  assert.equal(calls[1].body.max_completion_tokens, 10, 'groq usa max_completion_tokens');
  assert.equal(calls[1].body.reasoning_effort, undefined, 'reasoning_effort es de gemini');
});

test('fallback: sin OPENAI_API_KEY el 429 de gemini se propaga', async () => {
  delete process.env.LLM_PROVIDER;
  process.env.GEMINI_API_KEY = 'gkey-123';
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: false, status: 429, text: async () => 'cuota' };
  };

  await assert.rejects(
    () => llm.chat([{ role: 'user', content: 'x' }], { maxTokens: 10 }),
    /429/,
  );
  assert.equal(calls.length, 1, 'sin key de groq no hay adónde caer');
});

test('fallback: usa LLM_MODEL_GROQ y no los tiers con nombres de gemini', async () => {
  delete process.env.LLM_PROVIDER;
  process.env.GEMINI_API_KEY = 'gkey-123';
  process.env.OPENAI_API_KEY = 'gsk-fb';
  process.env.LLM_MODEL_MAIN = 'gemini-caro';
  process.env.LLM_MODEL_BULK = 'gemini-barato';
  process.env.LLM_MODEL_GROQ = 'groq-de-fallback';
  mockGemini429ThenGroqOk();

  await llm.chat([{ role: 'user', content: 'hola' }], { maxTokens: 10, tier: 'main' });

  assert.equal(calls[1].body.model, 'groq-de-fallback');
});

test('fallback: LLM_PROVIDER explícito no cambia de proveedor', async () => {
  process.env.LLM_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'gkey-123';
  process.env.OPENAI_API_KEY = 'gsk-fb';
  mockGemini429ThenGroqOk();

  await assert.rejects(
    () => llm.chat([{ role: 'user', content: 'hola' }], { maxTokens: 10 }),
    /429/,
  );
  assert.equal(calls.length, 1, 'con proveedor explícito no se intenta groq');
});

test('fallback: gemini 503 (alta demanda) también cae a Groq', async () => {
  delete process.env.LLM_PROVIDER;
  process.env.GEMINI_API_KEY = 'gkey-123';
  process.env.OPENAI_API_KEY = 'gsk-fb';
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    if (url.includes('generativelanguage')) {
      return {
        ok: false,
        status: 503,
        text: async () => JSON.stringify({
          error: { code: 503, message: 'This model is currently experiencing high demand.', status: 'UNAVAILABLE' },
        }),
      };
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'desde-groq' } }] }) };
  };

  const out = await llm.chat([{ role: 'user', content: 'hola' }], { maxTokens: 10 });

  assert.equal(out, 'desde-groq');
  assert.ok(calls[1].url.includes('api.groq.com'), 'el503 debe reenviarse a groq');
});

test('fallback: un500 de gemini NO cae a groq (puede ser error de nuestro request)', async () => {
  delete process.env.LLM_PROVIDER;
  process.env.GEMINI_API_KEY = 'gkey-123';
  process.env.OPENAI_API_KEY = 'gsk-fb';
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: false, status: 500, text: async () => 'internal error' };
  };

  await assert.rejects(
    () => llm.chat([{ role: 'user', content: 'hola' }], { maxTokens: 10 }),
    /500/,
  );
  assert.equal(calls.length, 1, 'el500 se propaga sin fallback');
});

test('fallback:503 de pedido GRANDE se propaga sin morir en el pacer de Groq', async () => {
  delete process.env.LLM_PROVIDER;
  process.env.GEMINI_API_KEY = 'gkey-123';
  process.env.OPENAI_API_KEY = 'gsk-fb';
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return { ok: false, status: 503, text: async () => 'high demand' };
  };

  // ~80k chars /3.5 ≈23k tokens > TPM_BUDGET (7000): el pacer de Groq lo
  // rechazaría sin salir, así que el fallback no sirve para este call — se
  // propaga el503 real y quien reintenta es el runner de jobs.
  const huge = 'x'.repeat(80_000);
  await assert.rejects(
    () => llm.chat([{ role: 'user', content: huge }], { maxTokens: 3000 }),
    /503/,
  );

  assert.ok(calls.every((c) => c.url.includes('generativelanguage')),
    'sin llamadas a groq: el pacer lo habría rechazado igual');
  assert.equal(calls.length, 1, 'un solo intento: el reintento lo hace el runner');
});
