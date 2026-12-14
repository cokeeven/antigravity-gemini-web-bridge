import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgRoot = path.resolve(__dirname, "..");
const bridgePath = path.join(pkgRoot, "extension", "bridge.mjs");
const extensionDir = path.join(pkgRoot, "extension");
const skillSrc = path.join(pkgRoot, "skill", "gemini-web-batch", "SKILL.md");

// Allow overriding home directory in automated tests via TEST_HOME
const homeDir = process.env.TEST_HOME ? path.resolve(process.env.TEST_HOME) : os.homedir();

console.log("============================================================");
console.log("  Antigravity Gemini Web Bridge v2.8.0 一键配置工具");
console.log("============================================================\n");

// 1. Check Node.js version
const major = Number(process.versions.node.split(".")[0]);
if (Number.isNaN(major) || major < 18) {
    console.error(`[错误] 当前 Node.js 版本为 v${process.versions.node}，需要 Node.js 18 或更高版本。`);
    console.error("请前往 https://nodejs.org 下载安装 LTS 版本后重试。");
    process.exit(1);
}
console.log(`[1/4] Node.js 检查通过：v${process.versions.node}`);

// 2. Warn if running directly inside Windows Temp (not extracted properly)
const normalizedLower = pkgRoot.toLowerCase();
const tmpLower = os.tmpdir().toLowerCase();
if (!process.env.TEST_HOME && (normalizedLower.startsWith(tmpLower) || normalizedLower.includes("\\appdata\\local\\temp\\"))) {
    console.error("\n[停止] 检测到你正从临时目录运行（可能是直接在压缩包里双击了脚本）！");
    console.error(`当前路径：${pkgRoot}`);
    console.error("请先把整个仓库完整放到一个固定文件夹（例如 D:\\tools\\antigravity-universal-ai-bridge），");
    console.error("然后再双击里面的「一键配置MCP.bat」。");
    process.exit(1);
}

if (!fs.existsSync(bridgePath)) {
    console.error(`[错误] 找不到核心文件：${bridgePath}`);
    console.error("请确认项目目录完整，不要单独把脚本复制到别处运行。");
    process.exit(1);
}

// 3. Merge into ~/.gemini/config/mcp_config.json safely
const mcpConfigDir = path.join(homeDir, ".gemini", "config");
const mcpConfigPath = path.join(mcpConfigDir, "mcp_config.json");
fs.mkdirSync(mcpConfigDir, { recursive: true });

let configObj = {};
if (fs.existsSync(mcpConfigPath)) {
    const raw = fs.readFileSync(mcpConfigPath, "utf8").trim();
    if (raw) {
        try {
            configObj = JSON.parse(raw);
        } catch (err) {
            console.error(`[错误] 现有配置文件不是合法 JSON：${mcpConfigPath}`);
            console.error(`解析错误：${err.message}`);
            process.exit(1);
        }
    }
    const backupPath = `${mcpConfigPath}.bak.${Date.now()}`;
    fs.copyFileSync(mcpConfigPath, backupPath);
    console.log(`[2/4] 已备份原有 MCP 配置到：${backupPath}`);
} else {
    console.log(`[2/4] 未检测到现有配置，将新建：${mcpConfigPath}`);
}

if (!configObj || typeof configObj !== "object" || Array.isArray(configObj)) {
    configObj = {};
}
if (!configObj.mcpServers || typeof configObj.mcpServers !== "object" || Array.isArray(configObj.mcpServers)) {
    configObj.mcpServers = {};
}

const forwardSlashBridge = bridgePath.replace(/\\/g, "/");
configObj.mcpServers["gemini-web-bridge"] = {
    command: "node",
    args: [forwardSlashBridge]
};

fs.writeFileSync(mcpConfigPath, JSON.stringify(configObj, null, 2) + "\n", "utf8");
console.log(`      已写入 gemini-web-bridge -> ${forwardSlashBridge}`);

// 4. Install companion Antigravity Skill (~/.agents/skills/gemini-web-batch/SKILL.md)
if (fs.existsSync(skillSrc)) {
    const skillDestDir = path.join(homeDir, ".agents", "skills", "gemini-web-batch");
    const skillDest = path.join(skillDestDir, "SKILL.md");
    fs.mkdirSync(skillDestDir, { recursive: true });
    fs.copyFileSync(skillSrc, skillDest);
    console.log(`[3/4] 已安装配套 Antigravity 技能：${skillDest}`);
} else {
    console.log("[3/4] 未找到可选 Skill 文件，已跳过。");
}

// 5. Copy Chrome extension directory path to clipboard on Windows
let copied = false;
if (!process.env.TEST_HOME && process.platform === "win32") {
    try {
        execSync("clip", { input: extensionDir, stdio: ["pipe", "ignore", "ignore"] });
        copied = true;
    } catch (e) {}
}

console.log("[4/4] 本地配置全部完成！\n");
console.log("============================================================");
console.log("  接下来只需要 2 步就能开始用：");
console.log("============================================================");
console.log("1. 打开 Chrome -> 地址栏输入 chrome://extensions");
console.log("   -> 打开右上角「开发者模式」");
console.log("   -> 点击「加载已解压的扩展程序」");
console.log(`   -> 选择文件夹：${extensionDir}`);
if (copied) {
    console.log("      （该路径已自动复制到你的剪贴板，选择文件夹时可直接 Ctrl+V 粘贴！）");
}
console.log("");
console.log("2. 打开 Antigravity -> Manage MCPs -> 点击 Refresh（或重启一次 Antigravity）");
console.log("   -> 在 Chrome 打开 https://gemini.google.com/image 或 https://gemini.google.com/app");
console.log("   -> 点击页面顶部居中的悬浮按钮，变绿后会自动缩成可见扁平小窗并两列平铺！");
console.log("");
console.log("详细用法请查看同目录下的「README_zh.md」。\n");
