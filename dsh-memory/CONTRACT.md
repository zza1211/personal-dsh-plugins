# DSH memory implementation contract

Package `@local/dsh-memory`, panel `dsh-memory`, DSH 0.2.2-rc.5. Only this directory belongs to this task; do not change sibling `paper-reader` or profile composition files. Lead owns backend/integration except explicitly delegated files.

## UI and transport

Native React main panel, no iframe or replacement server. Runtime React from lazy `window.__ModuleLoader__.load({id:'@local/dsh-memory',factory(require){...}})`. No DSH Client package imports. Both slots through `ctx.slots.inject`: `sidebar.panellist` list `{id:'dsh-memory',order:30,label:()=>t('title')}` receives `{size,active}` and renders ONLY icon; `main` keyed `{key:'dsh-memory'}`. Locale via ctx.locale register('dsh-memory','zh',dict) / en, bind, getSnapshot+subscribe. Optional ctx.get('uiWorkspace').openSession(sessionId) and .pickDirectory() verified. Theme tokens: --dsw-alias-bg-base, bg-layer-1, bg-layer-2, bg-overlay, border-l1, border-l2, brand-primary, label-primary, label-secondary, state-error-primary, state-success-primary, state-warn-primary, state-idle-primary.

Host endpoint JSON POST `/api/dsh-memory/rpc`, same-origin credentials and header `X-DSH-Memory: 1`, body `{action,...args}`. Response `{ok:true,value}` or `{ok:false,error:{code,message}}`. Host carrier must authenticate owner, reject foreign origins/CSRF, bound body. Shared service.dispatch(action,args,actor) backs UI and agent tool; authority-granting settings/approval/restore/rebind stay UI-only. Agent operations scoped to its current project plus global; never accept arbitrary cross-project authority from tool args.

## Wire types (all timestamps epoch milliseconds)

Project {id,name,root,identity,roots:string[],createdAt,updatedAt,initializedAt:number|null,memoryCount:number,autoSummarize:boolean,idleMinutes:number|null}. Git common-dir identity merges worktrees, never remote URLs; directory canonical identity otherwise. No historical bulk import by default.
Memory {id,scope:'global'|'project',projectId:string|null,kind:'fact'|'preference'|'convention'|'decision',content,conditions:string,status:'active'|'disabled'|'forgotten'|'superseded',locked:boolean,revision:number,confidence:number,directness:number,ambiguity:number,validFrom:number|null,validTo:number|null,observedAt:number|null,supersededBy:string|null,conflictGroup:string|null,sourceQuality:number,lastEvidenceAt:number|null,createdAt,updatedAt,lastUsedAt:number|null,lastConfirmedAt:number,usageCount:number,sourceCount:number}. Lifecycle times are epoch milliseconds; default recall is valid at now and excludes superseded/expired/conflicting records. Memory detail adds versions: [{revision,content,conditions,status,reason,createdAt}], sources:[{id,kind:'session'|'file'|'manual',sessionId?:string,seq?:number,path?:string,excerpt:string,createdAt:number}], usages:[{sessionId,turn,revision,createdAt}]. Manual edits use expectedRevision; update time excludes usage/evidence. Forgotten memories keep tombstones and cannot auto-resurrect. Restore is explicit.
Proposal {id,projectId:string|null,scope,operation:'ADD'|'UPDATE'|'NOOP'|'CONFLICT',targetId:string|null,expectedRevision:number|null,content,conditions,kind,reason,sourceIds:string[],evidence:[{sourceId,quote?,quoteHash?,role?}],status:'pending'|'accepted'|'rejected'|'stale',createdAt,jobId:string|null}. Evidence quotes are bounded exact substrings of the persisted source excerpt. Approval must recheck current scope/revision/lock. No approval via agent tool.
Job {id,kind:'summarize'|'initialize'|'reindex',projectId:string|null,sessionId:string|null,status:'queued'|'running'|'completed'|'failed'|'cancelled',phase:string,error:string|null,createdAt,updatedAt,attempts:number,progress:number,total:number,proposalCount:number}. Durable jobs/cursors, bounded concurrency, failure never skips cursor. Cancellation on unload, startup catch-up uses stored due times. Jobs run only while DSH process runs.
Settings {enabled:boolean,autoSummarize:boolean,idleMinutes:number,summaryModel:{provider,model,reasoningEffort?:string}|null,recallLimit:number,recallBudget:number,embeddingEnabled:boolean}. Defaults enabled true, autoSummarize true, idleMinutes 30 (1..10080), summaryModel null follows current DSH default, recallLimit 8, recallBudget 6000 characters (~1500 tokens), embeddingEnabled true. Persist Config through configEditor, no manual profile YAML writes. Label approximate budget clearly. Individual project autoSummarize and idleMinutes override in plugin database.
Model {provider,id,name,providerName?:string,reasoningEfforts?:{id,name}[]}.
Status {version,embedding:{state:'disabled'|'loading'|'ready'|'fallback'|'error',model:string,dimensions:number,error?:string},summaryModel:{provider,model}|null,warnings:string[],stats:{active:number,pending:number,usage:number},dataDir:string}.

