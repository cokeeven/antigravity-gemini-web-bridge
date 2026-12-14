# Antigravity Gemini Web Bridge（`v2.8.0` 多窗口并发增强版）

[English](README.md) · **简体中文**

本工具是一个**严格按需调用**的本地 MCP 桥接服务与 Chrome 扩展，用于把 **Google Antigravity** 与你浏览器中**已登录的 Gemini（以及 AI Studio / Claude / ChatGPT / DeepSeek）网页版**直接打通。

> **开源致谢与协议声明**：本项目基于 [Eyad-Eladawy/antigravity-universal-ai-bridge](https://github.com/Eyad-Eladawy/antigravity-universal-ai-bridge)（GPL-3.0 协议）二次改造，仓库保留完整的 [`LICENSE`](LICENSE) 文件。所有通信仅在本机 `127.0.0.1:4545` 完成，不经过任何第三方服务器。

---

## 核心特性（v2.8.0）

- **按需调用，不劫持日常开发**：已移除原版自动改写 `~/.gemini/GEMINI.md` 的行为；不私自扫描 `.gemini`、`.agents`、`.env` 等敏感目录，只发送你明确指定的 `filePaths` / `imagePaths`。
- **多账号 / 多窗口真并发（`ask_web_ai_batch`）**：一次 MCP 调用同步向多个独立 Chrome 窗口派发任务，优先分散到不同 `windowId` 跑满并发。
- **绑定后自动变“可见扁平小窗”并两列平铺**：由 `extension/background.js` 自动把已绑定窗口调整为约 `460×190` 的可见小窗（`state: "normal"`，绝不最小化），避免 Chrome 对后台标签页节流导致超时；悬浮条保留一键还原/重排按钮。
- **智能会话复用与自动去重（防并发串图）**：
  - 唯一占用的旧对话默认继续复用；
  - 检测到多个窗口打开了同一个对话 URL（`duplicateChat`）时，自动把多余窗口切换到新对话，避免并发互相覆盖；
  - 旧对话生图失败或未返回图片时自动切新对话重试一次；支持传 `newChat: true` 强制新开对话。
- **支持本地参考图上传（`imagePaths`）**：支持 PNG / JPG / WebP / GIF（单张 ≤ 25 MB），自动上传到网页输入框并附带提示词（适合产品换场景、参考风格、多图融合）。
- **自动抓取并保存 2K+ 原图**：生图完成后由 `background.js` 复用浏览器登录态拉取原图并自动保存到本地目录（`gemini_<别名>_<时间>_<随机码>.webp/png`）。
- **支持起别名与中英文界面**：点击网页顶部悬浮条右侧 `✏️` 可给窗口起别名（按 Chrome Profile 持久保存），发送/停止/新对话按钮全面适配中英文界面。

---

## 暴露的 3 个 MCP 工具

| 工具名 | 作用 | 常用参数 |
| :--- | :--- | :--- |
| **`web_ai_status`** | 查看版本号及所有已连接窗口（`tabId`、别名、`windowId`、`tileSlot`、平台、忙碌状态、`duplicateChat` 冲突标记）。 | 无 |
| **`ask_web_ai`** | 向单个已绑定窗口发送提示词、审代码或生图请求。 | `task`（必填）、`targetTab`、`imagePaths`、`filePaths`、`expectImage`、`newChat`、`saveImagesToDir`、`projectRoot` |
| **`ask_web_ai_batch`** | **真并发批处理**：一次调用把多条任务同步派发给多个独立空闲窗口。 | `tasks`（任务数组），支持全局默认 `projectRoot`、`saveImagesToDir`、`expectImage`、`newChat` |

---

## 快速安装（2 分钟完成）

### 环境要求
- Windows 10 / 11（或 macOS / Linux 手动配置）
- **[Node.js](https://nodejs.org) 18+**
- **Google Chrome**（或 Chromium 内核浏览器）
- **Google Antigravity**

### 第 1 步：安装依赖并运行一键配置
在固定目录（例如 `D:\tools\antigravity-universal-ai-bridge`）中运行：
```bash
npm install
```
然后直接双击根目录的 **`一键配置MCP.bat`**（或在终端执行 `npm run setup`），脚本会自动完成：
1. 检查本机 Node.js 版本；
2. 自动备份原有 `%USERPROFILE%\.gemini\config\mcp_config.json`，并无损合并写入 `gemini-web-bridge`（不会覆盖已有 MCP）；
3. 自动安装配套技能到 `%USERPROFILE%\.agents\skills\gemini-web-batch\SKILL.md`；
4. 自动将 `extension` 文件夹路径复制到剪贴板。

### 第 2 步：在 Chrome 中加载扩展
1. 打开 Chrome，地址栏输入 `chrome://extensions`；
2. 打开右上角 **开发者模式**；
3. 点击 **加载已解压的扩展程序**，直接 `Ctrl + V` 粘贴剪贴板中的 `extension` 目录路径并确定；
4. 若有多个账号，可新建多个 **Chrome 用户配置文件（Profile）**，分别加载同一个 `extension` 目录。

### 第 3 步：刷新 Antigravity 并绑定网页
1. 在 Antigravity 打开 **Manage MCPs → Refresh**（若新工具未立刻出现可重启一次 Antigravity）；
2. 在 Chrome 打开 `https://gemini.google.com/app` 或 `https://gemini.google.com/image`；
3. 点击页面顶部居中的悬浮条 **`⚪ 点击绑定`** 变成 **`🟢 已绑定`**，窗口会自动平铺为可见扁平小窗；点右侧 `✏️` 可起别名。

---

## 日常使用提示词示例

1. **查看在线窗口与冲突状态**
   > 用 `gemini-web-bridge` 的 `web_ai_status` 查一下当前连了几个网页版 Gemini 窗口。

2. **带参考图 + 多窗口真并发换场景**
   > 用 `gemini-web-bridge` 的 `ask_web_ai_batch` 并发调用我在线的网页版 Gemini 窗口，把参考图 `D:\产品图\主图.jpg` 作为 `imagePaths` 传进去，严格保持产品外观不变，同时生成下面 4 张 1:1 商业图（`expectImage: true`），保存到 `D:\产品图\成片`：
   > 1. 阳光原木办公桌场景
   > 2. 极简白色大理石台面
   > 3. 户外露营自然光
   > 4. 干净浅灰电商棚拍主图

3. **指定窗口审代码 / 审方案**
   > 用 `gemini-web-bridge` 的 `ask_web_ai`，指定发给 `pro3-1号` 窗口，把 `src/app.js` 传过去让网页版 Gemini 审查逻辑漏洞并给出修改建议。

---

## 注意事项与防风控建议
- **并发时保持独立可见小窗**：切勿把多个并发标签页叠在同一个窗口后台或最小化（Chrome 会给后台标签页降速导致超时）；默认自动平铺的 `460×190` 扁平小窗可满速运行。
- **账号安全底线**：避免用绑定重要业务的主力 Google 账号高频挂机刷量；若网页出现人机验证（CAPTCHA）或频繁提示「请稍后再试」，请先点灰悬浮按钮暂停使用。
