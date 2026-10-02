"""The client must run on any python3 >= 3.8 with the standard library only."""
import ast
import os
import re
import sys
import unittest

from hlgclient_support import SCRIPT, TOOLS_DIR

with open(SCRIPT, encoding='utf-8') as _f:
    SOURCE = _f.read()
# The file starts with its sh launcher, which python reads as a string: scan only the python after it.
PYTHON_SOURCE = SOURCE[SOURCE.index('\n"""\n') + 5:]

# APIs that do not exist in Python 3.8 (and are easy to reach for by habit).
BANNED = [
    r'\.removeprefix\(', r'\.removesuffix\(', r'BooleanOptionalAction', r'\.is_relative_to\(',
    r'functools\.cache\b', r'\bzoneinfo\b', r'\bgraphlib\b', r'\btomllib\b', r'\.bit_count\(',
    r'\bmatch\s+\S+\s*:', r'\bcase\s+\S+\s*:', r'zip\([^)]*strict=', r'\bExceptionGroup\b',
    r'\baiter\(', r'\banext\(', r'\bTypeAlias\b', r'\bParamSpec\b', r'from typing import .*\bSelf\b',
    r'exit_on_error', r'\bpairwise\b', r'ast\.unparse', r'math\.lcm', r'waitstatus_to_exitcode', r'\bHTTPMethod\b',
    r'datetime\.UTC\b', r'\bStrEnum\b', r'stdlib_module_names', r'\bAnnotated\b', r'slots=True', r'kw_only=',
    r'randbytes', r'to_thread', r'\bsuggest_on_error\b', r'\bcolor=',
]

STDLIB_FALLBACK = {
    '__future__', 'argparse', 'errno', 'http', 'io', 'json', 'math', 'os', 'shlex', 'signal', 'socket',
    'sys', 'urllib', 'typing', 'stat', 'time', 'codecs', 're', 'textwrap', 'threading', 'ctypes',
}


class CompatTest(unittest.TestCase):
    def test_parses_as_python_3_8(self):
        ast.parse(SOURCE, filename=SCRIPT, feature_version=(3, 8))

    def test_no_3_9_plus_apis(self):
        self.assertIn('import argparse', PYTHON_SOURCE)
        for pattern in BANNED:
            self.assertIsNone(re.search(pattern, PYTHON_SOURCE), 'uses %s (not available in Python 3.8)' % pattern)

    def test_no_builtin_generic_annotations(self):
        # list[str] / dict[str, x] / X | None in annotations fail at runtime on 3.8
        tree = ast.parse(SOURCE)
        for node in ast.walk(tree):
            annotations = []
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                annotations += [a.annotation for a in node.args.args + node.args.kwonlyargs if a.annotation]
                if node.returns is not None:
                    annotations.append(node.returns)
            elif isinstance(node, ast.AnnAssign):
                annotations.append(node.annotation)
            for ann in annotations:
                for sub in ast.walk(ann):
                    if isinstance(sub, ast.Subscript) and isinstance(sub.value, ast.Name):
                        self.assertNotIn(sub.value.id, ('list', 'dict', 'tuple', 'set', 'type'),
                                         'builtin generic annotation at line %d' % sub.lineno)
                    self.assertFalse(isinstance(sub, ast.BinOp), 'X | Y annotation at line %d' % getattr(sub, 'lineno', 0))

    def test_stdlib_imports_only(self):
        tree = ast.parse(SOURCE)
        stdlib = getattr(sys, 'stdlib_module_names', None) or STDLIB_FALLBACK
        for node in ast.walk(tree):
            names = []
            if isinstance(node, ast.Import):
                names = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom) and node.level == 0:
                names = [node.module]
            for name in names:
                self.assertIn(name.split('.')[0], stdlib, 'non-stdlib import: %s' % name)

    def test_no_dict_merge_operators(self):
        # `a | b` / `a |= b` on dicts is 3.9+; the client has no legitimate use of `|` at all
        tree = ast.parse(SOURCE)
        for node in ast.walk(tree):
            if isinstance(node, (ast.BinOp, ast.AugAssign)) and isinstance(node.op, ast.BitOr):
                self.fail('`|` operator at line %d (dict merge is python 3.9+)' % node.lineno)

    def test_suite_itself_parses_as_python_3_8(self):
        here = os.path.dirname(os.path.abspath(__file__))
        for name in sorted(os.listdir(here)):
            if name.endswith('.py'):
                with open(os.path.join(here, name), encoding='utf-8') as f:
                    ast.parse(f.read(), filename=name, feature_version=(3, 8))

    def test_main_is_guarded(self):
        self.assertIn("if __name__ == '__main__':", SOURCE)

    def test_single_file_no_py_extension(self):
        # the client is one python file (its first lines are its own sh launcher) plus the cmd.exe launcher;
        # (M6) next to them only node tools, not python: the MCP relay (templates/mcp-relay.test.ts) and the App
        # node's picture helper (templates/halugraph-picture.test.ts)
        self.assertFalse(SCRIPT.endswith('.py'))
        self.assertEqual(sorted(os.listdir(os.path.join(TOOLS_DIR, 'cmd'))), ['halugraph-client', 'halugraph-client.cmd', 'halugraph-mcp.mjs', 'halugraph-picture.mjs'])


if __name__ == '__main__':
    unittest.main()
