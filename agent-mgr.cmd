@echo off
setlocal
set "NODE_BIN="
if exist "%~dp0manager\.local.cmd" call "%~dp0manager\.local.cmd"
if not defined NODE_BIN if defined AGENT_MGR_NODE set "NODE_BIN=%AGENT_MGR_NODE%"
if not defined NODE_BIN set "NODE_BIN=node"
"%NODE_BIN%" "%~dp0manager\cli.mjs" %*
endlocal
