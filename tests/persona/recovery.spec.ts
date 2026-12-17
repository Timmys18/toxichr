import { test, expect } from "@playwright/test";
import { validatePlan } from "../../src/lib/ai/coordinated-plan";
import { AnalysisReportSchema } from "../../src/lib/ai/schemas";
import { runAnalysisPipeline } from "../../src/lib/ai/pipeline";
import { createAndRunAnalysis } from "../../src/lib/run-analysis";
import { prisma } from "../../src/lib/prisma";
import { assessmentClaims, applyAssessmentReview } from "../../src/lib/ai/assessment-review";

import { cases, planFor } from "./recovery-fixtures";
for (const [index,text] of cases.entries()) test(`основание ${index}: цитаты, неизвестный уровень, новая версия`, () => {
 const raw = planFor(text);
 const p = validatePlan(raw, text);
 expect(p.views.tamara.assessment.candidateContext.inferredLevel).toBe("не установлен");
 expect(() => validatePlan(raw, text+" Новый опыт.")).toThrow();
 const bad = structuredClone(raw); bad.facts.facts[0].quote = "несуществующая цитата";
 expect(() => validatePlan(bad,text)).toThrow();
 const missing = structuredClone(raw); missing.views.lera.selectedId = "S99";
 expect(() => validatePlan(missing,text)).toThrow();
});
test("обоснованную оценку уровня не запрещаем; заявленный уровень не выдумываем", () => {
 const text=cases[2], raw=planFor(text);
 raw.facts.inferred.level={ value:"самостоятельный специалист", quotes:[text.slice(0,80)], reason:"Прямо описана самостоятельность участка, это ограниченная оценка ответственности" };
 expect(validatePlan(raw,text).views.gleb.assessment.candidateContext.inferredLevel).toBe("самостоятельный специалист");
 raw.facts.declared.level=raw.facts.inferred.level;
 expect(() => validatePlan(raw,text)).toThrow();
});
test("ошибка или неполный ответ проверяющего не считается поддержкой", () => {
 const a=validatePlan(planFor(cases[0]),cases[0]).views.tamara.assessment;
 expect(() => applyAssessmentReview(a,{})).toThrow();
 expect(() => applyAssessmentReview(a,{decisions:[]})).toThrow();
 expect(() => applyAssessmentReview(a,{decisions:[{id:"S01",supported:false,reason:"не подтверждено"}]})).toThrow();
});
test("старые отчёты читаемы без новых полей", async () => {
 process.env.AI_PROVIDER="mock";
 const old = await runAnalysisPipeline({resumeText:cases[0],personaId:"tamara"});
 expect(AnalysisReportSchema.safeParse(old.report).success).toBe(true);
});
test("одновременные открытия возвращают один сохранённый разбор, новая версия — новый", async () => {
 test.setTimeout(30000);
 process.env.AI_PROVIDER="mock";
 const r=await prisma.resume.create({data:{sanitizedText:cases[0],versions:{create:{versionNumber:1}}}});
 try {
  const pair=await Promise.all([createAndRunAnalysis(r.id,"tamara"),createAndRunAnalysis(r.id,"tamara")]);
  expect(pair[0].analysisId).toBe(pair[1].analysisId);
  expect(await prisma.analysis.count({where:{resumeVersion:{resumeId:r.id}}})).toBe(1);
  expect((await createAndRunAnalysis(r.id,"tamara")).analysisId).toBe(pair[0].analysisId);
  await prisma.resumeVersion.create({data:{resumeId:r.id,versionNumber:2,structuredContent:{text:cases[1]}}});
  expect((await createAndRunAnalysis(r.id,"tamara")).analysisId).not.toBe(pair[0].analysisId);
  expect(await prisma.analysisLease.count()).toBe(0);
 } finally {
  await prisma.candidateProfile.deleteMany({where:{resumeVersion:{resumeId:r.id}}});
  await prisma.analysis.deleteMany({where:{resumeVersion:{resumeId:r.id}}});
  await prisma.resumeVersion.deleteMany({where:{resumeId:r.id}});
  await prisma.resume.delete({where:{id:r.id}});
 }
});

