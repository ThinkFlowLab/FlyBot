---
name: prove-it-works
description: Working principles for changes that must really work — show evidence from the real result, build in small checkable steps, question the request before building, and turn repeated mistakes into checks.
---

# Prove it works

Use these principles when you change code, documents or settings that someone will rely on.

## Show the real result

"Done" means you watched the change work, not that it should work. Run the program, the test or the command the user will run, and look at what it produced. Report what you saw: the command, the output that matters, the file or screen that changed. If you could not run it, say so plainly and say what is left unchecked.

## Build in steps you can check

Split the work into steps that each end in something you can check on its own: a test that passes, a page that loads, a file that opens. Finish and check one step before you start the next. When a step fails, you know which change caused it.

## Question the request first

Before you build, ask whether the request solves the problem behind it. Look for the simpler change, the existing feature that already does it, or the fact that makes the plan unnecessary. If you find one, say so before you start; if not, build what was asked.

## Test what the user sees

Check behavior from the outside: inputs, outputs, files, messages, screens. A check that only confirms the code is shaped a certain way does not show that it works, and it breaks when the code is rewritten.

## Turn lessons into checks

When the same mistake happens twice, do not just remember it: add a test, a lint rule, a script or a note in the project's own instructions so the next attempt fails early. Propose the change and let the user decide whether to keep it.
