import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { AiFailureMetadata, AiRequest, AiResponse } from "./gateway";
/** Receipt metadata only. Each fsynced line survives later parser/process errors. */
function append(event: Record<string, unknown>) {
 const file=path.resolve(/* turbopackIgnore: true */ process.env.AI_CALL_JOURNAL_FILE ?? path.join(process.cwd(),".data","ai-call-ledger.jsonl"));
 mkdirSync(path.dirname(file),{recursive:true});
 appendFileSync(file,JSON.stringify({...event,at:new Date().toISOString()})+"\n",{flush:true});
}
export function journalStart(id:string,request:AiRequest,provider:string,route?:string){append({id,status:"STARTED",stage:request.stage,requestedModel:request.model??"default",provider,route:route??null,maxTokens:request.maxTokens??null});}
export function journalFinish(id:string,elapsedMs:number,response?:AiResponse,failure?:AiFailureMetadata){append({id,status:response?"COMPLETED":"ERROR",elapsedMs,provider:response?.provider,route:response?.route??failure?.route??null,requestedModel:response?.model??failure?.requestedModel??null,returnedModel:response?.returnedModel??null,requestId:response?.requestId??failure?.requestId??null,httpStatus:failure?.httpStatus??null,errorCode:failure?.errorCode??null,usage:response?.rawUsage??null,tokensIn:response?.usageKnown===false?null:response?.tokensIn??null,tokensOut:response?.usageKnown===false?null:response?.tokensOut??null,costStatus:response?.costStatus??(response?.cost?"estimated":"unknown"),costEstimate:response?.usageKnown===false?null:response?.cost??null});}
