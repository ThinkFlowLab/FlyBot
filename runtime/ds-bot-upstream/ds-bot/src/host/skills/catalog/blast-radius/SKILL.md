---
name: blast-radius
description: Before you ship a change, name what else it can affect and the one fact that makes it safe, then check that fact.
---

# Check the blast radius

Use this before you finish a change that others depend on: shared code, settings, data formats, anything that runs for every user.

1. **List who uses what you changed.** Search for every caller, reader and writer of the code, file or setting. Include tests, scripts and saved data from older versions.
2. **Name what could go wrong for each.** A changed default, a renamed field, old data that no longer loads, a slower path, a different error.
3. **State why it is safe.** Write the one fact the change depends on, for example "no saved data uses the old field" or "every caller passes a value". Check that fact with a search, a test or a command, and keep the evidence.
4. **Shrink what you cannot check.** If a fact cannot be checked, make the change smaller, keep the old behavior working beside the new one, or ask the user.
5. **Report it.** Say who is affected, the fact you checked, and how you checked it.
