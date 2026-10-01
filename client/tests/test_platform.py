"""Platform behaviour of the client (spec §10): TCP only on Windows, UTF-8 output whatever the console code
page, Ctrl+C / Ctrl+Break → exit 130 even inside a blocking request, Windows paths in root discovery, a
stale instance.json detected on Windows too, and the start hint quoted for the user's shell.

The helpers take the platform as an argument, so their Windows branch is checked on every OS; the tests
marked "real Windows" need Windows itself and have a POSIX counterpart named in their skip reason.
"""
import _thread
import io
import json
import os
import shlex
import subprocess
import sys
import threading
import time
import unittest
from unittest import mock

from hlgclient_support import (IS_WINDOWS, SCRIPT, Reply, TempProject, clean_env, dead_pid, decode, load_client,
                              parse_json, run_inproc)

hlg = load_client()
PIPE = '\\\\.\\pipe\\halugraph-0123456789ab'


class TransportTest(unittest.TestCase):
    def test_no_unix_sockets_on_windows(self):
        self.assertFalse(hlg.unix_sockets_available('win32'))
        self.assertEqual(hlg.unix_sockets_available('linux'), hasattr(hlg.socket, 'AF_UNIX'))
        self.assertEqual(hlg.unix_sockets_available(), hasattr(hlg.socket, 'AF_UNIX') and not IS_WINDOWS)

    def test_named_pipes_are_never_socket_candidates(self):
        with TempProject() as p:
            for pipe in (PIPE, '//./pipe/halugraph-x', '\\\\?\\pipe\\x', '\\\\.\\PIPE\\x'):
                self.assertEqual(hlg.socket_candidates(p.root, {'socket': pipe}), [p.default_socket], pipe)

    def test_instance_with_a_named_pipe_is_reached_over_tcp(self):
        # what halugraph writes on Windows: socket = the named pipe, url = the TCP listener
        with TempProject(name='wïn project', tcp=True) as p:
            p.write_instance(socket=PIPE)
            code, out, err = run_inproc(['--root', p.root, 'ping'])
            self.assertEqual(code, 0, err)
            self.assertEqual(parse_json(out)['via'], 'tcp')
            self.assertEqual(len(p.tcp.requests), 1)


class Utf8OutputTest(unittest.TestCase):
    def stream(self, encoding):
        return io.TextIOWrapper(io.BytesIO(), encoding=encoding)

    def test_a_cp1252_stream_becomes_utf8(self):
        out, err = self.stream('cp1252'), self.stream('cp437')
        hlg.utf8_output([out, err], {})
        self.assertEqual((out.encoding, err.encoding), ('utf-8', 'utf-8'))
        out.write('ü ✨')
        out.flush()
        self.assertEqual(out.buffer.getvalue(), 'ü ✨'.encode('utf-8'))

    def test_an_explicit_pythonioencoding_is_respected(self):
        out = self.stream('ascii')
        hlg.utf8_output([out], {'PYTHONIOENCODING': 'ascii'})
        self.assertEqual(out.encoding, 'ascii')

    def test_utf8_closed_and_plain_streams_are_left_alone(self):
        utf8 = self.stream('UTF-8')
        hlg.utf8_output([utf8, None, io.StringIO()], {})
        self.assertEqual(utf8.encoding, 'UTF-8')

    def test_a_stream_that_cannot_be_reconfigured_is_left_alone(self):
        broken = mock.Mock(encoding='cp1252')
        broken.reconfigure.side_effect = ValueError('detached')
        hlg.utf8_output([broken], {})
        self.assertEqual(broken.encoding, 'cp1252')

    def run_legacy(self, argv):
        # a non-UTF-8 console / pipe without PYTHONIOENCODING: ASCII under the C locale (UTF-8 mode off) on
        # POSIX, the ANSI code page (cp1252 …) for pipes on Windows
        env = {'PYTHONUTF8': '0', 'PYTHONCOERCECLOCALE': '0', 'LC_ALL': 'C', 'LANG': 'C'}
        full = clean_env(env)
        full.pop('PYTHONIOENCODING', None)
        return subprocess.run([sys.executable, SCRIPT] + argv, env=full, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=30)

    # POSIX: ASCII file names too under that locale (a non-ASCII root would reach python as surrogate
    # escapes); Windows: file names are always Unicode, so the project name is non-ASCII there
    NAME = 'ünï cödé ✨' if IS_WINDOWS else 'legacy console'

    def test_stdout_is_utf8_on_a_legacy_console(self):
        with TempProject(name=self.NAME, tcp=True) as p:
            p.tcp.script('GET', '/api/agent/events', Reply(body={'text': 'café — 日本 🎛', 'root': p.root}))
            res = self.run_legacy(['--root', p.root, 'events'])
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertIn('café — 日本 🎛'.encode('utf-8'), res.stdout)
            self.assertEqual(json.loads(res.stdout.decode('utf-8')), {'text': 'café — 日本 🎛', 'root': p.root})

    def test_stderr_is_utf8_on_a_legacy_console(self):
        with TempProject(name=self.NAME, tcp=True) as p:
            p.tcp.script('POST', '/api/agent/log', Reply(400, {'error': 'zu lang — längere Texte ✂', 'hint': 'kürzer'}))
            res = self.run_legacy(['--root', p.root, 'log', 'x'])
            self.assertEqual(res.returncode, 2)
            self.assertIn('zu lang — längere Texte ✂'.encode('utf-8'), res.stderr)
            self.assertEqual(parse_json(res.stderr)['hint'], 'kürzer')
        with TempProject(name=self.NAME) as idle:
            res = self.run_legacy(['--root', idle.root, 'ping'])
            self.assertEqual(res.returncode, 3)
            self.assertIn(self.NAME.encode('utf-8'), res.stderr)
            self.assertIn(idle.root, parse_json(res.stderr)['hint'])

    def test_help_is_utf8_too(self):
        res = self.run_legacy(['--help'])
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('→'.encode('utf-8'), res.stdout)


