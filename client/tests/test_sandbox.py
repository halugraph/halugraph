"""Inside Codex's sandbox (M5, spec §11) the client cannot reach halugraph unless the project's
``.codex/rules/halugraph.rules`` lets it out — and Codex loads those rules only for a trusted folder.

Measured with codex-cli 0.159.2: commands run with ``CODEX_SANDBOX_NETWORK_DISABLED=1`` in their own PID
namespace, so the client used to report "halugraph process N is gone" (exit 3) and the agent then waited
nine minutes in ``ping --wait`` for a server that was running all along. Inside the sandbox every
"not running" conclusion is untrustworthy: the client reports the sandbox instead (exit 2, with a hint the
agent can act on) and ``ping --wait`` stops at once.
"""
import time
import unittest

from hlgclient_support import TempProject, closed_port, dead_pid, load_client, parse_json, run_inproc, run_script

hlg = load_client()

SANDBOX = {'CODEX_SANDBOX_NETWORK_DISABLED': '1'}


class SandboxDetectionTest(unittest.TestCase):
    def test_only_the_network_disabled_marker_counts(self):
        self.assertTrue(hlg.in_network_sandbox({'CODEX_SANDBOX_NETWORK_DISABLED': '1'}))
        for env in ({}, {'CODEX_SANDBOX_NETWORK_DISABLED': '0'}, {'CODEX_SANDBOX_NETWORK_DISABLED': ''},
                    {'CODEX_SANDBOX': 'seatbelt'}, {'CODEX_THREAD_ID': 'x'}):
            self.assertFalse(hlg.in_network_sandbox(env), env)


class SandboxedNotRunningTest(unittest.TestCase):
    def assertSandboxed(self, p, argv=('events',)):
        started = time.monotonic()
        code, out, err = run_inproc(['--root', p.root] + list(argv), env=dict(SANDBOX))
        self.assertEqual(code, 2, err)
        self.assertEqual(out, '')
        payload = parse_json(err)
        self.assertIn('Codex sandbox', payload['error'])
        for needle in ('.codex/rules/halugraph.rules', 'trust', 'ping --wait'):
            self.assertIn(needle, payload['hint'])
        self.assertLess(time.monotonic() - started, 5.0)
        return payload

    def test_no_instance(self):
        with TempProject() as p:
            payload = self.assertSandboxed(p)
            self.assertIn('instance.json is missing', payload['error'])  # the original reason stays visible

    def test_pid_from_another_pid_namespace_looks_dead(self):
        with TempProject(tcp=True) as p:
            p.write_instance(pid=dead_pid())
            payload = self.assertSandboxed(p)
            self.assertIn('is gone', payload['error'])
            self.assertEqual(p.tcp.requests, [])

    def test_blocked_connection(self):
        with TempProject() as p:
            p.write_instance(port=closed_port(), url='http://127.0.0.1:%d/' % closed_port())
            self.assertSandboxed(p)

    def test_ping_wait_stops_at_once_instead_of_waiting(self):
        with TempProject() as p:
            self.assertSandboxed(p, ['ping', '--wait', '60'])

    def test_wait_and_hello(self):
        with TempProject() as p:
            self.assertSandboxed(p, ['wait', '--timeout', '280'])
            self.assertSandboxed(p, ['hello', '--name', 'Codex'])

    def test_a_reachable_server_works_as_usual_inside_the_sandbox(self):
        # the rules let the client out, but Codex may still pass the marker on
        with TempProject(tcp=True) as p:
            code, out, err = run_inproc(['--root', p.root, 'events'], env=dict(SANDBOX))
            self.assertEqual(code, 0, err)

    def test_outside_the_sandbox_it_is_still_not_running(self):
        with TempProject() as p:
            code, _, err = run_inproc(['--root', p.root, 'events'], env={'CODEX_SANDBOX_NETWORK_DISABLED': '0'})
            self.assertEqual(code, 3, err)
            self.assertEqual(parse_json(err)['hint'], hlg.not_running_hint(p.root))

    def test_as_a_real_process_reading_its_environment(self):
        with TempProject() as p:
            res = run_script(['--root', p.root, 'ping'], env_extra=SANDBOX)
            self.assertEqual(res.returncode, 2, res.stderr)
            self.assertIn('Codex sandbox', parse_json(res.stderr.decode('utf-8'))['error'])
            res = run_script(['--root', p.root, 'ping'], env_extra={'CODEX_SANDBOX_NETWORK_DISABLED': ''})
            self.assertEqual(res.returncode, 3, res.stderr)


if __name__ == '__main__':
    unittest.main()
