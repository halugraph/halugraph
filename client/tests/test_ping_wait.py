"""``ping --wait S``: poll until halugraph answers or S seconds pass (exit 3 on timeout).

The agent uses it instead of ``sleep`` loops when halugraph is not running (AGENTS.md §9): the user is
asked to start halugraph and the agent blocks in ``ping --wait 540`` until the server answers. The fake
servers here "start late" (a unix socket or a TCP port + util/instance.json appearing after a delay).
"""
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import unittest

from hlgclient_support import (DOC, HAS_UNIX_SOCKETS, IS_WINDOWS, SCRIPT, FakeServer, Reply, TempProject, clean_env,
                              closed_port, load_client, make_stale_socket, parse_json, requires_unix, run_inproc,
                              run_script)

hlg = load_client()


def later(seconds, fn):
    """Run ``fn`` in a daemon thread after ``seconds``; returns the thread (join it in cleanup)."""
    thread = threading.Timer(seconds, fn)
    thread.daemon = True
    thread.start()
    return thread


class PingWaitPlanTest(unittest.TestCase):
    def plan(self, *argv):
        return hlg.plan(hlg.build_parser().parse_args(list(argv)))

    def test_without_wait_it_is_a_single_attempt(self):
        plan = self.plan('ping')
        self.assertEqual((plan.method, plan.path), ('GET', '/api/project'))
        self.assertIsNone(plan.poll)

    def test_wait_sets_the_polling_time(self):
        self.assertEqual(self.plan('ping', '--wait', '30').poll, 30)
        self.assertEqual(self.plan('ping', '--wait', '0.5').poll, 0.5)
        self.assertEqual(self.plan('ping', '--wait', '0').poll, 0)

    def test_wait_is_capped_like_every_other_wait(self):
        self.assertEqual(self.plan('ping', '--wait', '1e9').poll, hlg.MAX_WAIT)

    def test_other_commands_never_poll(self):
        for argv in (['wait'], ['info'], ['graphs'], ['hello'], ['events']):
            self.assertIsNone(self.plan(*argv).poll, argv)


class PingWaitUsageTest(unittest.TestCase):
    def test_bad_values_are_usage_errors_without_waiting(self):
        with TempProject() as p:
            for bad in ('-1', 'abc', 'nan', 'inf', ''):
                started = time.monotonic()
                code, out, err = run_inproc(['--root', p.root, 'ping', '--wait', bad])
                self.assertEqual(code, 1, (bad, err))
                self.assertEqual(out, '')
                self.assertIn('error', parse_json(err))
                self.assertLess(time.monotonic() - started, 1.5, bad)

    def test_help_documents_the_flag(self):
        res = run_script(['ping', '--help'])
        self.assertEqual(res.returncode, 0)
        help_text = res.stdout.decode('utf-8')
        self.assertIn('--wait', help_text)
        self.assertIn('ping --wait 540', help_text)


