<div align="center">

<img src="assets/mascot.png" alt="Antigravity Gemini Web Bridge mascot" width="360">

# Antigravity Gemini Web Bridge (`v2.8.0`)

**On-demand, multi-window MCP bridge connecting Google Antigravity IDE to your logged-in Web AI browser tabs (Gemini, AI Studio, Claude, ChatGPT, DeepSeek).**

[![License: GPL v3](https://img.shields.io/badge/license-GPLv3-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-3%20tools-purple.svg)](#mcp-tools)

English · [简体中文](README_zh.md)

</div>

---

## Overview

This repository is an enhanced, **strictly on-demand** multi-window fork of [Eyad-Eladawy/antigravity-universal-ai-bridge](https://github.com/Eyad-Eladawy/antigravity-universal-ai-bridge).

Instead of hijacking your IDE's default coding workflow, it exposes 3 clean MCP tools (`web_ai_status`, `ask_web_ai`, `ask_web_ai_batch`) so Antigravity can collaborate with your logged-in **Gemini Web** (and AI Studio / Claude / ChatGPT / DeepSeek) browser windows whenever you explicitly ask for it—supporting **true-parallel multi-window image generation**, **local reference image uploads**, **auto original image download**, **smart chat reuse & deduplication**, and **automatic visible flat-window tiling**.

---

## What's New in `v2.8.0`

- **Strictly On-Demand (Zero Hijacking)**: Never modifies `~/.gemini/GEMINI.md` and never scans hidden/sensitive directories like `.gemini`, `.agents`, or `.env`. Only explicit `filePaths` / `imagePaths` you provide are sent.
- **True-Parallel Multi-Window Batch (`ask_web_ai_batch`)**: Dispatches multiple tasks simultaneously across independent Chrome windows/profiles in a single MCP call (`Promise.all`), prioritizing separate `windowId` instances.
- **Auto Visible Flat-Window Tiling (`460×190`)**: Upon binding, `background.js` automatically arranges each bound window into a visible compact tile (`state: "normal"`, two columns on the right side of the screen — **never minimized**), preventing Chrome background tab throttling while keeping your workspace clear. Includes a one-click restore/re-tile toggle on the floating bar.
- **Smart Chat Reuse & Deduplication**:
  - Reuses unique active conversations by default.
  - Detects when multiple bound windows share the same chat URL (`duplicateChat`) and automatically switches extra windows to a fresh chat before sending so parallel outputs never collide.
  - Automatically falls back to a fresh chat and retries once if a reused chat fails or produces no image when `expectImage: true`.
  - Supports an optional `newChat: true` flag to force a fresh conversation.
- **Local Reference Image Upload (`imagePaths`)**: Automatically uploads local PNG/JPG/WebP/GIF reference images (up to 25 MB each) into the Web AI composer for scene swaps, style transfer, or multi-image analysis.
- **Auto Original Image Download**: Fetches generated high-res images directly using your browser session cookies (via `background.js`) and saves them locally (`gemini_<label>_<timestamp>_<rand>.webp/png`).
- **Custom Window Aliases & Bilingual UI**: Rename any bound tab via the floating `✏️` button (persisted per Chrome Profile) and works seamlessly across both Chinese and English Web AI interfaces.

---

## Architecture

```mermaid
flowchart LR
    A["Antigravity IDE<br/>Agent / Skill"] -->|"MCP stdio"| B["extension/bridge.mjs<br/>ws://127.0.0.1:4545"]
    B <-->|"Local WebSocket<br/>(Origin allowlist)"| C["extension/content.js<br/>Floating bar & DOM automation"]
    C <-->|"MV3 Runtime Messages"| D["extension/background.js<br/>Flat-window tiling & image fetch"]
    C <--> E["Logged-in Web AI Tab<br/>Gemini / AI Studio / Claude / ChatGPT / DeepSeek"]
```

---

## MCP Tools

| Tool | Purpose | Key Parameters |
| :--- | :--- | :--- |
| **`web_ai_status`** | List bridge version and all bound tabs (`tabId`, `label`, `windowId`, `tileSlot`, `provider`, `busy`, `url`, `duplicateChat`). | *(none)* |
| **`ask_web_ai`** | Send a prompt, review request, or image generation task to one bound window. | `task` *(required)*, `targetTab`, `imagePaths`, `filePaths`, `expectImage`, `newChat`, `saveImagesToDir`, `projectRoot` |
| **`ask_web_ai_batch`** | Dispatch multiple tasks in **true parallel** across independent idle windows in a single call. | `tasks` *(required array)*, plus shared defaults `projectRoot`, `saveImagesToDir`, `expectImage`, `newChat` |

---

## Quick Start

### Requirements
- [Node.js](https://nodejs.org) **18+**
- **Google Chrome** (or Chromium-based browser)
- **Google Antigravity IDE**

### Option A: Windows One-Click Setup
1. Clone or download this repository to a permanent directory (e.g. `D:\tools\antigravity-universal-ai-bridge`) and run:
   ```bash
   npm install
   ```
2. Double-click **`一键配置MCP.bat`** (or run `npm run setup`). It automatically:
   - Checks your Node.js version;
   - Backs up and safely merges `gemini-web-bridge` into `~/.gemini/config/mcp_config.json`;
   - Installs the companion Antigravity skill to `~/.agents/skills/gemini-web-batch/SKILL.md`;
   - Copies the `extension/` folder path to your clipboard.
3. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `extension` folder.
4. Click **Refresh** in Antigravity's **Manage MCPs** panel, open `https://gemini.google.com/app` or `https://gemini.google.com/image`, and click the floating pill at the top center until it turns green (`🟢`).

### Option B: Manual Setup (macOS / Linux / Windows)
1. Install dependencies:
   ```bash
   npm install
   ```
2. Load `extension/` as an unpacked Chrome extension (`chrome://extensions` → **Developer mode** → **Load unpacked**).
3. Add `gemini-web-bridge` to your Antigravity `mcp_config.json`:
   ```json
   {
     "mcpServers": {
       "gemini-web-bridge": {
         "command": "node",
         "args": ["/absolute/path/to/extension/bridge.mjs"]
       }
     }
   }
   ```
4. *(Optional)* Copy `skill/gemini-web-batch/SKILL.md` to `~/.agents/skills/gemini-web-batch/SKILL.md`.

---

## Multi-Window Concurrency Tips

- **Keep every bound tab in its own visible window**: Chrome aggressively throttles hidden background tabs inside the same window. By default, binding a tab tiles it into a compact visible window (`460×190`) on the right side of your screen. Avoid stacking concurrent tabs into one window or minimizing them.
- **Separate Chrome Profiles for separate accounts**: Create multiple Chrome Profiles, load the same `extension` folder in each, and assign friendly aliases via `✏️` (e.g., `acc-1`, `acc-2`).

---

## Privacy & Security

- **100% Local**: WebSocket server binds strictly to `127.0.0.1:4545` with an explicit `ALLOWED_ORIGINS` allowlist (`gemini.google.com`, `aistudio.google.com`, `claude.ai`, `chatgpt.com`, `chat.openai.com`, `chat.deepseek.com`).
- **Session Isolation**: Only tabs you explicitly bind (green pill) communicate with the bridge.
- **No Config Tampering**: Does not modify `~/.gemini/GEMINI.md` or read workspace dotfiles unless explicitly requested.

---

## License & Credits

- Licensed under **[GPL-3.0-or-later](LICENSE)**.
- Based on **[Eyad-Eladawy/antigravity-universal-ai-bridge](https://github.com/Eyad-Eladawy/antigravity-universal-ai-bridge)** (© 2026 Eyad / Trignod.ai).
