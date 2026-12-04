---
name: verification-skill
description: Write a project's own verification skill and feature map — how to start the real app, walk each user path, and keep evidence anyone can re-check.
---

# Write a verification skill for a project

A project's tests show that its parts work. A verification skill shows that the app works the way a user uses it. Write one when you will check the same project more than once.

## 1. Learn how to run it

Find out, from the project's own files, how to install it, start it and reach it: the commands, ports, sample data, accounts and settings it needs. Run each step yourself and note what failed and how you fixed it. Never use the user's own data or production services; use a test copy or sample data.

## 2. Map the features

List the features a user touches, one line each: what the user does, where (page, command, screen), and what they should see. Group them by area. Mark the ones that break most often or matter most. This is the feature map; keep it short enough to read in one go.

## 3. Write the checks

For each feature on the map, write the path to check it: the steps a user takes, what to look at, and what counts as wrong. Prefer checks that leave evidence: a saved output, a screenshot, a log line, a file. Say how long each check takes, so a quick run can pick the important ones.

## 4. Save it as a skill

Write the result as a skill with:

- a description that names the project and says when to use it;
- a "Start" section with the exact commands to run the app;
- the feature map;
- the checks, each linked to its line on the map;
- a "Known problems" section for setup traps you hit.

Show the draft to the user and save it only when they agree.

## 5. Keep it current

When a feature changes, update its line and its check in the same piece of work. When a check found a real bug, keep the check. When a setup step changed, fix the "Start" section.
