import { z } from "zod";

import type { PersonaId } from "@/lib/personas";
import { inspectVoiceProse } from "./voice/runtime";

const UserFacingBlockSchema = z.object({
  type: z.enum(["finding", "strength", "observation", "question", "summary"]),
  findingIds: z.array(z.string().min(1)).max(6),
  content: z.string().min(20).max(1600),
});

export const PersonaDraftSchema = z.object({
  verdict: z.object({
    title: z.string().min(3).max(160),
    comment: z.string().min(20).max(900),
    findingIds: z.array(z.string().min(1)).max(6).optional(),
  }),
  contentBlocks: z.array(UserFacingBlockSchema).min(2).max(10),
  priorities: z.array(z.object({
    findingIds: z.array(z.string().min(1)).min(1).max(6),
    action: z.string().min(12).max(600),
  })).min(1).max(5),
  shareLines: z.array(z.string().min(8).max(240)).min(1).max(3),
});

export type PersonaDraft = z.infer<typeof PersonaDraftSchema>;

const text = { type: "string" } as const;
export const PERSONA_DRAFT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "contentBlocks", "priorities", "shareLines"],
  properties: {
    verdict: {
      type: "object", additionalProperties: false, required: ["title", "comment", "findingIds"],
      properties: { title: text, comment: text, findingIds: { type: "array", maxItems: 6, items: text } },
    },
    contentBlocks: {
      type: "array", minItems: 2, maxItems: 10,
      items: {
        type: "object", additionalProperties: false, required: ["type", "findingIds", "content"],
        properties: {
          type: { type: "string", enum: ["finding", "strength", "observation", "question", "summary"] },
          findingIds: { type: "array", maxItems: 6, items: text }, content: text,
        },
      },
    },
    priorities: {
      type: "array", minItems: 1, maxItems: 5,
      items: {
        type: "object", additionalProperties: false, required: ["findingIds", "action"],
        properties: { findingIds: { type: "array", minItems: 1, maxItems: 6, items: text }, action: text },
      },
    },
    shareLines: { type: "array", minItems: 1, maxItems: 3, items: text },
  },
};

export const EDITORIAL_DRAFT_JSON_SCHEMA = {
  ...PERSONA_DRAFT_JSON_SCHEMA,
  required: [...PERSONA_DRAFT_JSON_SCHEMA.required, "alternative"],
  properties: {
    ...PERSONA_DRAFT_JSON_SCHEMA.properties,
    alternative: {
      type: "object", additionalProperties: false, required: ["title", "comment"],
      properties: { title: text, comment: text },
    },
  },
};

// Both readings share the same evidence and body. Never merge untrusted fields
// from the alternative into a validated report.
export function editorialCandidates(raw: unknown, validate: (value: unknown) => ReturnType<typeof validatePersonaDraft>) {
  const primary = validate(raw);
  if (!raw || typeof raw !== "object" || !("alternative" in raw) || !("verdict" in raw)) return { primary };
  const alt = raw.alternative;
  if (!alt || typeof alt !== "object" || !("title" in alt) || !("comment" in alt) || !raw.verdict || typeof raw.verdict !== "object") return { primary };
  const second = validate({ ...raw, verdict: { ...raw.verdict, title: alt.title, comment: alt.comment } });
  if (!second.ok || !second.draft) return { primary };
  if (!primary.ok || !primary.draft) return { primary: second };
  if (normalizeLead(primary.draft.verdict.comment) === normalizeLead(second.draft.verdict.comment)) return { primary };
  return { primary, alternative: second.draft.verdict };
}

