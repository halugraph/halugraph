"""Shared helpers for the halugraph-client test-suite.

* ``load_client()``   — imports ``templates/project/tools/cmd/halugraph-client`` as a module
                         (it has no ``.py`` extension, so it goes through SourceFileLoader).
* ``FakeServer``      — a scripted HTTP server on 127.0.0.1:0 (``kind='tcp'``) or on a unix socket
                         (``kind='unix'``) that records every request.
* ``TempProject``     — a throw-away project folder (``.hlg`` + ``util/``) with optional fake servers and
                         ``util/instance.json``.
* ``run_inproc`` / ``run_script`` — run the client in-process (fast, patchable) or as a subprocess
                         (true end-to-end CLI behaviour).
* ``HAS_UNIX_SOCKETS`` / ``requires_unix`` — unix sockets exist (not on Windows, where the client and the
                         FakeServer use TCP only); ``posix_shell()`` / ``shell_path()`` — the shell that runs
                         the launcher (/bin/sh, or Git Bash on Windows — never the WSL ``bash.exe`` on its PATH).

Everything is parallel-safe: temp dirs from ``tempfile.mkdtemp``, ephemeral ports, no global paths, and
``HALUGRAPH_ROOT`` is always removed from the environment unless a test sets it on purpose.
"""
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

# Loading the client must never drop a __pycache__ folder into templates/project/tools/cmd
# (the whole template folder is copied into every new project).
sys.dont_write_bytecode = True

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
TOOLS_DIR = os.path.join(REPO, 'templates', 'project', 'tools')
SCRIPT = os.path.join(TOOLS_DIR, 'cmd', 'halugraph-client')
CMD_SCRIPT = os.path.join(TOOLS_DIR, 'cmd', 'halugraph-client.cmd')
DOC = os.path.join(TOOLS_DIR, 'doc', 'halugraph-client.md')
TOOLS_README = os.path.join(TOOLS_DIR, 'README.md')

IS_WINDOWS = sys.platform == 'win32'

# Windows has no AF_UNIX in CPython's socket / socketserver modules (and the client uses TCP there anyway,
# spec §10), so every test that needs a unix socket is skipped on Windows. Each one has a TCP counterpart.
HAS_UNIX_SOCKETS = hasattr(socket, 'AF_UNIX') and hasattr(socketserver, 'ThreadingUnixStreamServer') and not IS_WINDOWS
NO_UNIX_REASON = ('unix sockets: CPython on Windows has no AF_UNIX and the client talks TCP there (spec §10); '
                  'the TCP variant of this test runs on every platform')
requires_unix = unittest.skipUnless(HAS_UNIX_SOCKETS, NO_UNIX_REASON)

_client_module = None


def load_client():
    """Import the client script once and return the module object."""
    global _client_module
    if _client_module is None:
        loader = importlib.machinery.SourceFileLoader('halugraph_client', SCRIPT)
        spec = importlib.util.spec_from_loader('halugraph_client', loader)
        module = importlib.util.module_from_spec(spec)
        loader.exec_module(module)
        _client_module = module
    return _client_module


# ---------------------------------------------------------------------------
# Fake server
# ---------------------------------------------------------------------------


class Reply(object):
    """A scripted response. ``body`` is JSON-encoded unless ``raw`` bytes are given.

    ``delay`` sleeps before answering (aborted when the server stops); ``close`` drops the
    connection without sending anything.
    """

    def __init__(self, status=200, body=None, raw=None, delay=0.0, close=False,
                 content_type='application/json'):
        self.status = status
        self.body = body
        self.raw = raw
        self.delay = delay
        self.close = close
        self.content_type = content_type

    def payload(self):
        if self.raw is not None:
            return self.raw
        body = {'ok': True} if self.body is None else self.body
        return json.dumps(body).encode('utf-8')


