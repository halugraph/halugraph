"""Every command: HTTP method, path, query, JSON body and printed output (spec §6.1)."""
import io
import json
import os
import unittest
from unittest import mock

from hlgclient_support import Reply, TempProject, load_client, parse_json, requires_unix, run_inproc, run_script

hlg = load_client()


class CommandTestCase(unittest.TestCase):
    """Runs commands in-process against a fake TCP server rooted in a temp project."""

    def setUp(self):
        self.p = TempProject(name='cmd project', tcp=True)
        self.addCleanup(self.p.cleanup)
        self.server = self.p.tcp

    def call(self, *argv, **kw):
        code, out, err = run_inproc(['--root', self.p.root] + list(argv))
        self.assertEqual(code, kw.get('code', 0), err)
        return (parse_json(out) if out else None), self.server.last

    def usage_error(self, *argv):
        before = len(self.server.requests)
        code, out, err = run_inproc(['--root', self.p.root] + list(argv))
        self.assertEqual(code, 1, (argv, out, err))
        self.assertEqual(out, '')
        payload = parse_json(err)
        self.assertTrue(payload['error'])
        self.assertTrue(payload['hint'])
        self.assertEqual(len(self.server.requests), before, 'usage errors must not reach the server')
        return payload

    def assertRequest(self, req, method, path, body=None, query=None):
        self.assertEqual(req.method, method)
        self.assertEqual(req.path, path)
        self.assertEqual(req.query, query or {})
        if method == 'GET':
            self.assertEqual(req.body, b'')
        elif body is not None:
            self.assertEqual(req.json, body)


class HelloWaitEventsTest(CommandTestCase):
    def test_hello_without_name(self):
        reply = {'project': {'root': self.p.root}, 'instructions': 'do things', 'pendingEvents': 2}
        self.server.script('POST', '/api/agent/hello', Reply(body=reply))
        out, req = self.call('hello')
        self.assertRequest(req, 'POST', '/api/agent/hello', {})
        self.assertEqual(out, reply)

    def test_hello_with_name(self):
        out, req = self.call('hello', '--name', 'Claude Code')
        self.assertRequest(req, 'POST', '/api/agent/hello', {'name': 'Claude Code'})

    def test_wait_default_timeout(self):
        event = {'id': 'e1', 'type': 'timeout', 'createdAt': 'now', 'instructions': 'call wait again'}
        self.server.script('POST', '/api/agent/wait', Reply(body=event))
        out, req = self.call('wait')
        self.assertRequest(req, 'POST', '/api/agent/wait', {'timeout': 540})
        self.assertEqual(out, event)

    def test_wait_custom_timeouts(self):
        _, req = self.call('wait', '--timeout', '10')
        self.assertEqual(req.json, {'timeout': 10})
        self.assertIsInstance(req.json['timeout'], int)
        _, req = self.call('wait', '--timeout', '0')
        self.assertEqual(req.json, {'timeout': 0})
        _, req = self.call('wait', '--timeout', '2.5')
        self.assertEqual(req.json, {'timeout': 2.5})

    def test_wait_prints_event_as_returned(self):
        event = {'id': 'e2', 'type': 'compile', 'compileId': '20260928-180000', 'graph': 'main',
                 'paths': {'root': 'agents/compiles/20260928-180000'}, 'diagnostics': [],
                 'previewUrl': '/preview/20260928-180000/', 'createdAt': 'x', 'instructions': 'compile it',
                 'extraUnknownKey': {'kept': True}}
        self.server.script('POST', '/api/agent/wait', Reply(body=event))
        out, _ = self.call('wait')
        self.assertEqual(out, event)

    def test_wait_rejects_bad_timeouts(self):
        for bad in ('-1', 'abc', 'nan', 'inf', ''):
            self.usage_error('wait', '--timeout', bad)

    def test_events(self):
        self.server.script('GET', '/api/agent/events', Reply(body={'events': []}))
        out, req = self.call('events')
        self.assertRequest(req, 'GET', '/api/agent/events')
        self.assertEqual(out, {'events': []})


def dialog(state, answer=None, id='d1'):
    d = {'id': id, 'title': 't', 'markdown': 'm', 'actions': ['Submit'], 'input': {}, 'source': 'agent',
         'createdAt': 'now', 'state': state}
    if answer is not None:
        d['answer'] = answer
    return {'dialog': d}


