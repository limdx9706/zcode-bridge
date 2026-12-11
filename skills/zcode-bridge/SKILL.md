---
name: zcode-bridge
description: >-
  Drive ZCode desktop conversations: send a task to a ZCode session and wait for
  it to finish, read what ZCode did, answer its questions, or stop a run. Use when
  the user wants to delegate work to ZCode ("让 ZCode 做", "发给 ZCode", "派给 ZCode"),
  check on or review a ZCode conversation, resume a stuck ZCode session, or hand
  findings back to the same ZCode chat. Reaches for zcode_send_message → zcode_wait;
  never polls with sleep + read_session.
audience: agent
---

# ZCode Bridge

ZCode desktop runs its own agent in persistent conversations. This MCP lets you
put a task into one of those conversations and get the result back when it's done.
The tools' parameter details live in the MCP itself; this skill is about when to
reach for them and how the pieces compose.

## The one pattern that matters

```
zcode_send_message(session_id, text, wait_seconds: 0)   → operation_id
zcode_wait(operation_id, timeout_ms: 10800000)          → blocks until done
```

`zcode_wait` is a single call that blocks until the task reaches a terminal
state — up to 3 hours by default. ZCode may run for minutes; that's what the call
is for. When it returns `completed`, `result.text` is the final reply. Do the
acceptance review then.

What `zcode_wait` can return:

| status | meaning | next step |
|---|---|---|
| `completed` | ZCode finished this input | review `result.text` |
| `input_required` | ZCode is asking a question | `zcode_resolve_interaction` with the pending id, then `zcode_wait` the same operation_id |
| `failed` / `cancelled` | run errored / user stopped | read `last_error`, decide whether to resend |
| `unknown` | handle untrackable or desktop unreachable | read `message`; `zcode_read_session` to check manually; don't resend blindly |
| `working` + `wait_timed_out` | budget ran out, task continues | `zcode_wait` the same operation_id again |
| `working` + `checkpoint: background-running` | the turn ended but this task's background work is still running | keep `zcode_wait`-ing the same operation_id |
| `stalled` | a background work finished but ZCode was not woken to consume the result | send a short nudge message, then `zcode_wait` the same operation_id |
| `stalled` + `stall_reason: queue-held` / `queue-stuck` | the queued input has not started (desktop queue paused / not sent once idle; `cause: session-goal` means the session goal record on the desktop holds the queue — a record stopped by the user keeps holding it until it ends, is cleared, or the user clicks send-now; `goal` is only what the snapshot claims) | follow `hint`, then `zcode_wait` the same operation_id |
| `failed` + `last_error.code: queued-input-dropped` | the queued input never ran (neither queued nor in history) | resend the task |

`completed` means the triggered turn ended **and** the session has no in-flight
work this task left behind (background shells / subagents / an active goal).
Auto-wake turns triggered by background notifications are waited through; the
`turns` field is a timing-based estimate, not an exact turn count or a completion signal.

Interjections into a running turn (UI messages or `guide`) never end the turn: the task's own
handle returns the turn's last output. A handle's result is the last output of its own run (its turn, the
interjections inside it, and continuation turns woken by the background work it left behind): when a queued
task and an earlier task's background continuation interleave, each handle returns its own.
After `input_required`, answer and `zcode_wait` the same
handle — it resumes once the interaction is resolved.

**Never** substitute `sleep` + `zcode_read_session` for `zcode_wait`. Reading
history repeatedly pulls ZCode's whole output into your context every round and
tells you nothing about whether the task is done. **Never** resend because a reply
is slow — the task was delivered once; resuming is `zcode_wait` on the same handle.

## Finding the session

`zcode_list_sessions` with `q` (title keyword) or `workspace` (project path).
Take `sessionId`. If the user named a session ID (`sess_…`) use it directly.

## Creating a session

`zcode_create_session(workspace, model, text)` opens a fresh conversation and
fires the first turn. `workspace` must be an **existing directory on the target
device** (absolute path; Windows paths pass through unchanged). A missing
directory means the session's command line and MCP servers never start — on
Windows it reports `spawn …bash.exe ENOENT`, which is easy to misread as a
Git-for-Windows path problem. Fix the path; Git setup is not involved.

## When the session is busy

Omit `mode`: delivery follows the session's own interaction setting. Idle means sent
now. Mid-run, it steers the current run when the session is set to guide and queues
otherwise; on hub transport the hub holds a queued input (`delivery: deferred`,
`waiting_on: deferred`) and sends it once the session is idle, so just keep waiting on
the same operation_id. The receipt's `mode` is the delivery actually used and
`routing` is the session's own route.

Pass `mode` only to override the session: `"queue"` queues even where the session
would steer; `"guide"` steers the *current* run — its handle only waits for the tail
of that run, so it's not a way to get an independent answer; `"send"` needs an idle
session. `desktop-queue-pending` means the desktop queue still holds undelivered
inputs; a `goal` field means the snapshot shows an unfinished session goal, which may
be holding that queue (the desktop sends queued inputs only when its own goal record is
absent or complete): ask the user to send or clear them in ZCode, or clear that goal,
then resend. `upstream-reconnecting` means not delivered (retry);
`send-unconfirmed` carries a `command_id` — check zcode_read_session for that input
row before resending.

## Reviewing what ZCode did

`zcode_wait` gives you the final reply. When you need the steps (tool calls,
what it read, what it changed), `zcode_read_session` with `limit` and
`include_state`. Use `full: true` only when you need raw tool inputs — it's large.

For a code change, also check the repo directly: `git log`, `git diff`, run the
tests ZCode claims pass. The reply is a claim; the repo is the evidence.

## Answering ZCode's question

`input_required` comes with `pending[].interactionId` and the options.
`zcode_resolve_interaction(session_id, interaction_id, option_id | text | action)`,
then `zcode_wait` the same handle. Answers must be one of the offered options.

## Picking the machine (multiple devices)

The account may have several machines. The flow is always:
`zcode_list_devices` → identify the machine by `display_name` (the user's alias
or the device's own name) → pass its `device_ref` (or the full `device_mid` /
`device_sid`) as the per-call `device` argument — or switch this MCP instance's
default once with `zcode_select_device`.

Names and aliases are never routing keys; never guess a short code. When one
machine has several online windows the session call returns
`device-window-ambiguous` with the window list — pick a full `device_sid`.
`online_state: "unknown"` means discovery failed, not offline. `zcode_rename_device`
only changes the display alias. `zcode_wait` is bound to the handle's device:
omit `device`, or pass the same device you sent to.

## Stopping

`zcode_stop_session(session_id)` stops the foreground run. Cancelling a
`zcode_wait` (client disconnect) does not stop the run — it only stops waiting.

## Handing findings back

When the user asks you to analyse a ZCode conversation and send conclusions back
to that same chat: `zcode_read_session` to see the context, do your own analysis,
then `zcode_send_message` into the same `session_id`. Keep it in the original
conversation; don't open a new one.

## Before sending

Sending makes ZCode's model really reply and spends the user's quota. Don't send
test messages unless the user asked for a live check. `zcode_status` is free.

If a tool returns `upstream-login-required`, the user needs to run
`zcode-bridge login --push` on the Mac that has ZCode desktop.