class PingWaitTest(unittest.TestCase):
    def test_answers_immediately_when_halugraph_is_up(self):
        with TempProject(tcp=True) as p:
            started = time.monotonic()
            code, out, err = run_inproc(['--root', p.root, 'ping', '--wait', '30'])
            self.assertEqual(code, 0, err)
            self.assertLess(time.monotonic() - started, 2.0)
            data = parse_json(out)
            self.assertEqual(data, {'ok': True, 'url': p.tcp.url, 'root': p.root, 'via': 'tcp', 'waited': 0})
            self.assertEqual(len(p.tcp.requests), 1)

    def test_plain_ping_output_has_no_waited(self):
        with TempProject(tcp=True) as p:
            code, out, err = run_inproc(['--root', p.root, 'ping'])
            self.assertEqual(code, 0, err)
            self.assertNotIn('waited', parse_json(out))

    @requires_unix
    def test_waits_for_a_unix_socket_server_that_starts_late(self):
        with TempProject(name='late start — ü') as p:
            server = FakeServer('unix', socket_path=p.default_socket, name='late')
            server.project = dict(server.project, root=p.root)
            self.addCleanup(server.stop)
            timer = later(0.3, server.start)
            self.addCleanup(timer.cancel)
            started = time.monotonic()
            code, out, err = run_inproc(['--root', p.root, 'ping', '--wait', '10'])
            elapsed = time.monotonic() - started
            self.assertEqual(code, 0, err)
            data = parse_json(out)
            self.assertEqual(data['via'], 'unix')
            self.assertEqual(data['root'], p.root)
            self.assertGreaterEqual(elapsed, 0.25)
            self.assertLess(elapsed, 5.0, 'polls at most ~1 s apart')
            self.assertGreaterEqual(data['waited'], 0.2)
            self.assertLessEqual(data['waited'], elapsed + 0.1)
            self.assertEqual(len(server.requests), 1, 'nothing reached the server before it answered')

    def test_waits_for_tcp_and_instance_json_that_appear_late(self):
        with TempProject() as p:
            port = closed_port()
            server = FakeServer('tcp', name='late tcp', port=port)
            self.addCleanup(server.stop)

            def come_up():
                server.start()
                server.project = dict(server.project, root=p.root, url=server.url)
                with open(p.instance_path, 'w') as f:
                    json.dump({'pid': os.getpid(), 'root': p.root, 'url': server.url, 'host': '127.0.0.1',
                               'port': port, 'socket': None, 'version': '0.1.0'}, f)

            timer = later(0.3, come_up)
            self.addCleanup(timer.cancel)
            code, out, err = run_inproc(['--root', p.root, 'ping', '--wait', '10'])
            self.assertEqual(code, 0, err)
            data = parse_json(out)
            self.assertEqual((data['via'], data['url']), ('tcp', server.url))

    @requires_unix
    def test_keeps_polling_past_a_stale_socket_file(self):
        with TempProject() as p:
            make_stale_socket(p.default_socket)

            def come_up():
                os.unlink(p.default_socket)
                server = FakeServer('unix', socket_path=p.default_socket, name='fresh')
                server.project = dict(server.project, root=p.root)
                server.start()
                self.addCleanup(server.stop)

            timer = later(0.3, come_up)
            self.addCleanup(timer.cancel)
            code, out, err = run_inproc(['--root', p.root, 'ping', '--wait', '10'])
            self.assertEqual(code, 0, err)
            self.assertEqual(parse_json(out)['via'], 'unix')

    def test_gives_up_with_exit_3_when_the_time_is_up(self):
        with TempProject(name='never up') as p:
            started = time.monotonic()
            code, out, err = run_inproc(['--root', p.root, 'ping', '--wait', '0.6'])
            elapsed = time.monotonic() - started
            self.assertEqual(code, 3, err)
            self.assertEqual(out, '')
            self.assertGreaterEqual(elapsed, 0.55)
            self.assertLess(elapsed, 4.0)
            payload = parse_json(err)
            self.assertIn('did not answer within 0.6 s', payload['error'])
            self.assertIn('cannot reach halugraph', payload['error'], 'names the last reason')
            self.assertIn('Ask the user to start it: halugraph %s' % hlg.shell_quote(p.root), payload['hint'])

    def test_wait_zero_is_one_attempt(self):
        with TempProject() as p:
            started = time.monotonic()
            code, _, err = run_inproc(['--root', p.root, 'ping', '--wait', '0'])
            self.assertEqual(code, 3, err)
            self.assertLess(time.monotonic() - started, 1.5)
            self.assertIn('within 0 s', parse_json(err)['error'])

    def test_an_http_error_is_an_answer_and_fails_at_once(self):
        with TempProject(tcp=True) as p:
            p.tcp.script('GET', '/api/project', Reply(status=500, body={'error': 'boom', 'hint': 'h'}))
            started = time.monotonic()
            code, _, err = run_inproc(['--root', p.root, 'ping', '--wait', '10'])
            self.assertEqual(code, 2, err)
            self.assertLess(time.monotonic() - started, 2.0)
            self.assertEqual(parse_json(err)['error'], 'boom')
            self.assertEqual(len(p.tcp.requests), 1, 'no retry once halugraph answered')

    def test_a_hanging_server_does_not_stretch_the_wait(self):
        with TempProject(tcp=True) as p:
            p.tcp.script('GET', '/api/project', Reply(delay=20))
            started = time.monotonic()
            code, _, err = run_inproc(['--root', p.root, 'ping', '--wait', '1'])
            self.assertEqual(code, 3, err)
            self.assertLess(time.monotonic() - started, 5.0, 'each attempt is bounded by the time left (min 1 s)')

    def test_a_dropped_connection_is_retried_until_halugraph_answers(self):
        # while halugraph starts or restarts, the port may accept and drop connections
        with TempProject(tcp=True) as p:
            p.tcp.script('GET', '/api/project', Reply(close=True), Reply(close=True), Reply(body=p.tcp.project))
            code, out, err = run_inproc(['--root', p.root, 'ping', '--wait', '10'])
            self.assertEqual(code, 0, err)
            self.assertEqual(parse_json(out)['url'], p.tcp.url)
            self.assertEqual(len(p.tcp.requests), 3)

    def test_a_usage_problem_is_not_retried(self):
        with TempProject() as p:
            os.unlink(os.path.join(p.root, '.hlg'))
            started = time.monotonic()
            code, _, err = run_inproc(['--root', p.root, 'ping', '--wait', '10'])
            self.assertEqual(code, 1, err)
            self.assertLess(time.monotonic() - started, 1.5)