class AskTest(CommandTestCase):
    def test_ask_without_choices_uses_text_input_and_submit(self):
        self.server.script('POST', '/api/dialogs', Reply(body=dialog('answered', {'action': 'Submit', 'text': 'blue', 'answeredAt': 'x'})))
        out, req = self.call('ask', 'What colour?')
        self.assertRequest(req, 'POST', '/api/dialogs', {
            'title': 'Question from the agent', 'markdown': 'What colour?', 'actions': ['Submit'],
            'input': {}, 'kind': 'ask', 'wait': 540})
        self.assertEqual(out['status'], 'answered')
        self.assertEqual(out['action'], 'Submit')
        self.assertEqual(out['text'], 'blue')
        self.assertEqual(out['dialogId'], 'd1')

    def test_ask_passes_the_hint_of_an_answer_on(self):
        # (tracked prompts, spec §6.7) the user left the answer out of the stored conversation: the agent must read so
        answered = dialog('answered', {'action': 'Submit', 'text': 'x', 'answeredAt': 'x'})
        self.server.script('POST', '/api/dialogs', Reply(body=dict(answered, hint='do not write it down')))
        out, _ = self.call('ask', 'Q')
        self.assertEqual(out, {'status': 'answered', 'action': 'Submit', 'text': 'x', 'dialogId': 'd1',
                               'hint': 'do not write it down'})
        for hint in (None, '', 5):
            self.server.script('POST', '/api/dialogs', Reply(body=dict(answered, hint=hint)))
            self.assertNotIn('hint', self.call('ask', 'Q')[0])

    def test_ask_with_choices_uses_buttons_without_input(self):
        self.server.script('POST', '/api/dialogs', Reply(body=dialog('answered', {'action': 'Red', 'answeredAt': 'x'})))
        out, req = self.call('ask', 'Pick one', '--choice', 'Red', '--choice', 'Green', '--title', 'Colour')
        self.assertRequest(req, 'POST', '/api/dialogs', {
            'title': 'Colour', 'markdown': 'Pick one', 'actions': ['Red', 'Green'], 'input': None, 'kind': 'ask',
            'wait': 540})
        self.assertEqual(out['status'], 'answered')
        self.assertEqual(out['action'], 'Red')
        self.assertIsNone(out['text'])

    def test_ask_with_choices_and_input(self):
        _, req = self.call('ask', 'Pick', '--choice', 'Use this', '--choice', 'Skip', '--input')
        self.assertEqual(req.json['actions'], ['Use this', 'Skip'])
        self.assertEqual(req.json['input'], {})

    def test_ask_no_input_without_choices_is_an_acknowledgement(self):
        _, req = self.call('ask', 'FYI: building now', '--no-input')
        self.assertEqual(req.json['actions'], ['OK'])
        self.assertIsNone(req.json['input'])
        # still sent as a question: only --say makes it "Agent says" (the server would guess "say" without a kind)
        self.assertEqual(req.json['kind'], 'ask')

    def test_ask_say_is_a_message_to_read(self):
        # (Agent says, spec §6.1/§6.3) one "OK", no text field, its own default title, kind "say"
        self.server.script('POST', '/api/dialogs', Reply(body=dialog('answered', {'action': 'OK', 'answeredAt': 'x'})))
        out, req = self.call('ask', 'The webcam is blocked: allow it, then press OK.', '--say')
        self.assertRequest(req, 'POST', '/api/dialogs', {
            'title': 'Message from the agent', 'markdown': 'The webcam is blocked: allow it, then press OK.',
            'actions': ['OK'], 'input': None, 'kind': 'say', 'wait': 540})
        self.assertEqual(out['status'], 'answered')
        self.assertEqual(hlg.DEFAULT_SAY_TITLE, 'Message from the agent')

    def test_ask_say_with_input_choices_title_and_timeout(self):
        _, req = self.call('ask', 'Anything off?', '--say', '--input')
        self.assertEqual((req.json['actions'], req.json['input'], req.json['kind']), (['OK'], {}, 'say'))
        _, req = self.call('ask', 'Built.', '--say', '--choice', 'Open preview', '--choice', 'OK', '--title', 'Done',
                           '--timeout', '0')
        self.assertEqual(req.json, {'title': 'Done', 'markdown': 'Built.', 'actions': ['Open preview', 'OK'],
                                    'input': None, 'kind': 'say', 'wait': 0})
        _, req = self.call('ask', 'Q', '--no-input', '--say')
        self.assertEqual((req.json['actions'], req.json['input'], req.json['kind']), (['OK'], None, 'say'))

    def test_ask_timeout(self):
        _, req = self.call('ask', 'Q', '--timeout', '0')
        self.assertEqual(req.json['wait'], 0)

    def test_ask_joins_unquoted_words(self):
        _, req = self.call('ask', 'What', 'should', 'it', 'do?')
        self.assertEqual(req.json['markdown'], 'What should it do?')

    def test_ask_pending(self):
        self.server.script('POST', '/api/dialogs', Reply(body=dialog('open', id='d42')))
        out, _ = self.call('ask', 'Q', '--timeout', '1')
        self.assertEqual(out, {'status': 'pending', 'dialogId': 'd42',
                               'hint': "the answer will arrive via wait as an 'answer' event"})

    def test_ask_cancelled(self):
        self.server.script('POST', '/api/dialogs', Reply(body=dialog('cancelled', id='d7')))
        out, _ = self.call('ask', 'Q')
        self.assertEqual(out['status'], 'cancelled')
        self.assertEqual(out['dialogId'], 'd7')

    def test_ask_unicode(self):
        self.server.script('POST', '/api/dialogs', Reply(body=dialog('answered', {'action': 'Oui ✓', 'text': 'ça va 🎛', 'answeredAt': 'x'})))
        out, req = self.call('ask', 'Ça va? 🎛', '--choice', 'Oui ✓')
        self.assertEqual(req.json['markdown'], 'Ça va? 🎛')
        self.assertEqual(out['action'], 'Oui ✓')
        self.assertEqual(out['text'], 'ça va 🎛')

    def test_ask_rejects_empty_choice_and_question(self):
        self.usage_error('ask', 'Q', '--choice', '  ')
        self.usage_error('ask', '')
        self.usage_error('ask')


class DialogTest(CommandTestCase):
    def test_dialog_markdown_defaults(self):
        self.server.script('POST', '/api/dialogs', Reply(body=dialog('answered', {'action': 'OK', 'answeredAt': 'x'})))
        out, req = self.call('dialog', '--title', 'Plan', '--markdown', '# Plan\n\n* one')
        self.assertRequest(req, 'POST', '/api/dialogs', {
            'title': 'Plan', 'markdown': '# Plan\n\n* one', 'actions': ['OK'], 'input': None, 'wait': 540})
        self.assertEqual(out['dialog']['state'], 'answered')

    def test_dialog_actions_input_and_no_wait(self):
        _, req = self.call('dialog', '--title', 'T', '--markdown', 'M', '--action', 'Approve',
                           '--action', 'Reject', '--input', '--no-wait', '--timeout', '99')
        self.assertEqual(req.json, {'title': 'T', 'markdown': 'M', 'actions': ['Approve', 'Reject'],
                                    'input': {}, 'wait': 0})

    def test_dialog_timeout(self):
        _, req = self.call('dialog', '--title', 'T', '--markdown', 'M', '--timeout', '15')
        self.assertEqual(req.json['wait'], 15)

    def test_dialog_say_sends_the_kind_and_without_it_the_server_decides(self):
        # (Agent says) --say → kind "say", whatever the buttons; no flag → no kind (spec §6.3: one button and
        # no text field is "say", anything else "ask") — the same request an older client sends
        _, req = self.call('dialog', '--title', 'Report', '--markdown', 'M', '--action', 'Open preview', '--action', 'OK',
                           '--say', '--no-wait')
        self.assertEqual(req.json, {'title': 'Report', 'markdown': 'M', 'actions': ['Open preview', 'OK'],
                                    'input': None, 'kind': 'say', 'wait': 0})
        _, req = self.call('dialog', '--title', 'T', '--markdown', 'M')
        self.assertNotIn('kind', req.json)

    def test_dialog_file_reads_markdown(self):
        path = os.path.join(self.p.base, 'plan dir', 'plän.md')
        os.makedirs(os.path.dirname(path))
        text = '# Plän 🎛\n\n| a | b |\n|---|---|\n| 1 | 2 |\n'
        with open(path, 'w', encoding='utf-8', newline='') as f:  # LF on Windows too
            f.write(text)
        _, req = self.call('dialog', '--title', 'Plan', '--file', path)
        self.assertEqual(req.json['markdown'], text)

    def test_dialog_file_missing_is_usage_error(self):
        payload = self.usage_error('dialog', '--title', 'T', '--file', os.path.join(self.p.base, 'nope.md'))
        self.assertIn('nope.md', payload['error'])

    def test_dialog_file_not_utf8_is_usage_error(self):
        path = os.path.join(self.p.base, 'bin.md')
        with open(path, 'wb') as f:
            f.write(b'\xff\xfe\xfa')
        self.usage_error('dialog', '--title', 'T', '--file', path)

    def test_dialog_requires_title_and_exactly_one_body(self):
        self.usage_error('dialog', '--markdown', 'M')
        self.usage_error('dialog', '--title', 'T')
        self.usage_error('dialog', '--title', 'T', '--markdown', 'M', '--file', 'x.md')
        self.usage_error('dialog', '--title', 'T', '--markdown', 'M', '--action', '')

    def test_dialog_wait(self):
        self.server.script('GET', '/api/dialogs/d1', Reply(body=dialog('open')))
        out, req = self.call('dialog-wait', 'd1')
        self.assertRequest(req, 'GET', '/api/dialogs/d1', query={'wait': '540'})
        self.assertEqual(out['dialog']['state'], 'open')
        _, req = self.call('dialog-wait', 'd1', '--timeout', '3')
        self.assertEqual(req.query, {'wait': '3'})

    def test_dialog_ids_are_path_encoded(self):
        _, req = self.call('dialog-wait', 'a/b c', '--timeout', '0')
        self.assertEqual(req.raw_path.split('?')[0], '/api/dialogs/a%2Fb%20c')
        _, req = self.call('dialog-cancel', 'a/b c')
        self.assertEqual(req.raw_path, '/api/dialogs/a%2Fb%20c')

    def test_dialog_cancel(self):
        out, req = self.call('dialog-cancel', 'd1')
        self.assertRequest(req, 'DELETE', '/api/dialogs/d1')
        self.assertEqual(req.body, b'')


