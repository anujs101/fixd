# Interview change summary

## Patch approval

Repair previously disabled the interactive prompt without supplying approval. The integration fixture reproduced the problem by exercising the real patcher with a fixed model proposal and a fixture checker. The repaired workflow previews a batch, asks once, and validates file state again before writing. Chat still prompts per action. The default scaffolding option explicitly authorizes new-file creation.

A broad autoapproval flag would restore writes while bypassing review. A typed policy makes the intended authority visible in each caller. Fingerprints protect against stale approval, while a future filesystem transaction must address races and partial failures. Three integration cases cover approval, decline and invalidation after intervening edits.

Interview question: What does the user approve, and what happens when an affected file changes before the action executes?

## Model commands

Chat previously treated shell prefixes and model classification as sufficient authority to execute, and init poststeps entered the shell through a different path. The shared executor validates a literal argv action and requires confirmation before spawning it. Two tests cover rejected syntax, refusal and successful execution of a harmless version check. A fully typed provider action schema could support richer arguments in a later phase. The scope here is application policy for proposed commands. Approved binaries and repository scripts retain normal host permissions.

Interview question: Why can a script or test runner change files even when it takes ordinary arguments?
