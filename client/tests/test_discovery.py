"""Project root discovery: --root, HALUGRAPH_ROOT, the script's own location, then cwd walk-up."""
import os
import shutil
import tempfile
import unittest

from hlgclient_support import SCRIPT, load_client, parse_json, run_inproc, symlink_or_skip

hlg = load_client()


def touch_hlg(path):
    os.makedirs(path, exist_ok=True)
    with open(os.path.join(path, '.hlg'), 'w') as f:
        f.write('halugraph: 0.1.0\n')
    return path


class DiscoveryTestCase(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.mkdtemp(prefix='hlgc-root-')
        self.addCleanup(shutil.rmtree, self.base, True)
        self.elsewhere = os.path.join(self.base, 'elsewhere')
        os.makedirs(self.elsewhere)
        # a script location that is NOT inside a project, so it never short-circuits discovery
        self.stray_script = os.path.join(self.base, 'stray', 'tools', 'cmd', 'halugraph-client')

    def find(self, explicit=None, env=None, script_path=None, cwd=None):
        return hlg.find_root(explicit=explicit, env=env or {}, script_path=script_path or self.stray_script,
                            cwd=cwd or self.elsewhere)

    def assertUsageError(self, fn, *needles):
        with self.assertRaises(hlg.ClientError) as ctx:
            fn()
        self.assertEqual(ctx.exception.exit_code, hlg.EXIT_USAGE)
        text = ctx.exception.error + ' ' + (ctx.exception.hint or '')
        for needle in needles:
            self.assertIn(needle, text)
        return ctx.exception


class ExplicitRootTest(DiscoveryTestCase):
    def test_explicit_root_with_hlg(self):
        root = touch_hlg(os.path.join(self.base, 'p'))
        self.assertEqual(self.find(explicit=root), root)

    def test_explicit_root_relative_to_cwd(self):
        root = touch_hlg(os.path.join(self.base, 'p'))
        self.assertEqual(self.find(explicit='p', cwd=self.base), root)

    def test_explicit_root_trailing_slash_is_normalized(self):
        root = touch_hlg(os.path.join(self.base, 'p'))
        self.assertEqual(self.find(explicit=root + os.sep), root)

    def test_explicit_root_with_spaces_and_unicode(self):
        root = touch_hlg(os.path.join(self.base, 'my art ünïcödé 🎛'))
        self.assertEqual(self.find(explicit=root), root)

    def test_explicit_root_without_hlg_is_usage_error(self):
        path = os.path.join(self.base, 'nohlg')
        os.makedirs(path)
        self.assertUsageError(lambda: self.find(explicit=path), '.hlg', path)

    def test_explicit_root_missing_directory_is_usage_error(self):
        self.assertUsageError(lambda: self.find(explicit=os.path.join(self.base, 'nope')), 'nope')

    def test_explicit_root_does_not_walk_up(self):
        root = touch_hlg(os.path.join(self.base, 'p'))
        sub = os.path.join(root, 'graphs')
        os.makedirs(sub)
        self.assertUsageError(lambda: self.find(explicit=sub), '.hlg')

    def test_explicit_beats_env_and_cwd(self):
        a = touch_hlg(os.path.join(self.base, 'a'))
        b = touch_hlg(os.path.join(self.base, 'b'))
        c = touch_hlg(os.path.join(self.base, 'c'))
        self.assertEqual(self.find(explicit=a, env={'HALUGRAPH_ROOT': b}, cwd=c), a)

    def test_hlg_directory_is_not_a_marker(self):
        path = os.path.join(self.base, 'weird')
        os.makedirs(os.path.join(path, '.hlg'))
        self.assertUsageError(lambda: self.find(explicit=path), '.hlg')


class EnvRootTest(DiscoveryTestCase):
    def test_env_root(self):
        root = touch_hlg(os.path.join(self.base, 'p'))
        self.assertEqual(self.find(env={'HALUGRAPH_ROOT': root}), root)

    def test_env_beats_script_location_and_cwd(self):
        env_root = touch_hlg(os.path.join(self.base, 'env'))
        script_root = touch_hlg(os.path.join(self.base, 'script'))
        cwd_root = touch_hlg(os.path.join(self.base, 'cwd'))
        script = os.path.join(script_root, 'tools', 'cmd', 'halugraph-client')
        self.assertEqual(self.find(env={'HALUGRAPH_ROOT': env_root}, script_path=script, cwd=cwd_root), env_root)

    def test_env_invalid_is_an_error_not_silently_ignored(self):
        cwd_root = touch_hlg(os.path.join(self.base, 'cwd'))
        bad = os.path.join(self.base, 'bad')
        os.makedirs(bad)
        err = self.assertUsageError(lambda: self.find(env={'HALUGRAPH_ROOT': bad}, cwd=cwd_root), 'HALUGRAPH_ROOT')
        self.assertIn(bad, err.error + err.hint)

    def test_empty_env_is_ignored(self):
        cwd_root = touch_hlg(os.path.join(self.base, 'cwd'))
        self.assertEqual(self.find(env={'HALUGRAPH_ROOT': ''}, cwd=cwd_root), cwd_root)


class ScriptLocationTest(DiscoveryTestCase):
    def test_script_inside_project_tools_cmd(self):
        root = touch_hlg(os.path.join(self.base, 'my project'))
        script = os.path.join(root, 'tools', 'cmd', 'halugraph-client')
        self.assertEqual(self.find(script_path=script), root)

    def test_script_location_beats_cwd(self):
        root = touch_hlg(os.path.join(self.base, 'script'))
        cwd_root = touch_hlg(os.path.join(self.base, 'cwd'))
        script = os.path.join(root, 'tools', 'cmd', 'halugraph-client')
        self.assertEqual(self.find(script_path=script, cwd=cwd_root), root)

    def test_script_outside_project_falls_back_to_cwd(self):
        cwd_root = touch_hlg(os.path.join(self.base, 'cwd'))
        self.assertEqual(self.find(cwd=cwd_root), cwd_root)

    def test_repo_template_script_is_not_a_project(self):
        # templates/project has `_hlg`, not `.hlg`, so the repo copy must fall through to cwd
        cwd_root = touch_hlg(os.path.join(self.base, 'cwd'))
        self.assertEqual(self.find(script_path=SCRIPT, cwd=cwd_root), cwd_root)

    def test_symlinked_script_resolves_to_real_project(self):
        root = touch_hlg(os.path.join(self.base, 'real'))
        real_script = os.path.join(root, 'tools', 'cmd', 'halugraph-client')
        os.makedirs(os.path.dirname(real_script))
        shutil.copy(SCRIPT, real_script)
        link_dir = os.path.join(self.base, 'bin')
        os.makedirs(link_dir)
        link = os.path.join(link_dir, 'halugraph-client')
        symlink_or_skip(self, real_script, link)
        self.assertEqual(self.find(script_path=link), root)


class CwdWalkTest(DiscoveryTestCase):
    def test_cwd_is_root(self):
        root = touch_hlg(os.path.join(self.base, 'p'))
        self.assertEqual(self.find(cwd=root), root)

    def test_walks_up_from_nested_cwd(self):
        root = touch_hlg(os.path.join(self.base, 'p q'))
        deep = os.path.join(root, 'agents', 'compiles', '20260928-180000', 'app')
        os.makedirs(deep)
        self.assertEqual(self.find(cwd=deep), root)

    def test_nearest_project_wins(self):
        outer = touch_hlg(os.path.join(self.base, 'outer'))
        inner = touch_hlg(os.path.join(outer, 'nested', 'inner'))
        self.assertEqual(self.find(cwd=os.path.join(inner)), inner)

    def test_nothing_found_is_usage_error_with_hint(self):
        err = self.assertUsageError(lambda: self.find(cwd=self.elsewhere), '--root', 'HALUGRAPH_ROOT')
        self.assertIn('.hlg', err.error + err.hint)


class DiscoveryThroughRunTest(DiscoveryTestCase):
    """The same rules via run(): exit code 1 and a JSON error on stderr."""

    def test_run_without_project_exits_1_with_json_hint(self):
        code, out, err = run_inproc(['ping'], cwd=self.elsewhere, script_path=self.stray_script)
        self.assertEqual(code, 1)
        self.assertEqual(out, '')
        payload = parse_json(err)
        self.assertIn('error', payload)
        self.assertIn('--root', payload['hint'])

    def test_usage_errors_win_over_missing_project(self):
        # a malformed command is reported as such even outside a project
        code, out, err = run_inproc(['notify'], cwd=self.elsewhere, script_path=self.stray_script)
        self.assertEqual(code, 1)
        self.assertIn('MESSAGE', parse_json(err)['error'] + parse_json(err)['hint'])


if __name__ == '__main__':
    unittest.main()
