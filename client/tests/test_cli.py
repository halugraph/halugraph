"""End-to-end: run the client as a real subprocess (help texts, exit codes, discovery via the script's
own location, unix socket, unicode, stdin, SIGINT)."""
import os
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest

from hlgclient_support import (HAS_UNIX_SOCKETS, IS_WINDOWS, SCRIPT, FakeServer, Reply, TempProject, clean_env, decode,
                              load_client, parse_json, run_script)

hlg = load_client()

SUBCOMMANDS = [
    ['hello'], ['wait'], ['ask'], ['dialog'], ['dialog-wait'], ['dialog-cancel'], ['notify'], ['status'],
    ['error'], ['errors'], ['errors', 'list'], ['errors', 'clear'], ['log'], ['compile'], ['compile', 'start'],
    ['compile', 'progress'], ['compile', 'done'], ['compile', 'list'], ['compile', 'request'], ['task'],
    ['task', 'start'], ['task', 'update'], ['task', 'show'], ['edit'], ['info'], ['project'],
    ['graphs'], ['nodes'], ['graph'], ['node'], ['validate'], ['events'], ['ping'],
]


class HelpTest(unittest.TestCase):
    def test_top_level_help_lists_every_command(self):
        res = run_script(['--help'])
        self.assertEqual(res.returncode, 0, res.stderr)
        text = decode(res.stdout)
        for cmd in ('hello', 'wait', 'ask', 'dialog', 'dialog-wait', 'dialog-cancel', 'notify', 'status', 'error',
                    'errors', 'log', 'compile', 'task', 'edit', 'info', 'graphs', 'nodes', 'graph', 'node', 'validate',
                    'events', 'ping'):
            self.assertIn(cmd, text)
        self.assertIn('exit codes', text.lower())
        self.assertIn('tools/doc/halugraph-client.md', text)

    def test_every_subcommand_has_help_with_examples(self):
        for argv in SUBCOMMANDS:
            res = run_script(argv + ['--help'])
            self.assertEqual(res.returncode, 0, (argv, res.stderr))
            text = decode(res.stdout)
            self.assertIn('usage:', text, argv)
            self.assertIn('example', text.lower(), argv)
            self.assertEqual(decode(res.stderr), '', argv)

    def test_help_works_outside_a_project(self):
        tmp = tempfile.mkdtemp(prefix='hlgc-help-')
        self.addCleanup(shutil.rmtree, tmp, True)
        res = run_script(['wait', '-h'], cwd=tmp)
        self.assertEqual(res.returncode, 0)


class ExitCodeTest(unittest.TestCase):
    def test_no_arguments(self):
        res = run_script([])
        self.assertEqual(res.returncode, 1)
        payload = parse_json(res.stderr)
        self.assertIn('error', payload)
        self.assertIn('hint', payload)
        self.assertEqual(decode(res.stdout), '')

    def test_bad_choice_is_exit_1_json(self):
        res = run_script(['notify', 'x', '--level', 'nope'])
        self.assertEqual(res.returncode, 1)
        payload = parse_json(res.stderr)
        self.assertIn('nope', payload['error'])
        self.assertIn('usage', payload['hint'])

    def test_not_running_exit_3(self):
        with TempProject(name='idle project') as p:
            res = run_script(['--root', p.root, 'ping'])
            self.assertEqual(res.returncode, 3)
            payload = parse_json(res.stderr)
            self.assertIn('halugraph is not running for ' + p.root, payload['hint'])
            self.assertIn('Ask the user to start it: halugraph %s' % hlg.shell_quote(p.root), payload['hint'])
            if not IS_WINDOWS:
                self.assertIn("Ask the user to start it: halugraph '%s'" % p.root, payload['hint'])
            else:  # cmd.exe, PowerShell and Git Bash all read "…"
                self.assertIn('Ask the user to start it: halugraph "%s"' % p.root, payload['hint'])

    def test_server_error_exit_2(self):
        with TempProject(tcp=True) as p:
            p.tcp.script('POST', '/api/compile/start', Reply(404, {'error': 'unknown compile c9', 'hint': 'see compile list'}))
            res = run_script(['--root', p.root, 'compile', 'start', 'c9'])
            self.assertEqual(res.returncode, 2)
            self.assertEqual(parse_json(res.stderr)['error'], 'unknown compile c9')
            self.assertEqual(decode(res.stdout), '')

    def test_ok_exit_0(self):
        with TempProject(tcp=True) as p:
            res = run_script(['--root', p.root, 'ping'])
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertIs(parse_json(res.stdout)['ok'], True)
            self.assertEqual(decode(res.stderr), '')

    def test_version(self):
        res = run_script(['--version'])
        self.assertEqual(res.returncode, 0)
        self.assertIn(hlg.CLIENT_VERSION, decode(res.stdout))


