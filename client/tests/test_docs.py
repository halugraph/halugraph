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
        for event in ('compile', 'message', 'answer', 'cancel', 'task', 'timeout', 'shutdown'):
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

    def test_compile_request_section(self):
        # (agent compiles, spec §6.1 / §5.6) when to request, what comes back, what to do next and what each failure means
        import json
        self.assertIn('### `compile request` — ask halugraph for a compile', DOC_TEXT)
        section = command_sections()['compile request']
        flat = ' '.join(section.split())
        for needle in ('POST /api/compile/request', '`--graph`', '`--reason`', 'a `message` the user typed',
                       'never on your own', 'when in doubt, not', 'Run `validate` first',
                       'not "build me a node", which means make one', 'or whose steps say that it asks for a build',
                       'fix the errors your change caused (leave warnings you were not asked about; the compile reports them)',
                       'status agent "Ready" --state idle', 'process/compile.md', '(`replaced`)', 'Nothing is committed',
                       '`"status": 400`', 'no `"status"` (timed out)', '`compile list`', '`409`', '`429`', '`507`',
                       'Exit 3', 'AGENTS.md §9'):
            self.assertIn(needle, flat)
        self.assertNotIn('no connection', flat)  # a dropped connection exits 3, never 2 (spec §6.1)
        blocks = re.findall(r'```json\n(.*?)```', section, re.S)
        self.assertEqual(len(blocks), 1)
        answer = json.loads(blocks[0])
        self.assertEqual(set(answer), {'compile', 'instructions', 'replaced'})
        self.assertEqual(answer['compile']['requestedBy'], 'agent')
        self.assertEqual(answer['compile']['state'], 'queued')
        self.assertIn(answer['replaced'][0], answer['instructions'])
        # the command table links it, and the compile event names both ways a compile starts
        self.assertIn('| [`compile request`](#compile-request--ask-halugraph-for-a-compile) | POST /api/compile/request |',
                      DOC_TEXT)
        event = command_sections()['compile']
        self.assertTrue(event.startswith('#### `compile`'), event[:40])
        self.assertIn('The user pressed Compile, or you requested the compile with `compile request`.', event)

    def test_task_section_and_event(self):
        # (discussion first, spec §6.6) who runs which command, the states, and an event example per the contract
        import json
        section = command_sections()['task start']
        self.assertEqual(section, command_sections()['task update'])
        self.assertEqual(section, command_sections()['task show'])
        flat = ' '.join(section.split())
        for needle in ('POST /api/agent/tasks', 'GET /api/agent/tasks', '`--compile ID`', '`--kind K`', '`--progress P`',
                       '`--state S`', '`running`', '`blocked`', '`done`', '`failed`', '`cancelled`', '`compile done`',
                       'was cancelled', 'Codex and OpenCode'):
            self.assertIn(needle, flat)
        self.assertIn('](#task-start--task-update--task-show--background-tasks) | ', DOC_TEXT)
        event = command_sections()['task']
        self.assertTrue(event.startswith('#### `task`'), event[:40])
        example = json.loads(re.findall(r'```json\n(.*?)```', event, re.S)[0])
        self.assertEqual(set(example), {'id', 'type', 'createdAt', 'instructions', 'taskId', 'title', 'state', 'text'})
        self.assertEqual(example['type'], 'task')
        self.assertIn(example['state'], ('blocked', 'done', 'failed', 'cancelled'))

    def test_timeouts_paragraph_names_every_socket_timeout(self):
        # (agent compiles, spec §6.1) compile request has its own socket timeout, and it ends before the 2-minute default
        # of Claude Code's and OpenCode's shell tools: no 600000 ms for it, unlike the waits
        match = re.search(r'^\*\*Timeouts\.\*\*(.*?)\n\n', DOC_TEXT, re.S | re.M)
        self.assertIsNotNone(match)
        flat = ' '.join(match.group(1).split())
        self.assertIn('Ordinary requests time out after %d s.' % hlg.DEFAULT_TIMEOUT, flat)
        self.assertIn('`wait`, `ask`, `dialog` and `dialog-wait` use the requested wait time plus %d s'
                      % hlg.TIMEOUT_MARGIN, flat)
        self.assertIn('`compile request` waits up to %d s (halugraph may first wait for a running save or pull)'
                      % hlg.COMPILE_REQUEST_TIMEOUT, flat)
        self.assertIn('2-minute', flat)
        self.assertIn('exits 2', flat)
        # a tool with a shorter limit is told how long compile request may take
        waiting = DOC_TEXT[DOC_TEXT.index('**Waiting, per agent:**'):DOC_TEXT.index('## Connection and project discovery')]
        other = [line for line in waiting.splitlines() if line.startswith('| other tools |')]
        self.assertEqual(len(other), 1)
        self.assertIn('`compile request` takes up to %d s' % hlg.COMPILE_REQUEST_TIMEOUT, other[0])

    def test_message_event_documents_origin(self):
        # (agent compiles, spec §6.2 / §5.4) a message halugraph generated carries origin; never compile request for it
        import json
        event = command_sections()['message']
        self.assertTrue(event.startswith('#### `message`'), event[:40])
        flat = ' '.join(event.split())
        for needle in ('`origin`', '`"problems"`', '`"review"`', 'Problems › Ask agent to fix', "the Inspector's review",
                       'never `compile request`', 'a message the user typed', 'asks for a compile or a build of the app',
                       '[`compile request`](#compile-request--ask-halugraph-for-a-compile)',
                       '`"view": "chat"`', 'when the message counts as asking for a build'):
            self.assertIn(needle, flat)
        blocks = [json.loads(b) for b in re.findall(r'```json\n(.*?)```', event, re.S)]
        self.assertEqual(len(blocks), 2)
        typed, generated = blocks
        self.assertNotIn('origin', typed)          # the user typed it: no origin
        self.assertEqual(generated['origin'], 'problems')
        for example in blocks:
            self.assertEqual(example['type'], 'message')
            self.assertLessEqual(set(example), {'id', 'type', 'createdAt', 'instructions', 'text', 'context', 'origin'})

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

    def test_compile_request_examples_name_a_seeded_graph_with_an_app_node(self):
        # (agent compiles) an agent copies these: a `--graph` a new project lacks answers 400 "unknown graph", and
        # `--graph` names a graph with an App node (spec §6.1)
        graphs = os.path.join(TOOLS_DIR, '..', 'graphs')
        help_lines = []
        for parser in all_parsers():
            for line in (parser.epilog or '').splitlines():
                line = line.strip()
                if line.startswith(hlg.PROG + ' ') and '<command>' not in line:
                    help_lines.append(line[len(hlg.PROG) + 1:])
        for where, lines in (('doc', doc_examples()), ('--help', help_lines)):
            named = []
            for line in lines:
                args = hlg.build_parser(out=io.StringIO()).parse_args(shlex.split(line, comments=True))
                if getattr(args, 'compile_command', None) != 'request' or args.graph is None:
                    continue
                named.append(args.graph)
                path = os.path.join(graphs, *args.graph.split('/')) + '.yml'
                self.assertTrue(os.path.isfile(path),
                                '%s example names a graph a new project lacks: %s' % (where, line))
                with open(path, encoding='utf-8') as f:
                    self.assertTrue(re.search(r'(?m)^\s*type: output\s*$', f.read()),
                                    '%s example: no App node in %s' % (where, line))
            self.assertTrue(named, 'no %s example of compile request --graph' % where)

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