class PollLoopTest(unittest.TestCase):
    """request_until_up() with a fake clock: bounded sleeps, backoff, deadline handling."""

    class FakeClient(object):
        def __init__(self, answer_after, now):
            self.root = '/fake/root'
            self.answer_after = answer_after
            self.now = now
            self.timeouts = []

        def request(self, method, path, query=None, body=None, timeout=None):
            self.timeouts.append(timeout)
            if self.now[0] >= self.answer_after:
                return {'root': self.root}
            raise hlg.not_running(self.root, 'cannot reach halugraph: no live socket')

    def run_loop(self, poll, answer_after):
        now = [0.0]
        sleeps = []

        def sleep(seconds):
            sleeps.append(seconds)
            now[0] += seconds

        client = self.FakeClient(answer_after, now)
        plan = hlg.Plan('GET', '/api/project', poll=poll)
        try:
            result = hlg.request_until_up(client, plan, clock=lambda: now[0], sleep=sleep)
        except hlg.ClientError as exc:
            result = exc
        return result, sleeps, client

    def test_backoff_starts_small_and_is_capped(self):
        result, sleeps, client = self.run_loop(poll=30, answer_after=10)
        self.assertEqual(result, {'root': '/fake/root'})
        self.assertEqual(sleeps[:4], [hlg.POLL_FIRST, hlg.POLL_FIRST * 2, hlg.POLL_FIRST * 4, hlg.POLL_MAX])
        self.assertTrue(all(s <= hlg.POLL_MAX for s in sleeps))
        self.assertLessEqual(sum(sleeps), 10 + hlg.POLL_MAX)
        self.assertEqual(client.waited, hlg._number(round(sum(sleeps), 1)))

    def test_never_sleeps_past_the_deadline(self):
        result, sleeps, _ = self.run_loop(poll=2.5, answer_after=999)
        self.assertIsInstance(result, hlg.ClientError)
        self.assertEqual(result.exit_code, hlg.EXIT_NOT_RUNNING)
        self.assertAlmostEqual(sum(sleeps), 2.5, places=6)

    def test_attempt_timeouts_are_bounded_by_the_time_left(self):
        _, _, client = self.run_loop(poll=2.5, answer_after=999)
        self.assertEqual(client.timeouts[0], 2.5)
        self.assertTrue(all(1.0 <= t <= 2.5 for t in client.timeouts), client.timeouts)
        _, _, client = self.run_loop(poll=600, answer_after=999)
        self.assertEqual(client.timeouts[0], hlg.DEFAULT_TIMEOUT, 'never longer than an ordinary request')


