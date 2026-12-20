#!/usr/bin/env python3
"""Validate and rewrite a PR's Workers Preview Build Output.

Used by the privileged `Preview Deploy` job (.github/workflows/preview-deploy.yml),
which always runs the copy of this file from the default branch, fetched through
the GitHub API. It never runs code from the artifact.

    python3 -I validate_build_output.py ZIP EXPECTED_JSON DEPLOY_ROOT

ZIP is the `preview-worker` artifact uploaded by `Preview Build`: a copy of the
PR's `.cloudflare/output/` (entries `v1/...`, written by
@sveltejs/adapter-cloudflare with CLOUDFLARE_PREVIEW_BUILD=true). Everything in it
is controlled by the PR.

1. The whole zip listing is checked before anything is extracted: only the
   Build Output layout of one Worker (`v1/config.json`,
   `v1/workers/default/{worker.config.json,bundle/**,assets/**}`), canonical
   names, no hidden segments, no symlinks, allowed file types, size and count
   limits.
2. `v1/config.json` and `v1/workers/default/worker.config.json` are parsed
   strictly and checked against EXPECTED_JSON (a file on the default branch).
   Any key that is not on the allowlist fails the deploy: account settings,
   routes, domains, triggers, bindings other than the expected ones, vars,
   exports, tail consumers, observability, logpush, limits, placement, unsafe,
   experimental, and anything unknown.
3. The zip is extracted into DEPLOY_ROOT/.cloudflare/output/ and both JSON files
   are replaced by fresh ones written from EXPECTED_JSON (the only value taken
   from the PR is the validated compatibility date). The Worker name is set to
   the expected target Worker.
4. DEPLOY_ROOT is checked to contain nothing but `.cloudflare/output/v1/...`.

Exit status 0 means DEPLOY_ROOT is ready for
`cf previews deploy --prebuilt --preview-name pr-<N>` run inside it.
"""

import datetime
import json
import os
import posixpath
import re
import stat
import sys
import zipfile

MAX_ENTRIES = 25000
MAX_TOTAL_BYTES = 200 * 1024 * 1024
MAX_FILE_BYTES = 25 * 1024 * 1024
MAX_JSON_BYTES = 64 * 1024

OUTPUT_DIR = '.cloudflare/output'
ROOT_CONFIG = 'v1/config.json'
WORKER_DIR = 'v1/workers/default'
WORKER_CONFIG = WORKER_DIR + '/worker.config.json'
BUNDLE_DIR = WORKER_DIR + '/bundle'
ASSETS_DIR = WORKER_DIR + '/assets'
FIXED_DIRS = frozenset(['v1', 'v1/workers', WORKER_DIR, BUNDLE_DIR, ASSETS_DIR])

# Used with fullmatch (whole string; `$` would also accept a trailing
# newline). No segment may start with '.'.
NAME_OK = re.compile(r'(?!.*(?:^|/)\.)[A-Za-z0-9._@+/-]+')
# Server bundle: with a partial manifest cf uploads .js/.mjs as ES modules and
# .map as source maps and ignores the rest. The SvelteKit server output also
# contains CSS files, which are not uploaded.
BUNDLE_TYPE_OK = re.compile(r'\.(?:js|mjs|map|css)\Z')
# Static assets (same list as the Pages path).
ASSET_TYPE_OK = re.compile(
    r'\.(?:js|mjs|css|html|json|webmanifest|txt|xml|svg|png'
    r'|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|map|wasm|mp3|ogg|wav)\Z')
ASSET_SPECIAL_FILES = frozenset([ASSETS_DIR + '/_headers', ASSETS_DIR + '/_redirects'])

ROOT_KEYS = frozenset(['producer', 'buildContext'])
BUILD_CONTEXT_KEYS = frozenset(['isPreview', 'mode'])
PRODUCER_KEYS = frozenset(['name', 'version'])
WORKER_KEYS = ('name', 'compatibilityDate', 'compatibilityFlags', 'assets', 'env', 'manifest')
EXPECTED_KEYS = frozenset([
    'targetWorker', 'sourceWorkerNames', 'buildContextModes', 'minCompatibilityDate',
    'compatibilityFlags', 'assets', 'env', 'manifest'])
