"""Connecting: unix socket first, TCP fallback via util/instance.json, not-running detection, error
mapping (exit codes 2/3/130), headers and socket timeouts."""
import json
import os
import subprocess
import sys
import threading
import unittest
from unittest import mock

from hlgclient_support import (HAS_UNIX_SOCKETS, IS_WINDOWS, FakeServer, Reply, TempProject, closed_port, dead_pid,
                              load_client, make_stale_socket, parse_json, requires_unix, run_inproc, symlink_or_skip)

hlg = load_client()


class InstanceFileTest(unittest.TestCase):
    def setUp(self):
        self.p = TempProject()
        self.addCleanup(self.p.cleanup)

    def write(self, text):
        with open(self.p.instance_path, 'w') as f:
            f.write(text)

    def test_missing(self):
        self.assertIsNone(hlg.read_instance(self.p.root))

    def test_malformed_json(self):
        self.write('{not json')
        self.assertIsNone(hlg.read_instance(self.p.root))

    def test_not_an_object(self):
        self.write('[1, 2, 3]')
        self.assertIsNone(hlg.read_instance(self.p.root))

    def test_empty_file(self):
        self.write('')
        self.assertIsNone(hlg.read_instance(self.p.root))

    def test_valid(self):
        data = self.p.write_instance(port=1234)
        self.assertEqual(hlg.read_instance(self.p.root), data)

    # A broken or hostile instance.json must never stall the client: a FIFO blocks a plain read forever, a link
    # to /dev/zero never ends it (GBs of memory in seconds). Only a regular file of a sane size is read.

    @unittest.skipIf(IS_WINDOWS, 'POSIX only: Windows has no FIFOs in the file system; the counterparts are '
                                 'test_folder_is_not_read / test_oversized_is_not_read, which run everywhere')
    def test_fifo_is_not_read(self):
        os.mkfifo(self.p.instance_path)

        def unblock():  # a reader stuck in open() returns once a writer opened and closed the FIFO
            try:
                os.close(os.open(self.p.instance_path, os.O_WRONLY | os.O_NONBLOCK))
            except OSError:
                pass
        self.addCleanup(unblock)
        result = []
        reader = threading.Thread(target=lambda: result.append(hlg.read_instance(self.p.root)), daemon=True)
        reader.start()
        reader.join(3)
        self.assertFalse(reader.is_alive(), 'read_instance blocked on a FIFO')
        self.assertEqual(result, [None])

    @unittest.skipIf(IS_WINDOWS, 'POSIX only: no /dev/zero on Windows; the counterparts are '
                                 'test_folder_is_not_read / test_oversized_is_not_read, which run everywhere')
    def test_link_to_an_endless_device_is_not_read(self):
        os.symlink('/dev/zero', self.p.instance_path)
        # in a child with 1 GiB of address space and a time limit: a client that does read it fails fast there
        code = ('import resource, sys; resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30)); '
                'sys.path.insert(0, sys.argv[1]); from hlgclient_support import load_client; '
                'print(repr(load_client().read_instance(sys.argv[2])))')
        here = os.path.dirname(os.path.abspath(__file__))
        try:
            out = subprocess.run([sys.executable, '-c', code, here, self.p.root], stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, timeout=20)
        except subprocess.TimeoutExpired:
            self.fail('read_instance did not return within 20 s on a link to /dev/zero')
        self.assertEqual((out.returncode, out.stdout.decode().strip()), (0, 'None'), out.stderr.decode()[-500:])

    def test_folder_is_not_read(self):
        os.mkdir(self.p.instance_path)
        self.assertIsNone(hlg.read_instance(self.p.root))

    def test_oversized_is_not_read(self):
        data = self.p.write_instance(port=1234)
        with open(self.p.instance_path, 'w') as f:
            json.dump(dict(data, pad='x' * (2 * 1024 * 1024)), f)  # valid JSON, far larger than halugraph writes
        self.assertTrue(hlg.read_instance(self.p.root) is None, 'a 2 MiB instance.json was read')

    def test_socket_candidates_prefer_instance_socket_then_default(self):
        inst = {'socket': '/tmp/halugraph-abc.sock'}
        self.assertEqual(hlg.socket_candidates(self.p.root, inst),  # (on Windows the join adds the drive)
                         [os.path.join(self.p.root, '/tmp/halugraph-abc.sock'), self.p.default_socket])

    def test_socket_candidates_dedupe_and_null(self):
        self.assertEqual(hlg.socket_candidates(self.p.root, {'socket': self.p.default_socket}),
                         [self.p.default_socket])
        self.assertEqual(hlg.socket_candidates(self.p.root, {'socket': None}), [self.p.default_socket])
        self.assertEqual(hlg.socket_candidates(self.p.root, None), [self.p.default_socket])
        self.assertEqual(hlg.socket_candidates(self.p.root, {'socket': 42}), [self.p.default_socket])

    def test_tcp_target_from_url_or_host_port(self):
        self.assertEqual(hlg.tcp_target({'url': 'http://127.0.0.1:4800/'}), ('127.0.0.1', 4800))
        self.assertEqual(hlg.tcp_target({'host': 'localhost', 'port': 4801}), ('localhost', 4801))
        self.assertEqual(hlg.tcp_target({'url': 'http://[::1]:4802/'}), ('::1', 4802))
        self.assertEqual(hlg.tcp_target({'url': 'http://0.0.0.0:4803/'}), ('127.0.0.1', 4803))
        self.assertIsNone(hlg.tcp_target({'url': 'garbage'}))
        self.assertIsNone(hlg.tcp_target({}))
        self.assertIsNone(hlg.tcp_target(None))
        self.assertIsNone(hlg.tcp_target({'host': '127.0.0.1', 'port': 'abc'}))

    def test_not_running_hint_quotes_root(self):
        hint = hlg.not_running_hint('/tmp/my project')
        self.assertEqual(hint, 'halugraph is not running for /tmp/my project. Ask the user to start it: '
                               'halugraph ' + hlg.shell_quote('/tmp/my project'))
        if not IS_WINDOWS:
            self.assertTrue(hint.endswith("halugraph '/tmp/my project'"))


