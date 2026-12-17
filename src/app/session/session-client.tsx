"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import type { PersonaId } from "@/lib/personas";
import type { AnalysisReport } from "@/lib/ai/schemas";
import { resultPresentation } from "@/lib/ai/result-presentation";
import { track } from "@/lib/analytics";
import { ROSTER } from "@/components/home/hr-roster";
import { updateReferral } from "@/lib/referral-client";
import { readPendingVacancy } from "@/lib/pending-vacancy";
import { ANALYSIS_RETRY_MESSAGE, requestErrorMessage } from "@/lib/user-facing-errors";
import { CollapsibleSection, EmptyState, PageContainer, PrimaryAction, SecondaryAction, SectionLabel } from "@/components/ui/system";

type StreamEvent =
  | { type: "heartbeat" }
  | { type: "stage"; stage: string; status: "start" | "done" }
  | { type: "finding"; stage: string; message: string }
  | { type: "roast"; delta: string }
  | { type: "completed"; analysisId: string }
  | { type: "error"; message: string; status?: number; purchaseAnalysisId?: string };

type Phase = "analyzing" | "verdict" | "error";
type Props = { resumeId?: string; personaId?: PersonaId; viewId?: string; priceRub: number };

let FINDING_SEQ = 0;

const STAGE_STATUS: Record<string, string> = {
  extract: "читает документ",
  score: "сверяет факты",
  persona: "формулирует заключение",
};

