@echo off
chcp 65001 >nul
title Antigravity Gemini Web Bridge 一键配置工具

where node >nul 2>nul
if %ERRORLEVEL% NEQ 0 (
    echo.
    echo [错误] 未检测到 Node.js，请先安装 Node.js 18 或更高版本：
    echo https://nodejs.org
    echo.
    echo 安装完成后重新双击本脚本即可。
    echo.
    pause
    exit /b 1
)

node "%~dp0scripts\setup_mcp.mjs"
echo.
pause
