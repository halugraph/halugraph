"""The launchers of the client (spec §10 "Launchers").

* ``tools/cmd/halugraph-client`` is a sh/python polyglot. Its first lines are a POSIX-sh launcher that finds
  a WORKING python >= 3.8 (``$HALUGRAPH_PYTHON``, else ``python3``, ``python``, ``py -3`` — each one probed,
  which skips the Microsoft Store stubs Windows puts on the PATH) and runs the same file with it; python
  reads those lines as a string. With a Windows python it converts the path arguments itself and switches
  MSYS's argument conversion off (Git Bash would turn "/preview/latest is ready" into "C:/Program
  Files/Git/preview/latest is ready").
* ``tools/cmd/halugraph-client.cmd`` does the same for cmd.exe / PowerShell (``py -3``, ``python``, ``python3``).

The fake-interpreter tests run the real launcher with a PATH of scripted stand-ins — through /bin/sh on
POSIX and through Git Bash on Windows (never the ``bash.exe`` on the Windows PATH, which is WSL's). The
real-interpreter tests use the machine's own PATH. cmd.exe / PowerShell tests need Windows; the file
format checks run everywhere.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import warnings

from hlgclient_support import (CMD_SCRIPT, IS_WINDOWS, SCRIPT, TempProject, clean_env, decode, git_bash_candidates,
                              load_client, parse_json, posix_shell, shell_path)

hlg = load_client()
SHELL = posix_shell()
NO_SHELL = 'no POSIX shell: Windows without Git for Windows (Git Bash)'
RECORDED_ENV = ('MSYS_NO_PATHCONV', 'MSYS2_ARG_CONV_EXCL', 'HALUGRAPH_ROOT')
WINDOWS_ONLY = 'cmd.exe / PowerShell exist only on Windows; CmdFileTest checks the .cmd file on every platform'

# Runs `tools/cmd/halugraph-client ARGS…` from the project root. The arguments travel in environment
# variables (HLG_ARG_1…): a Windows command line through MSYS would be re-quoted and globbed on the way.
RUNNER = ('PATH="$HLG_PATH"; export PATH; set --; i=1; '
          'while [ "$i" -le "$HLG_ARGC" ]; do eval "set -- \\"\\$@\\" \\"\\$HLG_ARG_$i\\""; i=$((i+1)); done; '
          'exec "$HLG_SELF" "$@"')


def write_script(path, text):
    with open(path, 'wb') as f:
        f.write(text.encode('utf-8'))
    os.chmod(path, 0o755)


def read_text(path):
    with open(path, 'rb') as f:
        return f.read().decode('utf-8')


class Sandbox(object):
    """A temp project with a copy of both launchers in tools/cmd/ and a folder of fake interpreters."""

    def __init__(self, test, tcp=False):
        self.project = TempProject(name='launcher ✨ project', tcp=tcp)
        test.addCleanup(self.project.cleanup)
        self.root = self.project.root
        cmd = os.path.join(self.root, 'tools', 'cmd')
        os.makedirs(cmd)
        self.script = os.path.join(cmd, 'halugraph-client')
        shutil.copy2(SCRIPT, self.script)
        shutil.copy2(CMD_SCRIPT, os.path.join(cmd, 'halugraph-client.cmd'))
        self.bin = os.path.join(self.project.base, 'fake bin')
        os.makedirs(self.bin)
        self.log = os.path.join(self.project.base, 'calls.log')
        self.record = os.path.join(self.project.base, 'record.json')

    @property
    def tcp(self):
        return self.project.tcp

    def fake(self, name, body):
        write_script(os.path.join(self.bin, name), '#!/bin/sh\n' + body)

    def real(self, name):
        """``name`` → the real python, logging every call as '<name> <args>'."""
        self.fake(name, 'printf "%%s\\n" "%s $*" >> "$HLG_LOG"\nexec "$HLG_REAL_PYTHON" "$@"\n' % name)

    def store_stub(self, name):
        """What Windows puts on the PATH as python3 / python when Python is not installed from the Store."""
        self.fake(name, 'echo "Python was not found; run without arguments to install from the Microsoft Store, '
                        'or disable this shortcut from Settings > Manage App Execution Aliases." >&2\n'
                        'printf "%%s\\n" "%s-stub $*" >> "$HLG_LOG"\nexit 9009\n' % name)

    def recorder(self, name, platform):
        """``name`` answers the launcher's probe as a python on ``platform`` and records (in sh, so nothing
        converts anything on the way) the arguments and environment it is run with."""
        env = ''.join('[ -n "${%s+x}" ] && printf "ENV %s=%%s\\n" "$%s"\n' % (v, v, v) for v in RECORDED_ENV)
        self.fake(name, 'case "$1 $2" in "-S -c") echo "halugraph-python %s"; exit 0;; esac\n'
                        '{\n%s  for a in "$@"; do printf "ARG %%s\\n" "$a"; done\n} > "$HLG_RECORD"\n'
                        % (platform, env))

    def fake_cygpath(self):
        self.fake('cygpath', '[ "$1" = "-w" ] && [ "$2" = "--" ] || { echo "fake cygpath: $*" >&2; exit 2; }\n'
                             'printf "W:%s\\n" "$3"\n')

    def calls(self):
        return read_text(self.log).splitlines() if os.path.exists(self.log) else []

    def recorded(self):
        """{'argv': [...], 'env': {name: value or None}} as the recorder saw them."""
        argv, env = [], dict((k, None) for k in RECORDED_ENV)
        for line in read_text(self.record).split('\n')[:-1]:
            kind, _, value = line.partition(' ')
            if kind == 'ARG':
                argv.append(value)
            else:
                k, _, v = value.partition('=')
                env[k] = v
        return {'argv': argv, 'env': env}

    def run(self, argv, env=None, path=None, self_path='tools/cmd/halugraph-client', cwd=None):
        """Run the launcher in the POSIX shell. PATH: ``None`` = only the fake bin folder, ``False`` = the
        shell's own (Git Bash builds it from the Windows PATH), else that string."""
        full = clean_env({'HLG_LOG': self.log, 'HLG_RECORD': self.record, 'HLG_REAL_PYTHON': shell_path(sys.executable),
                          'HLG_PATH': shell_path(self.bin) if path is None else (path or ''), 'HLG_SELF': self_path,
                          'HLG_ARGC': str(len(argv))})
        for i, a in enumerate(argv):
            full['HLG_ARG_%d' % (i + 1)] = a
        for k in ('HALUGRAPH_PYTHON', 'MSYS_NO_PATHCONV', 'MSYS2_ARG_CONV_EXCL'):
            full.pop(k, None)
        full.update(env or {})
        runner = RUNNER if path is not False else RUNNER.replace('PATH="$HLG_PATH"; export PATH; ', '')
        return subprocess.run([SHELL, '-c', runner], cwd=cwd or self.root, env=full, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=60)