class PingWaitDocTest(unittest.TestCase):
    """The examples in tools/doc/halugraph-client.md are what the client really prints."""

    def section(self):
        with open(DOC, encoding='utf-8') as f:
            doc = f.read()
        start = doc.index('### `ping`')
        return doc[start:doc.index('\n### ', start + 1)]

    def test_synopsis_and_flag(self):
        section = self.section()
        self.assertIn('tools/cmd/halugraph-client ping [--wait S]', section)
        self.assertIn('tools/cmd/halugraph-client ping --wait 540', section)

    def test_output_examples_have_the_real_keys(self):
        blocks = [json.loads(b) for b in re.findall(r'```json\n(.*?)```', self.section(), re.S)]
        with TempProject(tcp=True) as p:
            _, plain, _ = run_inproc(['--root', p.root, 'ping'])
            _, waited, _ = run_inproc(['--root', p.root, 'ping', '--wait', '5'])
        self.assertEqual(set(blocks[0]), set(parse_json(plain)))
        self.assertEqual(set(blocks[1]), set(parse_json(waited)))

    def test_exit_3_example_is_the_real_message(self):
        example = [json.loads(b) for b in re.findall(r'```json\n(.*?)```', self.section(), re.S)][-1]
        with TempProject() as p:
            code, _, err = run_inproc(['--root', p.root, 'ping', '--wait', '0'])
        self.assertEqual(code, 3)
        real = parse_json(err)
        self.assertEqual(example['error'], real['error'].replace('within 0 s', 'within 540 s'))
        self.assertEqual(example['hint'], hlg.not_running_hint('/home/ada/art/synth'))


class PingWaitCliTest(unittest.TestCase):
    def test_as_a_subprocess_waits_for_a_late_server(self):
        # the unix socket where there is one, else (Windows) TCP + util/instance.json appearing late
        kind = 'unix' if HAS_UNIX_SOCKETS else 'tcp'
        with TempProject(name='cli late ✨') as p:
            port = closed_port()
            server = FakeServer(kind, socket_path=p.default_socket, name='late', port=port)
            self.addCleanup(server.stop)

            def come_up():
                server.start()
                server.project = dict(server.project, root=p.root)
                if kind == 'tcp':
                    p.write_instance(port=port, url='http://127.0.0.1:%d/' % port)

            timer = later(0.3, come_up)
            self.addCleanup(timer.cancel)
            res = run_script(['--root', p.root, 'ping', '--wait', '10'])
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(parse_json(res.stdout)['via'], kind)

    @unittest.skipIf(IS_WINDOWS, 'POSIX SIGINT; the Windows counterpart sends Ctrl+Break (test below)')
    def test_sigint_while_waiting_exits_130_quietly(self):
        self.interrupt_while_retrying(lambda proc: proc.send_signal(signal.SIGINT), {})

    @unittest.skipUnless(IS_WINDOWS, 'Ctrl+Break to a process group exists only on Windows; POSIX: SIGINT above')
    def test_ctrl_break_while_waiting_exits_130_quietly(self):
        self.interrupt_while_retrying(lambda proc: proc.send_signal(signal.CTRL_BREAK_EVENT),
                                      {'creationflags': subprocess.CREATE_NEW_PROCESS_GROUP})

    def interrupt_while_retrying(self, interrupt, popen_kwargs):
        with TempProject(tcp=True) as p:
            # halugraph is "restarting": every attempt is dropped, so the client keeps retrying
            p.tcp.script('GET', '/api/project', Reply(close=True))
            proc = subprocess.Popen([sys.executable, SCRIPT, '--root', p.root, 'ping', '--wait', '30'],
                                    env=clean_env(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, **popen_kwargs)
            try:
                # a second attempt proves the client is in its retry loop (no guessing with sleep)
                p.tcp.wait_for_requests(2, timeout=10)
                interrupt(proc)
                out, err = proc.communicate(timeout=10)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
            self.assertEqual(proc.returncode, 130)
            self.assertEqual(out, b'')
            self.assertEqual(err, b'')


if __name__ == '__main__':
    unittest.main()