class SocketPreferenceTest(unittest.TestCase):
    @requires_unix
    def test_unix_socket_preferred_over_tcp(self):
        with TempProject(tcp=True, unix=True) as p:
            code, out, err = run_inproc(['--root', p.root, 'events'])
            self.assertEqual(code, 0, err)
            self.assertEqual(len(p.unix.requests), 1)
            self.assertEqual(p.tcp.requests, [])

    @requires_unix
    def test_instance_socket_path_used_when_outside_util(self):
        # long roots put the socket in the temp dir; instance.json tells the client where
        with TempProject(tcp=True) as p:
            path = os.path.join(p.base, 'alt.sock')
            with FakeServer('unix', socket_path=path, name='alt') as alt:
                p.write_instance(socket=path)
                code, out, err = run_inproc(['--root', p.root, 'events'])
                self.assertEqual(code, 0, err)
                self.assertEqual(len(alt.requests), 1)
                self.assertEqual(p.tcp.requests, [])

    @requires_unix
    def test_socket_works_without_instance_json(self):
        with TempProject(unix=True, write_instance=False) as p:
            code, out, err = run_inproc(['--root', p.root, 'events'])
            self.assertEqual(code, 0, err)
            self.assertEqual(len(p.unix.requests), 1)

    def test_tcp_fallback_when_socket_missing(self):
        with TempProject(tcp=True) as p:
            code, out, err = run_inproc(['--root', p.root, 'events'])
            self.assertEqual(code, 0, err)
            self.assertEqual(len(p.tcp.requests), 1)

    @requires_unix
    def test_tcp_fallback_when_socket_stale(self):
        with TempProject(tcp=True) as p:
            make_stale_socket(p.default_socket)
            p.write_instance(socket=p.default_socket)
            code, out, err = run_inproc(['--root', p.root, 'events'])
            self.assertEqual(code, 0, err)
            self.assertEqual(len(p.tcp.requests), 1)

    @requires_unix
    def test_platform_without_af_unix_uses_tcp(self):
        # patch the client's probe instead of deleting socket.AF_UNIX from the shared socket module
        with TempProject(tcp=True, unix=True) as p:
            with mock.patch.object(hlg, 'unix_sockets_available', lambda: False):
                code, out, err = run_inproc(['--root', p.root, 'events'])
            self.assertEqual(code, 0, err)
            self.assertEqual(p.unix.requests, [])
            self.assertEqual(len(p.tcp.requests), 1)

    def test_tcp_fallback_when_socket_path_is_a_regular_file(self):
        with TempProject(tcp=True) as p:
            with open(p.default_socket, 'w') as f:
                f.write('not a socket')
            code, out, err = run_inproc(['--root', p.root, 'events'])
            self.assertEqual(code, 0, err)
            self.assertEqual(len(p.tcp.requests), 1)

    def test_spaces_and_unicode_in_root_over_unix_and_tcp(self):
        for kind in ('unix', 'tcp') if HAS_UNIX_SOCKETS else ('tcp',):  # Windows: TCP only (spec §10)
            with TempProject(name='my prøject ✨', **{kind: True}) as p:
                code, out, err = run_inproc(['--root', p.root, 'events'])
                self.assertEqual(code, 0, err)
                self.assertEqual(len(getattr(p, kind).requests), 1)