async function withTransport(outputs: unknown[], run: (requests: Record<string,unknown>[]) => Promise<void>) {
 const oldFetch=globalThis.fetch, oldProvider=process.env.AI_PROVIDER, oldKey=process.env.OPENAI_API_KEY;
 const requests: Record<string,unknown>[]=[];
 process.env.AI_PROVIDER="openai"; process.env.OPENAI_API_KEY="local-test-no-network";
 globalThis.fetch=async (_url,init) => {
  requests.push(JSON.parse(String(init?.body)));
  if (requests.length>outputs.length) throw new Error("Unexpected request blocked locally");
  let output=outputs[requests.length-1];
  if (output && typeof output === "object" && "decisions" in output) {
    const old = output as { decisions: { id: string; supported: boolean; reason: string }[] };
    output = { decisions: [...old.decisions, ...assessmentClaims(validatePlan(planFor(cases[0]),cases[0]).views.tamara.assessment).filter(c => c.id !== "S01").map(c => ({ id:c.id,supported:true,reason:"" }))] };
  }
  return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify(output)},finish_reason:"stop"}],usage:{prompt_tokens:10,completion_tokens:10}}),{status:200});
 };
 try {await run(requests);} finally {globalThis.fetch=oldFetch; if(oldProvider===undefined) delete process.env.AI_PROVIDER; else process.env.AI_PROVIDER=oldProvider; if(oldKey===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=oldKey;}
}
test("общие факты сохраняются до плана; повторное планирование использует сохранённые факты",async()=>{
 const {buildPlan}=await import("../../src/lib/ai/coordinated-plan");
 const raw=planFor(cases[0]); const saves:string[]=[];
 await withTransport([raw.facts,{supported:true,reason:""},raw],async requests=>{
  const result=await buildPlan(cases[0],undefined,async()=>{saves.push("facts");});
  expect(result.plan.textHash).toBe(raw.textHash);expect(requests).toHaveLength(3);expect(saves).toEqual(["facts"]);
 });
 await withTransport([raw],async requests=>{await buildPlan(cases[0],raw.facts);expect(requests).toHaveLength(1);});
});
test("неподтверждённое основание: одна попытка исправления, повторная проверка и отказ",async()=>{
 const {buildPlan}=await import("../../src/lib/ai/coordinated-plan");const raw=planFor(cases[0]);let saved=false;
 await withTransport([raw.facts,{supported:false,reason:"ошибка"},raw.facts,{supported:false,reason:"ошибка осталась"}],async requests=>{
  await expect(buildPlan(cases[0],undefined,async()=>{saved=true;})).rejects.toThrow("повторную проверку");expect(requests).toHaveLength(4);expect(saved).toBe(false);
 });
});

const checkedPlan = validatePlan(planFor(cases[0]), cases[0]);
const checkedClaims = { decisions: [{id:"S01",supported:true,reason:""}] };
const authorReply = {
  verdict:{ title:"Продление договоров", comment:"Вы продлевали договоры и согласовывали условия с юристами. Хороший опыт работы.", findingIds:["S01"] },
  contentBlocks:[
    {type:"strength",findingIds:["S01"],content:"Условия договоров согласовывались с юристами, и это задаёт границы работы."},
    {type:"summary",findingIds:[],content:"Сохраните оба действия вместе, чтобы было видно распределение работы."},
  ],
  priorities:[{findingIds:["S01"],action:"Оставьте согласование условий рядом с продлением договоров."}],
  shareLines:["Два глагола могут описать работу точнее названия должности."],
};
const reviewedInput = {resumeText:cases[0],personaId:"tamara" as const,coordinatedPlan:checkedPlan};
const rewrite = {...authorReply,verdict:{...authorReply.verdict,comment:"Юристов я бы из этой строки не увольняла. С ними видно, где вы согласовывали условия, а где уже продлевали договоры."}};
const rejected = {relation:"distinct",primaryReason:"Общий пересказ",alternativeReason:"Нет позиции Тамары",commonSupported:true,primary:"generic",alternative:"off_voice",preferred:"primary",reason:"Пересказ без вывода"};
const ready = {relation:"single",primaryReason:"",alternativeReason:"",commonSupported:true,primary:"ready",alternative:"absent",preferred:"primary",reason:""};
const two = {...authorReply,alternative:{title:"Опыт работы",comment:"У вас интересный опыт. Опишите его подробнее и подчеркните результат."}};