class Recorded(object):
    """One request as seen by the fake server."""

    def __init__(self, method, raw_path, headers, body):
        self.method = method
        self.raw_path = raw_path
        parts = urlsplit(raw_path)
        self.path = parts.path
        self.query_string = parts.query
        self.query = dict((k, v[-1]) for k, v in parse_qs(parts.query, keep_blank_values=True).items())
        self.headers = dict((k.lower(), v) for k, v in headers.items())
        self.body = body
        try:
            self.json = json.loads(body.decode('utf-8')) if body else None
        except ValueError:
            self.json = None

    def __repr__(self):
        return '<%s %s %r>' % (self.method, self.raw_path, self.json)


class _Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.0'

    def log_message(self, *args):  # keep test output clean (and unix sockets have no address)
        pass

    def _handle(self):
        fake = self.server.fake
        length = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(length) if length else b''
        rec = Recorded(self.command, self.path, self.headers, body)
        fake._record(rec)
        reply = fake._reply_for(rec)
        if reply.delay:
            fake.stopping.wait(reply.delay)
        if reply.close:
            self.close_connection = True
            return
        data = reply.payload()
        try:
            self.send_response(reply.status)
            self.send_header('Content-Type', reply.content_type)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except OSError:
            pass  # client went away (e.g. interrupted) — irrelevant for the tests

    do_GET = _handle
    do_POST = _handle
    do_PUT = _handle
    do_DELETE = _handle


class _TCPServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        pass


if HAS_UNIX_SOCKETS:
    class _UnixServer(socketserver.ThreadingUnixStreamServer):
        daemon_threads = True

        def handle_error(self, request, client_address):
            pass
else:
    _UnixServer = None


DEFAULT_PROJECT = {
    'root': '/fake/root',
    'hlg': {'halugraph': '0.1.0', 'name': 'fake', 'description': '', 'main': 'main'},
    'version': '0.1.0',
    'url': 'http://127.0.0.1:4747/',
    'previewBaseUrl': 'http://127.0.0.1:4747/preview/',
    'socket': None,
    'pid': 1,
}


OPEN_DIALOG = {
    'id': 'd-default', 'title': 'Question', 'markdown': '?', 'actions': ['Submit'], 'input': {},
    'source': 'agent', 'createdAt': '2026-09-28T18:00:00.000Z', 'state': 'open',
}


class FakeServer(object):
    """Scripted, recording HTTP server. Use as a context manager or call start()/stop().

    ``port`` (TCP only) binds a fixed port instead of an ephemeral one — for a server that "starts late"
    on a port already written into ``util/instance.json`` (pick one with ``closed_port()``).
    """

    def __init__(self, kind='tcp', socket_path=None, name=None, port=0):
        self.kind = kind
        self.bind_port = port
        self.socket_path = socket_path
        self.name = name or kind
        self.requests = []
        self.stopping = threading.Event()
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._scripts = {}
        self._server = None
        self._thread = None
        self.project = dict(DEFAULT_PROJECT)

    # -- lifecycle --
    def start(self):
        if self.kind == 'tcp':
            self._server = _TCPServer(('127.0.0.1', self.bind_port), _Handler)
        elif _UnixServer is None:
            raise unittest.SkipTest(NO_UNIX_REASON)
        else:
            self._server = _UnixServer(self.socket_path, _Handler)
        self._server.fake = self
        self._thread = threading.Thread(target=self._server.serve_forever, kwargs={'poll_interval': 0.02})
        self._thread.daemon = True
        self._thread.start()
        return self

    def stop(self):
        self.stopping.set()
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self.kind == 'unix' and self.socket_path and os.path.exists(self.socket_path):
            os.unlink(self.socket_path)

    def __enter__(self):
        return self.start()

    def __exit__(self, *exc):
        self.stop()

    @property
    def port(self):
        return self._server.server_address[1]

    @property
    def url(self):
        return 'http://127.0.0.1:%d/' % self.port

    # -- scripting --
    def script(self, method, path, *replies):
        """Queue replies for METHOD PATH (path without query). The last reply is sticky."""
        with self._lock:
            self._scripts[(method.upper(), path)] = list(replies)

    def _reply_for(self, rec):
        with self._lock:
            queue = self._scripts.get((rec.method, rec.path))
            if queue:
                return queue.pop(0) if len(queue) > 1 else queue[0]
        if rec.method == 'GET' and rec.path == '/api/project':
            return Reply(body=self.project)
        if (rec.method == 'POST' and rec.path == '/api/dialogs') or \
                (rec.method == 'GET' and rec.path.startswith('/api/dialogs/')):
            return Reply(body={'dialog': dict(OPEN_DIALOG)})
        return Reply(body={'ok': True, 'server': self.name, 'method': rec.method, 'path': rec.path})

    def _record(self, rec):
        with self._cond:
            self.requests.append(rec)
            self._cond.notify_all()

    def wait_for_requests(self, n=1, timeout=5.0):
        """Block until at least n requests arrived; returns the list."""
        deadline = time.time() + timeout
        with self._cond:
            while len(self.requests) < n:
                left = deadline - time.time()
                if left <= 0:
                    raise AssertionError('fake server %s saw %d requests, expected %d'
                                         % (self.name, len(self.requests), n))
                self._cond.wait(left)
            return list(self.requests)

    @property
    def last(self):
        with self._lock:
            return self.requests[-1] if self.requests else None