@unittest.skipIf(SHELL is None, NO_SHELL)
class FakeInterpreterTest(unittest.TestCase):
    """Which interpreter the sh launcher picks, with a PATH that holds nothing but scripted stand-ins."""

    def setUp(self):
        self.s = Sandbox(self)

    def assert_ran(self, call, interpreter):
        # MSYS (Git Bash) hands a script its absolute path as $0, /bin/sh the path it was called with
        self.assertRegex(call, '^%s (/.*/)?tools/cmd/halugraph-client --version$' % re.escape(interpreter))

    def assert_self(self, argv0, converted):
        self.assertTrue(argv0.endswith('tools/cmd/halugraph-client'), argv0)
        self.assertEqual(argv0.startswith('W:'), converted, argv0)

    def ok_version(self, res):
        self.assertEqual(res.returncode, 0, decode(res.stderr))
        self.assertEqual(decode(res.stdout).strip(), 'halugraph-client %s' % hlg.CLIENT_VERSION)

    def test_store_stub_python3_is_skipped_for_python(self):
        self.s.store_stub('python3')
        self.s.real('python')
        self.ok_version(self.s.run(['--version']))
        calls = self.s.calls()
        self.assertTrue(calls[0].startswith('python3-stub -S -c '), calls)
        self.assert_ran(calls[-1], 'python')

    def test_python3_is_preferred_when_it_works(self):
        self.s.real('python3')
        self.s.real('python')
        self.ok_version(self.s.run(['--version']))
        self.assert_ran(self.s.calls()[-1], 'python3')
        self.assertFalse(any(c.startswith('python ') for c in self.s.calls()), self.s.calls())

    def test_py_launcher_is_the_last_resort(self):
        self.s.store_stub('python3')
        self.s.store_stub('python')
        self.s.fake('py', '[ "$1" = "-3" ] || { echo "py: expected -3, got $1" >&2; exit 2; }\nshift\n'
                          'printf "%s\\n" "py -3 $*" >> "$HLG_LOG"\nexec "$HLG_REAL_PYTHON" "$@"\n')
        self.ok_version(self.s.run(['--version']))
        self.assert_ran(self.s.calls()[-1], 'py -3')

    def test_a_python_that_does_not_answer_the_probe_is_skipped(self):
        # a python 2 prints nothing for the probe (version too old); other impostors print something else
        self.s.fake('python3', 'printf "%s\\n" "python3-old $*" >> "$HLG_LOG"\nexit 0\n')
        self.s.fake('python', 'echo "Python 2.7.18"\nexit 0\n')
        self.s.fake('py', 'echo "halugraph-python"\nexit 0\n')
        res = self.s.run(['--version'])
        self.assertEqual(res.returncode, 127, decode(res.stderr))
        self.assertEqual(self.s.calls(), ['python3-old -S -c import sys; sys.version_info[:2] >= (3, 8) and '
                                          'print("halugraph-python " + sys.platform)'])

    def test_no_python_at_all_exits_127_with_json(self):
        res = self.s.run(['ping'])
        self.assertEqual(res.returncode, 127)
        self.assertEqual(decode(res.stdout), '')
        payload = parse_json(res.stderr)
        self.assertIn('python', payload['error'])
        self.assertIn('3.8', payload['error'])
        self.assertIn('HALUGRAPH_PYTHON', payload['hint'])
        self.assertIn('python.org', payload['hint'])

    def test_halugraph_python_overrides_the_search(self):
        self.s.real('python3')
        self.ok_version(self.s.run(['--version'], env={'HALUGRAPH_PYTHON': sys.executable}))
        self.assertEqual(self.s.calls(), [], 'python3 must not even be probed')

    def test_a_broken_halugraph_python_is_an_error_not_a_fallback(self):
        self.s.real('python3')
        missing = os.path.join(self.s.project.base, 'no such python')
        res = self.s.run(['--version'], env={'HALUGRAPH_PYTHON': missing})
        self.assertEqual(res.returncode, 127)
        payload = parse_json(res.stderr)
        self.assertIn('HALUGRAPH_PYTHON', payload['error'])
        self.assertEqual(self.s.calls(), [])

    def test_exit_codes_pass_through(self):
        self.s.real('python3')
        res = self.s.run(['ping'])
        self.assertEqual(res.returncode, 3, decode(res.stderr))
        self.assertIn('not running', parse_json(res.stderr)['hint'])
        self.assertEqual(self.s.run(['notify']).returncode, 1)

    def test_windows_python_gets_native_paths_and_no_msys_conversion(self):
        self.s.recorder('python3', 'win32')
        self.s.fake_cygpath()
        argv = ['--root', '/proj/a b', 'dialog', '--title', '/not a path', '--file', '/tmp/plan ü.md',
                '--root=/other', '--file=/f.md', '--markdown', '/preview/latest is ready', 'x/y', '-', '']
        res = self.s.run(argv, env={'HALUGRAPH_ROOT': '/r oot', 'MSYSTEM': 'MINGW64'})
        self.assertEqual(res.returncode, 0, decode(res.stderr))
        rec = self.s.recorded()
        self.assert_self(rec['argv'][0], IS_WINDOWS)  # a relative $0 stays relative (only MSYS makes it absolute)
        self.assertEqual(rec['argv'][1:], ['--root', 'W:/proj/a b', 'dialog', '--title',
                                       '/not a path', '--file', 'W:/tmp/plan ü.md', '--root=W:/other', '--file=W:/f.md',
                                       '--markdown', '/preview/latest is ready', 'x/y', '-', ''])
        self.assertEqual(rec['env'], {'MSYS_NO_PATHCONV': '1', 'MSYS2_ARG_CONV_EXCL': '*', 'HALUGRAPH_ROOT': 'W:/r oot'})

    def test_an_absolute_script_path_is_converted_too(self):
        self.s.recorder('python3', 'win32')
        self.s.fake_cygpath()
        absolute = shell_path(self.s.script)
        self.s.run(['info'], self_path=absolute)
        argv = self.s.recorded()['argv']
        self.assert_self(argv[0], True)
        self.assertEqual(argv[1:], ['info'])
        if not IS_WINDOWS:
            self.assertEqual(argv[0], 'W:' + absolute)

    def test_relative_paths_and_windows_paths_are_left_alone(self):
        self.s.recorder('python3', 'win32')
        self.s.fake_cygpath()
        self.s.run(['--root', '../proj', 'dialog', '--file', 'C:\\notes\\a.md'], env={'HALUGRAPH_ROOT': 'D:\\x'})
        rec = self.s.recorded()
        self.assertEqual(rec['argv'][1:], ['--root', '../proj', 'dialog', '--file', 'C:\\notes\\a.md'])
        self.assertEqual(rec['env']['HALUGRAPH_ROOT'], 'D:\\x')

    def test_a_posix_python_gets_the_arguments_untouched(self):
        self.s.recorder('python3', 'linux')
        self.s.fake_cygpath()
        self.s.run(['--root', '/proj', 'log', '/x'], env={'HALUGRAPH_ROOT': '/r'})
        rec = self.s.recorded()
        self.assert_self(rec['argv'][0], False)
        self.assertEqual(rec['argv'][1:], ['--root', '/proj', 'log', '/x'])
        self.assertEqual(rec['env'], {'MSYS_NO_PATHCONV': None, 'MSYS2_ARG_CONV_EXCL': None, 'HALUGRAPH_ROOT': '/r'})

    def test_windows_python_without_cygpath_keeps_msys_conversion_on(self):
        # no cygpath to convert with: better let MSYS convert everything than pass /c/… paths to python
        self.s.recorder('python3', 'win32')
        self.s.run(['--root', '/proj', 'log', '/x'])
        rec = self.s.recorded()
        self.assert_self(rec['argv'][0], False)
        self.assertEqual(rec['argv'][1:], ['--root', '/proj', 'log', '/x'])
        self.assertIsNone(rec['env']['MSYS_NO_PATHCONV'])