class ForeignInstanceTest(unittest.TestCase):
    """util/instance.json copied along with a project (cp -r while halugraph runs) must never route the
    agent to the ORIGINAL project's server."""

    def test_instance_of_another_root_is_not_used_for_tcp(self):
        with TempProject(tcp=True) as original, TempProject(name='copy') as copy:
            with open(original.instance_path) as f:
                data = json.load(f)
            with open(copy.instance_path, 'w') as f:
                json.dump(data, f)
            code, out, err = run_inproc(['--root', copy.root, 'ping'])
            self.assertEqual(code, 3, out)
            payload = parse_json(err)
            self.assertIn(original.root, payload['error'])
            self.assertEqual(payload['hint'], hlg.not_running_hint(copy.root))
            self.assertEqual(original.tcp.requests, [])

    @requires_unix
    def test_instance_socket_of_another_root_is_not_used(self):
        with TempProject() as original, TempProject(name='copy') as copy:
            path = os.path.join(original.base, 'other.sock')
            with FakeServer('unix', socket_path=path, name='other') as other:
                original.write_instance(socket=path)
                with open(original.instance_path) as f:
                    data = json.load(f)
                with open(copy.instance_path, 'w') as f:
                    json.dump(data, f)
                code, out, err = run_inproc(['--root', copy.root, 'events'])
                self.assertEqual(code, 3, out)
                self.assertEqual(other.requests, [])

    def test_instance_root_reached_through_a_symlink_is_the_same_project(self):
        with TempProject(tcp=True) as p:
            link = os.path.join(p.base, 'link to project')
            symlink_or_skip(self, p.root, link)
            p.write_instance(root=link)
            code, out, err = run_inproc(['--root', p.root, 'events'])
            self.assertEqual(code, 0, err)
            self.assertEqual(len(p.tcp.requests), 1)

    def test_instance_without_root_is_not_trusted(self):
        # spec §5.2: instance.json always carries `root`; a file without it was not written by halugraph
        with TempProject(tcp=True) as p:
            data = p.write_instance()
            del data['root']
            with open(p.instance_path, 'w') as f:
                json.dump(data, f)
            code, out, err = run_inproc(['--root', p.root, 'events'])
            self.assertEqual(code, 3, out)
            self.assertEqual(p.tcp.requests, [])

    def test_instance_matches_helper(self):
        with TempProject() as p:
            self.assertTrue(hlg.instance_matches(p.root, {'root': p.root}))
            self.assertTrue(hlg.instance_matches(p.root, {'root': p.root + os.sep}))
            self.assertFalse(hlg.instance_matches(p.root, {}))
            self.assertFalse(hlg.instance_matches(p.root, {'root': None}))
            self.assertFalse(hlg.instance_matches(p.root, {'root': ''}))
            self.assertFalse(hlg.instance_matches(p.root, {'root': 42}))
            self.assertFalse(hlg.instance_matches(p.root, {'root': p.base}))
            self.assertFalse(hlg.instance_matches(p.root, {'root': os.path.join(p.base, 'gone')}))
            self.assertFalse(hlg.instance_matches(p.root, None))


