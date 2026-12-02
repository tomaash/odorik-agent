import assert from 'node:assert/strict';
import test from 'node:test';
import { GeminiRestAgentModel, primaryAgentModel, fallbackAgentModel } from '../agent/gemini.js';
const input = { systemInstruction: 'Odpověz česky.', contents: [{ role: 'user' as const, parts: [{ text: 'Shrň hovor.' }] }], tools: [], toolMode: 'NONE' as const };
const success = () => new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Hotovo.' }] } }] }));
function harness(responses: Array<Response | Error>) {
  let now = 0;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const sleeps: number[] = [];
  const rt = { now: () => now, random: () => 0, cooldowns: new Map<string, number>(),
    sleep: async (ms: number) => { sleeps.push(ms); now += ms; },
    fetch: (async (url: string | URL | Request, init: RequestInit) => {
      calls.push({ url: String(url), init });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      if (!response) throw new Error('Unexpected request');
      return response;
    }) as typeof fetch };
  return { rt, calls, sleeps, advance: (ms: number) => { now += ms; } };
}
test('503 retries twice, then falls back with identical evidence and auth', async () => {
  const h = harness([new Response('overloaded', { status: 503 }), new Response('', { status: 503 }), new Response('', { status: 503 }), success()]);
  const model = new GeminiRestAgentModel('test-key', primaryAgentModel, h.rt);
  await model.generate(input);
  assert.deepEqual(h.sleeps, [1000, 2000]);
  assert.equal(h.calls.length, 4);
  assert.match(h.calls[3]!.url, new RegExp(fallbackAgentModel));
  assert.ok(h.calls.every(c => c.init.body === h.calls[0]!.init.body));
  assert.ok(h.calls.every(c => (c.init.headers as Record<string,string>)['x-goog-api-key'] === 'test-key'));
  assert.equal(model.lastModel, fallbackAgentModel);
  assert.equal(model.attempts.length, 4);
  assert.ok(h.rt.cooldowns.has(primaryAgentModel));
});
test('authentication errors are not retried or sent to fallback', async () => {
  const h = harness([new Response('{}', { status: 403 })]);
  await assert.rejects(new GeminiRestAgentModel('key', primaryAgentModel, h.rt).generate(input), /403/);
  assert.equal(h.calls.length, 1);
});
test('honors Retry-After and recovers on primary', async () => {
  const h = harness([new Response('{}', { status: 429, headers: { 'retry-after': '5' } }), success()]);
  await new GeminiRestAgentModel('key', primaryAgentModel, h.rt).generate(input);
  assert.deepEqual(h.sleeps, [5000]);
});
test('long Retry-After skips to fallback without exceeding budget', async () => {
  const h = harness([new Response('{}', { status: 429, headers: { 'retry-after': '120' } }), success()]);
  await new GeminiRestAgentModel('key', primaryAgentModel, h.rt).generate(input);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.sleeps, []);
});
test('cooldown skips primary until it expires', async () => {
  const h = harness([success(), success()]);
  h.rt.cooldowns.set(primaryAgentModel, 30_000);
  await new GeminiRestAgentModel('key', primaryAgentModel, h.rt).generate(input);
  assert.match(h.calls[0]!.url, new RegExp(fallbackAgentModel));
  h.advance(31_000);
  await new GeminiRestAgentModel('key', primaryAgentModel, h.rt).generate(input);
  assert.match(h.calls[1]!.url, new RegExp(primaryAgentModel));
});
test('deadline is shared across all turns', async () => {
  const h = harness([success()]);
  const model = new GeminiRestAgentModel('key', primaryAgentModel, h.rt);
  await model.generate(input);
  h.advance(100_001);
  await assert.rejects(model.generate(input), /unavailable/);
  assert.equal(h.calls.length, 1);
});
test('network timeouts are retried', async () => {
  const h = harness([new DOMException('timeout', 'TimeoutError'), success()]);
  await new GeminiRestAgentModel('key', primaryAgentModel, h.rt).generate(input);
  assert.equal(h.calls.length, 2);
});
