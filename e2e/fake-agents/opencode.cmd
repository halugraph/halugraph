@echo off
rem Fake `opencode` for tests (e2e/fake-agents/fake-agent.mjs): %HLG_FAKE_NODE%, else node from PATH.
if defined HLG_FAKE_NODE goto withnode
node "%~dp0fake-agent.mjs" opencode %*
exit /b %ERRORLEVEL%
:withnode
"%HLG_FAKE_NODE%" "%~dp0fake-agent.mjs" opencode %*
exit /b %ERRORLEVEL%
