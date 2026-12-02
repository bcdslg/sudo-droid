# Changelog

## 0.1.10

- New sessions start with the model, reasoning effort and approval mode you last picked.
- Drag files into the chat from the Explorer, tabs or your OS (hold Shift if the editor takes over). A drop overlay shows while dragging. Small text files from the OS are attached by content.

## 0.1.8

- While Droid is working, **Enter steers** (stops the current step and continues with your new message) and **Ctrl+Enter queues** the message to run after the current turn. Queued messages are listed above the input and can be removed.

## 0.1.7

- The active-file context chip is hidden and nothing is attached implicitly by default. Enable `droid.includeEditorContext` to bring it back.

## 0.1.6

- Side-by-side layout: the collections and sessions tree stays in the sidebar and the chat opens in the editor area to its right (one chat panel, shared by all sessions).

## 0.1.5

- Collections and their sessions are now a tree in the Droid sidebar (collection → sessions, with status icons, rename/close/delete, add projects). The chat sits below it.
- A "files changed" card after each turn lists every file Droid created, edited or deleted, with +/- counts and expandable diffs.

## 0.1.4

- Searchable model picker; type any model ID to use a model that is not listed.
- The log now records how many models were loaded and where the API key came from.

## 0.1.3

- Model picker no longer truncates long model names.

## 0.1.2

- Collections are listed as tabs at the top. Switching a collection switches to that collection's chat; each collection has its own sessions, and its projects work together in one chat.

## 0.1.1

- Collection sessions: when a collection has several projects, a session can read and edit all of them, so the projects work together. The chosen project is the primary working directory. Disable with `droid.linkCollectionProjects`.

## 0.1.0

- Initial release.
- Chat sidebar and editor-tab view with Codex-style transcript: streaming text, collapsible thinking, tool cards, inline diffs, todo lists.
- Multiple parallel sessions, each with its own Droid process; live-process cap with automatic eviction.
- Project collections: group folders, switch the working directory per session.
- Inline approval cards (once / always / reject) and AskUser question cards.
- Approval modes: Plan, Ask, Low, Medium, High autonomy.
- Model and reasoning-effort pickers, context usage, compact, interrupt.
- Add selection / file to chat, `@file` mentions, drag and drop, image attachments.
- English and Simplified Chinese UI.
