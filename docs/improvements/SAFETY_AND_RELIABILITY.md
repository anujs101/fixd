# Safety and reliability

Patch approval is tied to the reviewed proposal and current file contents and metadata. A stale proposal requires fresh review. This is an application check. Path-based validation and the subsequent write remain separate operations, so concurrent filesystem changes can race them. Existing backups still have incomplete rollback semantics. Preview policy in the patcher is distinct from the doctor CLI plan workflow.

Chat and init command execution share a literal argv parser and confirmation gate. Package installation, tests and builds use that gate. The child environment excludes ambient API keys by default. Approved commands still run under the user's host identity and may read files or invoke additional processes. The legacy text protocol deliberately rejects quoting, pipelines, expansions and redirection.

The application walks existing path components and rejects links and unsupported target types. Model file access excludes live env files, private-key extensions and reserved directories. Direct context reads also check the opened file. Repository-controlled tool invocations and path races remain separate risks. Model-generated changes to live environment configuration require manual handling.

The journal retains the latest file transaction in project metadata with a per-project exclusive lock. An interrupted mutation or restoration can require manual recovery using the recorded file images. It preserves file bytes and ordinary mode bits within explicit size limits. Directory cleanup, external processes, network operations, extended attributes and historic backup migration are outside the journal's recovery scope. Older backups remain on disk for manual inspection. A concurrent writer can still race path-based file primitives.