class NotifyStatusLogTest(CommandTestCase):
    def test_notify_minimal(self):
        reply = {'notification': {'id': 'n1', 'level': 'info', 'message': 'hi', 'source': 'agent', 'createdAt': 'x'}}
        self.server.script('POST', '/api/agent/notify', Reply(body=reply))
        out, req = self.call('notify', 'hi')
        self.assertRequest(req, 'POST', '/api/agent/notify', {'message': 'hi'})
        self.assertEqual(out, reply)

    def test_notify_level_and_title(self):
        for level in ('info', 'success', 'warning', 'error'):
            _, req = self.call('notify', 'Build ready', '--level', level, '--title', 'Compile')
            self.assertEqual(req.json, {'message': 'Build ready', 'level': level, 'title': 'Compile'})

    def test_notify_rejects_unknown_level(self):
        self.usage_error('notify', 'x', '--level', 'fatal')

    def test_status_upsert(self):
        _, req = self.call('status', 'compile', 'Compiling main…')
        self.assertRequest(req, 'POST', '/api/agent/status', {'key': 'compile', 'text': 'Compiling main…'})
        _, req = self.call('status', 'build', 'Building', '--state', 'busy', '--progress', '0.5')
        self.assertEqual(req.json, {'key': 'build', 'text': 'Building', 'state': 'busy', 'progress': 0.5})
        _, req = self.call('status', 'agent', 'idle', 'and', 'waiting', '--state', 'idle')
        self.assertEqual(req.json, {'key': 'agent', 'text': 'idle and waiting', 'state': 'idle'})
        for state in ('idle', 'busy', 'done', 'error'):
            _, req = self.call('status', 'k', 't', '--state', state)
            self.assertEqual(req.json['state'], state)

    def test_status_progress_bounds(self):
        _, req = self.call('status', 'k', 't', '--progress', '0')
        self.assertEqual(req.json['progress'], 0)
        _, req = self.call('status', 'k', 't', '--progress', '1')
        self.assertEqual(req.json['progress'], 1)
        for bad in ('1.5', '-0.1', '50', 'x', 'nan'):
            self.usage_error('status', 'k', 't', '--progress', bad)

    def test_status_clear(self):
        _, req = self.call('status', 'compile', '--clear')
        self.assertRequest(req, 'DELETE', '/api/agent/status/compile')
        self.assertEqual(req.headers.get('content-type'), 'application/json')

    def test_status_clear_encodes_key(self):
        _, req = self.call('status', 'my key/ü', '--clear')
        self.assertEqual(req.raw_path, '/api/agent/status/my%20key%2F%C3%BC')

    def test_status_usage_errors(self):
        self.usage_error('status', 'k')                      # no text, no --clear
        self.usage_error('status', 'k', 'text', '--clear')   # both
        self.usage_error('status')
        self.usage_error('status', 'k', 't', '--state', 'sleeping')

    def test_log(self):
        _, req = self.call('log', 'reading', 'the', 'graph')
        self.assertRequest(req, 'POST', '/api/agent/log', {'text': 'reading the graph'})
        for level in ('debug', 'info', 'warning', 'error'):
            _, req = self.call('log', 'x', '--level', level)
            self.assertEqual(req.json, {'text': 'x', 'level': level})
        self.usage_error('log', 'x', '--level', 'loud')

    def test_log_is_exactly_text_and_level(self):
        # (compile updates, spec §6.4) the server ties the line to the compile: the client never sends compileId,
        # and the text goes out unchanged (an em dash, emoji)
        text = 'Planned 9 nodes — 7 reused, 2 new; the drums 🥁 next'
        _, req = self.call('log', text)
        self.assertEqual(req.json, {'text': text})
        _, req = self.call('log', text, '--level', 'warning')
        self.assertEqual(req.json, {'text': text, 'level': 'warning'})
        self.usage_error('log', 'x', '--compile', '20260928-180000')

    def test_log_prints_the_entry_with_its_compile(self):
        entry = {'id': 'log-1', 'level': 'info', 'text': 'Wrote 4 of 9 modules; the mixer next', 'source': 'agent',
                 'createdAt': '2026-09-28T18:04:12.345Z', 'compileId': '20260928-180000'}
        self.server.script('POST', '/api/agent/log', Reply(body={'entry': entry}))
        out, _ = self.call('log', 'Wrote 4 of 9 modules; the mixer next')
        self.assertEqual(out, {'entry': entry})