# ---------------------------------------------------------------------------
# Temp projects
# ---------------------------------------------------------------------------


def dead_pid():
    """Return the pid of a process that has already exited."""
    proc = subprocess.Popen([sys.executable, '-c', 'pass'])
    proc.wait()
    return proc.pid


def closed_port():
    """Return a TCP port on 127.0.0.1 that nothing listens on (best effort)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(('127.0.0.1', 0))
    port = s.getsockname()[1]
    s.close()
    return port


def make_stale_socket(path):
    """Leave a unix socket file behind that nobody listens on (connect → ECONNREFUSED)."""
    if not HAS_UNIX_SOCKETS:
        raise unittest.SkipTest(NO_UNIX_REASON)
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.bind(path)
    s.close()
    return path


class TempProject(object):
    """A temporary halugraph project. ``name`` may contain spaces / unicode.

    Pass ``tcp=True`` and/or ``unix=True`` to start fake servers; ``instance.json`` is written to point
    at them (unless ``write_instance=False``).
    """

    def __init__(self, name='proj', tcp=False, unix=False, write_instance=True, hlg=True):
        self.base = os.path.realpath(tempfile.mkdtemp(prefix='hlgc-'))
        self.root = os.path.join(self.base, name)
        os.makedirs(os.path.join(self.root, 'util'))
        if hlg:
            with open(os.path.join(self.root, '.hlg'), 'w') as f:
                f.write('halugraph: 0.1.0\nname: test\ndescription: ""\nmain: main\n')
        self.tcp = FakeServer('tcp', name='tcp').start() if tcp else None
        self.unix = FakeServer('unix', socket_path=self.default_socket, name='unix').start() if unix else None
        for server in (self.tcp, self.unix):
            if server is not None:
                server.project = dict(DEFAULT_PROJECT, root=self.root,
                                      url=self.tcp.url if self.tcp else DEFAULT_PROJECT['url'])
        if write_instance and (tcp or unix):
            self.write_instance()

    @property
    def default_socket(self):
        return os.path.join(self.root, 'util', 'halugraph.sock')

    @property
    def instance_path(self):
        return os.path.join(self.root, 'util', 'instance.json')

    def write_instance(self, **overrides):
        port = self.tcp.port if self.tcp else closed_port()
        data = {
            'pid': os.getpid(),
            'root': self.root,
            'url': 'http://127.0.0.1:%d/' % port,
            'host': '127.0.0.1',
            'port': port,
            'socket': self.default_socket if self.unix else None,
            'version': '0.1.0',
            'startedAt': '2026-09-28T18:00:00.000Z',
        }
        data.update(overrides)
        with open(self.instance_path, 'w') as f:
            json.dump(data, f)
        return data

    def cleanup(self):
        for server in (self.tcp, self.unix):
            if server is not None:
                server.stop()
        shutil.rmtree(self.base, ignore_errors=True)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.cleanup()


# ---------------------------------------------------------------------------
# Running the client
# ---------------------------------------------------------------------------


def run_inproc(argv, env=None, cwd=None, script_path=None):
    """Run the client in-process. Returns (exit_code, stdout_text, stderr_text)."""
    mod = load_client()
    out, err = io.StringIO(), io.StringIO()
    code = mod.run(list(argv), env={} if env is None else env, cwd=cwd or tempfile.gettempdir(),
                   stdout=out, stderr=err, script_path=script_path or SCRIPT)
    return code, out.getvalue(), err.getvalue()


def clean_env(extra=None):
    env = dict(os.environ)
    env.pop('HALUGRAPH_ROOT', None)
    env['PYTHONDONTWRITEBYTECODE'] = '1'
    if extra:
        env.update(extra)
    return env


def run_script(argv, cwd=None, env_extra=None, script=SCRIPT, timeout=20, stdin=None, direct=False):
    """Run the client as a subprocess. Returns CompletedProcess with text stdout/stderr (utf-8)."""
    cmd = ([script] if direct else [sys.executable, script]) + list(argv)
    return subprocess.run(cmd, cwd=cwd or tempfile.gettempdir(), env=clean_env(env_extra),
                          input=(stdin.encode('utf-8') if isinstance(stdin, str) else stdin),
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)


def decode(data):
    return data.decode('utf-8') if isinstance(data, bytes) else data


def parse_json(text):
    """Parse the client's pretty JSON output."""
    return json.loads(decode(text))


