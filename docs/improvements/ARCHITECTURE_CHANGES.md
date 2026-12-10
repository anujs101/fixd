# Architecture changes

Repair offers a reviewed batch, chat approves individual patches, and interactive scaffolding approves a reviewed batch. The explicit default scaffold option limits automatic writes to new files. The patcher copies proposal values and fingerprints affected files before preview, including both sides of a rename. It checks state again after approval and before each action. Overlapping targets in a batch require separate approval.

The typed contract also supports read-only rejection and preview-only operations. Full command policy, unified verification and the evaluation harness are separate phases.

Both plan entry points run static checks before endpoint preflight and memory. They return a report of available static evidence. Applying a fix requires starting an interactive doctor session.
