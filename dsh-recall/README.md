# DSH Recall / 回想

Recall is a personal reflection workspace inside DSH, not a session viewer.

- Write anything as free-form daily notes and split the day into as many cards as useful.
- Keep durable memories generated from those notes, plus answers to follow-up questions.
- Let the current DSH model use `dsh_recall` to combine notes and memories when answering questions or writing daily/weekly/monthly reports.
- A nightly scheduled DSH agent reviews the day at 02:00 by default. It saves a clear summary and queues at most a few clarification questions.
- A second scheduled DSH agent runs at 08:45 by default, asks pending questions, and saves the user's answers as clarification memories.

All data is stored locally in the active DSH profile under `data/dsh-recall/recall.json` by default. The plugin does not write custom session events.