class LocalHostOnlyTest(unittest.TestCase):
    """The TCP fallback only ever connects to this machine: an instance.json committed into a cloned
    project must not send the agent's traffic (and its instructions) to a remote host."""

    def test_remote_address_is_refused(self):
        with TempProject() as p:
            p.write_instance(url='http://203.0.113.5:4747/', host='203.0.113.5', port=4747)
            with RecordingConnections() as rec:
                code, out, err = run_inproc(['--root', p.root, 'events'])
            self.assertEqual(code, 3, out)
            self.assertIn('203.0.113.5', parse_json(err)['error'])
            self.assertEqual(rec.timeouts, [], 'no connection may even be attempted')

    def test_is_local_address(self):
        self.assertTrue(hlg.is_local_address('127.0.0.1'))
        self.assertTrue(hlg.is_local_address('127.3.4.5'))
        self.assertTrue(hlg.is_local_address('localhost'))
        self.assertFalse(hlg.is_local_address('203.0.113.5'))
        self.assertFalse(hlg.is_local_address('198.51.100.7'))
        self.assertFalse(hlg.is_local_address(''))

    def test_wildcard_bind_addresses_map_to_loopback(self):
        self.assertEqual(hlg.tcp_target({'url': 'http://0.0.0.0:4803/'}), ('127.0.0.1', 4803))
        self.assertEqual(hlg.tcp_target({'host': '::', 'port': 4804}), ('127.0.0.1', 4804))


class NotRunningTest(unittest.TestCase):
    def assertNotRunning(self, p, argv=('events',)):
        code, out, err = run_inproc(['--root', p.root] + list(argv))
        self.assertEqual(code, 3, err)
        self.assertEqual(out, '')
        payload = parse_json(err)
        self.assertEqual(payload['hint'], hlg.not_running_hint(p.root))
        self.assertTrue(payload['error'])
        return payload

    def test_no_instance_no_socket(self):
        with TempProject() as p:
            self.assertNotRunning(p)

    def test_instance_points_to_closed_port(self):
        with TempProject() as p:
            p.write_instance(port=closed_port(), url='http://127.0.0.1:%d/' % closed_port())
            self.assertNotRunning(p)

    def test_stale_socket_and_no_instance(self):
        with TempProject() as p:
            make_stale_socket(p.default_socket)
            self.assertNotRunning(p)

    def test_malformed_instance_json(self):
        with TempProject() as p:
            with open(p.instance_path, 'w') as f:
                f.write('{"url": ')
            self.assertNotRunning(p)

    def test_instance_without_usable_address(self):
        with TempProject() as p:
            with open(p.instance_path, 'w') as f:
                json.dump({'pid': os.getpid(), 'socket': None}, f)
            self.assertNotRunning(p)

    def test_dead_pid_is_stale_even_if_the_port_answers(self):
        # another server now owns the port: never talk to it (it could be a different project)
        with TempProject(tcp=True) as p:
            p.write_instance(pid=dead_pid())
            self.assertNotRunning(p)
            self.assertEqual(p.tcp.requests, [])

    def test_mutating_commands_also_report_not_running(self):
        with TempProject() as p:
            self.assertNotRunning(p, ['notify', 'hello'])
            self.assertNotRunning(p, ['wait', '--timeout', '1'])

    def test_connection_closed_without_answer_is_not_running(self):
        with TempProject(tcp=True) as p:
            p.tcp.script('GET', '/api/agent/events', Reply(close=True))
            payload = self.assertNotRunning(p)
            self.assertIn('closed', payload['error'])


