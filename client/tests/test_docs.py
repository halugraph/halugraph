"""The agent reads tools/doc/halugraph-client.md instead of the source: keep it complete and in sync."""
import io
import os
import re
import shlex
import unittest

from hlgclient_support import DOC, TOOLS_DIR, TOOLS_README, load_client

hlg = load_client()

with open(DOC, encoding='utf-8') as _f:
    DOC_TEXT = _f.read()


def command_names():
    """All (sub)command names the parser accepts, e.g. 'wait', 'errors list', 'info'/'project'."""
    import argparse
    parser = hlg.build_parser()
    names = []

    def walk(p, prefix):
        for action in p._actions:
            if isinstance(action, argparse._SubParsersAction):
                for name, sub in action.choices.items():
                    full = (prefix + ' ' + name).strip()
                    names.append(full)
                    walk(sub, full)

    walk(parser, '')
    return names


def all_parsers():
    """The top-level parser and every (nested) subparser."""
    import argparse
    found = []

    def walk(p):
        found.append(p)
        for action in p._actions:
            if isinstance(action, argparse._SubParsersAction):
                for sub in set(action.choices.values()):
                    walk(sub)

    walk(hlg.build_parser(out=io.StringIO()))
    return found


def command_sections():
    """Map every command name to the text of the doc section whose heading names it (```…``` headings)."""
    sections = {}
    parts = re.split(r'^(#{3,4} .*)$', DOC_TEXT, flags=re.M)
    for heading, body in zip(parts[1::2], parts[2::2]):
        for name in re.findall(r'`([a-z][a-z -]*)`', heading):
            sections.setdefault(name, heading + body)
    return sections


def doc_examples():
    """Every `tools/cmd/halugraph-client …` invocation in the doc's ```bash blocks (continuations joined)."""
    lines = []
    for block in re.findall(r'```bash\n(.*?)```', DOC_TEXT, re.S):
        block = block.replace('\\\n', ' ')
        for line in block.splitlines():
            line = line.strip()
            if line.startswith('tools/cmd/halugraph-client '):
                lines.append(line[len('tools/cmd/halugraph-client '):])
    return lines


