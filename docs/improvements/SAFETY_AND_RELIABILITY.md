# Safety and reliability

Patch approval is tied to the reviewed proposal and current file contents and metadata. A stale proposal requires fresh review. This is an application check. Path-based validation and the subsequent write remain separate operations, so concurrent filesystem changes can race them. Existing backups still have incomplete rollback semantics. Preview policy in the patcher is distinct from the doctor CLI plan workflow.
