---
name: goal-grill
description: Align with the user before writing a group goal — find the facts yourself, ask only the open decisions in one numbered round with a recommended answer each, then write the goal with checks and stages.
---

# Align a goal before you write it

A goal runs for a long time. A wrong guess at the start costs every stage after it. Settle what the user wants first, and spend as little of their time as you can.

## 1. Find the facts yourself

Find out what you can from files, code, earlier chats and records. In the goal group, use `delegate_work` when a member can answer a specific question. From another chat, use `post_to_group` with `intent: "request"` and address the member with `@Name` in that tool's message. Ask the user only for decisions or facts you cannot look up.

## 2. Map what is still open

Write down the choices the goal depends on: scope, what "done" means, how to check it, limits on time, cost, tools or folders, and who does what. Some choices only make sense once others are made; ask only the ones whose earlier choices are settled. Leave out what does not change the plan.

## 3. Ask one round

Ask the open choices in one message. Number them. For each, say what you recommend and why in one line, and the other options in a few words, so the user can answer "all as recommended" or "2: B". Do not ask more than you need. When nothing is open, skip this step.

If the answers open new choices, ask one more short round. Stop asking once the plan is clear.

## 4. Write the goal

Call group_goal start with:

- objective: the one outcome, in the user's terms;
- acceptance: how anyone can check it is done — commands or tests to run, files or results to look at, what evidence to show;
- constraints: the rules every member keeps, including what the user ruled out;
- stages in order: each small enough to check on its own, with its own acceptance and its tasks, each task for one member by name. Give review work to a member who did not do the work.

Then assign the tasks of stage 1. In the goal group, call `delegate_work` with the member's exact name and a self-contained task. From another chat, send the assignments to the goal group with `post_to_group` and `intent: "request"`. Use `@Name` for each assignee in that tool's message. Mentions in your group reply are for display only.

## While the goal runs

When the user corrects the direction, write it into the goal with group_goal revise before you go on, and tell the group what changed.

Apply the same dispatch rules when advancing a stage or assigning rework. When a completed delegation opens your turn, pass its work reference as `follow_up_to` when using `delegate_work` for a distinct new task.
