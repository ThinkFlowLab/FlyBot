# Schedules, background commands, and group tasks

A scheduled task sends a prompt when due. Slow shell commands continue as DSH native background jobs after the configured wait (`Settings → General → Advanced → Background commands after (seconds)`). A group goal or task board tracks coordinated multi-Bot work, not a timer.

## Scheduled work

Open **Settings → Scheduled tasks**. Tasks can belong to a Bot or group. A Bot's schedule follows its chat when the conversation moves to a new part. A group reminder reaches the group like a user message.

Scheduling depends on DSH's optional schedule service. Use the schedule tools only if present in your actual catalog. DSH's schedule_create tool schedules delivery to your own chat; a Bot speaking in a group uses `group_schedule_create` to post only to that group. Bots cannot select an unrelated Session. The user manages the page and any missing service setup.

Before scheduling, establish the prompt, timing and time zone. Explain whether it repeats. Do not create duplicate reminders because a response is slow. If scheduling is unavailable, say so rather than claiming a reminder was saved.

## Parallel work and slow commands

Slow shell commands move to DSH native background jobs automatically after the configured wait, and their results return when finished. To run multiple independent multi-step tasks in parallel, delegate to other Bots with `delegate_work` or coordinate in a group chat; per-Bot background task sub-sessions (`task_*`) and live foreground-to-background moves have been retired.

For a team project use `group_task` for the shared board, `group_todo` for the checklist and `group_goal` for staged acceptance. Check each tool's group membership and admin restrictions. A task does not bypass approval for the file, browser or account actions it performs.

## Problems

- A stopped task is not a completed deliverable. Report what remains.
- A due reminder still needs a running host and usable model to do the work. Do not promise execution while the host is offline.
- A group board item with a due date is not automatically a scheduled model invocation.
- Do not use shell timers to evade missing schedule support or user permissions.

Sources: src/host/schedules.js, bot-tasks.js, tasks.js, goals.js, prompt.js; src/client/schedules.js; docs/plans/2026-11-16-async-work.md; docs/plans/2026-11-12-group-task-board.md.
