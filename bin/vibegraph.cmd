@echo off
rem vibegraph launcher for cmd.exe and PowerShell (spec 5.1, 10): runs bin\vibegraph.js with Node.
rem Git Bash, macOS and Linux run bin/vibegraph.js directly (node bin/vibegraph.js, or its shebang).
setlocal
where node >nul 2>nul || (echo vibegraph: Node.js was not found on PATH - install Node 22 or newer from https://nodejs.org/ 1>&2 & exit /b 1)
node "%~dp0vibegraph.js" %*
exit /b %ERRORLEVEL%
