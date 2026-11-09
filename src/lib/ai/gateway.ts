import { randomUUID } from "node:crypto";
import { journalStart, journalFinish } from "./call-journal";
import { aiCallContext } from "./call-context";
import { recordCalibrationAiCall } from "@/lib/ai/calibration-audit";

/**
 * AI Gateway. Без ключа выбранного провайдера анализ не притворяется «живым».
 */

export type AiStage =
  | "extract"
  | "classify"
  | "evidence"
  | "score"
  | "persona"
  | "grounding"
  | "anti_generic"
  | "vacancy"
  | "vacancy_match";

export type AiProvider = "openai" | "anthropic" | "yandex";

export type AiRequest = {
  stage: AiStage;
  system: string;
  user: string;
  jsonSchemaName?: string;
  /** JSON Schema для strict Structured Outputs у OpenAI. */
  jsonSchema?: Record<string, unknown>;
  /** 0–1: аналитические этапы низкая, персона — высокая */
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high";
  /** Модель на этот вызов (аналитике — быстрая mini, персоне — сильная) */
  model?: string;
};

export type AiResponse = {
  provider: AiProvider;
  model: string;
  route?: "direct" | "proxyapi";
  returnedModel?: string;
  costStatus?: "estimated" | "unknown";
  content: string;
  usageKnown?: boolean;
  rawUsage?: Record<string, unknown>;
  requestId?: string;
  tokensIn: number;
  tokensOut: number;
  /** Валюта провайдера; новое поле для корректной телеметрии. */
  cost?: { amount: number; currency: "USD" | "RUB" };
  /** @deprecated Совместимость со старой телеметрией до её миграции на cost. */
  costUsd: number;
};

export class AiConfigError extends Error {
  constructor(message: string, public readonly aiFailure?: AiFailureMetadata) {
    super(message);
    this.name = "AiConfigError";
  }
}

export type AiFailureMetadata = {
  route?: "direct" | "proxyapi";
  requestedModel?: string;
  requestId?: string;
  httpStatus?: number;
  errorCode?: string;
};

class AiHttpError extends Error {
  constructor(message: string, public readonly aiFailure: AiFailureMetadata) {
    super(message);
    this.name = "AiHttpError";
  }
}

/** Explicit route; an OpenAI key is never sent to ProxyAPI. */
export function resolveOpenAiRoute(): "direct" | "proxyapi" {
  const route = (process.env.OPENAI_ROUTE ?? "direct").trim().toLowerCase();
  if (route === "direct" || route === "proxyapi") return route;
  throw new AiConfigError("OPENAI_ROUTE должен быть direct или proxyapi.");
}

function openAiConnection() {
  const route = resolveOpenAiRoute();
  if (route === "proxyapi") return {
    route,
    base: "https://api.proxyapi.ru/v1",
    key: process.env.PROXYAPI_API_KEY?.trim(),
  };
  const base = (process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
  if (base !== "https://api.openai.com/v1") {
    throw new AiConfigError("Прямой OPENAI_BASE_URL должен указывать на https://api.openai.com/v1.");
  }
  return { route, base, key: process.env.OPENAI_API_KEY?.trim() };
}

export class AiTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiTimeoutError";
  }
}

/** Explicit Yandex routing only. Never forward a secret to an arbitrary URL. */
export function yandexBaseUrl(): string {
  const base = (process.env.YANDEX_AI_BASE_URL?.trim() || "https://ai.api.cloud.yandex.net/v1").replace(/\/+$/, "");
  if (base !== "https://ai.api.cloud.yandex.net/v1" && base !== "https://llm.api.cloud.yandex.net/v1") {
    throw new AiConfigError("YANDEX_AI_BASE_URL должен указывать на один из двух разрешённых HTTPS-адресов Yandex AI Studio.");
  }
  return base;
}

function hasOpenAiKey(): boolean {
  return Boolean(openAiConnection().key);
}

function hasAnthropicKey(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY?.trim());
}

function hasYandexCredentials(): boolean {
  return Boolean(
    process.env.YANDEX_AI_API_KEY?.trim() &&
    process.env.YANDEX_AI_FOLDER_ID?.trim(),
  );
}

