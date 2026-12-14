---
name: gemini-web-batch
description: Use the local `gemini-web-bridge` MCP server to send prompts, local reference images (`imagePaths`), and true-parallel multi-window image generation batches (`ask_web_ai_batch`) to the user's logged-in Gemini / Web AI browser tabs, automatically saving generated images to disk. Activate when the user asks to generate images via Gemini Web, run multi-window concurrent Web AI image generation, swap product scenes with reference images via browser tabs, or check bound Web AI tabs.
---

# Gemini Web Bridge — Multi-Window & Reference-Image Workflow

This skill works with the `gemini-web-bridge` MCP server (`web_ai_status`, `ask_web_ai`, `ask_web_ai_batch`).

## Available MCP Tools (`gemini-web-bridge`)

1. **`web_ai_status`**: Check `bridgeVersion` and list all currently connected browser tabs (`tabId`, custom `label`, `windowId`, `tileSlot`, `provider`, `busy`, `url`, `duplicateChat`). Always call this first before dispatching a batch so you know how many idle windows are available and their exact `tabId` / `label`.
2. **`ask_web_ai`**: Send a single prompt to one bound tab.
   - `task` (required): Prompt or image generation instruction.
   - `targetTab` (optional): Specific `tabId` (e.g. `tab-1`) or custom `label` (e.g. `生图号`). When multiple tabs share the same label, picks the best idle one.
   - `imagePaths` (optional): Array of local reference image paths (PNG/JPG/WebP/GIF) to upload into the Web AI input box alongside the prompt.
   - `filePaths` (optional): Array of local text/code files to attach.
   - `expectImage` (boolean): Set `true` when generating images so the extension waits for images to finish rendering and saves them automatically.
   - `newChat` (boolean, default `false`): Set `true` to force opening a fresh chat before sending. By default the bridge reuses unique old chats and auto-switches to a new chat only when duplicate chat URLs or failures occur.
   - `saveImagesToDir` (optional): Local folder where downloaded images will be saved.
3. **`ask_web_ai_batch`**: **TRUE PARALLEL** execution across multiple connected windows in a single MCP tool call.
   - Prefer `ask_web_ai_batch` whenever running 2+ tasks concurrently (avoid issuing multiple sequential `ask_web_ai` calls to the same MCP server).
   - Accepts `tasks: [{ task, targetTab?, imagePaths?, filePaths?, expectImage?, newChat?, saveImagesToDir? }]`, plus shared defaults `projectRoot`, `saveImagesToDir`, `expectImage`, `newChat`.
   - Prioritizes distinct Chrome `windowId` instances and automatically deduplicates conflicting chat URLs.

## Practical Rules

- **Separate visible Chrome windows for true concurrency**: Chrome throttles hidden background tabs inside the same window. Bound windows auto-tile into compact visible flat windows (`460x190`, `state: "normal"` — never minimized). Do not stack concurrent tabs inside a single window or minimize them.
- **Verify saved images**: After images are saved locally, you can inspect them with `read_file` and return clickable `file:///` links to the user.
- **Strictly on-demand**: Only call `gemini-web-bridge` when the user wants to use their logged-in Web AI browser tabs. Never force-delegate normal local coding tasks.