class HeadersTest(unittest.TestCase):
    def setUp(self):
        self.p = TempProject(tcp=True)
        self.addCleanup(self.p.cleanup)

    def run_ok(self, *argv):
        code, out, err = run_inproc(['--root', self.p.root] + list(argv))
        self.assertEqual(code, 0, err)
        return self.p.tcp.last

    def test_get_has_agent_header_but_no_content_type(self):
        req = self.run_ok('events')
        self.assertEqual(req.headers.get('x-halugraph-client'), 'agent')
        self.assertNotIn('x-halugraph-terminal', req.headers)
        self.assertNotIn('content-type', req.headers)

    def test_names_the_halugraph_terminal_it_runs_in(self):
        # (tracked prompts, spec 6.7) only a session id: nothing else reaches the header
        for value, sent in (('t12-0a1b2c', 't12-0a1b2c'), ('', None), ('t1-0a\r\nx: y', None), ('t1-0a\n', None), ('x', None)):
            code, _, err = run_inproc(['--root', self.p.root, 'events'], env={'HALUGRAPH_TERMINAL': value})
            self.assertEqual(code, 0, err)
            self.assertEqual(self.p.tcp.last.headers.get('x-halugraph-terminal'), sent, repr(value))

    def test_post_has_agent_header_and_json_content_type(self):
        req = self.run_ok('log', 'hi')
        self.assertEqual(req.headers.get('x-halugraph-client'), 'agent')
        self.assertEqual(req.headers.get('content-type'), 'application/json')
        self.assertEqual(int(req.headers.get('content-length')), len(req.body))

    def test_delete_has_json_content_type(self):
        req = self.run_ok('dialog-cancel', 'd1')
        self.assertEqual(req.method, 'DELETE')
        self.assertEqual(req.headers.get('x-halugraph-client'), 'agent')
        self.assertEqual(req.headers.get('content-type'), 'application/json')

    def test_body_is_utf8_json(self):
        req = self.run_ok('log', 'héllo wörld 🎛 — 日本語')
        self.assertEqual(json.loads(req.body.decode('utf-8'))['text'], 'héllo wörld 🎛 — 日本語')


