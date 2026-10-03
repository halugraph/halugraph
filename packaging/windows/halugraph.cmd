@echo off
setlocal
set "NoDefaultCurrentDirectoryInExePath=1"
set "HLG_B=%~dp0.."
if /i "%~1"=="uninstall" goto uninstall
for /f "usebackq delims=" %%R in ("%HLG_B%\current") do set "HLG_R=%%R"
where node >nul 2>nul || (echo halugraph: Node.js 22 or newer is needed - https://nodejs.org/en/download 1>&2& exit /b 1)
node "%HLG_B%\versions\%HLG_R%\bin\halugraph.js" %* & exit /b
:uninstall
if /i "%TERM_PROGRAM%"=="halugraph" (echo halugraph cannot remove itself from its own terminal: stopping halugraph closes this terminal. Use Settings ^> Apps ^> Installed apps ^> halugraph ^> Uninstall, or run halugraph uninstall in a terminal outside halugraph. 1>&2& exit /b 1)
if /i "%~2"=="--yes" (echo halugraph is being removed in the background; Settings ^> Apps ^> Installed apps shows when it is gone.& "%HLG_B%\uninstall.exe" /S& exit /b) else ("%HLG_B%\uninstall.exe"& exit /b)
