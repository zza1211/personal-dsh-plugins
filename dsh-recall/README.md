# DSH Recall / 回想

Recall is a personal reflection workspace inside DSH, not a session viewer.

- Write anything as free-form daily notes and split the day into as many cards as useful.
- Organize durable memory as tasks: each task has a title, description, dated progress entries, and an active/completed state.
- The nightly DSH review reads only active tasks, matches them against that day's notes, appends concrete progress to matching tasks, and creates a task for new work.
- Completion is explicit and manual. Completed tasks are excluded from nightly review but remain searchable and available for questions.
- Question generation and the morning question workflow are disabled; no answers are converted into memories.
- Let the current DSH model use `dsh_recall` to combine notes and task progress when answering questions or writing daily/weekly/monthly reports.

All data is stored locally in the active DSH profile under `data/dsh-recall/recall.json` by default. Existing legacy memories are migrated into active tasks when the plugin upgrades; old question records are retained in the file but no new questions are generated.
