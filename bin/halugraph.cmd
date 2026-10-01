@echo off
rem halugraph launcher for cmd.exe and PowerShell (spec 5.1, 10): runs bin\halugraph.js with Node.
rem Git Bash, macOS and Linux run bin/halugraph.js directly (node bin/halugraph.js, or its shebang).
setlocal
where node >nul 2>nul || (echo halugraph: Node.js was not found on PATH - install Node 22 or newer from https://nodejs.org/ 1>&2 & exit /b 1)
node "%~dp0halugraph.js" %*
exit /b %ERRORLEVEL%