## RPC actions

- bootstrap -> {projects:Project[],settings:Settings,models:Model[],status:Status}
- list {scope?:'all'|'global'|'project',projectId?:string,status?:'active'|'disabled'|'forgotten'|'superseded'|'all',query?:string,offset?:number,limit?:number} -> {items:Memory[],total:number}
- get {id} -> Memory detail.
- create {scope,projectId?:string,content,conditions?:string,kind?:string} -> Memory (UI manual active, tool creates pending proposal).
- update {id,expectedRevision,content?,conditions?,kind?,locked?,status?:'active'|'disabled'} -> Memory. UI locks/edits; tool may propose content changes, not unlock/enable.
- forget {id,expectedRevision} -> Memory (UI confirmation; tombstone, not deletion of original DSH logs or previously delivered context).
- restore {id,expectedRevision} -> Memory (UI-only confirmation).
- projects -> {items:Project[]}
- project {path,name?} -> Project (bind existing root explicitly; no scripts run).
- projectUpdate {id,name?,autoSummarize?,idleMinutes?:number|null} -> Project (UI-only for policy changes).
- proposals {projectId?:string,status?:'pending'|'all'} -> {items:Proposal[]}
- resolve {id,decision:'accept'|'reject'} -> Proposal (UI-only).
- sources {projectId} -> {files:[{path,bytes,selected:boolean}],warnings:string[]} safe fixed allowlist only; content not sent to model by this action.
- initialize {projectId,paths:string[]} -> Job. Scan chosen allowed files safely, generate pending proposals, NEVER automatically apply. UI explains data goes to chosen DSH model provider. Existing memory preserved. Empty selection rejected.
- sessions {projectId} -> {items:[{id,title,lastActivityAt,pending:boolean}]} tracked sessions only; no implicit backfill.
- summarize {sessionId} -> Job (current pending committed range only, idle/running guard).
- jobs {projectId?:string} -> {items:Job[]}; job {id} -> Job; cancel {id} -> Job; retry {id} -> Job.
- settings {settings:Settings} -> Settings (UI-only, model route validated).
- search {query,projectId?:string,limit?:number,asOf?:number} -> {items:(Memory & {recallScore:number,matchType:'hybrid'|'keyword'|'semantic',keywordRank:number|null,cosine:number|null,vectorRank:number|null,rationale:string})[],mode:'hybrid'|'keyword',warning?:string}; diagnostic search does not increment usage. Rationale is a compact diagnostic label, not injected into prompts.
- reindex -> Job (rebuildable index, no model mixing).
- clearAll {confirm:'CLEAR_ALL_MEMORY_DATA'} -> {cleared:true,counts,stats} (UI-only, irreversible; clears SQLite memory/proposals/jobs/projects/sources/indexes transactionally while preserving the local embedding model cache; never stops DSH or deletes database files).
- export {projectId?:string,scope?:'all'|'global'|'project'} -> {fileName,markdown} bounded export for download; no arbitrary disk writes.

## UI scope

Sidebar title 记忆 / Memory. Header + counts; main tabs memories / pending / jobs / settings; all/global/project scope picker, explicit project chooser, search, status filter. List shows content, scope, usage count, created and updated. Detail has content+conditions editor, lock, disable, forget/restore confirmation, evidence, versions and usage source links. Initialization wizard: choose/bind project -> file checkboxes -> model/privacy disclosure -> generate -> visible job -> pending review. Empty states guide first manual memory or initialization; all async operations show pending/error/success and avoid duplicate requests. Settings expose idle minutes default 30 and model picker (follow DSH default allowed), toggle automatic summarization, local embeddings and recall limits. Project override controls. Responsive table/cards, semantic keyboard-accessible controls, no global document mutations, cleanup polling/cancellation on unmount. Locale ALL visible UI strings (not memory/user text). No pretend vector readiness/usage/adoption claims.

## Delegated files

UI agent: src/client.jsx, src/styles.css, src/locale.js only. Source exports `export function apply(ctx)` and `export const inject=['slots','locale']`; imports React from 'react', CSS via `import css from './styles.css'` (esbuild text loader), dictionaries from './locale.js'; lead build wraps factory and bundles React as external. Styles rendered inside component or ctx.effect-scoped. May add test/ui-contract.test.js only after coordination.
Runtime research agent: read-only research; no implementation files.
Embedding agent (if assigned): embedding.js, embedding-worker.js, test/embedding.test.js ONLY; dependency requirements sent to lead before installation.
