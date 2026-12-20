#!/usr/bin/env python3
"""Unit tests for validate_build_output.py.

    python3 -I .github/preview-deploy/test_validate_build_output.py

The fixtures in fixtures/sample/ come from a real preview build
(CLOUDFLARE_PREVIEW_BUILD=true, @sveltejs/adapter-cloudflare 10.0.1): the two
JSON files as written, and the list of file paths. File contents are replaced
by small placeholders.
"""

import contextlib
import copy
import datetime
import io
import warnings
import importlib.util
import json
import os
import stat
import sys
import tempfile
import unittest
import zipfile

# Do not write __pycache__ next to the validator.
sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location('validate_build_output', os.path.join(HERE, 'validate_build_output.py'))
vbo = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(vbo)

EXPECTED = os.path.join(HERE, 'expected-preview-worker.json')
FIXTURES = os.path.join(HERE, 'fixtures', 'sample')
TODAY = datetime.date(2026, 12, 20)
W = 'v1/workers/default'


def load_fixture(name):
    with open(os.path.join(FIXTURES, name), encoding='utf-8') as f:
        return f.read()


SAMPLE_FILES = load_fixture('files.txt').split()
SAMPLE_ROOT = json.loads(load_fixture('config.json'))
SAMPLE_WORKER = json.loads(load_fixture('worker.config.json'))