class ProjectCopyTest(unittest.TestCase):
    """The script copied into <project>/tools/cmd finds its project from any cwd (as in real projects), over
    the unix socket — or TCP on Windows, where the client never uses unix sockets (spec §10)."""

    VIA = 'unix' if HAS_UNIX_SOCKETS else 'tcp'

    def setUp(self):
        self.p = TempProject(name='my art project ✨', **{self.VIA: True})
        self.server = self.p.unix or self.p.tcp
        self.addCleanup(self.p.cleanup)
        cmd_dir = os.path.join(self.p.root, 'tools', 'cmd')
        os.makedirs(cmd_dir)
        self.script = os.path.join(cmd_dir, 'halugraph-client')
        shutil.copy2(SCRIPT, self.script)
        self.outside = tempfile.mkdtemp(prefix='hlgc-outside-')
        self.addCleanup(shutil.rmtree, self.outside, True)

    def test_runs_from_unrelated_cwd_over_unix_socket(self):
        res = run_script(['notify', 'Build ready 🎉', '--level', 'success'], cwd=self.outside, script=self.script)
        self.assertEqual(res.returncode, 0, res.stderr)
        req = self.server.last
        self.assertEqual(req.path, '/api/agent/notify')
        self.assertEqual(req.json, {'message': 'Build ready 🎉', 'level': 'success'})
        self.assertEqual(req.headers['x-halugraph-client'], 'agent')

    @unittest.skipIf(IS_WINDOWS, 'Windows cannot exec a script by its shebang; test_launcher.py runs it through Git '
                                 'Bash and cmd.exe instead')
    def test_direct_execution_via_shebang(self):
        res = run_script(['ping'], cwd=self.outside, script=self.script, direct=True)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(parse_json(res.stdout)['via'], self.VIA)

    def test_env_root_overrides_script_location(self):
        with TempProject(tcp=True) as other:
            res = run_script(['events'], cwd=self.outside, script=self.script, env_extra={'HALUGRAPH_ROOT': other.root})
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(len(other.tcp.requests), 1)
            self.assertEqual(self.server.requests, [])


