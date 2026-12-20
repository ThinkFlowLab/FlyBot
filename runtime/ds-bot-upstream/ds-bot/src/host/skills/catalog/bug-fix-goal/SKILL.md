---
name: bug-fix-goal
description: A playbook for running a bug fix as a group goal — reproduce, find the cause, fix with a failing test first, and review by a different member, using group_goal and delegate_work.
---

# Run a bug fix as a group goal

Use this when a group should fix one bug and the user wants evidence that it is fixed. You are the admin who sets the goal. Align with the user first (the goal-grill skill), then use these stages.

## Stages

Set the goal with group_goal start. Use the user's words for the objective. Acceptance: the steps that showed the bug no longer show it, a test that failed before the fix now passes, and the existing tests still pass.

1. **Reproduce.** One member follows the report and records the exact steps, inputs and what happened. Acceptance: the steps and their output, or a clear note that the bug did not appear and what was tried. If it does not reproduce, stop and ask the user before going on.
2. **Find the cause.** The same or another member traces the path exercised by the reproduction and tries a check that could disprove the leading explanation. Name the smallest change supported by the result. Acceptance: the cause, where it lives, and what the check showed.
3. **Fix.** A member writes a test that fails because of the bug, then makes the change that makes it pass. Acceptance: the test output before and after, and the full test run.
4. **Review.** Give a member who did not write the fix the acceptance criteria, original reproduction and exact revision or snapshot to check. They rerun the reproduction on the same interface, read the change, and check other affected paths. They report the steps or command, expected and observed results, and any evidence location. List anything they could not verify separately. Neither the author's result nor a check on a different interface substitutes for the rerun.

## Handing out work

- Give each task to one member by name with delegate_work. When the whole group should see it, write @Name in your reply in the group; post_to_group is only for posting into the group from somewhere else.
- Hand out only the tasks of the current stage. Move to the next stage only when the current stage's acceptance is met and its evidence is in the group.
- If a member's evidence does not meet acceptance, send the task back with what is missing.
- When the user changes direction, update the goal with group_goal revise before you go on.
