# Recall / 回想

Recall is a private reflection workspace, not a session-log browser.

## Daily flow

1. Open **回想工作台** from the left sidebar.
2. Create any number of free-form daily note cards.
3. Create tasks with a title and description, or let the nightly review create them from new work.
4. At the configured nightly time (02:00 by default), a scheduled DSH agent reads that day's notes and the active task descriptions. It appends a dated progress entry to matching tasks and creates a new task when there is no match.
5. Mark a task complete yourself when it is finished. Completed tasks are not included in future nightly review, but remain searchable and can still be used to answer questions.
6. In any DSH conversation, ask about today's work, a task, a weekly/monthly report, or a past decision. The `dsh_recall` tool supplies notes and task progress.

Question generation and the morning question schedule are intentionally disabled. Existing legacy question data is retained for compatibility but no new questions or answer memories are created.

The default data file is local to the active profile at `data/dsh-recall/recall.json`. Times use the Host timezone unless the plugin configuration specifies an IANA timezone.