class InterruptibleTest(unittest.TestCase):
    """On Windows a blocking recv() only notices Ctrl+C when it returns (up to 570 s for `wait`), so there
    the request runs in a worker thread and the main thread waits in short slices."""

    def test_returns_the_result(self):
        self.assertEqual(hlg.interruptible(lambda: 42, enabled=True), 42)
        self.assertEqual(hlg.interruptible(lambda: 43, enabled=False), 43)

    def test_reraises_the_exception_of_the_call(self):
        def boom():
            raise hlg.ClientError(2, 'nope')
        with self.assertRaises(hlg.ClientError) as ctx:
            hlg.interruptible(boom, enabled=True)
        self.assertEqual(ctx.exception.error, 'nope')

    def test_runs_inline_when_disabled(self):
        seen = []
        hlg.interruptible(lambda: seen.append(threading.current_thread()), enabled=False)
        self.assertIs(seen[0], threading.current_thread())

    def test_default_is_on_for_windows_only(self):
        self.assertEqual(hlg.INTERRUPTIBLE_REQUESTS, IS_WINDOWS)

    def test_ctrl_c_interrupts_a_blocked_call_at_once(self):
        release = threading.Event()
        self.addCleanup(release.set)
        threading.Timer(0.2, _thread.interrupt_main).start()
        started = time.time()
        with self.assertRaises(KeyboardInterrupt):
            hlg.interruptible(lambda: release.wait(20), enabled=True)
        self.assertLess(time.time() - started, 5)

    def test_run_exits_130_when_interrupted_during_a_long_poll(self):
        with TempProject(tcp=True) as p:
            p.tcp.script('POST', '/api/agent/wait', Reply(delay=20, body={'type': 'timeout'}))
            threading.Thread(target=lambda: (p.tcp.wait_for_requests(1, 10), _thread.interrupt_main())).start()
            with mock.patch.object(hlg, 'INTERRUPTIBLE_REQUESTS', True):
                started = time.time()
                code, out, err = run_inproc(['--root', p.root, 'wait', '--timeout', '10'])
            self.assertEqual((code, out, err), (130, '', ''))
            self.assertLess(time.time() - started, 8)

    def test_ctrl_break_is_handled_like_ctrl_c_on_windows(self):
        fake = mock.Mock(SIGBREAK=21)
        hlg.interrupt_on_ctrl_break(fake, 'win32')
        fake.signal.assert_called_once_with(21, hlg._raise_interrupt)
        with self.assertRaises(KeyboardInterrupt):
            hlg._raise_interrupt(21, None)
        other = mock.Mock(SIGBREAK=21)
        hlg.interrupt_on_ctrl_break(other, 'linux')
        other.signal.assert_not_called()
        hlg.interrupt_on_ctrl_break(mock.Mock(spec=['signal']), 'win32')  # no SIGBREAK: nothing to do