/** YandexGPT may put literal line breaks inside JSON strings even with json_schema. */
export function normalizeYandexJsonContent(content: string): string {
  try { JSON.parse(content); return content; } catch { /* Repair only control characters in strings. */ }
  let inString = false;
  let escaped = false;
  let repaired = "";
  for (const char of content) {
    if (escaped) {
      repaired += char;
      escaped = false;
    } else if (char === "\\" && inString) {
      repaired += char;
      escaped = true;
    } else if (char === '"') {
      repaired += char;
      inString = !inString;
    } else if (inString && char.charCodeAt(0) < 32) {
      repaired += JSON.stringify(char).slice(1, -1);
    } else {
      repaired += char;
    }
  }
  JSON.parse(repaired);
  return repaired;
}

/** Какой провайдер выбран. По умолчанию — OpenAI для обратной совместимости. */
export function resolveProvider(): AiProvider {
  const configured = (process.env.AI_PROVIDER ?? "openai").trim().toLowerCase();
  if (configured === "openai") return "openai";
  if (configured === "anthropic") return "anthropic";
  if (configured === "yandex") return "yandex";
  throw new AiConfigError(
    `Неизвестный AI_PROVIDER: ${configured || "<пусто>"}. Разрешены openai, anthropic, yandex или mock.`,
  );
}

export function aiLiveEnabled(): boolean {
  if (aiMockEnabled()) return false;
  const provider = resolveProvider();
  if (provider === "openai") return hasOpenAiKey();
  if (provider === "anthropic") return hasAnthropicKey();
  return hasYandexCredentials();
}

/** Локальный честный режим для разработки и smoke-тестов без внешнего AI. */
export function aiMockEnabled(): boolean {
  return (process.env.AI_PROVIDER ?? "").trim().toLowerCase() === "mock";
}

/** Понятная ошибка, если ключа нет. */
export function assertAiReady(): void {
  const provider = resolveProvider();
  if (provider === "openai" && !hasOpenAiKey()) {
    const route = resolveOpenAiRoute();
    throw new AiConfigError(
      route === "proxyapi"
        ? "Нужен ключ ProxyAPI: добавь PROXYAPI_API_KEY в защищённые настройки окружения и перезапусти сервер."
        : "Нужен ключ OpenAI API: добавь OPENAI_API_KEY в защищённые настройки окружения и перезапусти сервер.",
    );
  }
  if (provider === "anthropic" && !hasAnthropicKey()) {
    throw new AiConfigError(
      "Нужен ключ Anthropic: добавь ANTHROPIC_API_KEY в файл .env и перезапусти сервер.",
    );
  }
  if (provider === "yandex" && !hasYandexCredentials()) {
    throw new AiConfigError(
      "Для YandexGPT нужны YANDEX_AI_API_KEY и YANDEX_AI_FOLDER_ID в секретах окружения.",
    );
  }
}

const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS ?? "45000");