export function normalizeLead(value: string) {
  return value.toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

const BANNED_USER_FACING = /(доказател\w*|приговор\w*|прожарк\w*)/iu;
const ABILITY_CLAIMS = /(?:кандидат|человек|вы|ты|он|она)[^.!?\n]{0,60}(?:умеет|может|способен|способна|неспособен|неспособна|не\s+знает|знает)(?![а-яё])/iu;
const ABILITY_NOUNS = /(?:способност(?:ь|и|ей|ям|ями|ях)|умени(?:е|я|й|ям|ями|ях))(?![а-яё])/iu;
const PERSON_JUDGMENT = /(?:настоящий|сильный|слабый|плохой|хороший|выдающийся)\s+(?:лидер|руководитель|специалист|профессионал|кандидат)/iu;
const DIRECT_IDENTIFIERS = /(?:\+?\d[\d\s()\-]{8,}\d|[\w.+-]+@[\w-]+\.[\w.-]+|https?:\/\/|\b(?:ооо|зао|пао|ип)\s+[«"]?[^\n]{2,}|\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b|\b\d[\d\s.,]{2,}\s*(?:₽|руб\.?|usd|eur|доллар\w*|евро)\b)/iu;
const GENERIC_HR = /(следует отметить|важно понимать|рекомендуется (?:улучшить|добавить|обратить)|кандидат демонстрирует|сильные стороны кандидата|имеются зоны роста|необходимо усилить)/giu;
const PLACEHOLDER_COPY = /(короткий вывод|свободный законченный текст|конкретное действие с текстом|авторск\w+\s+(?:заголов|ремарк)|два.?четыре законченных предложения)/iu;
const UNNECESSARY_ANGLICISMS = /\b(?:governance|adoption|senior|head|director-level|initial\s+screening|capex|opex|pmo|trade-offs?|measurable|escalation|owner|raci|steering\s+committee)\b/iu;
const BRIGHT_MOMENT = /(?:[?!]|—|уже|пока|даже|видимо|неловко|осталось|прекрасн|раздражает|состоялось)/iu;

/** Убирает запрещённый словарь из сгенерированного текста, не меняя цитаты источника. */
export function sanitizeUserFacingLanguage(textValue: string): string {
  const replacements: Array<[RegExp, string]> = [
    [/(?:кандидат|человек|вы|ты|он|она)[^.!?\n]{0,60}(?:умеет|может|способен|способна|неспособен|неспособна|не\s+знает|знает)(?![а-яё])/giu, "Роль требует"],
    [/\bgovernance\b/giu, "система управления"],
    [/\bdelivery\b/giu, "доставке"],
    [/\bproduct\s+owner\b/giu, "владелец продукта"],
    [/\bproduct\s+manager\b/giu, "продуктовый менеджер"],
    [/\badoption\b/giu, "внедрение"],
    [/\bsenior\b/giu, "старший уровень"],
    [/\bhead\b/giu, "руководитель"],
    [/\bdirector-level\b/giu, "директорский уровень"],
    [/\binitial\s+screening\b/giu, "первичный отбор"],
    [/\bcapex\b/giu, "капитальные затраты"],
    [/\bopex\b/giu, "операционные затраты"],
    [/\bpmo\b/giu, "проектный офис"],
    [/\btrade-offs?\b/giu, "компромиссы"],
    [/\bmeasurable\b/giu, "измеримый"],
    [/\bescalation\b/giu, "разрешение спорных вопросов"],
    [/\bowner\b/giu, "ответственный"],
    [/\braci\b/giu, "матрица ответственности"],
    [/\bsteering\s+committee\b/giu, "управляющий комитет"],
    [/способност(?:ь|и|ей|ям|ями|ях)/giu, "профессиональный опыт"],
    [/умени(?:е|я|й|ям|ями|ях)/giu, "практический опыт"],
  ];
  return replacements.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), textValue).replace(/\s{2,}/g, " ").trim();
}

const PERSONA_MARKERS: Record<PersonaId, RegExp> = {
  tamara: /(статус|вес|полномочи|ответствен|управлен|масштаб|зрел|устойчив|корпоратив|директор|должност|руковод)/giu,
  lera: /(позиционир|секунд|рынок|чита|заголов|навык|одинак|ai-|канцеляр|рекрутер|профил|сигнал|отлич)/giu,
  gleb: /(логик|причин|утвержден|утверждени|формулиров|уточняющ|исходн|что изменилось|структур|содержан|масштаб|детал|существен)/giu,
  vadik: /(лично|что сделал|запуст|результат|клиент|продукт|самостоятель|встреч|ресурс|ownership|эффект|действ)/giu,
};

export type SharePrivacyContext = { sourceText?: string; blockedTerms?: string[] };
export type PersonaQualityMetrics = {
  professionalDepth: number;
  specificity: number;
  personaDistinctiveness: number;
  sarcasm: number;
  punchQuality: number;
  usefulness: number;
  grounding: "pass" | "fail";
};

/** Единый lexical gate для любого динамического текста, который увидит пользователь. */
export function validateUserFacingLanguage(textValue: string): string[] {
  const errors: string[] = [];
  if (BANNED_USER_FACING.test(textValue)) errors.push("запрещённая пользовательская лексика");
  if (ABILITY_CLAIMS.test(textValue) || ABILITY_NOUNS.test(textValue)) errors.push("оценка способности человека вместо текста резюме");
  if (PERSON_JUDGMENT.test(textValue)) errors.push("оценка человека вместо того, что показывает текст");
  if ((textValue.match(GENERIC_HR) ?? []).length >= 2) errors.push("слишком общий корпоративный HR-язык");
  if (PLACEHOLDER_COPY.test(textValue)) errors.push("служебная подсказка вместо авторского текста");
  if (UNNECESSARY_ANGLICISMS.test(textValue)) errors.push("необязательный английский жаргон в русском тексте");
  return errors;
}

function normalizedWords(value: string): Set<string> {
  return new Set(value.toLowerCase().match(/[a-zа-яё-]{6,}/giu) ?? []);
}

export function buildSharePrivacyContext(sourceText: string, explicitTerms: string[] = []): SharePrivacyContext {
  const lines = sourceText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const likelyName = lines.slice(0, 4).find((line) => /^[А-ЯЁA-Z][а-яёa-z-]+(?:\s+[А-ЯЁA-Z][а-яёa-z-]+){1,2}$/.test(line));
  const organizations = [...sourceText.matchAll(/\b(?:ООО|ЗАО|ПАО|АО|ИП)\s+[«"]?([^\n,»"]{2,60})/giu)].map((match) => match[1].trim());
  return { sourceText, blockedTerms: [...explicitTerms, ...(likelyName ? [likelyName] : []), ...organizations].filter(Boolean) };
}