class ErrorCommandTest(CommandTestCase):
    def test_error_minimal(self):
        reply = {'diagnostics': [{'id': 'a1', 'severity': 'error', 'code': 'agent', 'message': 'boom', 'source': 'agent'}]}
        self.server.script('POST', '/api/diagnostics', Reply(body=reply))
        out, req = self.call('error', 'boom')
        self.assertRequest(req, 'POST', '/api/diagnostics', {'diagnostics': [{'message': 'boom'}]})
        self.assertEqual(out, reply)

    def test_error_all_fields(self):
        _, req = self.call('error', 'Slider range is inverted', '--severity', 'warning', '--code', 'bad-range',
                           '--graph', 'synth/voice', '--node', 'slider1', '--port', 'min', '--side', 'output',
                           '--node-type', 'ui/slider', '--file', 'graphs/synth/voice.yml', '--line', '12',
                           '--compile', '20260928-180000')
        self.assertEqual(req.json, {'diagnostics': [{
            'message': 'Slider range is inverted', 'severity': 'warning', 'code': 'bad-range',
            'graph': 'synth/voice', 'node': 'slider1', 'port': {'side': 'output', 'name': 'min'},
            'nodeType': 'ui/slider', 'file': 'graphs/synth/voice.yml', 'line': 12,
            'compileId': '20260928-180000'}]})

    def test_error_port_side_defaults_to_input(self):
        _, req = self.call('error', 'm', '--node', 'osc1', '--port', 'frequency')
        self.assertEqual(req.json['diagnostics'][0]['port'], {'side': 'input', 'name': 'frequency'})

    def test_error_port_index_syntax(self):
        _, req = self.call('error', 'm', '--node', 'n', '--port', '#2', '--side', 'output')
        self.assertEqual(req.json['diagnostics'][0]['port'], {'side': 'output', 'index': 2})

    def test_error_side_without_port_is_ignored(self):
        _, req = self.call('error', 'm', '--side', 'output')
        self.assertEqual(req.json, {'diagnostics': [{'message': 'm'}]})

    def test_error_severities_and_bad_values(self):
        for sev in ('error', 'warning', 'info'):
            _, req = self.call('error', 'm', '--severity', sev)
            self.assertEqual(req.json['diagnostics'][0]['severity'], sev)
        self.usage_error('error', 'm', '--severity', 'fatal')
        self.usage_error('error', 'm', '--side', 'left', '--port', 'p')
        self.usage_error('error', 'm', '--line', 'ten')
        self.usage_error('error', 'm', '--line', '0')
        self.usage_error('error')

    def test_errors_list(self):
        self.server.script('GET', '/api/diagnostics', Reply(body={'diagnostics': []}))
        out, req = self.call('errors', 'list')
        self.assertRequest(req, 'GET', '/api/diagnostics')
        self.assertEqual(out, {'diagnostics': []})

    def test_errors_clear(self):
        _, req = self.call('errors', 'clear')
        self.assertRequest(req, 'DELETE', '/api/diagnostics')
        _, req = self.call('errors', 'clear', '--compile', '20260928-180000')
        self.assertRequest(req, 'DELETE', '/api/diagnostics', query={'compileId': '20260928-180000'})

    def test_errors_needs_subcommand(self):
        self.usage_error('errors')
        self.usage_error('errors', 'purge')


class CompileCommandTest(CommandTestCase):
    def test_start(self):
        _, req = self.call('compile', 'start', '20260928-180000')
        self.assertRequest(req, 'POST', '/api/compile/start', {'id': '20260928-180000'})

    def test_progress(self):
        _, req = self.call('compile', 'progress', 'c1', 'Generating', 'node', 'modules')
        self.assertRequest(req, 'POST', '/api/compile/progress', {'id': 'c1', 'text': 'Generating node modules'})
        _, req = self.call('compile', 'progress', 'c1', 'Building', '--progress', '0.75')
        self.assertEqual(req.json, {'id': 'c1', 'text': 'Building', 'progress': 0.75})
        self.usage_error('compile', 'progress', 'c1')
        self.usage_error('compile', 'progress', 'c1', 'x', '--progress', '2')

    def test_done(self):
        _, req = self.call('compile', 'done', 'c1')
        self.assertRequest(req, 'POST', '/api/compile/done', {'id': 'c1', 'status': 'succeeded'})
        _, req = self.call('compile', 'done', 'c1', '--summary', 'Built 7 nodes')
        self.assertEqual(req.json, {'id': 'c1', 'status': 'succeeded', 'summary': 'Built 7 nodes'})
        _, req = self.call('compile', 'done', 'c1', '--failed', '--summary', 'vite build failed')
        self.assertEqual(req.json, {'id': 'c1', 'status': 'failed', 'summary': 'vite build failed'})

    def test_list(self):
        self.server.script('GET', '/api/compiles', Reply(body={'compiles': [{'id': 'c1'}]}))
        out, req = self.call('compile', 'list')
        self.assertRequest(req, 'GET', '/api/compiles')
        self.assertEqual(out, {'compiles': [{'id': 'c1'}]})

    def test_compile_usage_errors(self):
        payload = self.usage_error('compile')
        self.assertIn('start | progress | done | list | request', payload['error'])
        self.usage_error('compile', 'start')
        self.usage_error('compile', 'explode', 'c1')


