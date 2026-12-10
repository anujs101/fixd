# Safety and reliability

Patch approval is tied to the reviewed proposal and current file contents and metadata. A stale proposal requires fresh review. This is an application check. Path-based validation and the subsequent write remain separate operations, so concurrent filesystem changes can race them. Existing backups still have incomplete rollback semantics. Preview policy in the patcher is distinct from the doctor CLI plan workflow.

Chat and init command execution share a literal argv parser and confirmation gate. Package installation, tests and builds use that gate. The child environment excludes ambient API keys by default. Approved commands still run under the user's host identity and may read files or invoke additional processes. The legacy text protocol deliberately rejects quoting, pipelines, expansions and redirection.
