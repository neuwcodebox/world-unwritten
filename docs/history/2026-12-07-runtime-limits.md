# Runtime limits and world-specific AI settings

## Changed

- A Codex turn has no app-imposed duration limit. Stop, engine termination, and process shutdown still cancel in-flight work. The stdio bridge uses elapsed-time connection heartbeats so a healthy, slow HTTP tool call does not look idle to the bridge. Heartbeats do not imply model progress. UI status shows the last reported phase and time since its update, not a guess from duration. Reloading the browser attaches to the existing session job. The launcher records accepted and terminal requests on disk so repeated requests cannot execute the same action twice. After restart it reports an unconfirmed outcome if no terminal receipt exists.
- Settings → AI models saves Master and Player assistant model/effort independently per world. Actors follow Master. A previous shared override migrates to both roles. Blank fields follow Codex defaults. The app can list models and supported reasoning levels from the logged-in Codex account; model settings are applied to resumed turns as well as new ones.
- Published records can be read while a draft runs. Discovery, interactions and publication remain serialized per world. Permission and model settings use separate short locks. An action cannot publish under changed player permissions.
- Actor exchanges advance on real new work instead of a four-actor/five-round cap. Identical requests against the same actor perspective are not repeated. Established actor conversations are forked for draft work and only promoted with a successful result.
- Older calls and chat are pageable in the UI, and the master can consult the complete session tool history. Updated runtime instructions are used in existing worlds without changing their saved seed, policy or previous versions.
- A hybrid search reports an embedding failure and never substitutes a lexical result. A staged search expansion is published only after its requested search succeeds. Incidental word overlap no longer suppresses discovery. Search results can be paged with the current ranking and revision. Removed blanket file-count, document-size, and input-character caps that were lower than actual transport capacity.

## Deliberate boundaries

- The initial transport handshake and metadata lookups retain a responsiveness deadline; starting, resuming, forking, or running an AI conversation has no app deadline. Upstream provider or independent client limits can still apply.
- Authorization, explicit action approval, unguessable owner keys, regular-file validation, and atomic publication remain enforced. Session and request quotas protect the local service; they do not cut off work already accepted. The owner HTTP JSON body is limited to 250,000 bytes; larger world materials can live in Markdown files.
- The local embedding model has a finite input context: vectors represent the title, aliases and opening text, while lexical search uses the entire document. The provider ultimately decides how much context a model can take.
- Cancel after a publish is already committed does not undo that publication; cancel before it prevents promotion. Actual retry, engine failure, engine stop, and user cancellation are distinct. If status cannot be read or updates stop arriving, the UI does not infer the outcome. A missing saved conversation is an error; the app does not create a replacement.

## Verification

The automated suite covers independent roles and legacy settings, resume/reset and actor fork RPC, cancellation, multi-round actor work, rollback, concurrent reads, explicit search failures, status classification, paging, and restored sessions. A previous commit completed an authenticated Oracle playthrough; this revision's changes are verified with the generated Codex protocol contracts, local MCP/UI HTTP integration, and automated tests.
