@echo off
rem Fake `claude` for tests (e2e/fake-agents/fake-agent.mjs): %VG_FAKE_NODE%, else node from PATH.
if defined VG_FAKE_NODE goto withnode
node "%~dp0fake-agent.mjs" claude %*
exit /b %ERRORLEVEL%
:withnode
"%VG_FAKE_NODE%" "%~dp0fake-agent.mjs" claude %*
exit /b %ERRORLEVEL%
