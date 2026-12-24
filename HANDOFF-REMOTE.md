# Handoff to an independent BB server

This is a one-way, user-selected copy of saved conversation events and selected
project attachments. It requires the matching federation plugin with the fixed
`handoff*` RPC contract. The existing same-server handoff path stays separate.

Open Hand off, then **Hand off to an independent BB server**. Select a configured
server/project, a connected machine's ready environment, and a provider/model
reported by that remote environment. Review the source snapshot and choose which
attachments to copy. No attachment is selected by default. The final button copies
the snapshot and starts one remote session; opening the panel reads the saved snapshot and up to 14 stored attachments locally
to resolve their metadata and hashes. Nothing is sent remotely until confirmation.

The destination owns execution and permissions. No remote machine is enrolled in
primary BB. The transfer exports no credentials or native provider session and
creates no callback, parent/lifecycle link or reverse channel. Recorded history
can still contain private data: only transfer a source you intend to share.

## Limits and incomplete operations

- Primary BB → configured remote project only; no remote → primary import.
- Existing ready remote environments only. No checkout creation, working-tree
  patches, whole directory sync or arbitrary local filesystem reads.
- Saved events: up to 128 MiB and 250,000 events, fixed at preview time. Histories
  over 4 MiB are gzip-compressed losslessly and split into JSON text parts below
  the existing 4 MiB per-file limit. The receiving agent gets reconstruction and
  SHA-256 verification instructions. The existing 16 MiB/16-file transfer budget
  still applies; incompressible histories may exceed it and are rejected explicitly
  without dropping events. A changed
  snapshot is rejected. Provider-hidden state is not recoverable.
- Up to 14 selected attachments, 4 MiB per file and 16 MiB total including the
  snapshot. Supported: text, Markdown, JSON/JSONL, PDF and raster images.
- Only stored project attachments referenced in typed user input positions can
  be selected. URLs, absolute host paths and arbitrary tool output are not read.
- Starting a transfer returns a queued acknowledgement before recapturing history
  or uploading files. A single BB background service processes accepted transfers;
  the panel polls read-only status and shows the current phase, uploaded count and
  bounded failure message. Long transfers do not hold the browser RPC open.
- Disabling/reloading the plugin stops before the next remote mutation. An already
  issued call may still finish. Queued/in-flight work is never replayed after a
  reload; its saved snapshot and operation ID remain available through status.
  A queued acknowledgement does not confirm upload or session creation.
- Reading history, attachments, destinations and transfer status is repeated when
  the connection to BB drops, up to three tries. An attachment BB still did not
  answer for fails the preparation instead of being listed as unsupported.
- Upload/create calls have no automatic retry. State persists in both plugins.
  An interrupted transfer can leave uploaded files or a created thread remotely.
  Use **Check transfer status** before manually starting another transfer.
- A returned thread ID confirms creation, not model completion or comprehension.
- **Open the remote session** stays on this BB's address: the Federation plugin
  serves the remote project and thread there.
- Only reasoning levels the Federation plugin can pass on are offered. For a model
  whose default is a newer level, the choice starts at **Provider default**.
- Federation uses internal client transport hooks. The handoff RPC exception is
  a fixed method list; legacy machine-management RPCs remain unsupported remotely.

No additional agent tools or consumer permissions are enabled by this feature.
`allowWrites` on the selected connection is required; `allowAgentReads` is unchanged.

## Continue a remote source on the same server

Requires the matching Federation source RPC. In the remote panel, select the
source server and enter the exact source thread ID, then click **Prepare remote history**.
Editing the source clears the prepared snapshot and never reads history automatically. The configured project and
verified server/project/thread tuple are shown before transfer. Select an existing
workspace on that same server/project, then explicitly select the provider (for
example Codex), model and reasoning effort. Preparation reads saved events only;
it does not start a model. The remote sequence boundary is independent of any
selected message on the primary BB.

Starting creates an independent continuation using the existing transfer queue.
The source is never deleted, archived or woken. Raw history is reference data;
credentials and native provider sessions are not copied. Remote attachment bytes
are currently unavailable and are reported as missing. A changed source or
connection aborts before commit. After an ambiguous create result, inspect the
saved operation status; do not repeat creation or prepare a replacement blindly.

Acceptance must separately verify the exact tuple, selected provider and new
remote thread, plus unchanged source status. Synthetic tests do not prove live
remote delivery. Do not use real project identities in fixtures or public logs.