class UnicodeAndIoTest(unittest.TestCase):
    def setUp(self):
        self.p = TempProject(name='ünï cödé', tcp=True)
        self.addCleanup(self.p.cleanup)

    def test_unicode_argument_and_output_roundtrip(self):
        self.p.tcp.script('POST', '/api/agent/log', Reply(body={'echo': 'gráfico 🎛 日本'}))
        res = run_script(['--root', self.p.root, 'log', 'gráfico 🎛 日本'])
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.p.tcp.last.json, {'text': 'gráfico 🎛 日本'})
        self.assertEqual(parse_json(res.stdout), {'echo': 'gráfico 🎛 日本'})

    def test_ascii_only_stdout_still_prints_valid_json(self):
        self.p.tcp.script('GET', '/api/agent/events', Reply(body={'text': 'ünï 🎛'}))
        res = run_script(['--root', self.p.root, 'events'], env_extra={'PYTHONIOENCODING': 'ascii'})
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(parse_json(res.stdout), {'text': 'ünï 🎛'})

    def test_c_locale(self):
        res = run_script(['--root', self.p.root, 'log', 'ça marche'], env_extra={'LC_ALL': 'C', 'LANG': 'C'})
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.p.tcp.last.json, {'text': 'ça marche'})

    def test_dialog_file_from_disk_and_stdin(self):
        md = os.path.join(self.p.base, 'notes dir', 'plan ü.md')
        os.makedirs(os.path.dirname(md))
        with open(md, 'w', encoding='utf-8', newline='') as f:  # LF on Windows too
            f.write('# Plan ✨\n\n- step\n')
        res = run_script(['--root', self.p.root, 'dialog', '--title', 'Plan', '--file', md, '--no-wait'])
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.p.tcp.last.json['markdown'], '# Plan ✨\n\n- step\n')

        res = run_script(['--root', self.p.root, 'dialog', '--title', 'Plan', '--file', '-', '--no-wait'],
                         stdin='from stdin ✓\n')
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.p.tcp.last.json['markdown'], 'from stdin ✓\n')

    def test_broken_pipe_is_quiet(self):
        big = {'events': [{'id': str(i), 'text': 'x' * 200} for i in range(2000)]}
        self.p.tcp.script('GET', '/api/agent/events', Reply(body=big))
        proc = subprocess.Popen([sys.executable, SCRIPT, '--root', self.p.root, 'events'], env=clean_env(),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        proc.stdout.read(10)
        proc.stdout.close()
        err = proc.stderr.read()
        proc.stderr.close()
        proc.wait(timeout=10)
        self.assertNotIn(b'Traceback', err)
        self.assertEqual(err, b'')
        self.assertEqual(proc.returncode, 0, 'the request itself succeeded; only the reader went away')


def run_shell(redirect, argv, timeout=20):
    """Run the client through /bin/sh with a redirection such as '<&-' (closed stdin) or '2>&-'."""
    cmd = ['sh', '-c', 'exec "$0" "$@" ' + redirect, sys.executable, SCRIPT] + list(argv)
    return subprocess.run(cmd, cwd=tempfile.gettempdir(), env=clean_env(), stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, timeout=timeout)


@unittest.skipUnless(os.name == 'posix', 'POSIX shell redirections')
class ClosedStreamsTest(unittest.TestCase):
    def setUp(self):
        self.p = TempProject(tcp=True)
        self.addCleanup(self.p.cleanup)

    def test_file_dash_with_closed_stdin_is_a_usage_error(self):
        res = run_shell('<&-', ['--root', self.p.root, 'dialog', '--title', 'T', '--file', '-'])
        self.assertEqual(res.returncode, 1, res.stderr)
        payload = parse_json(res.stderr)
        self.assertIn('stdin', payload['error'])
        self.assertEqual(self.p.tcp.requests, [])

    def test_closed_stderr_keeps_the_exit_code(self):
        with TempProject() as idle:
            res = run_shell('2>&-', ['--root', idle.root, 'ping'])
            self.assertEqual(res.returncode, 3)

    def test_closed_stdout_is_not_a_crash(self):
        res = run_shell('>&-', ['--root', self.p.root, 'events'])
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertNotIn(b'Traceback', res.stderr)


@unittest.skipUnless(sys.platform.startswith('linux'), 'needs a filesystem that accepts non-UTF-8 names')
class NonUtf8ArgvTest(unittest.TestCase):
    def test_non_utf8_bytes_in_arguments_do_not_crash(self):
        with TempProject(tcp=True) as p:
            res = subprocess.run([sys.executable.encode(), SCRIPT.encode(), b'--root', os.fsencode(p.root),
                                  b'log', b'caf\xe9 in latin-1'],
                                 env=clean_env(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(p.tcp.last.json, {'text': 'caf� in latin-1'})

    def test_non_utf8_project_path_still_works(self):
        with TempProject(name=os.fsdecode(b'proj\xff'), tcp=True) as p:
            res = subprocess.run([sys.executable.encode(), SCRIPT.encode(), b'--root', os.fsencode(p.root),
                                  b'events'],
                                 env=clean_env(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(len(p.tcp.requests), 1)


class NoBytecodeTest(unittest.TestCase):
    def test_client_tests_folder_ignores_pycache(self):
        # unittest discovery compiles the test modules before any of them can turn bytecode off
        here = os.path.dirname(os.path.abspath(__file__))
        with open(os.path.join(here, '.gitignore'), encoding='utf-8') as f:
            self.assertIn('__pycache__/', f.read().split())


class SigintTest(unittest.TestCase):
    @unittest.skipIf(IS_WINDOWS, 'POSIX SIGINT; the Windows counterpart sends Ctrl+Break (test below)')
    def test_sigint_during_wait_exits_130_quietly(self):
        self.interrupt_during_wait(lambda proc: proc.send_signal(signal.SIGINT), {})

    @unittest.skipUnless(IS_WINDOWS, 'Ctrl+Break to a process group exists only on Windows; POSIX: SIGINT above')
    def test_ctrl_break_during_wait_exits_130_quietly(self):
        # Ctrl+C cannot be sent to another console process group; Ctrl+Break can, and the client treats both
        # alike. The wait is blocked in recv(): this also proves the request thread keeps it interruptible.
        self.interrupt_during_wait(lambda proc: proc.send_signal(signal.CTRL_BREAK_EVENT),
                                   {'creationflags': subprocess.CREATE_NEW_PROCESS_GROUP})

    def interrupt_during_wait(self, interrupt, popen_kwargs):
        with TempProject(tcp=True) as p:
            p.tcp.script('POST', '/api/agent/wait', Reply(delay=15, body={'type': 'timeout'}))
            proc = subprocess.Popen([sys.executable, SCRIPT, '--root', p.root, 'wait', '--timeout', '10'],
                                    env=clean_env(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, **popen_kwargs)
            started = time.time()
            try:
                p.tcp.wait_for_requests(1, timeout=10)
                time.sleep(0.05)
                interrupt(proc)
                out, err = proc.communicate(timeout=10)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
            self.assertEqual(proc.returncode, 130)
            self.assertEqual(out, b'')
            self.assertNotIn(b'Traceback', err)
            self.assertEqual(err, b'')
            self.assertLess(time.time() - started, 9, 'answered the interrupt, not the 15 s reply')


class ScriptFileTest(unittest.TestCase):
    @unittest.skipIf(IS_WINDOWS, 'Windows has no exec bit (chmod is a no-op); counterpart: test_git_bash_sees_it_as_executable')
    def test_template_script_is_executable(self):
        mode = os.stat(SCRIPT).st_mode
        self.assertTrue(mode & stat.S_IXUSR, 'chmod +x templates/project/tools/cmd/halugraph-client')

    def test_git_bash_sees_it_as_executable(self):
        # Git Bash (MSYS) treats a file as executable when it starts with "#!" — the Windows counterpart
        with open(SCRIPT, 'rb') as f:
            self.assertEqual(f.read(2), b'#!')

    def test_shebang(self):
        # a POSIX-sh launcher (test_launcher.py): it picks a working python, also where python3 is a Store stub
        with open(SCRIPT, 'rb') as f:
            self.assertEqual(f.readline(), b'#!/bin/sh\n')


if __name__ == '__main__':
    unittest.main()
