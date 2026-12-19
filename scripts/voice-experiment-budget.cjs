// Preload this file in BOTH experiment workers. One absolute ledger per experiment.
const Database = require("better-sqlite3");
const { isAbsolute } = require("node:path");

function installBudget({ path, limit, fetchImpl }) {
  if (!path || !isAbsolute(path) || !Number.isSafeInteger(limit) || limit <= 0) throw Error("Set absolute ledger path and approved limit in micro-USD");
  const db = new Database(path);
  db.pragma("busy_timeout = 5000");
  db.exec("CREATE TABLE IF NOT EXISTS budget (id INTEGER PRIMARY KEY CHECK(id=1), ceiling INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY, model TEXT, stage TEXT, reserved INTEGER NOT NULL, charged INTEGER)");
  db.prepare("INSERT OR IGNORE INTO budget VALUES(1,?)").run(limit);
  if (db.prepare("SELECT ceiling FROM budget").pluck().get() !== limit) throw Error("Ledger limit mismatch");
  const reserve = db.transaction((model, stage, amount) => {
    const spent = db.prepare("SELECT COALESCE(SUM(COALESCE(charged,reserved)),0) FROM calls").pluck().get();
    if (spent + amount > limit) throw Error("Experiment budget reached before request");
    return db.prepare("INSERT INTO calls(model,stage,reserved) VALUES(?,?,?)").run(model,stage,amount).lastInsertRowid;
  });
  return async (url, init) => {
    if (String(url) !== "https://api.openai.com/v1/chat/completions" || typeof init?.body !== "string") throw Error("Unpriced experiment request");
    const p = JSON.parse(init.body);
    const rates = new Map([["gpt-5.4-mini",[0.75,4.5]],["gpt-6.1-sol",[2.5,10]]]);
    const rate = rates.get(p.model);
    if (!rate || !Number.isSafeInteger(p.max_completion_tokens) || p.max_completion_tokens <= 0 || (p.n ?? 1) !== 1 || p.stream || p.service_tier || !p.messages?.every(m=>typeof m.content === "string")) throw Error("Unsupported experiment request");
    const amount = Math.ceil((Buffer.byteLength(init.body) + 1024) * rate[0] + p.max_completion_tokens * rate[1]);
    const id = reserve.immediate(p.model, p.response_format?.json_schema?.name ?? "", amount);
    const response = await fetchImpl(url,{...init,redirect:"error"});
    // Unknown usage retains its entire reservation. Settle at upper rates, without cache discounts.
    if (response.ok) {
      const {usage} = await response.clone().json().catch(()=>({}));
      if ([usage?.prompt_tokens,usage?.completion_tokens].every(v=>Number.isSafeInteger(v) && v>=0)) {
        const cost = Math.ceil(usage.prompt_tokens * rate[0] + usage.completion_tokens * rate[1]);
        db.prepare("UPDATE calls SET charged=? WHERE id=?").run(cost,id);
      }
    }
    return response;
  };
}
module.exports = {installBudget};
if (process.env.VOICE_EXPERIMENT_GUARD === "1") {
  globalThis.fetch = installBudget({path:process.env.VOICE_EXPERIMENT_LEDGER,limit:Number(process.env.VOICE_EXPERIMENT_LIMIT_MICRO_USD),fetchImpl:globalThis.fetch});
}