def symlink_or_skip(test, target, link):
    """os.symlink, or skip the test where the OS refuses (Windows without Developer Mode / admin rights)."""
    try:
        os.symlink(target, link, target_is_directory=os.path.isdir(target))
    except (OSError, NotImplementedError) as exc:
        if not IS_WINDOWS:
            raise
        test.skipTest('creating a symlink needs Developer Mode or admin rights on Windows (%s)' % exc)


# ---------------------------------------------------------------------------
# Shells (the launcher part of tools/cmd/halugraph-client, spec §10)
# ---------------------------------------------------------------------------


def git_bash_candidates(exec_path, program_dirs):
    """Where Git Bash may live, best first: ``<git>/bin/bash.exe`` above ``git --exec-path``
    (``<git>/mingw64/libexec/git-core``), then ``<Program Files>/Git/bin/bash.exe``. Pure (tested on every OS)."""
    out = []
    if exec_path:
        d = exec_path.replace('/', '\\').rstrip('\\')
        for _ in range(4):
            d = d.rpartition('\\')[0]
            if not d:
                break
            out.append(d + '\\bin\\bash.exe')
    for base in program_dirs:
        if base:
            out.append(base.rstrip('\\') + '\\Git\\bin\\bash.exe')
    seen = []
    for c in out:
        if c not in seen:
            seen.append(c)
    return seen


_posix_shell = []


def posix_shell():
    """The POSIX shell that runs ``tools/cmd/halugraph-client`` like the agent's shell does: /bin/sh, or on
    Windows Git Bash (found through ``git --exec-path`` — ``bash`` on the Windows PATH is WSL's). None
    when Windows has no Git Bash."""
    if not IS_WINDOWS:
        return '/bin/sh'
    if not _posix_shell:
        try:
            exec_path = subprocess.run(['git', '--exec-path'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                       timeout=30).stdout.decode('utf-8', 'replace').strip()
        except (OSError, subprocess.SubprocessError):
            exec_path = ''
        dirs = [os.environ.get(k) for k in ('ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)')]
        if os.environ.get('LOCALAPPDATA'):  # a per-user Git install
            dirs.append(os.path.join(os.environ['LOCALAPPDATA'], 'Programs'))
        found = [c for c in git_bash_candidates(exec_path, dirs) if os.path.isfile(c)]
        _posix_shell.append(found[0] if found else None)
    return _posix_shell[0]


def shell_path(path, windows=IS_WINDOWS):
    """A native absolute path as the POSIX shell spells it: ``C:\\a b\\c`` → ``/c/a b/c`` in Git Bash;
    unchanged elsewhere."""
    if not windows or len(path) < 2 or path[1] != ':':
        return path
    return '/' + path[0].lower() + path[2:].replace('\\', '/')