WORKER_NAME_OK = re.compile(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?')
DATE_OK = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}')
# Module types allowed in a manifest (also enforced through the pinned
# expected manifest).
MODULE_TYPES_OK = frozenset(['esm', 'wasm', 'sourcemap'])


class Rejected(Exception):
    pass


def _reject(msg):
    raise Rejected(msg)


def _no_duplicates(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            _reject(f'duplicate JSON key {key!r}')
        obj[key] = value
    return obj


def _no_constants(name):
    _reject(f'non-standard JSON constant {name}')


def parse_json(data, what):
    """Strict JSON: UTF-8, size limit, no duplicate keys, no NaN/Infinity."""
    if len(data) > MAX_JSON_BYTES:
        _reject(f'{what} is larger than {MAX_JSON_BYTES} bytes')
    try:
        text = data.decode('utf-8')
    except UnicodeDecodeError:
        _reject(f'{what} is not UTF-8')
    try:
        return json.loads(text, object_pairs_hook=_no_duplicates, parse_constant=_no_constants)
    except (ValueError, RecursionError):
        _reject(f'{what} is not valid JSON')


def _is_str(value):
    return isinstance(value, str)


def same(a, b):
    """Deep equality that does not treat True as 1 or 1.0 as 1."""
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(same(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(same(x, y) for x, y in zip(a, b))
    return a == b


def load_expected(path):
    with open(path, 'rb') as f:
        expected = parse_json(f.read(), 'expected config')
    if not isinstance(expected, dict) or expected.keys() != EXPECTED_KEYS:
        _reject('expected config has unexpected keys')
    if not (_is_str(expected['targetWorker']) and WORKER_NAME_OK.fullmatch(expected['targetWorker'])):
        _reject('expected targetWorker is not a valid Worker name')
    manifest = expected['manifest']
    if not (isinstance(manifest, dict) and isinstance(manifest.get('modules'), dict)
            and _is_str(manifest.get('mainModule'))):
        _reject('expected manifest is malformed')
    for module in manifest['modules'].values():
        if not (isinstance(module, dict) and module.get('type') in MODULE_TYPES_OK):
            _reject('expected manifest has a disallowed module type')
    datetime.date.fromisoformat(expected['minCompatibilityDate'])
    return expected


def check_zip_listing(z):
    """Check every entry before anything is extracted.

    Returns (file names, directory names), without trailing '/'.
    """
    infos = z.infolist()
    # Every entry counts, directories included.
    if len(infos) > MAX_ENTRIES:
        _reject(f'more than {MAX_ENTRIES} entries')
    if sum(i.file_size for i in infos) > MAX_TOTAL_BYTES:
        _reject('more than 200 MiB uncompressed')
    seen = set()
    files = set()
    dirs = set()
    for i in infos:
        # The name as stored in the archive, before zipfile normalizes it
        # (cuts it at a NUL, maps the OS separator, applies a Unicode path
        # extra field). It must already be what gets extracted.
        raw = i.orig_filename
        if '\0' in raw or '\\' in raw or raw != i.filename:
            _reject('entry name with NUL, backslash or rewritten path')
        name = i.filename[:-1] if i.is_dir() else i.filename
        # Canonical: no leading, trailing or doubled '/', no '.' or '..'
        # segment, and each path named by exactly one entry.
        if (not NAME_OK.fullmatch(name) or len(name) > 512 or name.startswith('/')
                or posixpath.normpath(name) != name or '..' in name.split('/')):
            _reject(f'unsafe, non-canonical or hidden path: {name[:200]!r}')
        if name in seen:
            _reject(f'duplicate entry: {name!r}')
        seen.add(name)
        # Unix mode in the high bits; zips from other tools may set only the
        # permission bits (no file type), which is accepted.
        fmt = stat.S_IFMT(i.external_attr >> 16)
        if fmt not in (0, stat.S_IFREG, stat.S_IFDIR):
            _reject(f'symlink or special file: {name!r}')
        if i.file_size > MAX_FILE_BYTES or (i.is_dir() and i.file_size):
            _reject(f'entry too large: {name!r}')
        if i.is_dir():
            if not (name in FIXED_DIRS or name.startswith(BUNDLE_DIR + '/')
                    or name.startswith(ASSETS_DIR + '/')):
                _reject(f'unexpected directory: {name!r}')
            dirs.add(name)
            continue
        if name in (ROOT_CONFIG, WORKER_CONFIG) or name in ASSET_SPECIAL_FILES:
            pass
        elif name.startswith(BUNDLE_DIR + '/'):
            if not BUNDLE_TYPE_OK.search(name):
                _reject(f'unexpected file type in the Worker bundle: {name!r}')
        elif name.startswith(ASSETS_DIR + '/'):
            if not ASSET_TYPE_OK.search(name):
                _reject(f'unexpected file type in assets: {name!r}')
        else:
            # Includes other Workers, containers/, files next to config.json.
            _reject(f'unexpected file: {name!r}')
        files.add(name)
    for name in seen:
        parts = name.split('/')
        for n in range(1, len(parts)):
            if '/'.join(parts[:n]) in files:
                _reject(f'path is both a file and a directory: {"/".join(parts[:n])!r}')
    for required in (ROOT_CONFIG, WORKER_CONFIG):
        if required not in files:
            _reject(f'{required} is missing')
    return files, dirs


def check_root_config(cfg, expected):
    if not isinstance(cfg, dict):
        _reject('config.json is not an object')
    if 'settings' in cfg:
        _reject('config.json must not contain settings (account ID / compliance region)')
    extra = cfg.keys() - ROOT_KEYS
    if extra:
        _reject(f'config.json has unexpected keys: {sorted(extra)}')
    if 'producer' in cfg:
        producer = cfg['producer']
        if not (isinstance(producer, dict) and producer.keys() == PRODUCER_KEYS
                and all(_is_str(v) and len(v) <= 200 for v in producer.values())):
            _reject('config.json producer is malformed')
    ctx = cfg.get('buildContext')
    if not isinstance(ctx, dict) or ctx.keys() - BUILD_CONTEXT_KEYS:
        _reject('config.json buildContext is missing or has unexpected keys')
    if ctx.get('isPreview') is not True:
        _reject('Build Output was not created by a Preview build (buildContext.isPreview must be true)')
    if 'mode' in ctx and ctx['mode'] not in expected['buildContextModes']:
        _reject('config.json buildContext.mode is not allowed')


def check_worker_config(cfg, expected, today):
    """Validate worker.config.json. Returns the rewritten config."""
    if not isinstance(cfg, dict):
        _reject('worker.config.json is not an object')
    extra = cfg.keys() - set(WORKER_KEYS)
    if extra:
        _reject(f'worker.config.json has keys that are not allowed: {sorted(extra)}')
    missing = set(WORKER_KEYS) - cfg.keys()
    if missing:
        _reject(f'worker.config.json is missing keys: {sorted(missing)}')
    name = cfg['name']
    if not (_is_str(name) and (name in expected['sourceWorkerNames'] or name == expected['targetWorker'])):
        _reject('worker.config.json name is not an expected Worker name')
    date = cfg['compatibilityDate']
    if not (_is_str(date) and DATE_OK.fullmatch(date)):
        _reject('compatibilityDate is not YYYY-MM-DD')
    try:
        parsed = datetime.date.fromisoformat(date)
    except ValueError:
        _reject('compatibilityDate is not a valid date')
    if parsed < datetime.date.fromisoformat(expected['minCompatibilityDate']):
        _reject('compatibilityDate is older than the default branch expects')
    if parsed > today + datetime.timedelta(days=1):
        _reject('compatibilityDate is in the future')
    for key in ('compatibilityFlags', 'assets', 'env', 'manifest'):
        if not same(cfg[key], expected[key]):
            _reject(f'worker.config.json {key} does not match the expected value on the default branch')
    return {
        'name': expected['targetWorker'],
        'compatibilityDate': date,
        'compatibilityFlags': expected['compatibilityFlags'],
        'assets': expected['assets'],
        'env': expected['env'],
        'manifest': expected['manifest'],
    }


def check_deploy_root(root, allowed):
    """DEPLOY_ROOT must hold nothing but the given paths (relative, '/')."""
    found = set()
    for dirpath, dirnames, filenames in os.walk(root):
        for entry in dirnames + filenames:
            path = os.path.join(dirpath, entry)
            rel = os.path.relpath(path, root).replace(os.sep, '/')
            st = os.lstat(path)
            if not (stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode)):
                _reject(f'deploy root contains a symlink or special file: {rel!r}')
            if rel not in allowed:
                _reject(f'deploy root contains an unexpected path: {rel!r}')
            found.add(rel)
    return found


def run(zip_path, expected_path, deploy_root, today=None):
    today = today or datetime.datetime.now(datetime.timezone.utc).date()
    expected = load_expected(expected_path)
    with zipfile.ZipFile(zip_path) as z:
        files, dirs = check_zip_listing(z)
        root_cfg = parse_json(z.read(ROOT_CONFIG), 'config.json')
        worker_cfg = parse_json(z.read(WORKER_CONFIG), 'worker.config.json')
        check_root_config(root_cfg, expected)
        new_worker_cfg = check_worker_config(worker_cfg, expected, today)
        main_module = BUNDLE_DIR + '/' + expected['manifest']['mainModule']
        if main_module not in files:
            _reject(f'main module {main_module!r} is missing')
        if os.path.lexists(deploy_root) and (not os.path.isdir(deploy_root) or os.listdir(deploy_root)):
            _reject('deploy root is not empty')
        out = os.path.join(deploy_root, OUTPUT_DIR)
        os.makedirs(out)
        z.extractall(out)
    new_root_cfg = {'buildContext': {'isPreview': True}}
    for rel, obj in ((ROOT_CONFIG, new_root_cfg), (WORKER_CONFIG, new_worker_cfg)):
        with open(os.path.join(out, rel), 'w', encoding='utf-8') as f:
            json.dump(obj, f, indent=2)
            f.write('\n')
    # Exactly the extracted entries and their parent directories.
    allowed = {'.cloudflare', OUTPUT_DIR}
    for name in files | dirs:
        parts = name.split('/')
        allowed.update(f'{OUTPUT_DIR}/' + '/'.join(parts[:n]) for n in range(1, len(parts) + 1))
    check_deploy_root(deploy_root, allowed)
    # Read back what cf will read.
    with open(os.path.join(out, WORKER_CONFIG), 'rb') as f:
        if parse_json(f.read(), 'rewritten worker.config.json')['name'] != expected['targetWorker']:
            _reject('rewritten Worker name does not match the target Worker')
    return {'files': len(files), 'worker': expected['targetWorker'],
            'compatibilityDate': new_worker_cfg['compatibilityDate']}


def _one_line(text):
    return ' '.join(str(text).split())[:500]


def main(argv):
    if len(argv) not in (4, 5):
        print('usage: validate_build_output.py ZIP EXPECTED_JSON DEPLOY_ROOT [TODAY]', file=sys.stderr)
        return 2
    # Every failure ends as exactly one ::error:: line and a non-zero exit,
    # never a traceback.
    try:
        today = datetime.date.fromisoformat(argv[4]) if len(argv) == 5 else None
        result = run(argv[1], argv[2], argv[3], today)
    except Rejected as e:
        print(f'::error::Build Output rejected: {_one_line(e)}')
        return 1
    except zipfile.BadZipFile:
        print('::error::Build Output rejected: not a valid zip file')
        return 1
    except Exception as e:  # encrypted or unsupported entries, I/O errors, ...
        print(f'::error::Build Output rejected: {type(e).__name__}: {_one_line(e)}')
        return 1
    print(f"Build Output OK: {result['files']} files, Worker {result['worker']}, "
          f"compatibility date {result['compatibilityDate']}")
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