class DocTest(unittest.TestCase):
    def test_every_command_is_documented_with_a_heading(self):
        headings = re.findall(r'^#{2,4} .*$', DOC_TEXT, re.M)
        joined = '\n'.join(headings)
        for name in command_names():
            self.assertIn('`%s' % name, joined, 'no heading documents `%s`' % name)

    def test_every_flag_is_documented(self):
        import argparse
        parser = hlg.build_parser()

        def walk(p):
            for action in p._actions:
                if isinstance(action, argparse._SubParsersAction):
                    for sub in action.choices.values():
                        walk(sub)
                for opt in action.option_strings:
                    if opt.startswith('--') and opt not in ('--help', '--version'):
                        self.assertIn(opt, DOC_TEXT, 'flag %s is not documented' % opt)

        walk(parser)

    def test_every_flag_is_documented_in_its_commands_section(self):
        # A bare substring check is too weak (the anchor "#dialog-wait--wait-…" contains "--wait"): each flag
        # must appear backticked in the section of its own command.
        import argparse
        sections = command_sections()
        problems = []

        def walk(p, prefix):
            for action in p._actions:
                if isinstance(action, argparse._SubParsersAction):
                    for name, sub in action.choices.items():
                        walk(sub, (prefix + ' ' + name).strip())
                for opt in action.option_strings:
                    if not opt.startswith('--') or opt in ('--help', '--version', '--root') or not prefix:
                        continue
                    section = sections.get(prefix) or sections.get(prefix.split()[0], '')
                    if not re.search(r'`%s[`\s]' % re.escape(opt), section):
                        problems.append('%s %s' % (prefix, opt))

        walk(hlg.build_parser(out=io.StringIO()), '')
        self.assertEqual(problems, [])

    def test_exit_codes_documented(self):
        for code in ('0', '1', '2', '3', '127', '130'):
            self.assertRegex(DOC_TEXT, r'\|\s*`?%s`?\s*\|' % code)

    def test_documents_the_launchers_and_windows(self):
        section = DOC_TEXT[DOC_TEXT.index('## Python, shells and Windows'):]
        section = section[:section.index('\n## ', 1)]
        for needle in ('python3', 'py -3', 'Microsoft Store', 'HALUGRAPH_PYTHON', 'Git Bash',
                       'tools\\cmd\\halugraph-client.cmd', 'PowerShell', 'TCP', 'UTF-8', 'Ctrl+Break', '127',
                       'Bash tool', 'PowerShell tool', '[Console]::OutputEncoding = [Text.Encoding]::UTF8'):
            self.assertIn(needle, section)
        self.assertIn('[Python, shells and Windows](#python-shells-and-windows)', DOC_TEXT)

    def test_event_types_documented(self):
        for event in ('compile', 'message', 'answer', 'cancel', 'timeout', 'shutdown'):
            self.assertRegex(DOC_TEXT, r'#{2,4} `%s`' % event)

    def test_mentions_discovery_and_transport(self):
        for needle in ('HALUGRAPH_ROOT', '--root', 'util/instance.json', 'util/halugraph.sock',
                       'x-halugraph-client', 'Ask the user to start it'):
            self.assertIn(needle, DOC_TEXT)

    def test_json_examples_parse(self):
        import json
        blocks = re.findall(r'```json\n(.*?)```', DOC_TEXT, re.S)
        self.assertGreater(len(blocks), 10)
        for block in blocks:
            json.loads(block)

    def test_log_section_documents_compile_updates(self):
        # (compile updates, spec §6.4) the heading stays: its anchor #log--agent-log-line is linked from elsewhere
        self.assertIn('### `log` — agent log line', DOC_TEXT)
        section = command_sections()['log']
        self.assertIn('"compileId"', section)
        self.assertIn('process/compile.md §2', section)
        import json
        blocks = re.findall(r'```json\n(.*?)```', section, re.S)
        self.assertEqual(len(blocks), 1)
        entry = json.loads(blocks[0])['entry']
        self.assertEqual(set(entry), {'id', 'level', 'text', 'source', 'createdAt', 'compileId'})
        self.assertEqual(entry['source'], 'agent')

    def test_every_doc_example_is_a_valid_command_line(self):
        # the reverse direction of the checks above: a documented invocation must parse with the real parser
        examples = doc_examples()
        self.assertGreater(len(examples), 15)
        for line in examples:
            argv = shlex.split(line, comments=True)
            try:
                hlg.build_parser(out=io.StringIO()).parse_args(argv)
            except hlg.ClientError as exc:
                self.fail('doc example does not parse: %s\n  %s' % (line, exc.error))

    def test_every_help_example_is_a_valid_command_line(self):
        count = 0
        for parser in all_parsers():
            for line in (parser.epilog or '').splitlines():
                line = line.strip()
                if not line.startswith(hlg.PROG + ' ') or '<command>' in line:
                    continue
                count += 1
                argv = shlex.split(line[len(hlg.PROG):], comments=True)
                try:
                    hlg.build_parser(out=io.StringIO()).parse_args(argv)
                except hlg.ClientError as exc:
                    self.fail('--help example does not parse: %s\n  %s' % (line, exc.error))
        self.assertGreater(count, 30)

    def test_help_sends_the_agent_to_the_long_reference_only_for_details(self):
        # AGENTS.md §8 names the everyday commands and (manual split) process/client.md has their flags; the ~35 KB
        # reference is opened on demand (it costs context on every read), so no help text may tell the agent to read
        # it first.
        out = io.StringIO()
        hlg.build_parser(out=out).print_help()
        top = out.getvalue()
        self.assertNotRegex(top, r'read [^\n]*halugraph-client\.md first')
        self.assertIn('AGENTS.md', top)
        self.assertIn('process/client.md', top)
        self.assertIn(hlg.DOC_PATH, top)
        for parser in all_parsers():
            text = (parser.description or '') + (parser.epilog or '')
            self.assertNotRegex(text, r'read [^\n]*first', parser.prog)

    def test_tools_readme_explains_convention(self):
        with open(TOOLS_README, encoding='utf-8') as f:
            text = f.read()
        self.assertIn('tools/doc/<name>.md', text)
        self.assertIn('tools/cmd/<name>', text)
        self.assertIn('halugraph-client', text)

    def test_every_tool_has_a_doc(self):
        for name in os.listdir(os.path.join(TOOLS_DIR, 'cmd')):
            if name.endswith('.cmd'):  # <name>.cmd = the cmd.exe launcher of tools/cmd/<name>
                tool = name[:-len('.cmd')]
                self.assertTrue(os.path.isfile(os.path.join(TOOLS_DIR, 'cmd', tool)), name)
            else:  # tools/cmd/<name>[.ext] ↔ tools/doc/<name>.md (halugraph-mcp.mjs ↔ halugraph-mcp.md, tools/README.md)
                tool = os.path.splitext(name)[0]
            self.assertTrue(os.path.isfile(os.path.join(TOOLS_DIR, 'doc', tool + '.md')), name)

    def test_every_doc_has_a_tool(self):
        cmds = os.listdir(os.path.join(TOOLS_DIR, 'cmd'))
        for doc in os.listdir(os.path.join(TOOLS_DIR, 'doc')):
            name = doc[:-len('.md')]
            self.assertTrue(any(c == name or os.path.splitext(c)[0] == name for c in cmds), doc)

    def test_tools_readme_explains_the_windows_launchers(self):
        with open(TOOLS_README, encoding='utf-8') as f:
            text = f.read()
        self.assertIn('tools/cmd/<name>.cmd', text)
        self.assertIn('Git Bash', text)


if __name__ == '__main__':
    unittest.main()
