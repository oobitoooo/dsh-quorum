@echo off
rem ============================================================================
rem dsh-quorum 独立控制面板 —— 双击即起，不依赖 DSH 是否开着
rem
rem 面板地址：http://127.0.0.1:7845/（固定端口，DSH 重启也不会变）
rem 关掉这个窗口 = 停掉面板；DSH 内部起的那个面板不受影响。
rem
rem 模型配置走环境变量（lib/standalone.js 读）：改这里就等于改面板用哪个模型。
rem 现在指向本机 Ollama 的 OpenAI 兼容端点，免 key、不花钱。
rem 想换回云端：把 DSH_QUORUM_BASE_URL 改成对应端点、DSH_QUORUM_MODEL 改成模型 id，
rem 再加一行 set "DSH_QUORUM_API_KEY=sk-..." 即可。
rem ============================================================================
chcp 65001 >nul
setlocal

rem ---- 席位模型（3 个席位都用它发言）----
set "DSH_QUORUM_PROVIDER=http"
set "DSH_QUORUM_BASE_URL=http://127.0.0.1:11434/v1"
set "DSH_QUORUM_MODEL=qwen3.5-9b:latest"

rem ---- 评审团独立模型：和席位不同 → 保留「独立评审」，LLM 评分权重 0.6 ----
rem 删掉这行就是同模型自评，权重会自动降到 0.4
set "DSH_QUORUM_CRITIC_MODEL=glm-4.7-flash:q4_K_M"

rem ---- 本地推理慢：轮次压到 2、单次超时放宽到 4 分钟 ----
set "DSH_QUORUM_MAX_ROUNDS=2"
set "DSH_QUORUM_TIMEOUT_MS=240000"

rem ---- 关掉思维链：qwen3.5 / glm 系不关就把预算烧在思考上、正文留空 ----
rem 实测同一问法：47 秒、content 空 → 0.3 秒、正常答。接了云端模型就删掉这行。
set "DSH_QUORUM_REASONING_EFFORT=none"

rem ---- 想用 mock 剧本演示（不调模型）就设成 mock ----
rem set "DSH_QUORUM_PROVIDER=mock"

set "NODE=%DSH_HOME%\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE%" set "NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE%" set "NODE=node"

echo 启动 dsh-quorum 控制面板（端口 7845）...
"%NODE%" "%~dp0..\bin\panel.mjs" --port 7845 %*

echo.
echo 面板已退出。
pause