export function SessionClient({ resumeId, personaId, viewId, priceRub }: Props) {
  const [personaCode, setPersonaCode] = useState<PersonaId | null>(personaId ?? null);
  const hr = ROSTER.find((item) => item.id === personaCode) ?? ROSTER[0];
  const [phase, setPhase] = useState<Phase>("analyzing");
  const [findings, setFindings] = useState<{ id: string; msg: string }[]>([]);
  const [liveRoast, setLiveRoast] = useState("");
  const [stage, setStage] = useState<string>(viewId ? "persona" : "extract");
  const [report, setReport] = useState<AnalysisReport | null>(null);
  const [resultMode, setResultMode] = useState<"live" | "test">("live");
  const [analysisId, setAnalysisId] = useState<string | null>(viewId ?? null);
  const [activeResumeId, setActiveResumeId] = useState<string | null>(resumeId ?? null);
  const [purchaseAnalysisId, setPurchaseAnalysisId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inputRejected, setInputRejected] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let settled = false;
    let watch = 0;
    const fail = (reason: unknown) => {
      if (cancelled || settled) return;
      settled = true;
      window.clearTimeout(watch);
      setError(requestErrorMessage(reason, ANALYSIS_RETRY_MESSAGE));
      setPhase("error");
    };
    const resetWatch = () => {
      window.clearTimeout(watch);
      watch = window.setTimeout(() => {
        if (!cancelled && !settled) fail(new Error(ANALYSIS_RETRY_MESSAGE));
      }, 75_000);
    };
    resetWatch();

    async function loadReport(id: string) {
      for (let i = 0; i < 10; i += 1) {
        const response = await fetch(`/api/analyses/${id}`);
        const data = await response.json();
        if (data.report) {
          settled = true;
          window.clearTimeout(watch);
          if (!cancelled) {
            setReport(data.report as AnalysisReport);
            setResultMode(data.resultMode === "test" ? "test" : "live");
            if (data.personaId) setPersonaCode(data.personaId as PersonaId);
            if (data.resumeId) setActiveResumeId(data.resumeId as string);
            setAnalysisId(id);
            setPhase("verdict");
            track("verdict_viewed", { analysisId: id });
            if (resumeId) {
              await updateReferral("completed", { resumeId, analysisId: id }).catch(() => undefined);
            }
          }
          return;
        }
        if (!response.ok && response.status !== 200) {
          throw new Error(data.error ?? "Разбор не найден");
        }
        await new Promise((resolve) => window.setTimeout(resolve, 600));
      }
      throw new Error("Разбор не загрузился. Попробуй ещё раз.");
    }

    function onEvent(event: StreamEvent) {
      if (cancelled) return;
      if (event.type === "stage" && event.status === "start") setStage(event.stage);
      else if (event.type === "finding") {
        const id = `f${(FINDING_SEQ += 1)}`;
        setFindings((previous) => [...previous, { id, msg: event.message }]);
      } else if (event.type === "roast") {
        setStage("persona");
        setLiveRoast((previous) => previous + event.delta);
      } else if (event.type === "completed") void loadReport(event.analysisId).catch(fail);
      else if (event.type === "error") {
        setInputRejected(event.status === 422);
        setPurchaseAnalysisId(event.purchaseAnalysisId ?? null);
        fail(new Error(event.message));
      }
    }

    async function runStream(): Promise<{ saw: boolean; terminal: boolean }> {
      const response = await fetch("/api/analyses/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resumeId, personaId }),
      });
      if (!response.ok || !response.body) {
        const data = await response.json().catch(() => null);
        if (data?.error) throw new Error(data.error);
        return { saw: false, terminal: false };
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let saw = false;
      let terminal = false;

      function consume(final = false) {
        const chunks = buffer.replace(/\r\n/g, "\n").split("\n\n");
        buffer = final ? "" : (chunks.pop() ?? "");
        for (const chunk of chunks) {
          const raw = chunk
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          if (!raw) continue;
          try {
            const event = JSON.parse(raw) as StreamEvent;
            if (event.type !== "error") resetWatch();
            onEvent(event);
            saw = true;
            if (event.type === "completed" || event.type === "error") terminal = true;
          } catch {
            // Повреждённое промежуточное событие не должно ломать весь поток.
          }
        }
      }

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        consume();
      }
      buffer += decoder.decode();
      consume(true);
      return { saw, terminal };
    }

    async function runFallback() {
      const response = await fetch("/api/analyses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resumeId, personaId }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "Анализ не удался");
      await loadReport(data.analysisId);
    }

    void (async () => {
      try {
        if (viewId) {
          await loadReport(viewId);
          return;
        }
        const first = await runStream();
        if (!first.terminal && !cancelled) {
          const retry = await runStream();
          if (!retry.terminal && !cancelled) {
            if (!first.saw && !retry.saw) await runFallback();
            else throw new Error("Связь прервалась на финише. Обнови страницу — готовый разбор уже сохранён.");
          }
        }
      } catch (reason) {
        fail(reason);
      }
    })();

    return () => {
      cancelled = true;
      window.clearTimeout(watch);
    };
  }, [resumeId, personaId, viewId]);

  const speaking = phase === "analyzing";

  if (phase === "verdict" && report) {
    return <PageContainer className="session-result"><Verdict report={report} hrName={hr.name} hrImage={hr.img} analysisId={analysisId} resumeId={activeResumeId} personaCode={personaCode} resultMode={resultMode} priceRub={priceRub} /></PageContainer>;
  }

  return (
    <PageContainer className="session">
      <aside className="presence min-w-0">
        <div className={`hrcard ${speaking ? "speaking" : ""}`}>
          <span className="ph thr-photo" style={{ backgroundImage: `url('${hr.img}')` }} />
          <span className="shade" />
          <span className="info">
            <span className="nm">{hr.name}</span>
            <span className="rl">{hr.role}</span>
            <span className="st thr-mono">
              <i />
              {phase === "analyzing"
                ? (STAGE_STATUS[stage] ?? "работает")
                : phase === "verdict"
                  ? "заключение готово"
                  : "сеанс прерван"}
            </span>
          </span>
        </div>
      </aside>

      <div className="feed">
        <SectionLabel className="feed-head">Сеанс · живой разбор</SectionLabel>

        {phase === "analyzing" ? (
          <div className="live">
            {findings.map((finding) => <p key={finding.id} className="finding">{finding.msg}</p>)}
            {liveRoast ? (
              <div className="roast-live">
                {liveRoast.split(/\n{2,}/).map((paragraph, index) =>
                  paragraph.trim() ? <p key={`live-${index}`}>{paragraph.trim()}</p> : null,
                )}
              </div>
            ) : <div className="typing" aria-label="HR думает"><i /><i /><i /></div>}
          </div>
        ) : null}

        {phase === "error" ? (
          <EmptyState className="errbox" action={<div>{inputRejected ? <><PrimaryAction href={`/?persona=${personaCode ?? "vadik"}#resume-start`}>Загрузить резюме</PrimaryAction><SecondaryAction href={`/?persona=${personaCode ?? "vadik"}&paste=1#resume-start`}>Вставить текст</SecondaryAction></> : <>{purchaseAnalysisId ? <PrimaryAction href={`/revenge?analysisId=${encodeURIComponent(purchaseAnalysisId)}`}>Открыть пакет ToxicHR · {priceRub} ₽</PrimaryAction> : null}<PrimaryAction type="button" onClick={() => window.location.reload()}>Попробовать снова</PrimaryAction><SecondaryAction href="/">На главную</SecondaryAction></>}</div>}>{error}</EmptyState>
        ) : null}

      </div>
    </PageContainer>
  );
}

