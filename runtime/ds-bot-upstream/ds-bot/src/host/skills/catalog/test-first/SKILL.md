---
name: test-first
description: Fix a bug or add behavior by writing a test that fails first, then making it pass, then running the whole suite.
---

# Test first

1. **Write the test before the change.** It should describe the behavior the user wants, in the project's existing test style, as small as it can be.
2. **Watch it fail.** Run it and check that it fails for the reason you expect. A test that passes before the change does not test the change; fix the test first.
3. **Make the smallest change that makes it pass.** Do not add behavior the test does not ask for.
4. **Run the whole suite.** Your change can break something else. Fix what you broke; do not change other tests to make them pass unless they were wrong, and say so when you do.
5. **Report both runs.** Say which test you added, that it failed before and passes after, and the result of the full run.

When a test is impossible to write (no test setup, a problem only visible on another machine), say why and give the manual steps that show the change works instead.
