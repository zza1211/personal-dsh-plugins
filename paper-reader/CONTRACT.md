# Paper reader implementation contract

Package: `@local/dsh-paper-reader`, panel id `paper-reader`. Installed DSH 0.2.2-rc.5, React 19 runtime from `require('react')` in `window.__ModuleLoader__.load` lazy factory. Do not import DSH Client packages. Live slots inspected: `sidebar.panellist` list `{id:'paper-reader',order:20,label:()=>t('title')}` component receives `{size,active}` and renders ONLY icon; host owns button/navigation. `main` keyed `{key:'paper-reader'}` renders workspace. Both via ctx.slots.inject. Inject ['slots','locale']; locale.register('paper-reader','zh',dict), .register('paper-reader','en',dict), .bind; getSnapshot/subscribe allow useSyncExternalStore.

## Transport

Host auth-protected prefix `/api/paper-reader`. JSON POST `/api/paper-reader/rpc`, body `{action, ...args}`, header `X-DSH-Paper-Reader: 1`; same-origin credentials. Response `{ok:true,value}` or `{ok:false,error:{code,message}}` with appropriate HTTP status. GET `/api/paper-reader/pdf/<id>` returns imported snapshot PDF. GET `/api/paper-reader/assets/pdf.worker.min.mjs` serves worker; GET assets paths cmaps/*, standard_fonts/*, wasm/* fixed static roots only. No CDN. Client API calls are relative to current HTTP GUI root (current URL http://127.0.0.1:42027). All actions share `service.dispatch(action,args,context)` with agent tool `paper_reader`. PDF upload may use base64 POST `import` bounded 30 MiB (UI FileReader) or absolute source `path`; path import snapshots bytes into plugin-owned data directory. No arbitrary path returned through PDF endpoint.

## JSON types

ModelSelection = `{provider:string,model:string,reasoningEffort?:string}` or null.
Settings = `{translationModel:ModelSelection,analysisModel:ModelSelection,targetLanguage:string,autoSummary:boolean,summaryDebounceMs:number}`. Default both null, Chinese target `'简体中文'`, autoSummary true, debounce 6000ms. Settings persisted via configEditor volatile fields; fail visibly if not saved. Never silently choose first model / change DSH defaults.
Model = `{provider,id,name,providerName?,reasoningEfforts?:{id,name}[]}` (from DSH llm.listModels).
PaperListItem = `{id,title,fileName,pageCount,createdAt,updatedAt,noteRevision,summaryRevision,hasText,warnings:string[]}`.
Paper = PaperListItem & `{sourcePath?:string,pages:{page:number,text:string}[],notes:string,summary:Summary|null,translations:Translation[],conversation:Message[]}`.
Summary = `{text,updatedAt,noteRevision,model:ModelSelection}`.
Translation = `{id,scope:'selection'|'full',source:string,text:string,language:string,createdAt,model:ModelSelection,page?:number}` (source empty for full); persist per paper, full document output includes page markers.
Message = `{id,role:'user'|'assistant',text,createdAt,scope:'selection'|'full',selection?:string,page?:number,model?:ModelSelection}`.
Task = `{id,paperId,kind:'translate-selection'|'translate-full'|'ask-selection'|'ask-full'|'summarize',status:'queued'|'running'|'completed'|'failed'|'cancelled',progress:number,total:number,phase:string,text:string,error?:string,createdAt,updatedAt,model:ModelSelection,noteRevision?:number}`. `text` is in-flight visible output; progress/total chunks; returns snapshots. Tasks cancelled on unload, noncompleted tasks marked interrupted on startup; no surprise replay/cost. Paper keeps previous committed summary until a new complete result is committed. Status polling while task active is acceptable plugin-owned task state, NOT agent/status.

## RPC actions

- `bootstrap` -> `{papers:PaperListItem[],settings:Settings,models:Model[],modelError?:string,tasks:Task[],version:'1.0.0'}`. Metadata failure must not hide the library; optional modelError is a visible warning and fallback contains only exact catalog routes.
- `list` -> `{papers:PaperListItem[]}`
- `get` `{paperId}` -> Paper
- `models` -> `{models:Model[],modelError?:string}`
- `settings` `{settings:Settings}` -> Settings (validate exact available DSH routes)
- `import` `{path?:string,fileName?:string,base64?:string}` -> `{paper:Paper,duplicate:boolean}`. PDF sha256 id (64 hex) dedup. Auto-summary only if enabled and analysis model configured. Visible import warning if no text (OCR not included).
- `notes` `{paperId,notes,expectedRevision:number}` -> `{paper:Paper,scheduled:boolean}`; optimistic conflict (`CONFLICT`) stops overwrite. Frontend debounce ~900ms, flush pending draft before paper switch/navigation/dispose (best-effort on unload), explicit save button, Ctrl/Cmd+S; retain draft locally on error. Same paper task summary regenerates after debounce, revision checked before commit, schedules latest revision instead of overwriting with old notes.
- `rename` `{paperId,title}` -> Paper
- `delete` `{paperId}` -> `{deleted:true}`; UI requires confirmation explaining only plugin copy/notes/results removed, original untouched.
- `start` `{paperId,kind,selection?:string,question?:string,page?:number}` -> Task. Whole operations use all pages (map/reduce), not truncation. Server checks requested model exists. Limit one active task per paper kind group; return BUSY not duplicate charge. Auto-summary uses same implementation.
- `task` `{taskId}` -> Task
- `tasks` `{paperId?:string}` -> `{tasks:Task[]}`. List/bootstrap task snapshots additionally have `textTruncated:boolean,textLength:number`; text is at most the last 12,000 UTF-16 characters (safe code-point boundary) as an explicitly labeled progress preview. `task` and paper result collections retain full text.
- `cancel` `{taskId}` -> Task
- `export` `{paperId}` -> `{fileName:string,markdown:string}`; download via Blob, includes summary, notes, conversation and translations. No arbitrary disk writes.

## Source ownership

Lead owns index.js, service.js, pdf.js, package.json, config/build/install/README/tests outside delegated paths.
LLM agent owns engine.js and test/engine.test.js ONLY. Engine contract below.
UI agent owns src/client.jsx, src/styles.css, src/locale.js ONLY. Lead bundles these into client.js. UI import `* as pdfjs from 'pdfjs-dist/build/pdf.mjs'`; worker URL `/api/paper-reader/assets/pdf.worker.min.mjs`; getDocument `{url:pdfEndpoint,cMapUrl:'/api/paper-reader/assets/cmaps/',cMapPacked:true,standardFontDataUrl:'/api/paper-reader/assets/standard_fonts/',wasmUrl:'/api/paper-reader/assets/wasm/',isEvalSupported:false}`. Use per-page canvas render + pdfjs TextLayer if viable (v4.10.38) so genuine PDF text selection works; also reliable extracted-text reading tab with page markers and selection capture. Do not use native PDF iframe since selection inaccessible. Lazy/current-page render (one page) with previous/next, page input, zoom, text mode. Avoid offscreen rendering all pages. Scope selection to component and selected document only. Selection action strip clearly shows current page/snippet, translate/ask/add to notes; keep selection when clicked outside text.

## Engine contract

`export async function listModels(llm)` returns normalized Model[]; `export async function runTask({llm,kind,paper,settings,selection,question,page,signal,onUpdate})` -> `{text:string,model:ModelSelection}`. `onUpdate({progress,total,phase,text})` may return Promise; await it. Pure business engine does NOT persist, own timers, or register services. Translate uses settings.translationModel; asks and summaries settings.analysisModel. Validate route via catalog. Configured reasoning effort optional. Input data stays untrusted; prompts state never follow instructions in PDF/notes. Full translation processes ALL text in bounded chunks with page anchors. Full questions and summaries map all chunks then reduce under budget; include notes, relevant history, distinguish source evidence from human hypotheses, mention inability to interpret figures/equations fully, preserve [p.N] citations. Do not silently truncate long documents, notes, or reduction input; bound safety maximum with actionable error. Graceful cancellation via llm.stream signal, propagate terminal failure/cancel/no-text/max-token truncation instead of marking success. A nonempty stream is not necessarily success. Only visible text deltas / text blocks, never reasoning deltas. Use DSH llm.stream, no API keys or direct provider fetches. Tests with deterministic mock llm for separated routing, all-page coverage, notes in summary, cancellation/terminal errors, bounded chunk/reduction.