function Verdict({ report, hrName, hrImage, analysisId, resumeId, personaCode, resultMode, priceRub }: {
  report: AnalysisReport;
  hrName: string;
  hrImage: string;
  analysisId: string | null;
  resumeId: string | null;
  personaCode: PersonaId | null;
  resultMode: "live" | "test";
  priceRub: number;
}) {
  const { status } = useSession();
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [shareErr, setShareErr] = useState<string | null>(null);
  const [hasPackage, setHasPackage] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (analysisId) void fetch(`/api/payments/access?analysisId=${encodeURIComponent(analysisId)}`).then((r) => r.ok ? r.json() : null).then((data) => { if (!cancelled && data) setHasPackage(Boolean(data.hasPackage)); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [analysisId]);
  const [hasPendingVacancy, setHasPendingVacancy] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setHasPendingVacancy(Boolean(readPendingVacancy())), 0);
    return () => window.clearTimeout(timer);
  }, []);

  async function doShare() {
    const quoteId = report.shareQuotes[0]?.id;
    if (!analysisId || sharing || !quoteId) return;
    setSharing(true);
    setShareErr(null);
    try {
      const response = await fetch("/api/public-shares", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          analysisId,
          mode: "loud",
          format: "og",
          quoteId,
          metrics: ["total", "evidence"],
          anonymization: { showName: false, showPhoto: false, showCompanies: false, showRole: true, showLevel: true },
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "Не удалось создать ссылку");
      const url = data.url ?? (data.slug ? `${window.location.origin}/toast/${data.slug}` : null);
      setShareUrl(url);
      track("share_created", { analysisId });
    } catch (reason) {
      setShareErr(requestErrorMessage(reason, "Не удалось создать ссылку. Попробуй ещё раз — разбор сохранён."));
    } finally {
      setSharing(false);
    }
  }

  async function copyLink() {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ссылка остаётся выделяемой вручную.
    }
  }

  async function nativeShare() {
    if (!shareUrl || !navigator.share) return;
    await navigator.share({ title: "Мой разбор ToxicHR", url: shareUrl }).catch(() => undefined);
  }

  const r = report;
  const featuredProblems = r.topProblems.filter((problem, index) => index < 3 || problem.severity === "critical");
  const additionalProblems = r.topProblems.filter((problem, index) => index >= 3 && problem.severity !== "critical");
  const presentation = resultPresentation(r);
  const hrGenitive = personaCode ? { tamara: "Тамары Петровны", lera: "Леры", gleb: "Глеба Аркадьевича", vadik: "Вадика" }[personaCode] : "HR";
  const feminineVoice = personaCode === "lera" || personaCode === "tamara";
  const issue = (problem: AnalysisReport["topProblems"][number], index: number) => (
    <CollapsibleSection key={problem.id} title={problem.title} defaultOpen={index === 0} className="result-issue">
      <div className="result-issue-body">
        <div><strong>Что вижу</strong><p>{problem.diagnosis}</p>{problem.quote ? <blockquote>«{problem.quote}»</blockquote> : null}</div>
        <div><strong>Как исправить</strong><p>{problem.recommendation}</p></div>
      </div>
    </CollapsibleSection>
  );

  return (
    <div className="result-view">
      {resultMode === "test" ? <div className="ds-result-mode" role="status"><b>Тестовый ответ</b><span>AI отключён. Это демонстрация интерфейса, а не полноценная профессиональная оценка резюме.</span></div> : null}
      {resultMode !== "test" && r.generationMeta?.voice?.status === "limited" ? <div className="ds-result-mode" role="status"><b>Ограниченный разбор</b><span>Полный комментарий HR сейчас недоступен. Показаны наблюдения разбора и следующие шаги.</span></div> : null}
      <div className="result-hero">
        <div className="result-intro"><div className="result-author"><span className="result-author-photo thr-photo" style={{ backgroundImage: `url('${hrImage}')` }} aria-hidden="true" /><SectionLabel>{hrName} {feminineVoice ? "разобрала" : "разобрал"} твоё резюме</SectionLabel></div><h1>{r.verdict.title}</h1><blockquote className="result-hr-quote"><p>{r.verdict.comment}</p>{presentation.quotes.map(quote => <cite key={quote}>В резюме: «{quote}»</cite>)}</blockquote></div>
        {analysisId ? <Link href={`/revenge?analysisId=${analysisId}`} className="result-next" onClick={() => track("result_fix_cta_clicked", { analysisId, source: "mid_report" })}><strong>Собрать новую версию резюме</strong><span>{hasPackage === true ? "Продолжить работу →" : `Исправить · ${priceRub} ₽ →`}</span></Link> : null}
        <div className="result-portrait thr-photo" style={{ backgroundImage: `url('${hrImage}')` }} role="img" aria-label={hrName}><b>{hrName}</b></div>
      </div>

      {featuredProblems.length ? <section className="result-issues" aria-labelledby="result-issues-heading"><h2 id="result-issues-heading">Что важно исправить</h2><div className="result-issue-list">{featuredProblems.map(issue)}</div></section> : null}
      {additionalProblems.length ? <CollapsibleSection className="result-extra" title={`Остальные замечания · ${additionalProblems.length}`}><div className="result-issue-list">{additionalProblems.map((problem, index) => issue(problem, index + featuredProblems.length))}</div></CollapsibleSection> : null}

      {presentation.paragraphs.length ? <CollapsibleSection className="result-extra" title={`Подробный разбор ${hrGenitive}`}><div className="result-review">{presentation.paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>)}</div></CollapsibleSection> : null}

      <div className="result-bottom">
        <Link href={`/vacancy?analysisId=${analysisId ?? ""}`} className="result-vacancy" onClick={() => analysisId && track("result_vacancy_cta_clicked", { analysisId, source: "result" })}>{hasPendingVacancy ? "Сопоставить с вакансией" : "Разобрать вакансию"} ↗</Link>
        {resumeId ? <section className="result-other-hr"><h2>Другой взгляд на резюме</h2><div>{ROSTER.filter((person) => person.id !== personaCode).map((person) => <Link key={person.id} href={`/session?resumeId=${resumeId}&personaId=${person.id}`} onClick={() => analysisId && track("second_opinion_opened", { analysisId, persona: person.id })}><span className="thr-photo" style={{ backgroundImage: `url('${person.img}')` }} /><b>{person.name}</b></Link>)}</div></section> : null}
      </div>

      <div className="result-actions">
        {r.shareQuotes.length > 0 && <SecondaryAction type="button" onClick={doShare} disabled={sharing || !analysisId}>{sharing ? "Создаём ссылку…" : shareUrl ? "Ссылка готова" : "Поделиться"}</SecondaryAction>}
        {status === "authenticated" ? <SecondaryAction href="/me">В кабинет</SecondaryAction> : <SecondaryAction href={`/auth?analysisId=${analysisId ?? ""}&next=/me`}>Сохранить</SecondaryAction>}
        <Link href="/">Новый разбор</Link>
        {shareErr ? <p role="alert">{shareErr}</p> : null}
        {shareUrl ? <div className="sharelink"><span>{shareUrl}</span>{typeof navigator !== "undefined" && "share" in navigator ? <button type="button" onClick={() => void nativeShare()}>Поделиться…</button> : null}<button type="button" onClick={copyLink}>{copied ? "Скопировано" : "Копировать"}</button><a href={shareUrl} target="_blank" rel="noreferrer">Открыть</a></div> : null}
      </div>
    </div>
  );
}
