# Recall / 回想

Recall is a private reflection workspace, not a session-log browser.

## Daily flow

1. Open **回想工作台** from the left sidebar.
2. Create any number of free-form cards. A card can be a fragment, thought, work note, decision, or question; there is no completion checkbox or deadline.
3. At the configured nightly time (02:00 by default), a scheduled DSH agent reads that day's notes and existing memories. It saves the clear parts as a durable memory and queues only concrete clarification questions.
4. At the configured morning time (08:45 by default), another scheduled DSH agent asks the pending questions. Answers become clarification memories.
5. In any DSH conversation, ask about today's work, a weekly/monthly review, a past decision, or a line of thought. The `dsh_recall` tool supplies the notes, memories, and pending questions to the current DSH model.

The default data file is local to the active profile at `data/dsh-recall/recall.json`. The panel supports editing and deleting notes, reviewing memories, answering pending questions, and copying a Markdown export. Times use the Host timezone unless the plugin configuration specifies an IANA timezone.