class CompileRequestTest(CommandTestCase):
    """(agent compiles, spec §6.1 / §5.6) `compile request [--graph G] [--reason R]` → POST /api/compile/request."""

    ANSWER = {
        'compile': {'id': '20261003-142501', 'graph': 'main', 'state': 'queued', 'requestedAt': '2026-10-03T14:25:01.000Z',
                    'requestedBy': 'agent', 'requestReason': 'Added a reverb after the filter',
                    'requestMessage': 'add a reverb after the filter and compile'},
        'instructions': 'Compile 20261003-142501 of "main" is queued. It replaces compile 20261003-142230, which had not '
                        'started. Do not work on it yet: finish the user\'s message first …',
        'replaced': ['20261003-142230'],
    }

    def request(self, *argv):
        return run_inproc(['--root', self.p.root, 'compile', 'request'] + list(argv))

    def test_sends_only_what_was_given(self):
        # CompileRequestRequest {graph?, reason?}: no graph = the main graph (the server decides, like F5)
        _, req = self.call('compile', 'request')
        self.assertRequest(req, 'POST', '/api/compile/request', {})
        self.assertEqual(req.headers['content-type'], 'application/json')
        self.assertEqual(req.headers['x-halugraph-client'], 'agent')
        _, req = self.call('compile', 'request', '--graph', 'synth/voice')
        self.assertRequest(req, 'POST', '/api/compile/request', {'graph': 'synth/voice'})
        _, req = self.call('compile', 'request', '--reason', 'Added a reverb after the filter')
        self.assertRequest(req, 'POST', '/api/compile/request', {'reason': 'Added a reverb after the filter'})
        _, req = self.call('compile', 'request', '--reason', 'Made the title pink ✨', '--graph', 'my graphs/über synth')
        self.assertRequest(req, 'POST', '/api/compile/request', {'graph': 'my graphs/über synth', 'reason': 'Made the title pink ✨'})

    def test_the_reason_is_sent_as_given(self):
        # the server trims it, folds whitespace and shortens it (spec §5.6); the client only refuses a blank one
        _, req = self.call('compile', 'request', '--reason', '  two\nlines  ')
        self.assertEqual(req.json, {'reason': '  two\nlines  '})
        _, req = self.call('compile', 'request', '--reason', 'bad\udcff byte')
        self.assertEqual(req.json, {'reason': 'bad� byte'})

    def test_prints_the_answer_as_pretty_json(self):
        self.server.script('POST', '/api/compile/request', Reply(body=self.ANSWER))
        code, out, err = self.request('--reason', 'Added a reverb after the filter')
        self.assertEqual(code, 0, err)
        self.assertEqual(err, '')
        self.assertEqual(out, json.dumps(self.ANSWER, indent=2, ensure_ascii=False) + '\n')

    def test_blank_values_and_positionals_are_usage_errors(self):
        self.usage_error('compile', 'request', '--reason', '')
        self.usage_error('compile', 'request', '--reason', '  ')
        self.usage_error('compile', 'request', '--graph', '')
        self.usage_error('compile', 'request', '--graph', ' ', '--reason', 'r')
        self.usage_error('compile', 'request', '--reason')
        self.usage_error('compile', 'request', 'main')  # the graph is --graph, never a positional
        self.usage_error('compile', 'request', '--id', 'c1')

    def test_refusals_exit_2_with_the_servers_error_hint_and_status(self):
        # the server's sentences (spec §5.6) reach the agent byte for byte, with "status" — never the client's own hint
        refusals = [
            (409, "you can request a compile only while you handle the artist's message that asks for one",
             'Tell the artist to press Compile (F5).'),
            (409, 'you are working on compile 20261003-142501; a compile cannot start another compile',
             'Finish this compile. If the artist wants another one, tell them to press Compile (F5).'),
            (409, 'this message was generated by halugraph (Problems › Ask agent to fix), not typed by the artist',
             'When you are done, tell the artist they can press Compile (F5).'),
            (429, 'you already requested 4 compiles for this message',
             'Compile 20261003-142501 is queued: reply to the artist, set your status Ready and wait for it.'),
            (400, 'graph "notes" has no App node, so it cannot be compiled',
             'Graphs with an App node: main, synth. Leave out the graph to compile the main graph.'),
            (400, '"reason" must be a string', 'One short line the artist reads, e.g. "Added a reverb after the filter".'),
            (507, 'halugraph.com is low on disk space',
             'The administrator has been told. Saving still works; uploads, compiles and new projects wait until there is room.'),
        ]
        for status, error, hint in refusals:
            self.server.script('POST', '/api/compile/request', Reply(status, body={'error': error, 'hint': hint}))
            code, out, err = self.request('--reason', 'r')
            self.assertEqual(code, 2, (status, err))
            self.assertEqual(out, '')
            self.assertEqual(parse_json(err), {'error': error, 'hint': hint, 'status': status})

    def test_a_timeout_exits_2_without_status(self):
        # "request once more — it replaces the first" (spec §6.1): the agent tells a timeout from a refusal by "status"
        self.server.script('POST', '/api/compile/request', Reply(delay=3))
        with mock.patch.object(hlg, 'COMPILE_REQUEST_TIMEOUT', 0.2):
            code, out, err = self.request('--reason', 'r')
        self.assertEqual(code, 2, err)
        self.assertEqual(out, '')
        payload = parse_json(err)
        self.assertNotIn('status', payload)
        self.assertIn('timed out', payload['error'])
        self.assertIn('POST /api/compile/request', payload['error'])

    def test_a_dropped_connection_exits_3_as_for_every_command(self):
        self.server.script('POST', '/api/compile/request', Reply(close=True))
        code, out, err = self.request()
        self.assertEqual(code, 3, err)
        self.assertEqual(out, '')
        payload = parse_json(err)
        self.assertNotIn('status', payload)
        self.assertIn('closed before it answered', payload['error'])
        self.assertIn('halugraph', payload['hint'])

    def test_the_socket_timeout_ends_well_before_a_2_minute_tool_limit(self):
        # a request waits for a running save or pull (the store's save lock, spec §5.6 step 3), but the client gives up
        # first: Claude Code's and OpenCode's shell tools kill a command after 2 minutes by default, and a killed client
        # prints no JSON — the agent then cannot tell "timed out, request once more" (exit 2 without "status")
        self.assertEqual(hlg.COMPILE_REQUEST_TIMEOUT, 100)
        self.assertLessEqual(hlg.COMPILE_REQUEST_TIMEOUT + 15, 120)  # room for python's start and the connection
        args = hlg.build_parser(out=io.StringIO()).parse_args(['compile', 'request', '--reason', 'r'])
        self.assertEqual(hlg.plan(args).timeout, 100)
        for other in (['compile', 'list'], ['compile', 'start', 'c1'], ['compile', 'done', 'c1']):
            self.assertEqual(hlg.plan(hlg.build_parser(out=io.StringIO()).parse_args(other)).timeout, hlg.DEFAULT_TIMEOUT)

    def test_help_has_examples_and_says_when(self):
        code, out, err = run_inproc(['compile', 'request', '--help'])
        self.assertEqual(code, 0, err)
        flat = ' '.join(out.split())
        for needle in ('POST /api/compile/request', '--graph G', '--reason R', 'asks for a compile',
                       'a build of the app', 'validate',
                       'compile request --reason "Added a reverb after the filter"',
                       'compile request --graph examples/synth --reason "Added a delay after the filter"',
                       'a timeout (%d s) exits 2 without "status"' % hlg.COMPILE_REQUEST_TIMEOUT):
            self.assertIn(needle, flat)
        code, out, err = run_inproc(['compile', '--help'])
        self.assertIn('request', out)