class Case(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.zip = os.path.join(self.tmp.name, 'artifact.zip')
        self.root = os.path.join(self.tmp.name, 'deploy-root')

    def entries(self, root_cfg=None, worker_cfg=None):
        """Sample layout as {name: bytes}."""
        out = {}
        for name in SAMPLE_FILES:
            out[name] = b'export {};\n' if name.endswith(('.js', '.mjs')) else b'x\n'
        out['v1/config.json'] = json.dumps(SAMPLE_ROOT if root_cfg is None else root_cfg).encode()
        out[f'{W}/worker.config.json'] = json.dumps(SAMPLE_WORKER if worker_cfg is None else worker_cfg).encode()
        return out

    def write_zip(self, entries, dirs=(), mode_for=None):
        with zipfile.ZipFile(self.zip, 'w') as z:
            for d in dirs:
                z.writestr(zipfile.ZipInfo(d), b'')
            for name, data in entries.items():
                info = zipfile.ZipInfo(name)
                if mode_for and name in mode_for:
                    info.external_attr = mode_for[name] << 16
                z.writestr(info, data)

    def run_ok(self, entries=None, **kw):
        self.write_zip(self.entries() if entries is None else entries, **kw)
        return vbo.run(self.zip, EXPECTED, self.root, TODAY)

    def assert_rejected(self, entries, pattern=None, **kw):
        self.write_zip(entries, **kw)
        with self.assertRaises(vbo.Rejected) as cm:
            vbo.run(self.zip, EXPECTED, self.root, TODAY)
        if pattern:
            self.assertRegex(str(cm.exception), pattern)
        # Nothing is extracted when the listing or the JSON is rejected.
        if os.path.exists(self.root):
            self.assertEqual(os.listdir(self.root), [])

    def worker(self, **changes):
        cfg = copy.deepcopy(SAMPLE_WORKER)
        for key, value in changes.items():
            if value is None:
                cfg.pop(key, None)
            else:
                cfg[key] = value
        return cfg


class ValidSample(Case):
    def test_sample_is_accepted_and_rewritten(self):
        result = self.run_ok()
        self.assertEqual(result['files'], len(SAMPLE_FILES))
        out = os.path.join(self.root, '.cloudflare', 'output')
        with open(os.path.join(out, 'v1', 'config.json')) as f:
            self.assertEqual(json.load(f), {'buildContext': {'isPreview': True}})
        with open(os.path.join(out, 'v1', 'workers', 'default', 'worker.config.json')) as f:
            cfg = json.load(f)
        self.assertEqual(cfg['name'], 'resonote-preview')
        self.assertEqual(cfg['env'], {
            'SYSTEM_NOSTR_PRIVKEY': {'type': 'secret'},
            'YOUTUBE_API_KEY': {'type': 'secret'},
            'ASSETS': {'type': 'assets'},
        })
        self.assertEqual(cfg['compatibilityFlags'], ['nodejs_compat'])
        self.assertEqual(sorted(cfg), sorted(vbo.WORKER_KEYS))
        # Only .cloudflare/output/v1/... exists in the deploy root.
        for dirpath, dirnames, filenames in os.walk(self.root):
            for entry in dirnames + filenames:
                rel = os.path.relpath(os.path.join(dirpath, entry), self.root)
                self.assertTrue(rel in ('.cloudflare', '.cloudflare/output')
                                or rel.startswith('.cloudflare/output/v1'), rel)

    def test_directory_entries_are_accepted(self):
        self.run_ok(dirs=['v1/', 'v1/workers/', f'{W}/', f'{W}/bundle/', f'{W}/assets/_app/'])

    def test_name_already_target_and_producer_absent(self):
        root = {'buildContext': {'isPreview': True}}
        self.run_ok(self.entries(root, self.worker(name='resonote-preview')))

    def test_newer_compat_date_is_kept(self):
        self.run_ok(self.entries(worker_cfg=self.worker(compatibilityDate='2026-12-01')))
        with open(os.path.join(self.root, '.cloudflare/output', W, 'worker.config.json')) as f:
            self.assertEqual(json.load(f)['compatibilityDate'], '2026-12-01')

    def test_main_cli(self):
        self.write_zip(self.entries())
        self.assertEqual(vbo.main(['x', self.zip, EXPECTED, self.root, TODAY.isoformat()]), 0)
        other = os.path.join(self.tmp.name, 'other')
        self.write_zip(self.entries(worker_cfg=self.worker(routes=['example.com/*'])))
        self.assertEqual(vbo.main(['x', self.zip, EXPECTED, other, TODAY.isoformat()]), 1)


class RootConfig(Case):
    def test_rejects(self):
        cases = {
            'not preview': {'buildContext': {'isPreview': False, 'mode': 'production'}},
            'preview as string': {'buildContext': {'isPreview': 'true'}},
            'preview as 1': {'buildContext': {'isPreview': 1}},
            'no build context': {'producer': SAMPLE_ROOT['producer']},
            'account id': {'settings': {'accountId': '0' * 32}, 'buildContext': {'isPreview': True}},
            'compliance': {'settings': {'complianceRegion': 'fedramp-high'}, 'buildContext': {'isPreview': True}},
            'unknown key': {'buildContext': {'isPreview': True}, 'extra': 1},
            'unknown context key': {'buildContext': {'isPreview': True, 'x': 1}},
            'other mode': {'buildContext': {'isPreview': True, 'mode': 'e2e'}},
            'bad producer': {'producer': {'name': 'x'}, 'buildContext': {'isPreview': True}},
            'not an object': [],
        }
        for label, root in cases.items():
            with self.subTest(label):
                self.setUp()
                self.assert_rejected(self.entries(root_cfg=root))


class WorkerConfig(Case):
    def test_rejects_extra_keys(self):
        extras = {
            'routes': ['example.com/*'],
            'route': 'example.com/*',
            'domains': ['example.com'],
            'triggers': {'crons': ['* * * * *']},
            'workersDev': True,
            'workers_dev': True,
            'previewUrls': True,
            'exports': {'Foo': {'type': 'durable-object'}},
            'tailConsumers': [{'service': 'other'}],
            'observability': {'enabled': True},
            'logpush': True,
            'limits': {'cpuMs': 300000},
            'placement': {'mode': 'smart'},
            'unsafe': {'bindings': []},
            'experimental': {},
            'vars': {'UNSAFE_ALLOW_PRIVATE_IPS': 'true'},
            'accountId': '0' * 32,
            'previews': {},
            'entrypoint': 'src/index.ts',
            'cache': {},
        }
        for key, value in extras.items():
            with self.subTest(key):
                self.setUp()
                self.assert_rejected(self.entries(worker_cfg=self.worker(**{key: value})), 'not allowed')

    def test_rejects_missing_keys(self):
        for key in vbo.WORKER_KEYS:
            with self.subTest(key):
                self.setUp()
                self.assert_rejected(self.entries(worker_cfg=self.worker(**{key: None})), 'missing')

    def test_rejects_env(self):
        base = SAMPLE_WORKER['env']
        cases = {
            'kv': {**base, 'KV': {'type': 'kv-namespace', 'id': 'x'}},
            'service': {**base, 'API': {'type': 'service', 'service': 'resonote'}},
            'durable object': {**base, 'DO': {'type': 'durable-object', 'className': 'X'}},
            'd1': {**base, 'DB': {'type': 'd1', 'id': 'x'}},
            'r2': {**base, 'B': {'type': 'r2', 'bucketName': 'x'}},
            'ai': {**base, 'AI': {'type': 'ai'}},
            'plain var': {**base, 'UNSAFE_ALLOW_PRIVATE_IPS': 'true'},
            'secret declaration': {**base, 'UNSAFE_ALLOW_PRIVATE_IPS': {'type': 'secret'}},
            'secret with value': {**base, 'SYSTEM_NOSTR_PRIVKEY': {'type': 'secret', 'value': 'x'}},
            'secrets store': {**base, 'YOUTUBE_API_KEY': {'type': 'secrets-store-secret', 'storeId': 'x'}},
            'assets missing': {k: v for k, v in base.items() if k != 'ASSETS'},
            'assets renamed': {**{k: v for k, v in base.items() if k != 'ASSETS'}, 'STATIC': {'type': 'assets'}},
            'empty': {},
        }
        for label, env in cases.items():
            with self.subTest(label):
                self.setUp()
                self.assert_rejected(self.entries(worker_cfg=self.worker(env=env)), 'env')

    def test_rejects_flags_assets_manifest_name_date(self):
        cases = {
            'extra flag': ('compatibilityFlags', ['nodejs_compat', 'experimental']),
            'no flag': ('compatibilityFlags', []),
            'other flag': ('compatibilityFlags', ['nodejs_als']),
            'base path': ('assets', {**SAMPLE_WORKER['assets'], 'basePath': '/x'}),
            'run worker first all': ('assets', {'notFoundHandling': 'none', 'runWorkerFirst': True}),
            'html handling': ('assets', {**SAMPLE_WORKER['assets'], 'htmlHandling': 'none'}),
            'spa': ('assets', {'notFoundHandling': 'single-page-application', 'runWorkerFirst': ['/api/*']}),
            'complete manifest': ('manifest', {'type': 'complete', 'mainModule': 'index.js',
                                               'modules': {'index.js': {'type': 'esm'}}}),
            'wasm module': ('manifest', {'type': 'partial', 'mainModule': 'index.js',
                                         'modules': {'x.wasm': {'type': 'wasm'}}}),
            'text module': ('manifest', {'type': 'partial', 'mainModule': 'index.js',
                                         'modules': {'x.txt': {'type': 'text'}}}),
            'other main': ('manifest', {'type': 'partial', 'mainModule': 'server.js', 'modules': {}}),
            'production worker': ('name', 'resonote-production'),
            'other worker': ('name', 'another-worker'),
            'name not string': ('name', 1),
            'old date': ('compatibilityDate', '2026-01-01'),
            'future date': ('compatibilityDate', '2027-01-01'),
            'bad date': ('compatibilityDate', '2026-02-30'),
            'date format': ('compatibilityDate', '2026-3-28'),
            'date with newline': ('compatibilityDate', '2026-03-28\n'),
        }
        for label, (key, value) in cases.items():
            with self.subTest(label):
                self.setUp()
                self.assert_rejected(self.entries(worker_cfg=self.worker(**{key: value})))

    def test_rejects_bad_json(self):
        cases = {
            'duplicate key': b'{"name":"resonote","name":"resonote-preview"}',
            'nan': b'{"x": NaN}',
            'not json': b'{',
            'not utf-8': b'\xff\xfe',
            'too large': b' ' * (vbo.MAX_JSON_BYTES + 1),
            'deep': b'[' * 100000,
        }
        for label, data in cases.items():
            with self.subTest(label):
                self.setUp()
                entries = self.entries()
                entries[f'{W}/worker.config.json'] = data
                self.assert_rejected(entries)


class ZipLayout(Case):
    def with_extra(self, name, data=b'x'):
        entries = self.entries()
        entries[name] = data
        return entries

    def test_rejects_unexpected_paths(self):
        cases = [
            'package.json',
            'cloudflare.config.ts',
            '.dev.vars',
            'v1/settings.json',
            'v1/workers/other/worker.config.json',
            'v1/workers/other/bundle/index.js',
            'v1/containers/app/container.config.json',
            f'{W}/extra.json',
            f'{W}/bundle/.vite/manifest.json',
            f'{W}/assets/.well-known/x.txt',
            f'{W}/bundle/run.sh',
            f'{W}/bundle/module.wasm',
            f'{W}/bundle/data.txt',
            f'{W}/bundle/_headers',
            f'{W}/assets/app.exe',
            f'{W}/assets/sub/_headers',
            f'{W}/assets/sub/_redirects',
            f'{W}/assets/a b.js',
            '../escape.js',
            '/abs/v1/x.js',
            f'{W}/assets/./x.js',
            f'{W}/assets//x.js',
        ]
        for name in cases:
            with self.subTest(name):
                self.setUp()
                self.assert_rejected(self.with_extra(name))

    def test_rejects_unexpected_directories(self):
        for d in ('v1/workers/other/', 'v1/containers/', 'v1/extra/', 'other/'):
            with self.subTest(d):
                self.setUp()
                self.assert_rejected(self.entries(), dirs=[d])

    def test_rejects_symlink_and_special(self):
        name = f'{W}/assets/robots.txt'
        for mode in (stat.S_IFLNK | 0o777, stat.S_IFIFO | 0o644):
            with self.subTest(oct(mode)):
                self.setUp()
                self.assert_rejected(self.entries(), 'symlink', mode_for={name: mode})

    def test_rejects_backslash_duplicate_and_conflict(self):
        self.assert_rejected(self.with_extra(f'{W}\\assets\\x.js'))
        self.setUp()
        entries = list(self.entries().items())
        with zipfile.ZipFile(self.zip, 'w') as z, warnings.catch_warnings():
            warnings.simplefilter('ignore')
            for name, data in entries + [entries[-1]]:
                z.writestr(name, data)
        with self.assertRaises(vbo.Rejected):
            vbo.run(self.zip, EXPECTED, self.root, TODAY)
        self.setUp()
        entries = self.entries()
        entries[f'{W}/assets/x.js'] = b'x'
        entries[f'{W}/assets/x.js/y.js'] = b'x'
        self.assert_rejected(entries, 'both a file and a directory')

    def test_rejects_missing_files(self):
        for name in ('v1/config.json', f'{W}/worker.config.json', f'{W}/bundle/index.js'):
            with self.subTest(name):
                self.setUp()
                entries = self.entries()
                del entries[name]
                self.assert_rejected(entries, 'missing')

    def test_rejects_sizes_and_counts(self):
        big = b'\0' * (vbo.MAX_FILE_BYTES + 1)
        self.assert_rejected(self.with_extra(f'{W}/assets/big.png', big), 'too large')
        self.setUp()
        entries = self.entries()
        for n in range(vbo.MAX_ENTRIES):
            entries[f'{W}/assets/n/{n}.txt'] = b''
        self.assert_rejected(entries, 'entries')

    def test_rejects_non_empty_deploy_root(self):
        os.makedirs(self.root)
        with open(os.path.join(self.root, 'package.json'), 'w') as f:
            f.write('{}')
        self.write_zip(self.entries())
        with self.assertRaisesRegex(vbo.Rejected, 'not empty'):
            vbo.run(self.zip, EXPECTED, self.root, TODAY)

    def test_rejects_bad_zip(self):
        with open(self.zip, 'wb') as f:
            f.write(b'not a zip')
        self.assertEqual(vbo.main(['x', self.zip, EXPECTED, self.root]), 1)

    def patch_headers(self, field_local, field_central, value):
        """Set a 2-byte field in every local and central directory header."""
        with open(self.zip, 'rb') as f:
            data = bytearray(f.read())
        for sig, off in ((b'PK\x03\x04', field_local), (b'PK\x01\x02', field_central)):
            pos = data.find(sig)
            while pos != -1:
                data[pos + off:pos + off + 2] = value.to_bytes(2, 'little')
                pos = data.find(sig, pos + 4)
        with open(self.zip, 'wb') as f:
            f.write(data)

    def assert_one_error_line(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = vbo.main(['x', self.zip, EXPECTED, self.root, TODAY.isoformat()])
        self.assertEqual(code, 1)
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 1, out.getvalue())
        self.assertTrue(lines[0].startswith('::error::Build Output rejected: '), lines[0])
        self.assertEqual(err.getvalue(), '')
        return lines[0]

    def test_unexpected_errors_are_one_error_line(self):
        # Encrypted entries (general purpose flag bit 0): zipfile raises
        # RuntimeError when reading.
        self.write_zip(self.entries())
        self.patch_headers(6, 8, 0x1)
        self.assertIn('RuntimeError', self.assert_one_error_line())
        # Unsupported compression method: NotImplementedError.
        self.setUp()
        self.write_zip(self.entries())
        self.patch_headers(8, 10, 99)
        self.assertIn('NotImplementedError', self.assert_one_error_line())
        # Bad date argument.
        self.setUp()
        self.write_zip(self.entries())
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(vbo.main(['x', self.zip, EXPECTED, self.root, 'not-a-date']), 1)
        self.assertTrue(out.getvalue().startswith('::error::'))
        # A rejection message with a newline stays on one line.
        self.setUp()
        entries = self.entries()
        entries[f'{W}/assets/a\nb.js'] = b'x'
        self.write_zip(entries)
        self.assert_one_error_line()


class Expected(unittest.TestCase):
    def test_expected_file_matches_sample(self):
        expected = vbo.load_expected(EXPECTED)
        self.assertEqual(expected['targetWorker'], 'resonote-preview')
        for key in ('compatibilityFlags', 'assets', 'env', 'manifest'):
            self.assertEqual(expected[key], SAMPLE_WORKER[key], key)
        self.assertIn(SAMPLE_WORKER['name'], expected['sourceWorkerNames'])
        self.assertTrue(SAMPLE_ROOT['buildContext']['isPreview'])


if __name__ == '__main__':
    unittest.main(argv=sys.argv[:1] + ['-v'] if '-v' in sys.argv else sys.argv[:1])
