---
title: Model, effort, permission and Fast mode
category: Chat
order: 330
summary: Each session's model, reasoning effort, permission tier and Fast mode, and how agents differ.
keywords: model, effort, reasoning, ultracode, workflow, permission, fast mode, speed, ultrafast, legacy models, payment
---

Tap the **+** left of the composer. The first row holds the controls the current agent supports; each opens a selection page.

## Saved per session

Settings belong to workspace + agent + session and are shared by every device on that session. A new session copies the current one's settings and is independent afterwards.

## Model

The page lists the main models first; a link at the bottom opens a second page:

- **Legacy models** (Claude Code, Codex): older versions, still selectable.
- **Models that need a payment method** (Cursor): models outside the Cursor plan's included usage (anything but Auto, Grok and Composer), which bill prepaid usage from the first request.

OpenCode lists the models OpenCode offers on the host, including providers you configured there; Hermes shows only the one model configured on the host. The CLI on the host decides which models exist and which effort levels each has; they refresh after a CLI update.

## Effort

From low to high the levels can be None, Minimal, Low, Medium, High, Extra high, Max and Ultra. Which ones appear depends on the agent and model; for Codex, Cursor and Antigravity they change with the model.

### Ultracode

The Effort page for Claude Code starts with an **Ultracode** switch, off by default. It is not a level: with it on, at whichever level you chose, Claude decides when a task is large enough and plans a workflow of several agents for it. The workflow runs in the background and its result arrives as a [background reply](claude-code.md).

- It uses quota much faster. Turn it off again for routine work.
- It needs Claude Code 2.1.284 or later and a model with the Extra high level; on other models it has no effect.
- With Auto-accept edits, Relay approves the start of a workflow for you; its agents still follow that tier. Under Plan only, workflows do not start.
- Swarm members run without it.

## Permission

Relay has no per-request approval screen, so the permission tier decides what an agent does when an action needs approval. What Claude Code was refused shows as `Blocked` among the reply's steps.

| Agent | Tiers |
|---|---|
| Claude Code | Bypass (default; skips every check), Auto (Claude checks each action and refuses risky ones), Auto-accept edits (refuses commands that need approval), Plan only (read-only, then [asks you to approve the plan](questions-and-plans.md)) |
| Codex | Workspace write (default; network and other paths blocked), Read only, Full access (no sandbox) |
| Cursor | Bypass (default), Plan only (read-only), Ask only (read-only) |
| OpenCode | Bypass (default), Ask (anything needing approval is refused) |
| Hermes | Auto-approve yolo (default), Cautious (refuses anything needing approval) |
| Antigravity | Cautious (default, refuses requests needing approval), Auto-approve |

An [isolated install](file-access-mode.md) does not offer the Bypass / Full access / Auto-approve tier, nor Claude Code's Auto; Claude Code starts on Auto-accept edits there.

Pick by task: a read-only tier when you only want to look at code, an editing tier when you want changes.

## Fast mode

Open **+ → Model** in solo chat to change speed. Faster responses can use more quota or credits.

- **Codex** starts at **Standard**. The current model and ChatGPT workspace determine whether **Fast** and **Ultrafast** appear. If the selected speed becomes unavailable, Relay uses Standard. Older Relay backends show the Fast mode switch.
- **Claude Code** and **Cursor** have a Fast mode switch, off by default. For Claude Code, the switch shows a reason when the model or account does not support it.

## Update CLI

The last button in the row, **Update CLI**, runs that CLI's self-update on the backend host. It can take a minute or two; the model and effort lists refresh when it finishes.

## When settings take effect

- Claude Code: applies from the next turn, without a restart. A change to or from Bypass, or turning on Ultracode under Auto-accept edits, restarts its process and resumes the same conversation; running background tasks end.
- Codex applies model, effort and speed on the next turn. Changing the sandbox reopens the conversation.
- Cursor: each combination runs in its own process, and switching resumes the conversation in the matching one. Relay uses its own Cursor config directory, so the host's `~/.cursor` defaults never change.
- OpenCode, Hermes: apply directly, without a restart.

For each agent's details see the Agents category, starting with [Claude Code](claude-code.md).
