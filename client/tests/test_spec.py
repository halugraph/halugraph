"""The client implements EXACTLY the command table of docs/spec.md §6.1 (commands, flags, defaults).

The spec is the binding contract; this test parses its §6.1 table so that a spec change without a client
change (or the reverse) fails loudly instead of drifting.
"""
import argparse
import io
import os
import re
import unittest

from hlgclient_support import REPO, load_client

hlg = load_client()

SPEC = os.path.join(REPO, 'docs', 'spec.md')


def spec_section():
    with open(SPEC, encoding='utf-8') as f:
        text = f.read()
    start = text.index('### 6.1')
    return text[start:text.index('### 6.2', start)]


def spec_forms():
    """Every backticked command form of the §6.1 table, e.g. 'status KEY --clear'."""
    forms = []
    for line in spec_section().splitlines():
        if not line.startswith('| `'):
            continue
        first_cell = re.split(r'(?<!\\)\|', line)[1]
        forms += [f.replace('\\|', '|') for f in re.findall(r'`([^`]+)`', first_cell)]
    return forms


def subparsers(parser):
    for action in parser._actions:
        if isinstance(action, argparse._SubParsersAction):
            return action.choices
    return {}


def resolve(form):
    """Return (parser for the command named by ``form``, command words)."""
    parser = hlg.build_parser(out=io.StringIO())
    words = []
    for token in form.split():
        choices = subparsers(parser)
        if token not in choices:
            break
        parser = choices[token]
        words.append(token)
    return parser, words


def options(parser):
    return set(opt for action in parser._actions for opt in action.option_strings)


class SpecTableTest(unittest.TestCase):
    def test_table_was_found(self):
        self.assertGreaterEqual(len(spec_forms()), 25, spec_forms())

    def test_every_spec_command_exists(self):
        for form in spec_forms():
            parser, words = resolve(form)
            self.assertTrue(words, 'spec command not implemented: %s' % form)
            expected = [w for w in form.split() if re.match(r'^[a-z][a-z-]*$', w)]
            self.assertEqual(words, expected[:len(words)], form)
            # nested commands (errors …, compile …) must resolve down to the subcommand
            if subparsers(parser):
                self.fail('spec form %r stops at a command that needs a subcommand' % form)

    def test_every_spec_flag_is_accepted(self):
        for form in spec_forms():
            parser, words = resolve(form)
            for flag in re.findall(r'--[a-z][a-z-]*', form):
                self.assertIn(flag, options(parser), '%s: flag %s missing' % (form, flag))

    def test_every_implemented_command_is_in_the_spec(self):
        spec_words = set()
        for form in spec_forms():
            spec_words.add(' '.join(resolve(form)[1]))

        def walk(parser, prefix):
            for name, sub in subparsers(parser).items():
                full = (prefix + ' ' + name).strip()
                if subparsers(sub):
                    walk(sub, full)
                else:
                    self.assertIn(full, spec_words, 'command %r is not in spec §6.1' % full)

        walk(hlg.build_parser(out=io.StringIO()), '')

    def test_spec_defaults(self):
        section = spec_section()
        self.assertIn('default 540', section)
        self.assertEqual(hlg.DEFAULT_WAIT, 540)
        self.assertIn('socket timeout = S+30', section)
        self.assertEqual(hlg.TIMEOUT_MARGIN, 30)
        self.assertIn('default action "OK"', section)
        self.assertIn('x-halugraph-client: agent', section)
        self.assertEqual((hlg.AGENT_HEADER, hlg.AGENT_VALUE), ('x-halugraph-client', 'agent'))

    def test_spec_compile_request(self):
        # (agent compiles) the row's socket timeout, and the version that tells halugraph a project's copy can request
        section = spec_section()
        row = [line for line in section.splitlines() if line.startswith('| `') and 'compile request' in line]
        self.assertEqual(len(row), 1, row)
        self.assertIn('socket timeout 100 s', row[0])
        self.assertEqual(hlg.COMPILE_REQUEST_TIMEOUT, 100)
        # the prose says why: it waits for a running save or pull, yet ends before a shell tool's 2-minute default
        flat = ' '.join(section.split())
        self.assertIn('Its socket timeout is 100 s (the request waits for a running save or pull)', flat)
        self.assertIn('2-minute', flat)
        self.assertIn('`0.2.0` adds `compile request`', section)
        self.assertIn('`0.3.0` adds `task`', ' '.join(section.split()))
        self.assertIn('`0.4.0` adds `edit`', ' '.join(section.split()))
        self.assertEqual(hlg.CLIENT_VERSION, '0.4.0')
        out = io.StringIO()
        self.assertEqual(hlg.run(['--version'], env={}, stdout=out, stderr=io.StringIO()), 0)
        self.assertEqual(out.getvalue(), 'halugraph-client 0.4.0\n')
        self.assertIn('titles / reasons non-empty', section)
        self.assertIn('a dropped connection exits 3', section)

    def test_spec_edit(self):
        row = [line for line in spec_section().splitlines() if line.startswith('| `edit')]
        self.assertEqual(len(row), 1, row)
        self.assertIn('/api/graphs/edit', row[0])
        self.assertIn('socket timeout 100 s', row[0])
        self.assertEqual(hlg.EDIT_TIMEOUT, 100)

    def test_spec_exit_codes(self):
        section = spec_section()
        for code, const in (('0 ok', hlg.EXIT_OK), ('1 usage error', hlg.EXIT_USAGE),
                            ('2 request failed', hlg.EXIT_REQUEST), ('3 halugraph not running', hlg.EXIT_NOT_RUNNING)):
            self.assertIn(code, section)
            self.assertEqual(int(code.split()[0]), const)


if __name__ == '__main__':
    unittest.main()