class TaskCommandTest(CommandTestCase):
    """(discussion first, spec §6.6) `task start | update | show` → /api/agent/tasks."""

    TASK = {'id': 'task-3f9a1b2c', 'kind': 'worker', 'title': 'Compile main', 'state': 'running',
            'compileId': '20261229-101500', 'startedAt': 'x', 'updatedAt': 'x'}

    def test_start_sends_only_what_was_given(self):
        _, req = self.call('task', 'start', 'Write', 'the', 'reverb')
        self.assertRequest(req, 'POST', '/api/agent/tasks', {'title': 'Write the reverb'})
        self.assertEqual(req.headers['x-halugraph-client'], 'agent')
        _, req = self.call('task', 'start', 'Compile main', '--compile', '20261229-101500')
        self.assertRequest(req, 'POST', '/api/agent/tasks', {'title': 'Compile main', 'compileId': '20261229-101500'})
        for kind in ('worker', 'workflow'):
            _, req = self.call('task', 'start', 'Rewrite ✨', '--kind', kind)
            self.assertRequest(req, 'POST', '/api/agent/tasks', {'title': 'Rewrite ✨', 'kind': kind})

    def test_start_usage_errors(self):
        self.usage_error('task', 'start')
        self.usage_error('task', 'start', ' ')
        self.usage_error('task', 'start', 'x', '--kind', 'robot')
        self.usage_error('task', 'start', 'x', '--compile', '')   # never silently a task without a compile
        self.usage_error('task', 'start', 'x', '--compile', '  ')

    def test_update(self):
        _, req = self.call('task', 'update', 'task-3f9a1b2c', 'Wrote', 'the', 'voices')
        self.assertRequest(req, 'POST', '/api/agent/tasks/task-3f9a1b2c', {'text': 'Wrote the voices'})
        _, req = self.call('task', 'update', 'task-3f9a1b2c', 'Building', '--progress', '0.75')
        self.assertEqual(req.json, {'text': 'Building', 'progress': 0.75})
        for state in ('running', 'blocked', 'done', 'failed', 'cancelled'):
            _, req = self.call('task', 'update', 'task-3f9a1b2c', 'x', '--state', state)
            self.assertEqual(req.json, {'text': 'x', 'state': state})
        _, req = self.call('task', 'update', 'a/b ü', 'x')  # an odd id stays one path segment
        self.assertEqual(req.raw_path, '/api/agent/tasks/a%2Fb%20%C3%BC')

    def test_update_usage_errors(self):
        self.usage_error('task', 'update')
        self.usage_error('task', 'update', 'task-1')
        self.usage_error('task', 'update', 'task-1', ' ')
        self.usage_error('task', 'update', ' ', 'text')
        self.usage_error('task', 'update', 'task-1', 'x', '--progress', '2')
        self.usage_error('task', 'update', 'task-1', 'x', '--state', 'paused')

    def test_show_one_or_all(self):
        answer = {'task': self.TASK, 'instructions': 'You are the background worker …'}
        self.server.script('GET', '/api/agent/tasks/task-3f9a1b2c', Reply(body=answer))
        out, req = self.call('task', 'show', 'task-3f9a1b2c')
        self.assertRequest(req, 'GET', '/api/agent/tasks/task-3f9a1b2c')
        self.assertEqual(out, answer)
        self.server.script('GET', '/api/agent/tasks', Reply(body={'tasks': [self.TASK]}))
        out, req = self.call('task', 'show')
        self.assertRequest(req, 'GET', '/api/agent/tasks')
        self.assertEqual(out, {'tasks': [self.TASK]})
        self.usage_error('task', 'show', '')  # an empty id must not widen to the list

    def test_needs_a_subcommand(self):
        self.assertIn('task needs a subcommand: start | update | show', self.usage_error('task')['error'])
        self.usage_error('task', 'cancel', 'task-1')  # cancelling is the user's, in the UI

    def test_a_refusal_exits_2_with_the_servers_words(self):
        body = {'error': 'task task-1 was cancelled', 'hint': 'Stop working on it now. A background worker ends its turn; the lead goes on with its loop.'}
        self.server.script('POST', '/api/agent/tasks/task-1', Reply(409, body=body))
        code, out, err = run_inproc(['--root', self.p.root, 'task', 'update', 'task-1', 'x'])
        self.assertEqual((code, out), (2, ''))
        self.assertEqual(parse_json(err), dict(body, status=409))

    def test_no_task_command_blocks(self):
        for argv in (['task', 'start', 'x'], ['task', 'update', 't', 'x'], ['task', 'show'], ['task', 'show', 't']):
            args = hlg.build_parser(out=io.StringIO()).parse_args(argv)
            self.assertEqual(hlg.plan(args).timeout, hlg.DEFAULT_TIMEOUT, argv)


class EditCommandTest(CommandTestCase):
    """(graphs by default, spec §3.5) `edit --file F | --ops JSON` → POST /api/graphs/edit."""

    OPS = [{'op': 'set_graph', 'graph': 'main', 'description': 'Döner 🎛'}]

    def test_file_with_a_summary(self):
        path = os.path.join(self.p.root, 'batch.json')
        body = {'summary': 'Named it', 'ops': self.OPS}
        for encoding in ('utf-8', 'utf-8-sig'):  # PowerShell writes a BOM
            with open(path, 'w', encoding=encoding) as f:
                json.dump(body, f, ensure_ascii=False)
            code, out, err = run_inproc(['edit', '--file', 'batch.json'], cwd=self.p.root)
            self.assertEqual(code, 0, err)
            self.assertEqual((self.server.last.method, self.server.last.path), ('POST', '/api/graphs/edit'))
            self.assertEqual(self.server.last.json, body)

    def test_ops_as_a_list_or_an_object_as_it_is(self):
        _, req = self.call('edit', '--ops', json.dumps(self.OPS))
        self.assertRequest(req, 'POST', '/api/graphs/edit')
        self.assertEqual(req.json, {'ops': self.OPS})
        _, req = self.call('edit', '--ops', '{"ops": [], "sumary": "x"}')  # halugraph names the unknown field
        self.assertEqual(req.json, {'ops': [], 'sumary': 'x'})

    def test_stdin(self):
        res = run_script(['--root', self.p.root, 'edit', '--file', '-'], stdin=json.dumps(self.OPS).encode('utf-8'))
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.server.last.json, {'ops': self.OPS})

    def test_usage_errors(self):
        self.usage_error('edit')
        self.usage_error('edit', '--ops', '[]', '--file', 'x.json')
        self.assertIn('--ops is not JSON', self.usage_error('edit', '--ops', '[{op: 1}]')['error'])
        for text in ('"x"', '7', 'null'):
            self.assertIn('must hold a JSON object or a list', self.usage_error('edit', '--ops', text)['error'])
        self.usage_error('edit', '--ops', '[' * 200000)
        self.assertIn('nope.json', self.usage_error('edit', '--file', os.path.join(self.p.base, 'nope.json'))['error'])
        path = os.path.join(self.p.base, 'bad.json')
        with open(path, 'wb') as f:
            f.write(b'\xff')
        self.assertIn('JSON', self.usage_error('edit', '--file', path)['hint'])

    def test_a_refusal_names_the_operation(self):
        body = {'error': 'op 1 (set_graph): there is no graph "x"', 'hint': 'The graphs: main.'}
        self.server.script('POST', '/api/graphs/edit', Reply(400, body=body))
        code, out, err = run_inproc(['--root', self.p.root, 'edit', '--ops', '[]'])
        self.assertEqual((code, out), (2, ''))
        self.assertEqual(parse_json(err), dict(body, status=400))

    def test_waits_for_a_running_save(self):
        args = hlg.build_parser(out=io.StringIO()).parse_args(['edit', '--ops', '[]'])
        self.assertEqual(hlg.plan(args).timeout, 100)