export function stripSensitiveShareText(textValue: string, privacy: SharePrivacyContext = {}): string | null {
  if (DIRECT_IDENTIFIERS.test(textValue) || /\b\d{5,}\b/.test(textValue)) return null;
  const lower = textValue.toLowerCase();
  if ((privacy.blockedTerms ?? []).some((term) => term.trim().length >= 4 && lower.includes(term.trim().toLowerCase()))) return null;
  if (privacy.sourceText) {
    const sourceWords = normalizedWords(privacy.sourceText);
    const uncommonOverlap = [...normalizedWords(textValue)].filter((word) => sourceWords.has(word) && !/резюме|текст|работ|опыт|роль|результат/.test(word));
    if (uncommonOverlap.length >= 3) return null;
  }
  const compact = textValue.replace(/\s{2,}/g, " ").trim();
  return compact.length >= 8 ? compact : null;
}

/** Historical lexical diagnostics only. Never used as a literary acceptance gate. */
export function scorePersonaQuality(draft: PersonaDraft, findingIds: Set<string>, personaId?: PersonaId): PersonaQualityMetrics {
  const prose = [draft.verdict.title, draft.verdict.comment, ...draft.contentBlocks.map((b) => b.content)].join(" ");
  const linked = draft.contentBlocks.filter((block) => block.type === "summary" || block.findingIds.some((id) => findingIds.has(id))).length;
  const markerHits = personaId ? new Set(prose.match(PERSONA_MARKERS[personaId])?.map((v) => v.toLowerCase()) ?? []).size : 1;
  const hasBrightMoment = BRIGHT_MOMENT.test(prose);
  const usefulVerbs = draft.priorities.filter((item) => /(назов|укаж|убер|перепиш|собер|покаж|уточн|сократ|остав|добав)/iu.test(item.action)).length;
  return {
    professionalDepth: prose.length >= 500 && draft.contentBlocks.length >= 3 ? 5 : prose.length >= 280 ? 4 : 3,
    specificity: linked === draft.contentBlocks.length && draft.contentBlocks.some((block) => block.findingIds.length > 1) ? 5 : linked / draft.contentBlocks.length >= 0.8 ? 4 : 2,
    personaDistinctiveness: markerHits >= 2 ? 5 : markerHits === 1 ? 4 : 2,
    sarcasm: hasBrightMoment && /[?!—]/u.test(prose) ? 5 : hasBrightMoment ? 4 : 2,
    punchQuality: hasBrightMoment && draft.verdict.title.length <= 90 ? 5 : hasBrightMoment ? 4 : 2,
    usefulness: usefulVerbs >= 2 ? 5 : usefulVerbs === 1 ? 4 : 2,
    grounding: linked === draft.contentBlocks.length ? "pass" : "fail",
  };
}