class WindowsPathTest(unittest.TestCase):
    def test_msys_drive_paths_become_native_on_windows(self):
        self.assertEqual(hlg.native_path('/c/Users/me/my proj', 'win32'), 'C:\\Users\\me\\my proj')
        self.assertEqual(hlg.native_path('/d', 'win32'), 'D:\\')
        self.assertEqual(hlg.native_path('/cygdrive/e/x/y', 'win32'), 'E:\\x\\y')
        self.assertEqual(hlg.native_path('/mnt/c/x', 'win32'), '/mnt/c/x')  # not an MSYS path
        self.assertEqual(hlg.native_path('/cc/x', 'win32'), '/cc/x')
        self.assertEqual(hlg.native_path('C:/Users/me', 'win32'), 'C:/Users/me')
        self.assertEqual(hlg.native_path('rel/c/x', 'win32'), 'rel/c/x')

    def test_posix_paths_are_never_touched_elsewhere(self):
        self.assertEqual(hlg.native_path('/c/Users/me', 'linux'), '/c/Users/me')
        self.assertEqual(hlg.native_path('/c/Users/me', 'darwin'), '/c/Users/me')

    def test_start_hint_is_quoted_for_the_platform_shell(self):
        self.assertEqual(hlg.shell_quote('/tmp/my project', 'linux'), shlex.quote('/tmp/my project'))
        self.assertEqual(hlg.shell_quote("/tmp/it's", 'darwin'), shlex.quote("/tmp/it's"))
        # cmd.exe, PowerShell and Git Bash all read "…" the same way for a Windows path (no " allowed in it)
        self.assertEqual(hlg.shell_quote('C:\\Users\\me\\my project', 'win32'), '"C:\\Users\\me\\my project"')
        self.assertEqual(hlg.shell_quote('C:\\Users\\me\\proj', 'win32'), 'C:\\Users\\me\\proj')
        self.assertEqual(hlg.shell_quote('C:\\a&b', 'win32'), '"C:\\a&b"')
        self.assertEqual(hlg.shell_quote('', 'win32'), '""')
        self.assertIn(hlg.shell_quote('/x y'), hlg.not_running_hint('/x y'))

    @unittest.skipUnless(IS_WINDOWS, 'real Windows paths; POSIX counterpart: test_discovery.py')
    def test_real_windows_roots_in_every_spelling(self):
        with TempProject(name='wïn proj ✨', tcp=True) as p:
            drive, rest = p.root[0], p.root[2:]
            spellings = [p.root, p.root.replace('\\', '/'), drive.lower() + ':' + rest, p.root + '\\',
                         '/' + drive.lower() + rest.replace('\\', '/')]
            for spelling in spellings:
                code, out, err = run_inproc(['--root', spelling, 'events'])
                self.assertEqual(code, 0, (spelling, err))
                code, out, err = run_inproc(['events'], env={'HALUGRAPH_ROOT': spelling})
                self.assertEqual(code, 0, (spelling, err))
            self.assertEqual(len(p.tcp.requests), 2 * len(spellings))

    @unittest.skipUnless(IS_WINDOWS, 'real Windows paths; POSIX counterpart: test_discovery.py (cwd walk-up)')
    def test_walk_up_from_a_subfolder_on_windows(self):
        with TempProject(tcp=True) as p:
            sub = os.path.join(p.root, 'agents', 'compiles')
            os.makedirs(sub)
            self.assertEqual(hlg.find_root(env={}, script_path=os.path.join(p.base, 'x', 'y', 'z'), cwd=sub), p.root)

    @unittest.skipUnless(IS_WINDOWS, 'case-insensitive NTFS; POSIX counterpart: ForeignInstanceTest in test_transport.py')
    def test_instance_root_in_another_case_is_the_same_project(self):
        with TempProject(tcp=True) as p:
            self.assertTrue(hlg.instance_matches(p.root, {'root': p.root.upper()}))
            self.assertTrue(hlg.instance_matches(p.root, {'root': p.root.replace('\\', '/')}))


class StartHintTest(unittest.TestCase):
    def test_hint_uses_the_platform_quoting(self):
        with TempProject(name='idle project') as p:
            code, out, err = run_inproc(['--root', p.root, 'ping'])
            self.assertEqual(code, 3)
            self.assertIn('Ask the user to start it: halugraph %s' % hlg.shell_quote(p.root), parse_json(err)['hint'])


class StalePidTest(unittest.TestCase):
    def test_dead_pid_is_detected_on_this_platform(self):
        self.assertTrue(hlg.pid_is_dead(dead_pid()))
        self.assertFalse(hlg.pid_is_dead(os.getpid()))

    def test_a_running_child_is_alive(self):
        proc = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])
        try:
            self.assertFalse(hlg.pid_is_dead(proc.pid))
        finally:
            proc.kill()
            proc.wait()
        self.assertTrue(hlg.pid_is_dead(proc.pid))

    def test_nonsense_pids_are_not_called_dead(self):
        for pid in (0, -1, True, None, 'x', 2 ** 40):
            self.assertFalse(hlg.pid_is_dead(pid), pid)

    def test_stale_instance_is_reported_before_connecting(self):
        with TempProject(tcp=True) as p:
            p.write_instance(pid=dead_pid())
            code, out, err = run_inproc(['--root', p.root, 'ping'])
            self.assertEqual(code, 3)
            self.assertIn('stale', parse_json(err)['error'])
            self.assertEqual(p.tcp.requests, [])

    @unittest.skipUnless(IS_WINDOWS, 'OpenProcess / GetExitCodeProcess exist only on Windows; the tests above cover POSIX')
    def test_windows_never_kills_while_probing(self):
        # os.kill(pid, 0) would TERMINATE the process on Windows; the probe must not be that
        proc = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])
        try:
            for _ in range(3):
                self.assertFalse(hlg.pid_is_dead(proc.pid))
            self.assertIsNone(proc.poll())
        finally:
            proc.kill()
            proc.wait()


if __name__ == '__main__':
    unittest.main()