for (const personaId of ["tamara","lera","gleb","vadik"] as const) {
  test(`автор и редактор работают в одном характере · ${personaId}`,async()=>{
    await withTransport([checkedClaims,two,{...ready,relation:"distinct",alternative:"unsupported",preferred:"alternative"}],async requests=>{
      const result=await runAnalysisPipeline({...reviewedInput,personaId});
      const direction = {tamara:"ТАМАРЫ",lera:"ЛЕРЫ",gleb:"ГЛЕБА",vadik:"ВАДИКА"}[personaId];
      for(const request of requests.slice(1)) {
        const messages=request.messages as {role:string;content:string}[];
        expect(messages.find(m=>m.role==="system")?.content).toContain(`МИРОВОЗЗРЕНИЕ ${direction}`);
      }
      expect(result.report.verdict.comment).toBe(authorReply.verdict.comment);
    });
  });
}

test("два слабых начала требуют новой мысли и повторной проверки",async()=>{
  await withTransport([checkedClaims,two,rejected,rewrite,ready],async requests=>{
    const result = await runAnalysisPipeline(reviewedInput);
    expect(result.report.verdict.comment).toBe(rewrite.verdict.comment);
    expect(requests).toHaveLength(5);
    const messages=requests[3].messages as {role:string;content:string}[];
    const repair=JSON.parse(messages.find(m=>m.role==="user")!.content);
    expect(repair.feedback).toEqual(rejected);
    expect(repair.candidates.primary.comment).toBe(two.verdict.comment);
    expect(repair.candidates.alternative.comment).toBe(two.alternative.comment);
    expect(repair.coordinatedDirection.selectedId).toBe("S01");
    expect(JSON.stringify(requests[4])).toContain(rewrite.verdict.comment);
  });
});

test("эффектная реплика с выдуманной цифрой не участвует в выборе",async()=>{
  const fake={title:"Клиенты",comment:"Вы продлили договоры с 999 клиентами. Оставьте это достижение."};
  await withTransport([checkedClaims,{...rewrite,alternative:fake},ready],async requests=>{
    const result=await runAnalysisPipeline(reviewedInput);
    expect(JSON.stringify(requests[2])).not.toContain(fake.comment);
    expect(result.report.verdict.comment).toBe(rewrite.verdict.comment);
    expect(requests).toHaveLength(3);
  });
});