/** fetch с таймаутом: без него зависший вызов AI вешает весь разбор навсегда. */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  ms = AI_TIMEOUT_MS,
): Promise<Response> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (e) {
    const cause = e instanceof Error ? (e as Error & { cause?: unknown }).cause : undefined;
    const causeFields = cause instanceof Error ? cause as Error & { code?: unknown; errno?: unknown; syscall?: unknown } : undefined;
    let hostname = "unknown";
    try { hostname = new URL(url).hostname; } catch { /* Do not log an unparsed URL. */ }
    if (hostname === "ai.api.cloud.yandex.net" || hostname === "llm.api.cloud.yandex.net") {
      const safeString = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(value) ? value : undefined;
      const safeNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
      console.warn("[ai-network] Yandex request failed", JSON.stringify({
        hostname,
        elapsedMs: Date.now() - startedAt,
        errorName: e instanceof Error ? e.name : "UnknownError",
        message: e instanceof Error && e.name === "AbortError" ? "request_timeout" : "network_request_failed",
        causeName: causeFields?.name,
        code: safeString(causeFields?.code),
        errno: safeNumber(causeFields?.errno) ?? safeString(causeFields?.errno),
        syscall: safeString(causeFields?.syscall),
      }));
    }
    if (e instanceof Error && e.name === "AbortError") {
      throw new AiTimeoutError(
        `AI не ответил за ${Math.round(ms / 1000)}с. Попробуй ещё раз.`,
      );
    }
    throw new Error(
      "Не удалось связаться с AI. Попробуй ещё раз.",
    );
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAi(
  system: string,
  user: string,
  options?: { temperature?: number; maxTokens?: number; model?: string; jsonSchemaName?: string; jsonSchema?: Record<string, unknown>; timeoutMs?: number; reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" },
): Promise<AiResponse> {
  const configuredModel = options?.model ?? process.env.OPENAI_MODEL ?? "gpt-4o";
  const model = configuredModel.replace(/^openai\//, "");
  if (!/^gpt-[a-zA-Z0-9.-]+$/.test(model)) {
    throw new AiConfigError("Для OpenAI-конвейера нужна модель OpenAI с именем gpt-*.");
  }
  const { route, base, key } = openAiConnection();
  const wireModel = route === "proxyapi" ? `openai/${model}` : model;
  const res = await fetchWithTimeout(`${base}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: wireModel,
      ...(/^(gpt-5|gpt-6)/.test(model)
        ? { max_completion_tokens: options?.maxTokens ?? 4500, reasoning_effort: model.startsWith("gpt-6") && options?.reasoningEffort === "minimal" ? "low" : options?.reasoningEffort ?? "low", ...(model === "gpt-6.1-terra" && options?.reasoningEffort === "none" ? { temperature: options.temperature ?? 0.9 } : {}) }
        : { temperature: options?.temperature ?? 0.9, max_tokens: options?.maxTokens ?? 4500 }),
      response_format: options?.jsonSchema
        ? {
            type: "json_schema",
            json_schema: {
              name: options.jsonSchemaName ?? "toxichr_output",
              strict: true,
              schema: options.jsonSchema,
            },
          }
        : { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  }, options?.timeoutMs);

  if (!res.ok) {
    const requestId = res.headers.get("x-request-id") ?? undefined;
    const body = await res.text();
    let detail = "";
    let code = "";
    try {
      const parsed = JSON.parse(body) as { detail?: unknown; error?: { message?: unknown; code?: unknown } };
      detail = typeof parsed.detail === "string" ? parsed.detail : typeof parsed.error?.message === "string" ? parsed.error.message : "";
      code = typeof parsed.error?.code === "string" ? parsed.error.code : "";
    } catch { /* Never persist or expose an unparsed provider body. */ }
    const failure: AiFailureMetadata = {
      route, requestedModel: wireModel, requestId, httpStatus: res.status,
      errorCode: /^[a-zA-Z0-9_-]{1,64}$/.test(code) ? code : `http_${res.status}`,
    };
    if (route === "proxyapi") {
      if (res.status === 401) throw new AiConfigError("ProxyAPI не принял ключ. Проверь PROXYAPI_API_KEY.", failure);
      if (res.status === 402) throw new AiConfigError("ProxyAPI: недостаточно средств или исчерпан бюджет ключа.", failure);
      if (res.status === 403) throw new AiConfigError("ProxyAPI запретил доступ: проверь разрешённые модели, IP и эндпоинт ключа.", failure);
      if (res.status === 404 || /model not supported|model not found/i.test(detail)) {
        throw new AiConfigError(`ProxyAPI не предоставляет модель ${wireModel}.`, failure);
      }
      if (res.status === 400) throw new AiConfigError("ProxyAPI отклонил параметры запроса к модели.", failure);
      if (res.status === 429) throw new AiHttpError("ProxyAPI временно ограничил запросы. Попробуй позже.", failure);
      throw new AiHttpError(`ProxyAPI временно недоступен (HTTP ${res.status}).`, failure);
    }
    if (res.status === 401) {
      throw new AiConfigError(
        "Ключ OpenAI не принят. Проверь OPENAI_API_KEY на platform.openai.com.",
        failure,
      );
    }
    if (res.status === 403 && /country|region|territory/i.test(detail)) {
      throw new AiConfigError("OpenAI недоступен с выбранного сервера. Проверь размещение и доступ к OpenAI API.", failure);
    }
    if (res.status === 429) {
      throw new AiHttpError(
        "OpenAI временно ограничил запросы. Подожди минуту и попробуй снова.",
        failure,
      );
    }
    throw new AiHttpError(`OpenAI отклонил запрос (HTTP ${res.status}).`, failure);
  }

  let data: {
    choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
    model?: string;
    usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } };
  };
  try { data = await res.json(); }
  catch {
    throw new AiHttpError("AI вернул повреждённый ответ. Попробуй ещё раз.", {
      route, requestedModel: wireModel, requestId: res.headers.get("x-request-id") ?? undefined,
      errorCode: "invalid_response_json",
    });
  }

  const choice = data.choices?.[0];
  const content = choice?.message?.content?.trim();
  if (!content || choice?.finish_reason === "length" || choice?.finish_reason === "content_filter") {
    throw new AiHttpError("AI не вернул завершённый ответ. Попробуй ещё раз.", {
      route, requestedModel: wireModel, requestId: res.headers.get("x-request-id") ?? undefined,
      errorCode: !content ? "empty_content" : `finish_${choice?.finish_reason}`,
    });
  }
  const tokensIn = data.usage?.prompt_tokens ?? 0;
  const tokensOut = data.usage?.completion_tokens ?? 0;
  const usageKnown = Number.isFinite(data.usage?.prompt_tokens) && Number.isFinite(data.usage?.completion_tokens);
  // Standard text token rates; historical fallback remains for unlisted models.
  const rates: Record<string, [number, number, number]> = {
    "gpt-6.1-sol": [2, 0.1, 10], "gpt-6.1-terra": [1, 0.05, 5], "gpt-5.4-mini": [0.75, 0.075, 4.5],
    "gpt-5-mini": [0.25, 0.025, 2], "gpt-5-nano": [0.05, 0.005, 0.4],
  };
  const [inputRate, cachedRate, outputRate] = rates[model] ?? [2.5, 2.5, 10];
  const cached = Math.min(tokensIn, Math.max(0, data.usage?.prompt_tokens_details?.cached_tokens ?? 0));
  const cacheWrite = Math.min(tokensIn - cached, Math.max(0, data.usage?.prompt_tokens_details?.cache_write_tokens ?? 0));
  const cacheWritePremium = model.startsWith("gpt-6") ? cacheWrite * inputRate * 0.25 : 0;
  const costUsd = route === "direct" && usageKnown
    ? ((tokensIn - cached) * inputRate + cached * cachedRate + cacheWritePremium + tokensOut * outputRate) / 1_000_000
    : 0;

  return {
    provider: "openai",
    model,
    route,
    returnedModel: data.model,
    costStatus: route === "proxyapi" || !usageKnown ? "unknown" : "estimated",
    content,
    usageKnown,
    rawUsage: data.usage,
    requestId: res.headers.get("x-request-id") ?? undefined,
    tokensIn,
    tokensOut,
    cost: route === "direct" && usageKnown ? { amount: costUsd, currency: "USD" } : undefined,
    costUsd,
  };
}

async function callAnthropic(
  system: string,
  user: string,
  options?: { temperature?: number; maxTokens?: number },
): Promise<AiResponse> {
  const model = process.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-20250514";
  const res = await fetchWithTimeout("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": process.env.ANTHROPIC_API_KEY!.trim(),
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_tokens: options?.maxTokens ?? 4096,
      temperature: options?.temperature ?? 0.7,
      system,
      messages: [
        {
          role: "user",
          content: `${user}\n\nОтветь только валидным JSON.`,
        },
      ],
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    if (res.status === 401) {
      throw new AiConfigError(
        "Ключ Anthropic не принят. Проверь ANTHROPIC_API_KEY.",
      );
    }
    throw new Error(`Anthropic ${res.status}: ${err.slice(0, 240)}`);
  }

  const data = (await res.json()) as {
    content?: Array<{ type?: string; text?: string }>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };

  const text =
    data.content?.find((c) => c.type === "text")?.text ??
    data.content?.[0]?.text ??
    "{}";
  const tokensIn = data.usage?.input_tokens ?? 0;
  const tokensOut = data.usage?.output_tokens ?? 0;

  return {
    provider: "anthropic",
    model,
    content: text,
    tokensIn,
    tokensOut,
    cost: { amount: tokensIn * 0.000003 + tokensOut * 0.000015, currency: "USD" },
    costUsd: tokensIn * 0.000003 + tokensOut * 0.000015,
  };
}

async function callYandex(
  system: string,
  user: string,
  options?: { temperature?: number; maxTokens?: number; jsonSchemaName?: string; jsonSchema?: Record<string, unknown>; timeoutMs?: number },
): Promise<AiResponse> {
  const folderId = process.env.YANDEX_AI_FOLDER_ID!.trim();
  const model = `gpt://${folderId}/yandexgpt-5.1`;
  const res = await fetchWithTimeout(`${yandexBaseUrl()}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Api-Key ${process.env.YANDEX_AI_API_KEY!.trim()}`,
      "Content-Type": "application/json",
      "OpenAI-Project": folderId,
      "x-data-logging-enabled": "false",
    },
    body: JSON.stringify({
      model,
      temperature: options?.temperature ?? 0.3,
      max_tokens: options?.maxTokens ?? 4500,
      stream: false,
      response_format: options?.jsonSchema
        ? {
            type: "json_schema",
            json_schema: {
              name: options.jsonSchemaName ?? "toxichr_output",
              // Синтетический live-smoke подтвердил strict для Pro 5.1,
              // включая полную схему профессиональной оценки.
              strict: true,
              schema: options.jsonSchema,
            },
          }
        : { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  }, options?.timeoutMs);

  if (!res.ok) {
    const err = await res.text();
    if (res.status === 401 || res.status === 403) {
      throw new AiConfigError(
        "Yandex AI Studio не принял ключ или у сервисного аккаунта нет роли ai.languageModels.user.",
      );
    }
    if (res.status === 429) {
      throw new Error("Yandex AI Studio временно ограничил запросы. Попробуй ещё раз позже.");
    }
    throw new Error(`Yandex AI Studio ${res.status}: ${err.slice(0, 240)}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const choice = data.choices?.[0];
  const content = choice?.message?.content?.trim();
  if (!content) {
    throw new Error("Yandex AI Studio вернул пустой ответ.");
  }
  if (choice?.finish_reason !== "stop") {
    throw new Error(`Yandex AI Studio завершил ответ с причиной ${choice?.finish_reason ?? "unknown"}.`);
  }
  let validContent: string;
  try {
    validContent = normalizeYandexJsonContent(content);
  } catch {
    throw new Error("Yandex AI Studio вернул невалидный JSON.");
  }
  const tokensIn = data.usage?.prompt_tokens ?? 0;
  const tokensOut = data.usage?.completion_tokens ?? 0;
  const costRub = (tokensIn + tokensOut) * 0.0008;
  return {
    provider: "yandex",
    model,
    content: validContent,
    tokensIn,
    tokensOut,
    cost: { amount: costRub, currency: "RUB" },
    // Оставлено только для обратной совместимости; рублёвая стоимость — в cost.
    costUsd: 0,
  };
}

export async function runAi(request: AiRequest): Promise<AiResponse> {
  assertAiReady();
  const provider = resolveProvider();

  const options = {
    temperature: request.temperature,
    maxTokens: request.maxTokens,
    model: request.model,
    jsonSchemaName: request.jsonSchemaName,
    jsonSchema: request.jsonSchema,
    timeoutMs: request.timeoutMs,
    reasoningEffort: request.reasoningEffort,
  };

  const context = aiCallContext.getStore();
  await context?.assertOwner();
  const callId = await context?.started(request) ?? randomUUID();
  const route = provider === "openai" ? resolveOpenAiRoute() : undefined;
  journalStart(callId, request, provider, route);
  const startedAt = Date.now();
  let finished = false;
  try {
    const response = provider === "openai"
      ? await callOpenAi(request.system, request.user, options)
      : provider === "anthropic"
        ? await callAnthropic(request.system, request.user, options)
        : await callYandex(request.system, request.user, options);
    finished = true;
    journalFinish(callId, Date.now() - startedAt, response);
    if (context) await context.finished(callId, Date.now() - startedAt, response);
    await context?.assertOwner();
    recordCalibrationAiCall({ stage: request.stage, provider: response.provider, model: response.model, status: "success" });
    return response;
  } catch (error) {
    if (!finished) {
      const failure = (error as { aiFailure?: AiFailureMetadata })?.aiFailure ?? {
        route, requestedModel: request.model,
        errorCode: error instanceof AiTimeoutError ? "timeout" : "request_failed",
      };
      journalFinish(callId, Date.now() - startedAt, undefined, failure);
      if (context) await context.finished(callId, Date.now() - startedAt, undefined, failure);
    }
    recordCalibrationAiCall({ stage: request.stage, provider, model: request.model ?? "default", status: "error" });
    throw error;
  }
}

/**
 * No production callers exist (repository search, 2026-11-04).
 * Disabled until streaming has provider usage receipts and the same accounting
 * and lease guards as runAi. Do not silently fall back or estimate by characters.
 */
export async function runAiStream(
  request: AiRequest,
  onChunk: (delta: string) => void,
): Promise<AiResponse> {
  void request;
  void onChunk;
  throw new AiConfigError("Потоковый транспорт отключён до подключения полного учёта. Используйте runAi.");
}