class ReadCommandsTest(CommandTestCase):
    def test_info_and_project_alias(self):
        for cmd in ('info', 'project'):
            out, req = self.call(cmd)
            self.assertRequest(req, 'GET', '/api/project')
            self.assertEqual(out['root'], self.p.root)

    def test_ping(self):
        out, req = self.call('ping')
        self.assertRequest(req, 'GET', '/api/project')
        self.assertIs(out['ok'], True)
        self.assertEqual(out['url'], self.server.url)
        self.assertEqual(out['root'], self.p.root)
        self.assertEqual(out['via'], 'tcp')

    @requires_unix
    def test_ping_over_unix_reports_via(self):
        with TempProject(unix=True) as p:
            code, out, err = run_inproc(['--root', p.root, 'ping'])
            self.assertEqual(code, 0, err)
            self.assertEqual(parse_json(out)['via'], 'unix')

    def test_graphs_and_nodes(self):
        _, req = self.call('graphs')
        self.assertRequest(req, 'GET', '/api/graphs')
        _, req = self.call('nodes')
        self.assertRequest(req, 'GET', '/api/nodes')

    def test_graph(self):
        _, req = self.call('graph', 'synth/voice')
        self.assertRequest(req, 'GET', '/api/graph', query={'name': 'synth/voice'})

    def test_graph_name_with_spaces_and_unicode(self):
        _, req = self.call('graph', 'my graphs/über synth')
        self.assertEqual(req.query, {'name': 'my graphs/über synth'})

    def test_graph_resolved(self):
        _, req = self.call('graph', 'main', '--resolved')
        self.assertRequest(req, 'GET', '/api/resolved', query={'name': 'main'})

    def test_graph_resolved_from_compile(self):
        _, req = self.call('graph', 'main', '--resolved', '--compile', '20260928-180000')
        self.assertRequest(req, 'GET', '/api/resolved', query={'name': 'main', 'compile': '20260928-180000'})

    def test_graph_compile_implies_resolved(self):
        _, req = self.call('graph', 'main', '--compile', 'c1')
        self.assertRequest(req, 'GET', '/api/resolved', query={'name': 'main', 'compile': 'c1'})

    def test_node(self):
        _, req = self.call('node', 'audio/oscillator')
        self.assertRequest(req, 'GET', '/api/node', query={'name': 'audio/oscillator'})

    def test_validate(self):
        _, req = self.call('validate')
        self.assertRequest(req, 'GET', '/api/validate')
        _, req = self.call('validate', '--graph', 'examples/synth')
        self.assertRequest(req, 'GET', '/api/validate', query={'graph': 'examples/synth'})

    def test_missing_positionals(self):
        self.usage_error('graph')
        self.usage_error('node')
        self.usage_error('dialog-wait')
        self.usage_error('dialog-cancel')


class GlobalOptionsTest(CommandTestCase):
    def test_root_after_subcommand(self):
        code, out, err = run_inproc(['events', '--root', self.p.root])
        self.assertEqual(code, 0, err)
        self.assertEqual(self.server.last.path, '/api/agent/events')

    def test_root_after_nested_subcommand(self):
        code, out, err = run_inproc(['compile', 'list', '--root', self.p.root])
        self.assertEqual(code, 0, err)
        self.assertEqual(self.server.last.path, '/api/compiles')

    def test_env_root(self):
        code, out, err = run_inproc(['events'], env={'HALUGRAPH_ROOT': self.p.root})
        self.assertEqual(code, 0, err)

    def test_cwd_root(self):
        sub = os.path.join(self.p.root, 'graphs', 'deep')
        os.makedirs(sub)
        code, out, err = run_inproc(['events'], cwd=sub)
        self.assertEqual(code, 0, err)

    def test_no_command_is_usage_error(self):
        code, out, err = run_inproc(['--root', self.p.root])
        self.assertEqual(code, 1)
        self.assertIn('hint', parse_json(err))

    def test_unknown_command_is_usage_error(self):
        self.usage_error('frobnicate')

    def test_unknown_flag_is_usage_error(self):
        self.usage_error('events', '--bogus')

    def test_version(self):
        code, out, err = run_inproc(['--version'])
        self.assertEqual(code, 0)
        self.assertIn(hlg.CLIENT_VERSION, out + err)

    def test_every_request_is_idempotent_in_shape(self):
        # the same command twice sends byte-identical requests (no hidden state between runs)
        self.call('notify', 'same', '--level', 'success')
        self.call('notify', 'same', '--level', 'success')
        a, b = self.server.requests[-2:]
        self.assertEqual((a.method, a.raw_path, a.body), (b.method, b.raw_path, b.body))



class EdgeCaseTest(CommandTestCase):
    def test_empty_identifiers_are_usage_errors(self):
        self.usage_error('status', '', 'text')
        self.usage_error('status', '  ', '--clear')
        self.usage_error('graph', '')
        self.usage_error('node', ' ')
        self.usage_error('dialog-wait', '')
        self.usage_error('dialog-cancel', '')
        self.usage_error('compile', 'start', '')
        self.usage_error('notify', '')
        self.usage_error('log', ' ')
        self.usage_error('dialog', '--title', ' ', '--markdown', 'M')

    def test_empty_markdown_is_allowed(self):
        _, req = self.call('dialog', '--title', 'Just a title', '--markdown', '', '--no-wait')
        self.assertEqual(req.json['markdown'], '')

    def test_ask_with_unexpected_response_shape_is_request_failure(self):
        self.server.script('POST', '/api/dialogs', Reply(body={'weird': True}))
        code, out, err = run_inproc(['--root', self.p.root, 'ask', 'Q'])
        self.assertEqual(code, 2)
        self.assertEqual(out, '')
        self.assertIn('unexpected response', parse_json(err)['error'])

    def test_ask_answered_without_answer_object(self):
        self.server.script('POST', '/api/dialogs', Reply(body=dialog('answered')))
        out, _ = self.call('ask', 'Q')
        self.assertEqual(out['status'], 'answered')
        self.assertIsNone(out['action'])

    def test_ping_with_non_object_project(self):
        self.server.script('GET', '/api/project', Reply(body=['not', 'an', 'object']))
        out, _ = self.call('ping')
        self.assertEqual(out, {'ok': True, 'url': None, 'root': None, 'via': 'tcp'})

    def test_free_text_may_start_with_a_dash_after_double_dash(self):
        _, req = self.call('log', '--', '-5 dB is too quiet')
        self.assertEqual(req.json, {'text': '-5 dB is too quiet'})

    def test_markdown_file_with_bom_and_crlf(self):
        path = os.path.join(self.p.base, 'bom.md')
        with open(path, 'wb') as f:
            f.write(b'\xef\xbb\xbf# Title\r\nline\r\n')
        _, req = self.call('dialog', '--title', 'T', '--file', path, '--no-wait')
        self.assertEqual(req.json['markdown'], '# Title\r\nline\r\n')

    def test_relative_markdown_file_resolves_against_cwd(self):
        with open(os.path.join(self.p.root, 'plan.md'), 'w', encoding='utf-8') as f:
            f.write('relative ✓')
        code, out, err = run_inproc(['dialog', '--title', 'T', '--file', 'plan.md', '--no-wait'], cwd=self.p.root)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.server.last.json['markdown'], 'relative ✓')