test("ошибки в общей части блокируют даже сильное начало, повторная неудача не выдаётся",async()=>{
  await withTransport([checkedClaims,two,{...rejected,primary:"ready",commonSupported:false,reason:"Выдуманный эффект"},rewrite,{...ready,primary:"hostile"}],async requests=>{
    await expect(runAnalysisPipeline(reviewedInput)).rejects.toThrow("не завершил проверку");
    expect(requests).toHaveLength(5);
  });
});
test("невалидный авторский ответ не заменяется успешной заготовкой",async()=>{
 const raw=planFor(cases[0]);
 await withTransport([{decisions:[{id:"S01",supported:true,reason:""}]},{},{}],async()=>{
  await expect(runAnalysisPipeline({resumeText:cases[0],personaId:"tamara",coordinatedPlan:validatePlan(raw,cases[0])})).rejects.toThrow("обязательные проверки");
 });
});
test("исправление аналитика выполняется один раз и повторно проверяется",async()=>{
 const {reviewAssessment}=await import("../../src/lib/ai/assessment-review");const raw=validatePlan(planFor(cases[0]),cases[0]).views.tamara.assessment;
 await withTransport([{decisions:[{id:"S01",supported:false,reason:"неверный смысл"}]},raw,{decisions:[{id:"S01",supported:true,reason:""}]}],async requests=>{
  const result=await reviewAssessment(cases[0],raw,true);expect(result.assessment.strengths).toHaveLength(1);expect(requests).toHaveLength(3);
 });
});
test("конвейер повторяет проверяемый план после отказа, не принимая невалидный авторский ответ",async()=>{
 const raw=planFor(cases[0]);
 await withTransport([{}, {}, raw, {decisions:[{id:"S01",supported:true,reason:""}]}, {}, {}],async requests=>{
  await expect(runAnalysisPipeline({resumeText:cases[0],personaId:"tamara",sharedFacts:raw.facts})).rejects.toThrow("обязательные проверки");
  expect(requests.map(p=>(p.response_format as {json_schema:{name:string}}).json_schema.name)).toEqual([
   "coordinated_plan_v1","coordinated_plan_repair_v1","coordinated_plan_v1",
   "assessment_grounding_review_v1","persona_review_v2","persona_review_repair_v2",
  ]);
 });
});
test("конвейер повторяет неполную проверку оценки, но не пропускает невалидный ответ",async()=>{
 const raw=validatePlan(planFor(cases[0]),cases[0]);
 await withTransport([{decisions:[]},{decisions:[{id:"S01",supported:true,reason:""}]},{},{}],async requests=>{
  await expect(runAnalysisPipeline({resumeText:cases[0],personaId:"tamara",coordinatedPlan:raw})).rejects.toThrow("обязательные проверки");
  expect(requests.map(p=>(p.response_format as {json_schema:{name:string}}).json_schema.name)).toEqual([
   "assessment_grounding_review_v1","assessment_grounding_review_v1","persona_review_v2","persona_review_repair_v2",
  ]);
 });
});
test("ошибка сохранения проверенных фактов не запускает платный повтор",async()=>{
 const raw=planFor(cases[0]);
 await withTransport([raw.facts,{supported:true,reason:""}],async requests=>{
  await expect(runAnalysisPipeline({resumeText:cases[0],personaId:"tamara",onFacts:async()=>{throw new Error("storage unavailable");}})).rejects.toThrow("storage unavailable");
  expect(requests).toHaveLength(2);
 });
});

for (const preferred of ["primary", "alternative"] as const) test("закрепляем выбранное начало при исправлении общей части: "+preferred, async()=>{
  const selected={...ready,relation:"equivalent",primary:"ready",alternative:"ready",commonSupported:false,preferred,reason:"Исправить рекомендацию"};
  await withTransport([checkedClaims,two,selected,{...rewrite,shareLines:[]},ready],async requests=>{
    const result=await runAnalysisPipeline(reviewedInput);
    const expected=preferred==="primary"?two.verdict:{...two.verdict,...two.alternative};
    expect(result.report.verdict.comment).toBe(expected.comment);
    expect(result.report.verdict.title).toBe(expected.title);
    expect(result.report.shareQuotes).toEqual([]);
    const messages=requests[4].messages as {role:string;content:string}[];
    expect(JSON.parse(messages.find(m=>m.role==="user")!.content).draft.verdict).toEqual(expected);
  });
});
test("сильный перефраз не требует переработки",async()=>{
  await withTransport([checkedClaims,two,{...ready,relation:"equivalent",alternative:"ready"}],async requests=>{
    const result=await runAnalysisPipeline(reviewedInput);
    expect(result.report.shareQuotes).toHaveLength(1);
    expect(requests).toHaveLength(3);
  });
});
