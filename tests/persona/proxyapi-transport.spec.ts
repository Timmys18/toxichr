import { test, expect } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AiConfigError, runAi } from "../../src/lib/ai/gateway";
import { reviewVacancy, VacancyAiError } from "../../src/lib/vacancy";

const fakeKey = "proxy-test-key";
const directKey = "direct-test-key";
const request = {
  stage: "grounding" as const,
  system: "Верни JSON.",
  user: "Синтетический текст.",
  model: "gpt-5.4-mini",
  reasoningEffort: "low" as const,
  maxTokens: 1200,
  jsonSchemaName: "nested_probe",
  jsonSchema: {
    type: "object", additionalProperties: false, required: ["items"],
    properties: { items: { type: "array", items: { type: "object", additionalProperties: false, required: ["ok"], properties: { ok: { type: "boolean" } } } } },
  },
};

async function withProxy<T>(run: (journal: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "toxichr-proxy-test-"));
  const journal = join(dir, "calls.jsonl");
  const names = ["AI_PROVIDER", "OPENAI_ROUTE", "PROXYAPI_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "AI_CALL_JOURNAL_FILE"] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const previousFetch = globalThis.fetch;
  process.env.AI_PROVIDER = "openai";
  process.env.OPENAI_ROUTE = "proxyapi";
  process.env.PROXYAPI_API_KEY = fakeKey;
  process.env.OPENAI_API_KEY = directKey;
  process.env.AI_CALL_JOURNAL_FILE = journal;
  delete process.env.OPENAI_BASE_URL;
  try { return await run(journal); }
  finally {
    globalThis.fetch = previousFetch;
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name];
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("ProxyAPI receives its own key, prefixed model and strict nested schema", async () => withProxy(async journal => {
  let called = 0;
  globalThis.fetch = async (input, init) => {
    called++;
    expect(String(input)).toBe("https://api.proxyapi.ru/v1/chat/completions");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${fakeKey}`);
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe("openai/gpt-5.4-mini");
    expect(body.max_completion_tokens).toBe(1200);
    expect(body.reasoning_effort).toBe("low");
    expect(body.max_tokens).toBeUndefined();
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.response_format.json_schema.schema.properties.items.items.properties.ok.type).toBe("boolean");
    return new Response(JSON.stringify({ model: body.model, choices: [{ message: { content: '{"items":[{"ok":true}]}' }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } }), { status: 200, headers: { "x-request-id": "proxy-request-1" } });
  };
  const response = await runAi(request);
  expect(called).toBe(1);
  expect(response.model).toBe("gpt-5.4-mini");
  expect(response.returnedModel).toBe("openai/gpt-5.4-mini");
  expect(response.route).toBe("proxyapi");
  expect(response.requestId).toBe("proxy-request-1");
  expect(response.tokensIn).toBe(100);
  expect(response.tokensOut).toBe(20);
  expect(response.cost).toBeUndefined();
  expect(response.costStatus).toBe("unknown");
  const events = readFileSync(journal, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(events.map((event) => event.status)).toEqual(["STARTED", "COMPLETED"]);
  expect(events[1].route).toBe("proxyapi");
  expect(events[1].returnedModel).toBe("openai/gpt-5.4-mini");
  expect(events[1].costStatus).toBe("unknown");
  expect(readFileSync(journal, "utf8")).not.toContain(fakeKey);
  expect(readFileSync(journal, "utf8")).not.toContain(directKey);
}));

test("gpt-6 author keeps reasoning parameters after ProxyAPI prefix", async () => withProxy(async () => {
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe("openai/gpt-6.1-sol");
    expect(body.reasoning_effort).toBe("low");
    expect(body.max_completion_tokens).toBe(3000);
    expect(body.temperature).toBeUndefined();
    return new Response(JSON.stringify({ model: body.model, choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
  };
  await runAi({ ...request, model: "gpt-6.1-sol", reasoningEffort: "minimal", maxTokens: 3000 });
}));

for (const [status, expected] of [
  [401, "ключ"], [402, "средств"], [403, "доступ"], [404, "модель"], [429, "ограничил"],
] as const) {
  test(`HTTP ${status} is safe, classified and journaled`, async () => withProxy(async journal => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(JSON.stringify({ detail: status === 402 ? "Insufficient balance to run this request." : "Provider failed" }), { status, headers: { "x-request-id": `req-${status}` } });
    };
    let error: Error | undefined;
    try { await runAi(request); } catch (caught) { error = caught as Error; }
    expect(calls).toBe(1);
    expect(error?.message.toLowerCase()).toContain(expected);
    expect(error instanceof AiConfigError).toBe(status !== 429);
    const finish = JSON.parse(readFileSync(journal, "utf8").trim().split("\n")[1]);
    expect(finish.status).toBe("ERROR");
    expect(finish.httpStatus).toBe(status);
    expect(finish.requestId).toBe(`req-${status}`);
    expect(finish.costStatus).toBe("unknown");
  }));
}

test("direct route cannot forward an OpenAI key to ProxyAPI", async () => withProxy(async () => {
  process.env.OPENAI_ROUTE = "direct";
  process.env.OPENAI_BASE_URL = "https://api.proxyapi.ru/v1";
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error("should not call"); };
  await expect(runAi(request)).rejects.toBeInstanceOf(AiConfigError);
  expect(called).toBe(false);
}));

test("direct OpenAI route still uses the direct key and USD estimate", async () => withProxy(async () => {
  process.env.OPENAI_ROUTE = "direct";
  globalThis.fetch = async (input, init) => {
    expect(String(input)).toBe("https://api.openai.com/v1/chat/completions");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${directKey}`);
    expect(JSON.parse(String(init?.body)).model).toBe("gpt-5.4-mini");
    return new Response(JSON.stringify({ model: "gpt-5.4-mini", choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } }), { status: 200 });
  };
  const response = await runAi(request);
  expect(response.route).toBe("direct");
  expect(response.cost?.currency).toBe("USD");
  expect(response.costStatus).toBe("estimated");
}));

test("missing ProxyAPI key fails before a paid request", async () => withProxy(async () => {
  delete process.env.PROXYAPI_API_KEY;
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error("should not call"); };
  await expect(runAi(request)).rejects.toThrow("PROXYAPI_API_KEY");
  expect(called).toBe(false);
}));

test("vacancy flow does not repeat a ProxyAPI balance failure", async () => withProxy(async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ detail: "Insufficient balance to run this request." }), { status: 402 });
  };
  let error: VacancyAiError | undefined;
  try { await reviewVacancy({ vacancyText: "Менеджер продукта отвечает за запуск цифрового сервиса, интервью с клиентами, планирование релизов и согласование требований с командой разработки." }); }
  catch (caught) { error = caught as VacancyAiError; }
  expect(error).toBeInstanceOf(VacancyAiError);
  expect(error?.reason).toBe("config_error");
  expect(calls).toBe(1);
}));