export function validatePersonaDraft(
  input: unknown,
  findingIds: Set<string>,
  options: { personaId?: PersonaId; privacy?: SharePrivacyContext; enforceVoice?: boolean; hasFindings?: boolean; metricIssueGrounded?: boolean; avoidMasculineSecondPerson?: boolean; groundedText?: string } = {},
): { ok: boolean; draft?: PersonaDraft; errors: string[]; warnings?: string[]; quality?: PersonaQualityMetrics } {
  const parsed = PersonaDraftSchema.safeParse(input);
  if (!parsed.success) return { ok: false, errors: ["неверная структура JSON"] };
  const draft = parsed.data;
  const errors: string[] = [];
  const allText = [draft.verdict.title, draft.verdict.comment, ...draft.contentBlocks.map((b) => b.content), ...draft.priorities.map((p) => p.action), ...draft.shareLines].join("\n");
  if (draft.verdict.findingIds?.some(id => !findingIds.has(id))) errors.push("главная реплика ссылается на несуществующий findingId");
  errors.push(...validateUserFacingLanguage(allText));
  if (options.avoidMasculineSecondPerson && /(?:^|\s)ты\s+[а-яё]+(?:ил|ал|ял|ёл)(?=[\s,.!?;:]|$)/iu.test(allText)) errors.push("мужская форма обращения противоречит грамматике исходного резюме");
  if (options.metricIssueGrounded === false || options.hasFindings === false) {
    const metricRequests = [...draft.verdict.comment.matchAll(/(?<![а-яё])(?:нужн[а-яё]*|не хватает|добав[а-яё]*|укаж[а-яё]*|видеть).{0,55}(?<![а-яё])(?:цифр[а-яё]*|метрик[а-яё]*|числ[а-яё]*)(?![а-яё])/giu)];
    const positiveRequest = metricRequests.some(match => {
      const prefix = draft.verdict.comment.slice(Math.max(0, match.index - 28), match.index);
      return !/не\s+(?:(?:надо|нужно|следует|стоит)\s+)?$/iu.test(prefix);
    });
    if (positiveRequest || /без\s+цифр.{0,25}(?:непонят|ничего|пуст|бессмыслен)/iu.test(draft.verdict.comment)) errors.push("требование чисел не основано на выявленной проблеме резюме");
    if (/пусто по масштабу|сколько процедур|добав\w*.{0,35}(?:масштаб|конкретик)/iu.test(draft.verdict.comment)) errors.push("претензия к масштабу не основана на выявленной проблеме резюме");
  }
  if (options.enforceVoice && options.personaId === "lera" && /(?:^|\s)Лера\s*[,!]/u.test(draft.verdict.comment)) errors.push("персона обращается к себе вместо кандидата");
  if ([draft.verdict.title, draft.verdict.comment].some((value) => /^\s*\.{3,}\s*$/.test(value))) errors.push("оставлена служебная заглушка вместо текста");
  for (const block of draft.contentBlocks) {
    if (block.type !== "summary" && block.findingIds.length === 0) errors.push("содержательный блок без findingId");
    if (block.findingIds.some((id) => !findingIds.has(id))) errors.push("ссылка на несуществующий findingId");
  }
  for (const priority of draft.priorities) {
    if (priority.findingIds.some((id) => !findingIds.has(id))) errors.push("приоритет со ссылкой на несуществующий findingId");
  }
  if (draft.shareLines.some((line) => !stripSensitiveShareText(line, options.privacy))) errors.push("shareLines раскрывают идентификатор или слишком коротки");
  // Voice is not established by punctuation, marker words, length or block types.
  const inspection = options.groundedText !== undefined
    ? inspectVoiceProse([draft.verdict.title, draft.verdict.comment, ...draft.contentBlocks.map(b => b.content), ...draft.priorities.map(p => p.action), ...draft.shareLines].join("\n"), {
        groundedText: options.groundedText,
        displayedBlocks: [draft.verdict.comment, ...draft.contentBlocks.map(b => b.content)],
      }) : { blockers: [], warnings: [] };
  errors.push(...inspection.blockers);
  const quality = scorePersonaQuality(draft, findingIds, options.personaId);
  return errors.length ? { ok: false, errors: [...new Set(errors)], warnings: inspection.warnings, quality } : { ok: true, draft, errors: [], warnings: inspection.warnings, quality };
}
