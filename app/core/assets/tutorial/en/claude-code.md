---
title: Claude Code
category: Agents
order: 420
summary: Sign-in, permission tiers, questions, background tasks, slash commands, quota and keepalive.
keywords: claude, anthropic, claude code, oauth, keepalive, compact, slash command, background task
---

## Preparation

Install Claude Code on the backend host and sign in, then check that `claude` can hold a conversation. Relay keeps one Claude Agent SDK process **per conversation**. `RELAY_CLAUDE_BIN` picks a specific executable.

## Controls

| Control | Note |
|---|---|
| Model | main models first; older versions on the Legacy models page |
| Effort | Medium by default |
| Ultracode | off by default; a switch on the Effort page, see [Model, effort, permission and Fast mode](agent-controls.md) |
| Permission | Bypass (default; skips every check), Auto (Claude checks each action and refuses risky ones), Auto-accept edits (refuses commands that need approval), Plan only (read-only) |
| Fast mode | off by default; unavailable for some models and accounts, and the switch says why |

A chat that already has saved settings keeps them, and a new chat copies those of the chat it is created from. Changes apply from the next turn; see [when settings take effect](agent-controls.md).

## Questions and plans

Claude Code can ask you a question or have its plan approved in the middle of a turn; see [Answer questions and approve plans](questions-and-plans.md).

## Slash commands

Type `/` in the composer to list the commands Claude Code offers in this workspace: its own, yours, the project's and those of plugins. Keep typing to filter; tap one, or press Tab for the first, to put it in the composer, add anything it needs and send.

## Processes and idling

By default up to 3 Claude processes stay alive and close after 15 idle minutes (`RELAY_CLAUDE_MAX_LIVE`, `RELAY_CLAUDE_IDLE_MS`). A process with background tasks still running (background subagents, Monitor, background shells) is not closed as idle.

## Background tasks

While such tasks run, their count shows at the right above the composer. Tap it for the list, and tap Stop beside a task to end only that one.

## Background replies

When background work wakes Claude and it writes text, a new reply appears in solo chat, and Stop interrupts it; see [Send tasks, queue and stop](sending-tasks.md).

## Compress

**Compress** in the composer's **+** menu sends `/compact`; see [Composer tools](composer-tools.md).

## Quota

[Quota usage](quota-usage.md) shows the five-hour and weekly quota, and the strip above the composer shows what remains. You can set a [scheduled message](scheduled-messages.md) for the next five-hour reset.

Claude's five-hour window only runs while it is used; once it lapses, the API reports no reset time. So by default the backend sends one minimal request (one output token) whenever the window is idle, to keep it cycling. It is billed like a normal request and uses a little quota; set `ENABLE_CLAUDE_KEEPALIVE=false` to turn it off. Quota checks may also refresh the host's OAuth access token.