@unittest.skipIf(SHELL is None, NO_SHELL)
class RealShellTest(unittest.TestCase):
    """The launcher with this machine's own PATH and python — on Windows through Git Bash, exactly as
    Claude Code runs `tools/cmd/halugraph-client …` there."""

    def setUp(self):
        self.s = Sandbox(self, tcp=True)

    def run_real(self, argv, env=None, **kw):
        return self.s.run(argv, env=env, path=False, **kw)

    def test_text_starting_with_a_slash_arrives_verbatim(self):
        text = '/preview/latest is ready ✨ — "quoted" $HOME * ü'
        res = self.run_real(['log', text])
        self.assertEqual(res.returncode, 0, decode(res.stderr))
        self.assertEqual(self.s.tcp.last.json, {'text': text})

    def test_unicode_output_is_utf8(self):
        from hlgclient_support import Reply
        self.s.tcp.script('GET', '/api/agent/events', Reply(body={'text': 'ünï 🎛 日本 — €'}))
        res = self.run_real(['events'])
        self.assertEqual(res.returncode, 0, decode(res.stderr))
        self.assertEqual(parse_json(res.stdout), {'text': 'ünï 🎛 日本 — €'})

    def test_root_in_shell_form_from_another_folder(self):
        outside = tempfile.mkdtemp(prefix='hlgc-outside-')
        self.addCleanup(shutil.rmtree, outside, True)
        for argv in (['--root', shell_path(self.s.root), 'events'], ['--root=' + shell_path(self.s.root), 'events']):
            res = self.run_real(argv, cwd=outside, self_path=shell_path(self.s.script))
            self.assertEqual(res.returncode, 0, (argv, decode(res.stderr)))
        res = self.run_real(['events'], env={'HALUGRAPH_ROOT': shell_path(self.s.root)}, cwd=outside,
                            self_path=shell_path(self.s.script))
        self.assertEqual(res.returncode, 0, decode(res.stderr))
        self.assertEqual(len(self.s.tcp.requests), 3)

    def test_dialog_file_in_shell_form(self):
        md = os.path.join(self.s.project.base, 'notes ü', 'plan ✨.md')
        os.makedirs(os.path.dirname(md))
        with open(md, 'wb') as f:
            f.write('# Plan ✨\n'.encode('utf-8'))
        res = self.run_real(['dialog', '--title', 'Plan', '--file', shell_path(md), '--no-wait'])
        self.assertEqual(res.returncode, 0, decode(res.stderr))
        self.assertEqual(self.s.tcp.last.json['markdown'], '# Plan ✨\n')

    def test_backslashes_are_eaten_by_the_shell_as_the_troubleshooting_table_says(self):
        # tools/doc/halugraph-client.md, Troubleshooting: the symptom of `tools\cmd\halugraph-client` in Git Bash
        res = subprocess.run([SHELL, '-c', 'tools\\cmd\\halugraph-client ping'], cwd=self.s.root, env=clean_env(),
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
        self.assertEqual(res.returncode, 127, decode(res.stderr))
        self.assertIn('toolscmdhalugraph-client', decode(res.stderr))
        with open(hlg_doc_path(), encoding='utf-8') as f:
            self.assertIn('`toolscmdhalugraph-client: command not found`', f.read())

    def test_not_running_exit_code_passes_through(self):
        with TempProject(name='idle') as idle:
            res = self.run_real(['--root', shell_path(idle.root), 'ping'])
            self.assertEqual(res.returncode, 3)
            self.assertIn('halugraph is not running for', parse_json(res.stderr)['hint'])


def hlg_doc_path():
    return os.path.join(os.path.dirname(SCRIPT), '..', 'doc', 'halugraph-client.md')


def cmd_line(script, argv):
    """A cmd.exe command line (`cmd /d /s /c "…"` keeps the inner quotes)."""
    return 'cmd.exe /d /s /c ""%s" %s"' % (script, ' '.join('"%s"' % a for a in argv))


@unittest.skipUnless(IS_WINDOWS, WINDOWS_ONLY)
class CmdLauncherTest(unittest.TestCase):
    """tools\\cmd\\halugraph-client.cmd under cmd.exe and PowerShell."""

    def setUp(self):
        self.s = Sandbox(self, tcp=True)
        self.cmd = os.path.join(self.s.root, 'tools', 'cmd', 'halugraph-client.cmd')
        system32 = os.path.join(os.environ.get('SystemRoot', 'C:\\Windows'), 'System32')
        self.no_python_path = os.pathsep.join([self.s.bin, system32])
        self.python_path = os.pathsep.join([self.s.bin, os.path.dirname(sys.executable), system32])

    def run_cmd(self, argv, env=None):
        full = clean_env(env)
        full.pop('HALUGRAPH_PYTHON', None)
        full.update(env or {})
        return subprocess.run(cmd_line(self.cmd, argv), cwd=self.s.root, env=full, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=60)

    def test_version_and_unicode_arguments(self):
        res = self.run_cmd(['--version'])
        self.assertEqual(res.returncode, 0, decode(res.stderr))
        self.assertIn(hlg.CLIENT_VERSION, decode(res.stdout))
        res = self.run_cmd(['log', 'gráfico ✨ 日本 /preview/latest'])
        self.assertEqual(res.returncode, 0, decode(res.stderr))
        self.assertEqual(self.s.tcp.last.json, {'text': 'gráfico ✨ 日本 /preview/latest'})

    def test_exit_code_passes_through(self):
        with TempProject(name='idle project') as idle:
            res = self.run_cmd(['--root', idle.root, 'ping'])
            self.assertEqual(res.returncode, 3, decode(res.stderr))
            self.assertIn(idle.root, parse_json(res.stderr)['hint'])

    def test_a_py_stub_is_skipped(self):
        with open(os.path.join(self.s.bin, 'py.cmd'), 'w') as f:
            f.write('@echo Python was not found; run without arguments to install from the Microsoft Store 1>&2\r\n'
                    '@exit /b 9009\r\n')
        res = self.run_cmd(['--version'], env={'PATH': self.python_path})
        self.assertEqual(res.returncode, 0, decode(res.stderr))
        self.assertIn(hlg.CLIENT_VERSION, decode(res.stdout))

    def test_a_bat_shim_python_works(self):
        # pyenv-win and similar put python.bat shims on the PATH; without `call` the probe would never return
        with open(os.path.join(self.s.bin, 'python.bat'), 'w') as f:
            f.write('@"%s" %%*\r\n' % sys.executable)
        res = self.run_cmd(['log', 'via a shim ✨'], env={'PATH': self.no_python_path})
        self.assertEqual(res.returncode, 0, decode(res.stderr))
        self.assertEqual(self.s.tcp.last.json, {'text': 'via a shim ✨'})

    def test_no_python_exits_127_with_json(self):
        res = self.run_cmd(['ping'], env={'PATH': self.no_python_path})
        self.assertEqual(res.returncode, 127, decode(res.stdout))
        payload = parse_json(res.stderr)
        self.assertIn('python', payload['error'])
        self.assertIn('HALUGRAPH_PYTHON', payload['hint'])

    def test_halugraph_python(self):
        res = self.run_cmd(['--version'], env={'PATH': self.no_python_path, 'HALUGRAPH_PYTHON': sys.executable})
        self.assertEqual(res.returncode, 0, decode(res.stderr))
        res = self.run_cmd(['--version'], env={'HALUGRAPH_PYTHON': os.path.join(self.s.bin, 'nope.exe')})
        self.assertEqual(res.returncode, 127)
        self.assertIn('HALUGRAPH_PYTHON', parse_json(res.stderr)['error'])

    def test_powershell_sees_the_exit_code(self):
        ps = shutil.which('powershell') or shutil.which('pwsh')
        if ps is None:
            self.skipTest('no PowerShell on this Windows machine')
        with TempProject(name='idle project') as idle:
            script = "& '%s' --root '%s' ping; exit $LASTEXITCODE" % (self.cmd, idle.root)
            res = subprocess.run([ps, '-NoProfile', '-NonInteractive', '-Command', script], env=clean_env(),
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
            self.assertEqual(res.returncode, 3, decode(res.stderr))
        script = "& '%s' --root '%s' log 'from PowerShell ✨'; exit $LASTEXITCODE" % (self.cmd, self.s.root)
        res = subprocess.run([ps, '-NoProfile', '-NonInteractive', '-Command', script], env=clean_env(),
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
        self.assertEqual(res.returncode, 0, decode(res.stderr))
        self.assertEqual(self.s.tcp.last.path, '/api/agent/log')


    def run_ps(self, ps, script, env=None):
        full = clean_env(env)
        full.update(env or {})
        full['HLG_WROOT'] = self.s.root
        return subprocess.run([ps, '-NoProfile', '-NonInteractive', '-Command',
                               'Set-Location -LiteralPath $env:HLG_WROOT; ' + script],
                              env=full, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)

    def powershells(self):
        found = [p for p in (shutil.which('powershell'), shutil.which('pwsh')) if p]
        if not found:
            self.skipTest('no PowerShell on this Windows machine')
        return found

    def test_powershell_runs_the_documented_posix_spelling(self):
        # Claude Code's PowerShell tool (Windows): `tools/cmd/halugraph-client …` as AGENTS.md writes it resolves
        # to tools\cmd\halugraph-client.cmd through PATHEXT — the .claude/settings.json PowerShell rules rely on it
        for ps in self.powershells():
            for spelling in ('tools/cmd/halugraph-client', 'tools\\cmd\\halugraph-client'):
                res = self.run_ps(ps, "%s log 'from %s ✨ /preview/latest'; exit $LASTEXITCODE" % (spelling, spelling))
                self.assertEqual(res.returncode, 0, (ps, spelling, decode(res.stderr)))
                self.assertEqual(self.s.tcp.last.json, {'text': 'from %s ✨ /preview/latest' % spelling})

    def test_powershell_parses_utf8_json_with_the_documented_output_encoding(self):
        # tools/doc/halugraph-client.md: Windows PowerShell 5.1 decodes captured output with the console code
        # page unless [Console]::OutputEncoding is UTF-8 — the documented line must make ConvertFrom-Json exact
        from hlgclient_support import Reply
        text = 'ünï 🎛 日本 — € ✨'
        for ps in self.powershells():
            self.s.tcp.script('GET', '/api/agent/events', Reply(body={'text': text}))
            res = self.run_ps(ps, "[Console]::OutputEncoding = [Text.Encoding]::UTF8; "
                                  "$j = tools\\cmd\\halugraph-client.cmd events | ConvertFrom-Json; "
                                  "if ($j.text -ceq $env:HLG_EXPECT) { 'same' } else { 'different: ' + $j.text }",
                              env={'HLG_EXPECT': text})
            self.assertEqual(res.returncode, 0, (ps, decode(res.stderr)))
            self.assertEqual(decode(res.stdout).strip(), 'same', ps)


class PolyglotFileTest(unittest.TestCase):
    """tools/cmd/halugraph-client: one file that is both a POSIX-sh script and a python program."""

    def setUp(self):
        with open(SCRIPT, 'rb') as f:
            self.raw = f.read()
        self.text = self.raw.decode('utf-8')
        self.lines = self.text.split('\n')

    def test_sh_shebang_and_lf_only(self):
        self.assertEqual(self.lines[0], '#!/bin/sh')
        self.assertNotIn(b'\r', self.raw, 'a CR breaks the sh part (and .gitattributes keeps it LF)')

    def test_second_line_is_a_no_op_for_sh_and_opens_a_string_for_python(self):
        self.assertTrue(self.lines[1].startswith('"""":'), self.lines[1])

    def test_the_sh_part_ends_before_python_code_and_never_falls_through(self):
        end = self.lines.index('"""', 2)
        sh_part = self.lines[2:end]
        self.assertNotIn('"""', '\n'.join(sh_part))
        self.assertNotIn('\\', '\n'.join(sh_part), 'backslashes would be python string escapes')
        last = [l.strip() for l in sh_part if l.strip() and not l.strip().startswith('#')][-1]
        self.assertTrue(last.startswith('exec ') or last.startswith('exit '), last)

    def test_python_compiles_it_without_warnings(self):
        with warnings.catch_warnings():
            warnings.simplefilter('error')
            compile(self.text, SCRIPT, 'exec')

    def test_the_probe_is_the_one_the_tests_expect(self):
        self.assertIn("'import sys; sys.version_info[:2] >= (3, 8) and print(\"halugraph-python \" + sys.platform)'",
                      self.text)

    def test_probe_order(self):
        sh_part = self.text[:self.text.index('\n"""\n')]
        order = [sh_part.index(k) for k in ('HALUGRAPH_PYTHON', 'hlg_probe python3', 'hlg_probe python;', 'hlg_probe py -3')]
        self.assertEqual(order, sorted(order))


class CmdFileTest(unittest.TestCase):
    """tools/cmd/halugraph-client.cmd, checked on every platform (it runs only on Windows)."""

    def setUp(self):
        with open(CMD_SCRIPT, 'rb') as f:
            self.raw = f.read()
        self.text = self.raw.decode('ascii')
        self.lines = self.text.split('\r\n')

    def test_crlf_line_endings(self):
        self.assertNotIn(b'\n', self.raw.replace(b'\r\n', b''), 'cmd.exe needs CRLF (labels / goto break on LF)')
        self.assertTrue(self.raw.endswith(b'\r\n'))

    def test_echo_off_and_local_variables(self):
        self.assertEqual(self.lines[0], '@echo off')
        self.assertIn('setlocal', self.lines)

    def test_runs_the_python_file_next_to_it(self):
        self.assertIn('%~dp0halugraph-client', self.text)

    def test_probe_order_py_python_python3(self):
        order = [self.text.index(k) for k in ('HALUGRAPH_PYTHON', 'py -3 -S -c', 'python -S -c', 'python3 -S -c')]
        self.assertEqual(order, sorted(order))

    def test_every_goto_has_its_label(self):
        labels = set(l[1:].strip().lower() for l in self.lines if l.startswith(':'))
        for target in re.findall(r'goto\s+:?(\w+)', self.text, re.I):
            if target.lower() != 'eof':
                self.assertIn(target.lower(), labels)

    def test_the_error_lines_are_json(self):
        errors = [l.strip()[len('echo '):].rsplit(' 1>&2', 1)[0] for l in self.lines if l.strip().startswith('echo {')]
        self.assertEqual(len(errors), 2)
        for e in errors:
            payload = json.loads(e)
            self.assertEqual(sorted(payload), ['error', 'hint'])
        self.assertIn('exit /b 127', self.lines)

    def test_exit_code_of_python_is_passed_on(self):
        runs = [l for l in self.lines if '"%HLG_SELF%" %*' in l]
        self.assertGreaterEqual(len(runs), 4)
        for i, l in enumerate(self.lines):
            if l in runs:
                self.assertEqual(self.lines[i + 1], 'exit /b %ERRORLEVEL%')


class ShellHelpersTest(unittest.TestCase):
    """The test helpers that find Git Bash — pure, so they are checked on every platform."""

    def test_git_bash_is_found_above_the_git_exec_path(self):
        c = git_bash_candidates('C:/Program Files/Git/mingw64/libexec/git-core', ['C:\\Program Files', None])
        self.assertIn('C:\\Program Files\\Git\\bin\\bash.exe', c)
        self.assertEqual(len(c), len(set(c)))
        self.assertEqual(git_bash_candidates('', ['D:\\Apps\\']), ['D:\\Apps\\Git\\bin\\bash.exe'])

    def test_shell_path(self):
        self.assertEqual(shell_path('C:\\Users\\me\\a b', windows=True), '/c/Users/me/a b')
        self.assertEqual(shell_path('/home/me', windows=True), '/home/me')
        self.assertEqual(shell_path('C:\\x', windows=False), 'C:\\x')


if __name__ == '__main__':
    unittest.main()
