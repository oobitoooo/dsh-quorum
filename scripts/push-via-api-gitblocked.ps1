# push-via-api-gitblocked.ps1 —— 在 git 命令行不可用时，用 GitHub REST API 发布本地改动
#
# 背景：这台机器开着 Smart App Control（HKLM\SYSTEM\CurrentControlSet\Control\CI\Policy\
# VerifiedAndReputablePolicyState = 1），它把 C:\Program Files\Git 下的 git.exe / sh.exe
# 一律拦下（"An Application Control policy has blocked this file"，退出码 0xC0E90002），
# 连 `git --version` 都跑不了。这个脚本只用 api.github.com + curl.exe，绕开 git 二进制。
#
# 与 scripts/push-via-api.ps1 的区别：那个脚本仍靠 git 算 rev-parse / diff 找改动文件，
# 在这台机器上跑不起来；这个版本把待发布文件清单写在 $files 里，完全不碰 git。
#
# 用法：
#   $env:GITHUB_TOKEN = 'ghp_...'        # repo 写权限
#   powershell -ExecutionPolicy Bypass -File scripts\push-via-api-gitblocked.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\push-via-api-gitblocked.ps1 -DryRun
#
# 注意：推送后远端会领先本地 .git 一个 commit。等 git 恢复可用时，本地要
#   git fetch origin && git reset --hard origin/main
# 才能对齐（否则下次 commit/push 会被拒）。

param(
  [string]$Owner = 'oobitoooo',
  [string]$Repo = 'dsh-quorum',
  [string]$Branch = 'main',
  [string]$Message = '',
  [string[]]$Files = @(),
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$api = "https://api.github.com/repos/$Owner/$Repo"

# 默认清单：这轮改过的文件。换用途时用 -Files a.js,b.js 覆盖。
if ($Files.Count -eq 0) {
  $Files = @(
    'lib/index.js',
    'lib/panel.js',
    'lib/standalone.js',
    'lib/config.js',
    'lib/llm/openai-compatible.js',
    'tools/start-panel.cmd',
    'README.md'
  )
}

if ([string]::IsNullOrWhiteSpace($Message)) {
  $Message = "chore: sync from local working tree ($(Get-Date -Format 'yyyy-MM-dd HH:mm'))"
}

$token = "$env:GITHUB_TOKEN".Trim()

function Call-Api {
  param([string]$Method, [string]$Path, $Body)
  $argv = @(
    '--ssl-no-revoke', '-sS', '-m', '60',
    '-H', "Authorization: Bearer $token",
    '-H', 'Accept: application/vnd.github+json',
    '-H', 'X-GitHub-Api-Version: 2022-11-28',
    '-H', 'User-Agent: dsh-quorum-push',
    '-X', $Method
  )
  $tmp = $null
  if ($null -ne $Body) {
    $tmp = Join-Path $env:TEMP ("ghq-" + [guid]::NewGuid().ToString('N') + '.json')
    [IO.File]::WriteAllText($tmp, ($Body | ConvertTo-Json -Depth 8 -Compress), (New-Object System.Text.UTF8Encoding($false)))
    $argv += @('-H', 'Content-Type: application/json', '--data-binary', "@$tmp")
  }
  $argv += "$api$Path"
  try { $raw = (& curl.exe @argv) -join "`n" }
  finally { if ($tmp) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue } }
  if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
  $parsed = $raw | ConvertFrom-Json
  if ($parsed.message -and $parsed.documentation_url) { throw "API $Method $Path 失败：$($parsed.message)" }
  return $parsed
}

Write-Host "[1/5] 读远端 $Branch ..."
$ref = Call-Api -Method GET -Path "/git/ref/heads/$Branch"
$remoteSha = $ref.object.sha
$base = Call-Api -Method GET -Path "/git/commits/$remoteSha"
Write-Host "      remote $($remoteSha.Substring(0,8))  base tree $($base.tree.sha.Substring(0,8))"

if ($DryRun) {
  foreach ($rel in $Files) {
    $full = Join-Path $root ($rel -replace '/', '\')
    if (-not (Test-Path $full)) { Write-Host "      缺失 $rel"; continue }
    Write-Host ("      {0,-34} {1}B" -f $rel, (Get-Item $full).Length)
  }
  Write-Host '[dry] 未写入远端'
  return
}

if ([string]::IsNullOrWhiteSpace($token)) { throw '缺少 $env:GITHUB_TOKEN（需要 repo 写权限的 PAT）' }

$entries = @()
foreach ($rel in $Files) {
  $full = Join-Path $root ($rel -replace '/', '\')
  if (-not (Test-Path $full)) { throw "缺文件：$rel" }
  $bytes = [IO.File]::ReadAllBytes($full)
  $blob = Call-Api -Method POST -Path '/git/blobs' -Body @{ content = [Convert]::ToBase64String($bytes); encoding = 'base64' }
  $entries += @{ path = $rel; mode = '100644'; type = 'blob'; sha = $blob.sha }
  Write-Host ("      {0}  {1} ({2}B)" -f $blob.sha.Substring(0, 8), $rel, $bytes.Length)
}

Write-Host '[2/5] 建 tree ...'
$tree = Call-Api -Method POST -Path '/git/trees' -Body @{ base_tree = $base.tree.sha; tree = $entries }
Write-Host "      tree $($tree.sha.Substring(0,8))"

Write-Host '[3/5] 建 commit ...'
$commit = Call-Api -Method POST -Path '/git/commits' -Body @{ message = $Message; tree = $tree.sha; parents = @($remoteSha) }
Write-Host "      commit $($commit.sha.Substring(0,8))"

Write-Host '[4/5] 更新 ref ...'
$updated = Call-Api -Method PATCH -Path "/git/refs/heads/$Branch" -Body @{ sha = $commit.sha; force = $false }
Write-Host "      $Branch -> $($updated.object.sha.Substring(0,8))"

Write-Host "[5/5] DONE https://github.com/$Owner/$Repo/commit/$($commit.sha)"
