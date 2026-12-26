<#
.SYNOPSIS
    检查或启动带远程调试端口的本地 Microsoft Edge 实例（独立持久化配置目录）。
.DESCRIPTION
    通过探测 http://127.0.0.1:<Port>/json/version 判断调试端口是否已就绪；
    未就绪且未指定 -CheckOnly 时，使用独立的 -ProfileDir 启动 Edge，
    不关闭用户当前正在使用的日常 Edge 窗口。
.PARAMETER Port
    CDP 远程调试端口，默认 9222。
.PARAMETER ProfileDir
    独立 Edge 用户数据目录，默认 %LOCALAPPDATA%\AntigravityEdgeProfile。
.PARAMETER Url
    启动时打开的初始页面，默认 https://gemini.google.com/app。
.PARAMETER EdgePath
    可选，显式指定 msedge.exe 路径；默认读取环境变量 EDGE_EXE，未设置时自动多路径探测。
.PARAMETER CheckOnly
    仅检测调试端口状态，不拉起新 Edge 进程。
.PARAMETER Wait
    阻塞等待所启动的 Edge 进程退出，用于 agent 守护模式保活；用户在自己终端运行无需此参数。
.NOTES
    首次启动需由用户在可见的 Edge 窗口中手动登录 Google 账号。
#>
[CmdletBinding()]
param(
    [int]$Port = 9222,
    [string]$ProfileDir = "$env:LOCALAPPDATA\AntigravityEdgeProfile",
    [string]$Url = "https://gemini.google.com/app",
    [string]$EdgePath = $env:EDGE_EXE,
    [switch]$CheckOnly,
    [switch]$Wait
)

$ErrorActionPreference = 'Stop'

function Get-CdpVersion {
    param([int]$TargetPort)
    try {
        return Invoke-RestMethod -Uri "http://127.0.0.1:$TargetPort/json/version" -TimeoutSec 2
    } catch {
        return $null
    }
}

function Resolve-EdgeExecutable {
    param([string]$ExplicitPath)

    if ($ExplicitPath -and (Test-Path -LiteralPath $ExplicitPath)) {
        return $ExplicitPath
    }

    $candidates = @(
        'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
        'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
        (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe')
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return $candidate
        }
    }

    $regPaths = @(
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe',
        'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe'
    )
    foreach ($regPath in $regPaths) {
        $regValue = (Get-ItemProperty -Path $regPath -ErrorAction SilentlyContinue).'(default)'
        if ($regValue -and (Test-Path -LiteralPath $regValue)) {
            return $regValue
        }
    }

    $cmd = Get-Command msedge.exe -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source)) {
        return $cmd.Source
    }

    return $null
}

$existing = Get-CdpVersion -TargetPort $Port
if ($null -ne $existing) {
    $out = [ordered]@{
        status               = 'ready'
        port                 = $Port
        browser              = $existing.Browser
        webSocketDebuggerUrl = $existing.webSocketDebuggerUrl
    }
    Write-Output ($out | ConvertTo-Json -Compress)
    exit 0
}

if ($CheckOnly) {
    $out = [ordered]@{
        status = 'not_running'
        port   = $Port
    }
    Write-Output ($out | ConvertTo-Json -Compress)
    exit 1
}

$edgeExe = Resolve-EdgeExecutable -ExplicitPath $EdgePath
if (-not $edgeExe) {
    $out = [ordered]@{
        status = 'error'
        error  = 'Microsoft Edge executable not found. Pass -EdgePath <msedge.exe> or set EDGE_EXE.'
    }
    Write-Output ($out | ConvertTo-Json -Compress)
    exit 2
}

if (-not (Test-Path $ProfileDir)) {
    New-Item -ItemType Directory -Path $ProfileDir -Force | Out-Null
}

$edgeArgs = @(
    "--remote-debugging-port=$Port",
    "--user-data-dir=`"$ProfileDir`"",
    "`"$Url`""
)
$proc = Start-Process -FilePath $edgeExe -ArgumentList $edgeArgs -PassThru

$maxAttempts = 20
for ($i = 0; $i -lt $maxAttempts; $i++) {
    Start-Sleep -Milliseconds 500
    $ready = Get-CdpVersion -TargetPort $Port
    if ($null -ne $ready) {
        $out = [ordered]@{
            status               = 'started'
            port                 = $Port
            profileDir           = $ProfileDir
            browser              = $ready.Browser
            webSocketDebuggerUrl = $ready.webSocketDebuggerUrl
        }
        Write-Output ($out | ConvertTo-Json -Compress)
        if ($Wait -and $proc -and -not $proc.HasExited) {
            Wait-Process -Id $proc.Id -ErrorAction SilentlyContinue
        }
        exit 0
    }
}

$timeoutOut = [ordered]@{
    status     = 'timeout'
    port       = $Port
    profileDir = $ProfileDir
    hint       = '若该专用目录已被非调试 Edge 占用，请先关闭该窗口再重试'
}
Write-Output ($timeoutOut | ConvertTo-Json -Compress)
exit 3