class ReviewRegressionTest(CommandTestCase):
    """Bugs found in review: each of these used to crash with a traceback or silently do the wrong thing."""

    def test_huge_timeouts_are_capped_at_3600(self):
        # float('1e300') used to reach socket.settimeout() → OverflowError traceback
        for cmd in (['wait'], ['ask', 'Q'], ['dialog', '--title', 'T', '--markdown', 'M'], ['dialog-wait', 'd1']):
            for value in ('99999', '1e300'):
                _, req = self.call(*(cmd + ['--timeout', value]))
                sent = req.json.get('timeout', req.json.get('wait')) if req.json else int(req.query['wait'])
                self.assertEqual(sent, 3600, (cmd, value))

    def test_non_utf8_arguments_are_sent_as_replacement_characters(self):
        # argv bytes that are not UTF-8 arrive as surrogate escapes ('\udcff'); they used to crash json/quote
        _, req = self.call('log', 'bad\udcff byte')
        self.assertEqual(req.json, {'text': 'bad� byte'})
        _, req = self.call('graph', 'g\udcff')
        self.assertEqual(req.query, {'name': 'g�'})
        _, req = self.call('dialog-cancel', 'd\udcff')
        self.assertEqual(req.raw_path, '/api/dialogs/d%EF%BF%BD')
        _, req = self.call('status', 'k\udcff', '--clear')
        self.assertEqual(req.raw_path, '/api/agent/status/k%EF%BF%BD')
        _, req = self.call('notify', 'lone \ud800 surrogate')
        self.assertEqual(req.json, {'message': 'lone � surrogate'})

    def test_empty_compile_id_is_a_usage_error_not_a_wider_operation(self):
        # `errors clear --compile ""` used to clear EVERY agent problem; `graph --compile ""` read live files
        self.usage_error('errors', 'clear', '--compile', '')
        self.usage_error('errors', 'clear', '--compile', '  ')
        self.usage_error('graph', 'main', '--compile', '')
        self.usage_error('graph', 'main', '--resolved', '--compile', ' ')

    def test_body_over_the_server_limit_is_rejected_before_sending(self):
        # the server caps bodies at 10 MB (413, possibly a reset mid-upload that looks like "not running")
        path = os.path.join(self.p.base, 'huge.md')
        with open(path, 'w', encoding='utf-8') as f:
            f.write('x' * (10 * 1024 * 1024))
        payload = self.usage_error('dialog', '--title', 'T', '--file', path)
        self.assertIn('10 MB', payload['error'])

    def test_body_just_under_the_limit_is_sent(self):
        path = os.path.join(self.p.base, 'big.md')
        with open(path, 'w', encoding='utf-8') as f:
            f.write('y' * (10 * 1024 * 1024 - 200))
        _, req = self.call('dialog', '--title', 'T', '--file', path, '--no-wait')
        self.assertEqual(len(req.json['markdown']), 10 * 1024 * 1024 - 200)

    def test_blank_status_text_is_a_usage_error(self):
        self.usage_error('status', 'k', ' ')
        self.usage_error('status', 'k', '', '  ')

    def test_unexpected_internal_errors_still_print_json(self):
        from unittest import mock

        def broken(args):
            raise RuntimeError('kaboom')

        with mock.patch.object(hlg, 'plan_events', broken):
            code, out, err = run_inproc(['--root', self.p.root, 'events'])
        self.assertEqual(code, 2)
        self.assertEqual(out, '')
        payload = parse_json(err)
        self.assertIn('kaboom', payload['error'])
        self.assertIn('bug', payload['hint'])

    def test_broken_pipe_on_stdout_is_not_swallowed_by_the_internal_error_net(self):
        # main() turns it into a quiet exit; run() must let it through instead of printing "internal error"
        class Closed(object):
            def write(self, text):
                raise BrokenPipeError()

            def flush(self):
                pass

        mod = hlg
        with self.assertRaises(BrokenPipeError):
            mod.run(['--root', self.p.root, 'events'], env={}, cwd=self.p.root, stdout=Closed(),
                    stderr=__import__('io').StringIO())


class ConcurrencyTest(CommandTestCase):
    def test_parallel_invocations_do_not_interfere(self):
        import threading
        results = {}

        def worker(i):
            results[i] = run_inproc(['--root', self.p.root, 'log', 'message %d ✓' % i])

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(12)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(10)
        self.assertEqual(sorted(results), list(range(12)))
        for i, (code, out, err) in results.items():
            self.assertEqual(code, 0, err)
            self.assertEqual(parse_json(out)['path'], '/api/agent/log')
        texts = sorted(r.json['text'] for r in self.server.requests)
        self.assertEqual(texts, sorted('message %d ✓' % i for i in range(12)))

    def test_parallel_long_polls_run_concurrently(self):
        import threading
        import time
        self.server.script('POST', '/api/agent/wait', Reply(delay=0.3, body={'type': 'timeout', 'id': 'e'}))
        results = []
        lock = threading.Lock()
        started = time.time()

        def worker():
            res = run_inproc(['--root', self.p.root, 'wait', '--timeout', '1'])
            with lock:
                results.append(res)

        threads = [threading.Thread(target=worker) for _ in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(10)
        elapsed = time.time() - started
        self.assertEqual(len(results), 6)
        for code, out, err in results:
            self.assertEqual(code, 0, err)
            self.assertEqual(parse_json(out)['type'], 'timeout')
        self.assertLess(elapsed, 6 * 0.3, 'six 0.3 s long-polls must overlap, not queue behind each other')


    def test_parallel_help_never_touches_global_stdout(self):
        # help/version text must go to the stream passed to run(), never via a global sys.stdout swap
        import sys
        import threading
        original_out, original_err = sys.stdout, sys.stderr
        outputs = []
        lock = threading.Lock()

        def worker(argv):
            res = run_inproc(argv)
            with lock:
                outputs.append(res)

        argvs = [['--help'], ['wait', '--help'], ['--version'], ['compile', 'done', '-h']] * 15
        threads = [threading.Thread(target=worker, args=(a,)) for a in argvs]
        for t in threads:
            t.start()
        for t in threads:
            t.join(10)
        self.assertIs(sys.stdout, original_out)
        self.assertIs(sys.stderr, original_err)
        self.assertEqual(len(outputs), len(argvs))
        for code, out, err in outputs:
            self.assertEqual(code, 0)
            self.assertTrue(out.strip(), 'help text must be written to the given stdout')
            self.assertEqual(err, '')


if __name__ == '__main__':
    unittest.main()
