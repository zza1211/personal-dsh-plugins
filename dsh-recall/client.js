window.__ModuleLoader__.load({
  id: '@local/dsh-recall',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'dsh-recall';
    const PANEL_ID = 'dsh-recall';
    const en = {
      title: 'Recall workspace', subtitle: 'Write freely. Let DSH turn your notes into durable memories.', notes: 'Daily notes', memories: 'Memories', questions: 'Questions',
      newNote: 'New note', addCard: '＋ New card', noteCount: '{count} notes', titleLabel: 'Title', contentLabel: 'What is on your mind?', titlePlaceholder: 'Optional short title', contentPlaceholder: 'Write freely: work, thoughts, decisions, doubts, fragments…', save: 'Save note', update: 'Update note', cancel: 'Cancel', delete: 'Delete', edit: 'Edit',
      emptyNotes: 'No notes for this date yet.', emptyMemories: 'No durable memories yet.', emptyQuestions: 'No pending questions.', date: 'Date', previousDay: 'Previous day', nextDay: 'Next day', today: 'Today', refresh: 'Refresh', loading: 'Loading…', error: 'Something went wrong', saved: 'Saved.', deleted: 'Deleted.',
      schedule: 'Automatic review', scheduleHelp: 'DSH reviews notes at {nightlyTime}, saves clear memories, and queues questions for {morningTime}.', reviewNow: 'Review now', questionsNow: 'Ask questions now', running: 'Starting…',
      answerPlaceholder: 'Answer in your own words…', submitAnswer: 'Save answer', answered: 'Answered', pending: 'Pending', source: 'Source', noTitle: 'Untitled note', confirmDelete: 'Delete this note?', discard: 'Discard this draft?', close: 'Close', openNote: 'Open note',
      askDsh: 'Ask DSH naturally', askDshHelp: 'Ask what you did today, request a weekly/monthly report, or ask about a past decision. DSH can combine these notes and memories through dsh_recall.', export: 'Export markdown', exportDone: 'Markdown copied.',
    };
    const zh = {
      title: '回想工作台', subtitle: '自由记录每天的工作和思路，由 DSH 整理为持久化记忆。', notes: '每日记录', memories: '持久记忆', questions: '待回答问题',
      newNote: '新建记录卡片', addCard: '＋ 新卡片', noteCount: '{count} 张卡片', titleLabel: '标题', contentLabel: '想记录什么？', titlePlaceholder: '可选的简短标题', contentPlaceholder: '自由写：工作、想法、决定、疑问、草稿……', save: '保存记录', update: '更新记录', cancel: '取消', delete: '删除', edit: '编辑',
      emptyNotes: '这一天还没有记录。', emptyMemories: '还没有持久化记忆。', emptyQuestions: '没有待回答的问题。', date: '日期', previousDay: '前一天', nextDay: '后一天', today: '今天', refresh: '刷新', loading: '加载中…', error: '操作失败', saved: '已保存。', deleted: '已删除。',
      schedule: '自动审视', scheduleHelp: 'DSH 每天 {nightlyTime} 审视记录，保存清晰记忆，并在 {morningTime} 推送需要确认的问题。', reviewNow: '立即审视', questionsNow: '立即提问', running: '启动中…',
      answerPlaceholder: '用自己的话回答……', submitAnswer: '保存回答', answered: '已回答', pending: '待回答', source: '来源', noTitle: '未命名记录', confirmDelete: '确定删除这条记录吗？', discard: '放弃当前草稿？', close: '关闭', openNote: '打开记录',
      askDsh: '直接和 DSH 对话', askDshHelp: '在任意 DSH 会话中问“我今天做了什么”、请求周报/月报，或询问过去的决定。DSH 会通过 dsh_recall 组合每日记录和持久记忆。', export: '导出 Markdown', exportDone: 'Markdown 已复制。',
    };
    const CSS = `
      .dsh-recall{height:100%;min-height:0;overflow:auto;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:13px/1.6 inherit}
      .dsh-recall *{box-sizing:border-box}.dsh-recall-page{max-width:1060px;margin:0 auto;padding:34px clamp(20px,5vw,64px) 64px;display:flex;flex-direction:column;gap:18px}
      .dsh-recall h1,.dsh-recall h2,.dsh-recall h3,.dsh-recall p{margin:0}.dsh-recall h1{font-size:26px;font-weight:650;letter-spacing:-.035em}.dsh-recall h2{font-size:15px;font-weight:650}.dsh-recall h3{font-size:13px;font-weight:600}
      .dsh-recall-muted{color:var(--dsw-alias-label-secondary)}.dsh-recall-header{display:flex;justify-content:space-between;gap:18px;align-items:flex-end;flex-wrap:wrap;padding:2px 0 5px}.dsh-recall-header p{margin-top:5px;font-size:13px;color:var(--dsw-alias-label-secondary)}
      .dsh-recall-row{display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap}.dsh-recall-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
      .dsh-recall-tabs{display:flex;gap:24px;border-bottom:1px solid var(--dsw-alias-border-l1);padding:0 3px}.dsh-recall-tabs button{border:0;border-bottom:2px solid transparent;margin-bottom:-1px;padding:9px 0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit}.dsh-recall-tabs button[aria-current=page]{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-brand-primary);font-weight:650}
      .dsh-recall-card{border:1px solid var(--dsw-alias-border-l1);border-radius:16px;padding:18px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:14px}.dsh-recall-card--quiet{background:transparent;border-color:transparent;padding:0}.dsh-recall-editor{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,var(--dsw-alias-border-l1));box-shadow:0 10px 28px color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent)}
      .dsh-recall-field{display:flex;flex-direction:column;gap:6px;font-weight:500}.dsh-recall-grid{display:grid;grid-template-columns:1fr;gap:12px}.dsh-recall input,.dsh-recall textarea{width:100%;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:10px 12px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit}.dsh-recall textarea{min-height:140px;resize:vertical}.dsh-recall input:focus,.dsh-recall textarea:focus{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 35%,transparent);outline-offset:1px}
      .dsh-recall-btn{min-height:34px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;padding:6px 13px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);cursor:pointer}.dsh-recall-btn:hover{background:var(--dsw-alias-bg-layer-2)}.dsh-recall-btn:disabled{opacity:.55;cursor:not-allowed}.dsh-recall-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}.dsh-recall-add{min-height:38px;padding:7px 16px;font-weight:650}.dsh-recall-danger{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
      .dsh-recall-note-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:14px;align-items:stretch}.dsh-recall-note{position:relative;min-height:190px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:14px;padding:18px 17px 15px;background:linear-gradient(145deg,var(--dsw-alias-bg-layer-1),var(--dsw-alias-bg-base));display:flex;flex-direction:column;gap:12px;box-shadow:0 5px 18px color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent);transition:transform .16s ease,box-shadow .16s ease}.dsh-recall-note:hover{transform:translateY(-2px);box-shadow:0 9px 24px color-mix(in srgb,var(--dsw-alias-label-primary) 10%,transparent)}.dsh-recall-note::before{content:'';position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--dsw-alias-brand-primary);opacity:.75}.dsh-recall-note p{white-space:pre-wrap;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:9;-webkit-box-orient:vertical;overflow:hidden;font-size:14px;line-height:1.7}.dsh-recall-note .dsh-recall-actions{margin-top:auto;padding-top:4px}.dsh-recall-note{cursor:pointer}.dsh-recall-note:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:3px}.dsh-recall-meta{font-size:12px;color:var(--dsw-alias-label-secondary)}.dsh-recall-note-time{font-size:11px;color:var(--dsw-alias-label-secondary);letter-spacing:.02em}.dsh-recall-memory,.dsh-recall-question{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:14px;background:var(--dsw-alias-bg-base);display:flex;flex-direction:column;gap:8px}.dsh-recall-pill{display:inline-flex;padding:2px 8px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:12px}
      .dsh-recall-detail-backdrop{position:fixed;inset:0;z-index:20;display:flex;align-items:center;justify-content:center;padding:24px;background:color-mix(in srgb,var(--dsw-alias-bg-base) 72%,transparent)}.dsh-recall-detail{width:min(720px,calc(100vw - 32px));max-height:min(760px,calc(100vh - 48px));overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:18px;padding:22px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 18px 55px color-mix(in srgb,var(--dsw-alias-label-primary) 18%,transparent);display:flex;flex-direction:column;gap:18px}.dsh-recall-detail-kicker{font-size:15px;font-weight:650}.dsh-recall-detail-body{white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px;line-height:1.8}.dsh-recall-notice{padding:10px 12px;border-radius:9px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-success-primary)}.dsh-recall-error{color:var(--dsw-alias-state-error-primary);white-space:pre-wrap}.dsh-recall-empty{padding:34px 18px;text-align:center;border:1px dashed var(--dsw-alias-border-l1);border-radius:12px;color:var(--dsw-alias-label-secondary)}.dsh-recall code{font:12px ui-monospace,SFMono-Regular,Consolas,monospace}
      @media(max-width:720px){.dsh-recall-page{padding:24px 16px 42px}.dsh-recall-note-grid{grid-template-columns:1fr}.dsh-recall-header{align-items:flex-start}}
    `;
    function dateNow() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; }
    function shiftDate(value, amount) { const d = new Date(`${value}T12:00:00`); d.setDate(d.getDate() + amount); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; }
    async function rpc(action, args = {}) { const response = await fetch('/api/dsh-recall/rpc', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-dsh-recall': '1' }, body: JSON.stringify({ action, args }) }); let result; try { result = await response.json(); } catch { throw new Error(`HTTP ${response.status}`); } if (!response.ok || !result?.ok) throw new Error(result?.error?.message || 'Recall request failed.'); return result.value; }
    function Icon({ size = 18, active }) { return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: active ? 2 : 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, h('path', { d: 'M4 5.5h16v13H4z' }), h('path', { d: 'M7 9h10M7 12h7M7 15h4' }), h('path', { d: 'M15.5 3.5v4M18 5.5h-5' })); }
    function NoteList({ notes, t, onOpen, onEdit, onDelete }) {
      if (!notes?.length) return h('div', { className: 'dsh-recall-empty' }, t('emptyNotes'));
      return h('div', { className: 'dsh-recall-note-grid' }, ...notes.map(note => {
        const open = () => onOpen(note);
        const handleKeyDown = event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); } };
        const header = h('div', { className: 'dsh-recall-row' }, h('span', { className: 'dsh-recall-note-time' }, note.updatedAt ? new Date(note.updatedAt).toLocaleString() : ''));
        const actions = h('div', { className: 'dsh-recall-actions', onClick: event => event.stopPropagation(), onKeyDown: event => event.stopPropagation() }, h('button', { type: 'button', className: 'dsh-recall-btn', onClick: () => onEdit(note) }, t('edit')), h('button', { type: 'button', className: 'dsh-recall-btn dsh-recall-danger', onClick: () => onDelete(note) }, t('delete')));
        return h('article', { className: 'dsh-recall-note', key: note.id, role: 'button', tabIndex: 0, title: t('openNote'), onClick: open, onKeyDown: handleKeyDown }, header, h('p', null, note.content), actions);
      }));
    }
    function NoteDetail({ note, t, onClose, onEdit, onDelete }) {
      if (!note) return null;
      const timestamp = note.updatedAt ? new Date(note.updatedAt).toLocaleString() : '';
      return h('div', { className: 'dsh-recall-detail-backdrop', role: 'presentation', onClick: onClose }, h('article', { className: 'dsh-recall-detail', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('openNote'), onClick: event => event.stopPropagation() }, [
        h('div', { className: 'dsh-recall-row', key: 'head' }, [h('div', { key: 'meta' }, [h('div', { className: 'dsh-recall-detail-kicker', key: 'kicker' }, t('notes')), h('span', { className: 'dsh-recall-note-time', key: 'time' }, timestamp)]), h('button', { type: 'button', className: 'dsh-recall-btn', onClick: onClose, key: 'close' }, t('close'))]),
        h('div', { className: 'dsh-recall-detail-body', key: 'body' }, note.content),
        h('div', { className: 'dsh-recall-actions', key: 'actions' }, [h('button', { type: 'button', className: 'dsh-recall-btn dsh-recall-primary', onClick: () => { onClose(); onEdit(note); }, key: 'edit' }, t('edit')), h('button', { type: 'button', className: 'dsh-recall-btn dsh-recall-danger', onClick: () => { void onDelete(note); }, key: 'delete' }, t('delete'))]),
      ]));
    }
    function MemoryList({ memories, t }) { if (!memories?.length) return h('div', { className: 'dsh-recall-empty' }, t('emptyMemories')); return h('div', { className: 'dsh-recall-note-grid' }, ...memories.map(memory => h('article', { className: 'dsh-recall-memory', key: memory.id }, h('div', { className: 'dsh-recall-row' }, h('h3', null, memory.date), h('span', { className: 'dsh-recall-pill' }, memory.kind)), h('p', null, memory.summary), h('span', { className: 'dsh-recall-meta' }, `${t('source')}: ${memory.sourceNoteIds?.length || 0} notes`)))); }
    function QuestionList({ questions, t, reload, setNotice }) { if (!questions?.length) return h('div', { className: 'dsh-recall-empty' }, t('emptyQuestions')); return h('div', { className: 'dsh-recall-note-grid' }, ...questions.map(item => h(Question, { key: item.id, item, t, reload, setNotice }))); }
    function Question({ item, t, reload, setNotice }) { const [answer, setAnswer] = React.useState(''); const [saving, setSaving] = React.useState(false); const submit = async () => { if (!answer.trim()) return; setSaving(true); try { await rpc('answer_question', { id: item.id, answer }); setAnswer(''); setNotice(t('saved')); await reload(); } catch (error) { setNotice(`${t('error')}: ${error.message}`); } finally { setSaving(false); } }; return h('article', { className: 'dsh-recall-question' }, h('div', { className: 'dsh-recall-row' }, h('p', null, item.question), h('span', { className: 'dsh-recall-pill' }, item.status === 'answered' ? t('answered') : t('pending'))), item.status === 'pending' && h('div', { className: 'dsh-recall-actions' }, h('input', { value: answer, placeholder: t('answerPlaceholder'), onChange: event => setAnswer(event.target.value) }), h('button', { type: 'button', className: 'dsh-recall-btn dsh-recall-primary', disabled: saving || !answer.trim(), onClick: submit }, saving ? t('loading') : t('submitAnswer')))); }
    function Panel({ ctx }) {
      const subscribe = React.useCallback(listener => ctx.locale.subscribe(listener), [ctx]);
      const snapshot = React.useCallback(() => ctx.locale.getSnapshot(), [ctx]);
      const locale = React.useSyncExternalStore(subscribe, snapshot, snapshot);
      const t = React.useMemo(() => ctx.locale.bind(NS), [ctx, locale]);
      const [tab, setTab] = React.useState('notes');
      const [date, setDate] = React.useState(dateNow());
      const [notes, setNotes] = React.useState([]);
      const [memories, setMemories] = React.useState([]);
      const [questions, setQuestions] = React.useState([]);
      const [status, setStatus] = React.useState(null);
      const [drafts, setDrafts] = React.useState([]);
      const [busy, setBusy] = React.useState(false);
      const [notice, setNotice] = React.useState(null);
      const [selectedNote, setSelectedNote] = React.useState(null);
      const load = React.useCallback(async () => {
        setBusy(true);
        try {
          const values = await Promise.all([rpc('note_list', { date, limit: 100 }), rpc('memory_list', { limit: 100 }), rpc('pending_questions', {}), rpc('status')]);
          setNotes(values[0]); setMemories(values[1]); setQuestions(values[2]); setStatus(values[3]);
        } catch (error) { setNotice(`${t('error')}: ${error.message}`); }
        finally { setBusy(false); }
      }, [date, t]);
      React.useEffect(() => { void load(); }, [load]);
      const openNew = () => setDrafts(items => [...items, { id: `draft-${Date.now()}-${items.length}`, title: '', content: '', day: date }]);
      const updateDraft = (id, patch) => setDrafts(items => items.map(item => item.id === id ? { ...item, ...patch } : item));
      const discardDraft = id => setDrafts(items => items.filter(item => item.id !== id));
      const saveDraft = async (draft, event) => {
        event?.preventDefault?.(); if (!draft.content.trim()) return; setBusy(true);
        try { await rpc('note_create', { title: draft.title, content: draft.content, day: draft.day }); discardDraft(draft.id); setNotice(t('saved')); await load(); }
        catch (error) { setNotice(`${t('error')}: ${error.message}`); } finally { setBusy(false); }
      };
      const edit = note => setDrafts(items => [...items, { id: `edit-${note.id}`, title: note.title || '', content: note.content || '', day: note.day, editingId: note.id }]);
      const remove = async note => {
        if (!window.confirm(t('confirmDelete'))) return false; setBusy(true);
        try { await rpc('note_delete', { id: note.id }); if (selectedNote?.id === note.id) setSelectedNote(null); setNotice(t('deleted')); await load(); return true; }
        catch (error) { setNotice(`${t('error')}: ${error.message}`); return false; } finally { setBusy(false); }
      };
      const saveDraftCard = async (draft, event) => {
        event?.preventDefault?.(); if (!draft.content.trim()) return; setBusy(true);
        try {
          if (draft.editingId) await rpc('note_update', { id: draft.editingId, title: draft.title, content: draft.content, day: draft.day });
          else await rpc('note_create', { title: draft.title, content: draft.content, day: draft.day });
          discardDraft(draft.id); setNotice(t('saved')); await load();
        } catch (error) { setNotice(`${t('error')}: ${error.message}`); } finally { setBusy(false); }
      };
      const run = async action => { setBusy(true); try { await rpc(action); setNotice(t('running')); await load(); } catch (error) { setNotice(`${t('error')}: ${error.message}`); } finally { setBusy(false); } };
      const exportMd = async () => { try { await navigator.clipboard.writeText(await rpc('export_markdown', { date, period: 'day' })); setNotice(t('exportDone')); } catch (error) { setNotice(`${t('error')}: ${error.message}`); } };
      const editors = drafts.filter(item => item.day === date).map(draft => h('form', { className: 'dsh-recall-card dsh-recall-editor', key: draft.id, onSubmit: event => saveDraftCard(draft, event) }, [
        h('div', { className: 'dsh-recall-row', key: 'head' }, [h('h2', { key: 'title' }, draft.editingId ? t('update') : t('newNote')), h('button', { key: 'cancel', type: 'button', className: 'dsh-recall-btn', onClick: () => discardDraft(draft.id) }, t('cancel'))]),
        h('div', { className: 'dsh-recall-grid', key: 'fields' }, h('label', { className: 'dsh-recall-field', key: 'content' }, [t('contentLabel'), h('textarea', { value: draft.content, maxLength: 20000, autoFocus: true, placeholder: t('contentPlaceholder'), onChange: event => updateDraft(draft.id, { content: event.target.value }) })])),
        h('div', { className: 'dsh-recall-actions', key: 'actions' }, h('button', { type: 'submit', className: 'dsh-recall-btn dsh-recall-primary', disabled: busy || !draft.content.trim() }, draft.editingId ? t('update') : t('save'))),
      ]));      const notesView = h(React.Fragment, null, [
        h('section', { className: 'dsh-recall-card', key: 'toolbar' }, [h('div', { className: 'dsh-recall-row', key: 'row' }, [h('div', { key: 'label' }, [h('h2', { key: 'heading' }, `${t('notes')} · ${date}`), h('span', { className: 'dsh-recall-meta', key: 'count' }, t('noteCount', { count: notes.length }))]), h('div', { className: 'dsh-recall-actions', key: 'actions' }, [h('button', { type: 'button', className: 'dsh-recall-btn', onClick: () => setDate(shiftDate(date, -1)), key: 'prev' }, t('previousDay')), h('button', { type: 'button', className: 'dsh-recall-btn', onClick: () => setDate(dateNow()), key: 'today' }, t('today')), h('button', { type: 'button', className: 'dsh-recall-btn', onClick: () => setDate(shiftDate(date, 1)), key: 'next' }, t('nextDay')), h('button', { type: 'button', className: 'dsh-recall-btn dsh-recall-primary dsh-recall-add', onClick: openNew, key: 'add' }, t('addCard'))])])]),
        editors,
        h('section', { className: 'dsh-recall-card', key: 'list' }, h(NoteList, { notes, t, onOpen: setSelectedNote, onEdit: edit, onDelete: remove })),
      ]);
      const contentView = tab === 'notes' ? notesView : tab === 'memories' ? h('section', { className: 'dsh-recall-card' }, [h('h2', { key: 'heading' }, t('memories')), h(MemoryList, { memories, t, key: 'list' })]) : h('section', { className: 'dsh-recall-card' }, [h('h2', { key: 'heading' }, t('questions')), h(QuestionList, { questions, t, reload: load, setNotice, key: 'list' })]);
      return h('section', { className: 'dsh-recall', 'aria-label': t('title') }, [h('style', { key: 'style' }, CSS), h('div', { className: 'dsh-recall-page', key: 'page' }, [
        h('header', { className: 'dsh-recall-header', key: 'header' }, [h('div', { key: 'intro' }, [h('h1', { key: 'title' }, t('title')), h('p', { className: 'dsh-recall-muted', key: 'subtitle' }, t('subtitle'))]), h('div', { className: 'dsh-recall-actions', key: 'actions' }, [h('button', { type: 'button', className: 'dsh-recall-btn', disabled: busy, onClick: () => void load(), key: 'refresh' }, busy ? t('loading') : t('refresh')), h('button', { type: 'button', className: 'dsh-recall-btn', onClick: exportMd, key: 'export' }, t('export'))])]),
        h('section', { className: 'dsh-recall-card', key: 'schedule' }, [h('h2', { key: 'heading' }, t('schedule')), h('p', { className: 'dsh-recall-muted', key: 'help' }, t('scheduleHelp', { nightlyTime: status?.nightlyTime || '02:00', morningTime: status?.morningTime || '08:45' })), h('div', { className: 'dsh-recall-actions', key: 'actions' }, [h('button', { type: 'button', className: 'dsh-recall-btn', disabled: busy, onClick: () => void run('review_now'), key: 'review' }, t('reviewNow')), h('button', { type: 'button', className: 'dsh-recall-btn', disabled: busy, onClick: () => void run('questions_now'), key: 'questions' }, t('questionsNow'))])]),
        h('section', { className: 'dsh-recall-card', key: 'ask' }, [h('h2', { key: 'heading' }, t('askDsh')), h('p', { className: 'dsh-recall-muted', key: 'help' }, t('askDshHelp'))]),
        h('nav', { className: 'dsh-recall-tabs', key: 'tabs' }, ['notes', 'memories', 'questions'].map(id => h('button', { type: 'button', key: id, 'aria-current': tab === id ? 'page' : undefined, onClick: () => setTab(id) }, t(id)))),
        notice && h('div', { className: 'dsh-recall-notice', role: 'status', key: 'notice' }, notice),
        h('div', { key: 'content' }, contentView),
         selectedNote && h(NoteDetail, { key: 'detail', note: selectedNote, t, onClose: () => setSelectedNote(null), onEdit: edit, onDelete: remove }),
      ])]);
    }    class ErrorBoundary extends React.Component { constructor(props) { super(props); this.state = { error: null }; } static getDerivedStateFromError(error) { return { error }; } render() { if (this.state.error) return h('section', { className: 'dsh-recall dsh-recall-page', role: 'alert' }, h('h1', null, 'Recall workspace'), h('p', null, 'The panel could not load. Please refresh the page.')); return this.props.children; } }
    return { inject: ['slots', 'locale'], apply(ctx) { ctx.effect(() => ctx.locale.register(NS, 'en', en)); ctx.effect(() => ctx.locale.register(NS, 'zh', zh)); const t = ctx.locale.bind(NS); ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 35, label: () => t('title') }, Icon)); ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, function RecallMain() { return h(ErrorBoundary, null, h(Panel, { ctx })); })); } };
  },
});