class ResponseMappingTest(unittest.TestCase):
    def setUp(self):
        self.p = TempProject(tcp=True)
        self.addCleanup(self.p.cleanup)

    def invoke(self, *argv):
        return run_inproc(['--root', self.p.root] + list(argv))

    def test_success_prints_pretty_json(self):
        self.p.tcp.script('GET', '/api/agent/events', Reply(body={'events': [{'id': 'e1', 'type': 'message'}]}))
        code, out, err = self.invoke('events')
        self.assertEqual(code, 0)
        self.assertEqual(err, '')
        self.assertEqual(parse_json(out), {'events': [{'id': 'e1', 'type': 'message'}]})
        self.assertIn('\n  "events"', out)  # indented
        self.assertTrue(out.endswith('\n'))

    def test_unicode_output_is_not_escaped(self):
        self.p.tcp.script('GET', '/api/agent/events', Reply(body={'text': 'ünï 🎛'}))
        code, out, err = self.invoke('events')
        self.assertIn('ünï 🎛', out)

    def test_4xx_prints_server_error_and_hint_exit_2(self):
        self.p.tcp.script('GET', '/api/graph', Reply(404, {'error': 'graph not found: x', 'hint': 'list graphs'}))
        code, out, err = self.invoke('graph', 'x')
        self.assertEqual(code, 2)
        self.assertEqual(out, '')
        payload = parse_json(err)
        self.assertEqual(payload['error'], 'graph not found: x')
        self.assertEqual(payload['hint'], 'list graphs')
        self.assertEqual(payload['status'], 404)

    def test_4xx_without_hint_gets_a_generic_hint(self):
        self.p.tcp.script('POST', '/api/compile/done', Reply(400, {'error': 'no build'}))
        code, out, err = self.invoke('compile', 'done', 'c1')
        self.assertEqual(code, 2)
        payload = parse_json(err)
        self.assertEqual(payload['error'], 'no build')
        self.assertTrue(payload['hint'])

    def test_5xx_with_non_json_body(self):
        self.p.tcp.script('GET', '/api/agent/events', Reply(500, raw=b'<html>boom</html>', content_type='text/html'))
        code, out, err = self.invoke('events')
        self.assertEqual(code, 2)
        payload = parse_json(err)
        self.assertIn('500', payload['error'])
        self.assertIn('boom', payload['error'])
        self.assertTrue(payload['hint'])

    def test_409_conflict(self):
        self.p.tcp.script('DELETE', '/api/dialogs/d1', Reply(409, {'error': 'dialog is not open'}))
        code, out, err = self.invoke('dialog-cancel', 'd1')
        self.assertEqual(code, 2)
        self.assertEqual(parse_json(err)['status'], 409)

    def test_status_specific_hints_when_the_server_gives_none(self):
        cases = [(400, 'arguments'), (404, 'graphs, nodes'), (409, 'no longer open'), (413, '10 MB'),
                 (415, 'bug'), (500, 'Tell the user'), (503, 'Tell the user'), (418, 'halugraph-client.md')]
        for status, needle in cases:
            self.p.tcp.script('GET', '/api/agent/events', Reply(status, {'error': 'nope'}))
            code, out, err = self.invoke('events')
            self.assertEqual(code, 2, status)
            payload = parse_json(err)
            self.assertEqual(payload['status'], status)
            self.assertIn(needle, payload['hint'], status)

    def test_redirects_are_failures_not_success(self):
        self.p.tcp.script('GET', '/api/agent/events', Reply(302, raw=b''))
        code, out, err = self.invoke('events')
        self.assertEqual(code, 2)
        self.assertEqual(out, '')
        self.assertIn('302', parse_json(err)['error'])

    def test_empty_2xx_body_prints_ok(self):
        self.p.tcp.script('DELETE', '/api/agent/status/k', Reply(204, raw=b''))
        code, out, err = self.invoke('status', 'k', '--clear')
        self.assertEqual(code, 0, err)
        self.assertEqual(parse_json(out), {'ok': True})

    def test_invalid_json_on_2xx_is_request_failure(self):
        self.p.tcp.script('GET', '/api/agent/events', Reply(200, raw=b'{nope'))
        code, out, err = self.invoke('events')
        self.assertEqual(code, 2)
        self.assertIn('JSON', parse_json(err)['error'])

    def test_socket_timeout_is_request_failure(self):
        self.p.tcp.script('GET', '/api/agent/events', Reply(delay=3))
        client = hlg.Client(self.p.root)
        with self.assertRaises(hlg.ClientError) as ctx:
            client.request('GET', '/api/agent/events', timeout=0.2)
        self.assertEqual(ctx.exception.exit_code, 2)
        self.assertIn('timed out', ctx.exception.error)


