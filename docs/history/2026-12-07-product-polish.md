# Product pass: onboarding, world management, play, and external agents

## Scope

Review the whole path instead of patching a single symptom. Preserve local-first setup, user-selected actions, independent actors, deterministic retrieval, and one clear failure path. No automatic replacement model, search mode, or conversation.

- Launch: reliably locate the installed Codex executable on Windows as well as Unix. Keep normal authentication and do not run shell shims.
- World setup: let the owner edit the title, seed, and policy in the browser with an explicit saved-version check. Keep existing published snapshots and prior conversation records. Keep actor checkpoints and model choices across world edits.
- Play UI: improve the primary journey, result readability and navigation, desktop/mobile layout, approval and error handling, and distinguish work from its last observed progress.
- External AI: document just three discoverable actions and provide meaningful, constrained input/output schemas to both the builtin assistant and external MCP. Continuation is opaque; ranking, storage, and internal error implementation are not the client contract.
- Access: make existing credentials visible by name and date without ever returning their token or hash again. Session authentication is tied to the credential; revocation cancels operations still in progress and does not undo already committed changes.

## Checks

Cover old worlds and new edits, no lost history, stale changes, separate role settings, real HTTP/stdio MCP, credential scope and revocation, operator UI contracts, cold startup and package checks. Label live authenticated validation separately from protocol/automated tests.

## Result

- All 36 automated cases pass, including native Windows package-path resolution fixtures, publication coordination, versioned editing, the public MCP contract over HTTP and stdio, and live connection revocation.
- The packed CLI starts with its documented command. Its matching official Windows npm package layout was checked; a real Windows Codex session was not started here.
- An instrumented DOM using the served HTML and JavaScript passed example open, search and original record access, definition save, one-time credential display, and completion using the approval restored in a new mobile-width view. Model turns in this test were controlled test doubles. It did not test pixels in a real browser or authenticate to Codex. The prior Oracle login test is evidence for the previous runtime, not this revision.
