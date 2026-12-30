# Safety and reliability

Patch approval is tied to the reviewed proposal and current file contents and metadata. A stale proposal requires fresh review. This is an application check. Path-based validation and the subsequent write remain separate operations, so concurrent filesystem changes can race them. Existing backups still have incomplete rollback semantics. Preview policy in the patcher is distinct from the doctor CLI plan workflow.

Chat and init command execution share a literal argv parser and confirmation gate. Package installation, tests and builds use that gate. The child environment excludes ambient API keys by default. Approved commands still run under the user's host identity and may read files or invoke additional processes. The legacy text protocol deliberately rejects quoting, pipelines, expansions and redirection.

The application walks existing path components and rejects links and unsupported target types. Model file access excludes live env files, private-key extensions and reserved directories. Direct context reads also check the opened file. Repository-controlled tool invocations and path races remain separate risks. Model-generated changes to live environment configuration require manual handling.

The journal retains the latest file transaction in project metadata with a per-project exclusive lock. An interrupted mutation or restoration can require manual recovery using the recorded file images. It preserves file bytes and ordinary mode bits within explicit size limits. Directory cleanup, external processes, network operations, extended attributes and historic backup migration are outside the journal's recovery scope. Older backups remain on disk for manual inspection. A concurrent writer can still race path-based file primitives.

Session limits apply to model requests, proposed commands and patch transactions. Waiting for human input and fixed diagnostic subprocesses still have separate limits. Budget reservations conservatively charge UTF-8 bytes plus framing for input and requested maximum tokens for output. Provider usage is recorded separately when supplied by completed nonstreaming responses. Doctor telemetry contains operational metadata, omits prompts, tool output and URLs, and creates an owner-readable local JSONL file. No pricing model is applied.

Repository guidance, persisted memory and retrieved context are untrusted evidence. Common credentials and exact configured environment key values are redacted before outbound provider calls. Free-form text can still contain secrets the redactor cannot recognize, and text labels cannot prevent all prompt injection. The context budget estimates from UTF-8 bytes and reserves output capacity. An oversized enriched request may need narrower evidence selection.

Doctor's scanner and checker subprocesses inherit only `PATH`, `LANG`, and `TERM`, as do the existing approved command and semantic check runners. Go cannot run without its cache folders, so they also receive `GOCACHE`, `GOPATH` and, if set, `GOMODCACHE`. `HOME` stays withheld.

Each approved project check runs in its own process group without input. When it runs out of time, is cancelled, or fixd itself ends, the whole group is stopped, so no test worker or server is left behind. A check that runs out of time twice is not started again in that session.

`~/.config/fixd/config.json` holds API keys and is saved so that only its owner can read it. A file saved by an older version is corrected the next time fixd reads it. The provider adapters still use credentials in the parent process. This controls environment inheritance. Approved project tools retain access to files and other resources available to the current account.