class RecordingConnections(object):
    """Patches both connection classes to record the timeout each connection was created with."""

    def __init__(self):
        self.timeouts = []
        recorder = self

        class Tcp(hlg.TCPConnection):
            def __init__(self, *args, **kwargs):
                super(Tcp, self).__init__(*args, **kwargs)
                recorder.timeouts.append(self.timeout)

        class Unix(hlg.UnixHTTPConnection):
            def __init__(self, *args, **kwargs):
                super(Unix, self).__init__(*args, **kwargs)
                recorder.timeouts.append(self.timeout)

        self.patches = [mock.patch.object(hlg, 'TCPConnection', Tcp), mock.patch.object(hlg, 'UnixHTTPConnection', Unix)]

    def __enter__(self):
        for p in self.patches:
            p.start()
        return self

    def __exit__(self, *exc):
        for p in self.patches:
            p.stop()


class TimeoutPropagationTest(unittest.TestCase):
    CASES = [
        (['wait'], 570),
        (['wait', '--timeout', '5'], 35),
        (['wait', '--timeout', '0'], 30),
        (['wait', '--timeout', '1.5'], 31.5),
        (['ask', 'Which?'], 570),
        (['ask', 'Which?', '--timeout', '10'], 40),
        (['dialog', '--title', 'T', '--markdown', 'M'], 570),
        (['dialog', '--title', 'T', '--markdown', 'M', '--timeout', '12'], 42),
        (['dialog', '--title', 'T', '--markdown', 'M', '--no-wait'], 30),
        (['dialog-wait', 'd1'], 570),
        (['dialog-wait', 'd1', '--timeout', '7'], 37),
        (['notify', 'hi'], 30),
        (['events'], 30),
        (['graph', 'main', '--resolved'], 30),
        (['wait', '--timeout', '99999'], 3630),   # the server caps waits at 3600 s; so does the client
        (['wait', '--timeout', '1e300'], 3630),
        (['dialog-wait', 'd1', '--timeout', '4000'], 3630),
        (['compile', 'request'], 100),            # (agent compiles) it may wait for a running save or pull
        (['compile', 'request', '--graph', 'synth', '--reason', 'Made the title pink'], 100),
        (['compile', 'list'], 30),
    ]

    def test_socket_timeout_is_requested_timeout_plus_30_over_tcp(self):
        with TempProject(tcp=True) as p:
            for argv, expected in self.CASES:
                with RecordingConnections() as rec:
                    code, out, err = run_inproc(['--root', p.root] + argv)
                    self.assertEqual(code, 0, (argv, err))
                    self.assertEqual(rec.timeouts[-1], expected, argv)

    @requires_unix
    def test_socket_timeout_over_unix(self):
        with TempProject(unix=True) as p:
            for argv, expected in self.CASES[:3]:
                with RecordingConnections() as rec:
                    code, out, err = run_inproc(['--root', p.root] + argv)
                    self.assertEqual(code, 0, (argv, err))
                    self.assertEqual(rec.timeouts, [expected], argv)

    def test_unix_sockets_available_probe(self):
        self.assertEqual(hlg.unix_sockets_available(), hasattr(hlg.socket, 'AF_UNIX') and not IS_WINDOWS)

    def test_plan_exposes_timeout(self):
        args = hlg.build_parser().parse_args(['wait', '--timeout', '100'])
        self.assertEqual(hlg.plan(args).timeout, 130)
        args = hlg.build_parser().parse_args(['log', 'x'])
        self.assertEqual(hlg.plan(args).timeout, hlg.DEFAULT_TIMEOUT)


class InterruptTest(unittest.TestCase):
    def test_keyboard_interrupt_exits_130_quietly(self):
        with TempProject(tcp=True) as p:
            class Boom(hlg.TCPConnection):
                def getresponse(self, *a, **k):
                    raise KeyboardInterrupt()

            with mock.patch.object(hlg, 'TCPConnection', Boom):
                code, out, err = run_inproc(['--root', p.root, 'wait'])
            self.assertEqual(code, 130)
            self.assertEqual(out, '')
            self.assertEqual(err, '')


if __name__ == '__main__':
    unittest.main()
