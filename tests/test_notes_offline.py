"""Automated offline security and local vault tests for CombineNotes."""
import importlib.util
import os
from pathlib import Path
import re
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

from src.notes import platform_identity
from src.notes.security import (
    OFFLINE_CHROMIUM_FLAGS,
    harden_qt_environment,
    is_allowed_navigation_url,
    is_allowed_offline_url,
)
from src.notes.vault import (
    LocalVault,
    VaultError,
    ensure_default_vault,
    extract_note_metadata,
    parse_frontmatter,
    resolve_vault_path,
)

ROOT = Path(__file__).resolve().parent.parent
PAGES_DIR = ROOT / 'pages'
HAS_PYSIDE6 = importlib.util.find_spec('PySide6') is not None


def _refuse_network(*_args, **_kwargs):
    raise AssertionError('Offline code must never touch sockets or network APIs')


def _guard_all_sockets(test):
    """Fails the test if anything opens, binds, listens on, or connects a socket."""
    for method_name in ('__init__', 'bind', 'listen', 'connect', 'connect_ex'):
        patcher = mock.patch.object(socket.socket, method_name, _refuse_network)
        patcher.start()
        test.addCleanup(patcher.stop)


class OfflineSecurityPolicyTests(unittest.TestCase):
    def test_only_local_app_and_inline_schemes_are_allowed(self):
        self.assertTrue(is_allowed_offline_url('app', 'notes'))
        self.assertTrue(is_allowed_offline_url('data', ''))
        self.assertTrue(is_allowed_offline_url('blob', ''))

        blocked = (
            ('http', 'example.com'),
            ('https', 'cdn.tailwindcss.com'),
            ('https', 'unpkg.com'),
            ('ws', 'localhost'),
            ('wss', 'example.com'),
            ('ftp', 'files.example.com'),
            ('file', ''),
            ('app', 'other-host'),
            ('', ''),
        )
        for scheme, host in blocked:
            with self.subTest(scheme=scheme, host=host):
                self.assertFalse(is_allowed_offline_url(scheme, host))

    def test_navigation_blocks_external_and_file_urls(self):
        self.assertTrue(is_allowed_navigation_url('app', 'notes'))
        self.assertTrue(is_allowed_navigation_url('about', ''))
        for scheme, host in (('https', 'example.com'), ('http', 'localhost'), ('mailto', ''), ('file', '')):
            with self.subTest(scheme=scheme, host=host):
                self.assertFalse(is_allowed_navigation_url(scheme, host))

    def test_harden_qt_environment_strips_devtools_and_adds_offline_flags(self):
        with mock.patch.dict(os.environ, {
            'QTWEBENGINE_REMOTE_DEBUGGING': '9222',
            'QTWEBENGINE_CHROMIUM_FLAGS': '--remote-debugging-port=9222 --enable-gpu',
        }, clear=False):
            argv = harden_qt_environment('CombineNotes')
            self.assertEqual(argv, ['CombineNotes'])
            self.assertNotIn('QTWEBENGINE_REMOTE_DEBUGGING', os.environ)
            flags = os.environ['QTWEBENGINE_CHROMIUM_FLAGS'].split()
            self.assertNotIn('--remote-debugging-port=9222', flags)
            self.assertIn('--enable-gpu', flags)
            for flag in OFFLINE_CHROMIUM_FLAGS:
                self.assertIn(flag, flags)

    def test_html_and_frontend_contain_zero_external_urls_and_strict_csp(self):
        html = (PAGES_DIR / 'index.html').read_text(encoding='utf-8')
        self.assertIn("connect-src 'none'", html)
        self.assertIn('Content-Security-Policy', html)
        self.assertIsNone(re.search(r'https?://', html), 'index.html must not contain any http/https URLs')

        js_dir = PAGES_DIR / 'static' / 'js'
        for js_file in js_dir.rglob('*.js'):
            text = js_file.read_text(encoding='utf-8')
            self.assertIsNone(
                re.search(r'https?://', text),
                f'{js_file.relative_to(ROOT)} must not contain external URLs',
            )

    def test_notes_modules_never_import_network_stacks(self):
        code = (
            'import sys\n'
            'import main\n'
            'import src.notes.security\n'
            'import src.notes.platform_identity\n'
            'import src.notes.vault\n'
            'import src.desktop.assets\n'
            'forbidden = ("httpx", "fastapi", "uvicorn", "requests", "urllib.request", "http.client", "aiohttp")\n'
            'loaded = [m for m in forbidden if m in sys.modules]\n'
            'assert not loaded, f"Unexpected network modules loaded: {loaded}"\n'
        )
        result = subprocess.run([sys.executable, '-c', code], cwd=str(ROOT), capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


class LocalVaultTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.vault_dir = Path(self._tmp.name) / 'vault'
        self.vault_dir.mkdir()
        self.vault = LocalVault(self.vault_dir)
        _guard_all_sockets(self)

    def test_path_traversal_and_escape_are_rejected(self):
        bad_paths = (
            '../outside.md',
            'sub/../../outside.md',
            '/etc/passwd',
            'C:\\Windows\\win.ini',
            'note\x00.md',
            '.git/config',
            '.trash/old.md',
            '',
        )
        for bad in bad_paths:
            with self.subTest(bad=bad):
                with self.assertRaises(VaultError):
                    resolve_vault_path(self.vault_dir, bad)

    def test_crud_conflict_and_trash_flow(self):
        created = self.vault.create_note('Projects/Spec', '# Spec\n\nLinks to [[Design]] #arch\n')
        self.assertEqual(created['path'], 'Projects/Spec.md')

        read_back = self.vault.read_note('Projects/Spec.md')
        self.assertIn('# Spec', read_back['content'])

        # Simulated external disk edit triggers conflict check instead of clobbering.
        disk_file = self.vault_dir / 'Projects' / 'Spec.md'
        future = read_back['mtime'] + 5.0
        os.utime(disk_file, (future, future))
        conflict_res = self.vault.write_note('Projects/Spec.md', '# Local edit', expected_mtime=read_back['mtime'])
        self.assertTrue(conflict_res['conflict'])
        self.assertFalse(conflict_res['saved'])

        forced = self.vault.write_note('Projects/Spec.md', '# Local edit', expected_mtime=read_back['mtime'], force=True)
        self.assertTrue(forced['saved'])

        renamed = self.vault.rename_path('Projects/Spec.md', 'Projects/Spec-v2.md')
        self.assertEqual(renamed['new_path'], 'Projects/Spec-v2.md')

        deleted = self.vault.delete_path('Projects/Spec-v2.md')
        self.assertTrue((self.vault_dir / deleted['trash_path']).is_file())
        self.assertFalse((self.vault_dir / 'Projects' / 'Spec-v2.md').exists())

    def test_backlinks_tags_graph_search_and_daily_notes(self):
        self.vault.create_note(
            'Alpha',
            '---\ntitle: Alpha Note\ntags: [work, core]\naliases: [A1]\n---\n\n# Alpha\nSee [[Beta|Beta Doc]] and [[Ghost Note]] #deep/tag\n',
        )
        self.vault.create_note('Beta', '# Beta\nBack to [[A1]]\n```md\n[[IgnoredInCode]] #ignored\n```\n')

        back = self.vault.get_backlinks('Beta.md')
        self.assertEqual(len(back['backlinks']), 1)
        self.assertEqual(back['backlinks'][0]['source_path'], 'Alpha.md')
        self.assertEqual(len(back['outgoing']), 1)
        self.assertEqual(back['outgoing'][0]['resolved_path'], 'Alpha.md')

        tags = {item['tag']: item['count'] for item in self.vault.get_tags()['tags']}
        self.assertEqual(tags.get('work'), 1)
        self.assertEqual(tags.get('deep/tag'), 1)
        self.assertNotIn('ignored', tags)

        graph = self.vault.get_graph()
        node_ids = {n['id'] for n in graph['nodes']}
        self.assertIn('Alpha.md', node_ids)
        self.assertIn('Beta.md', node_ids)
        self.assertIn('unresolved:ghost note', node_ids)

        search_res = self.vault.search('Beta Doc')
        self.assertEqual(search_res['total_matches'], 1)
        self.assertEqual(search_res['results'][0]['path'], 'Alpha.md')

        daily = self.vault.open_daily_note()
        self.assertTrue(daily['path'].startswith('Daily/'))
        self.assertTrue(daily['path'].endswith('.md'))

    def test_frontmatter_and_local_asset_resolution(self):
        meta, body, start_line = parse_frontmatter('---\ntitle: Test\ntags: [a, b]\n---\n# Heading\n')
        self.assertEqual(meta['title'], 'Test')
        self.assertEqual(meta['tags'], ['a', 'b'])
        self.assertEqual(start_line, 5)
        self.assertIn('# Heading', body)

        img = self.vault_dir / 'assets' / 'diagram.png'
        img.parent.mkdir(parents=True, exist_ok=True)
        img.write_bytes(b'\x89PNG\r\n\x1a\n')
        self.assertEqual(self.vault.resolve_asset('assets/diagram.png'), img.resolve())
        self.assertEqual(self.vault.resolve_asset('diagram.png'), img.resolve())
        self.assertIsNone(self.vault.resolve_asset('../diagram.png'))

        starter_dir = Path(self._tmp.name) / 'fresh'
        ensure_default_vault(starter_dir)
        self.assertTrue((starter_dir / 'Welcome.md').is_file())

    def test_extract_metadata_ignores_fenced_and_inline_code(self):
        md = '# Real\n`[[FakeInline]] #fake`\n```python\n# not a heading\n#notatag\n[[FakeFence]]\n```\nReal #ok [[Target]]\n'
        meta = extract_note_metadata('sample.md', md)
        self.assertEqual([h['text'] for h in meta['headings']], ['Real'])
        self.assertEqual(meta['tags'], ['ok'])
        self.assertEqual([w['target'] for w in meta['wikilinks']], ['Target'])


class PlatformIdentityTests(unittest.TestCase):
    def test_build_ico_bytes_produces_valid_multi_frame_ico(self):
        frame16 = b'\x89PNG\r\n\x1a\nFRAME16'
        frame256 = b'\x89PNG\r\n\x1a\nFRAME256DATA'
        ico = platform_identity.build_ico_bytes([(16, frame16), (256, frame256)])
        reserved, ico_type, count = struct.unpack_from('<HHH', ico, 0)
        self.assertEqual((reserved, ico_type, count), (0, 1, 2))

        w1, h1, _c1, _r1, _p1, bpp1, size1, off1 = struct.unpack_from('<BBBBHHII', ico, 6)
        w2, h2, _c2, _r2, _p2, bpp2, size2, off2 = struct.unpack_from('<BBBBHHII', ico, 22)
        self.assertEqual((w1, h1, bpp1, size1, off1), (16, 16, 32, len(frame16), 38))
        self.assertEqual((w2, h2, bpp2, size2, off2), (0, 0, 32, len(frame256), 38 + len(frame16)))
        self.assertEqual(ico[off1:off1 + size1], frame16)
        self.assertEqual(ico[off2:off2 + size2], frame256)

    def test_build_ico_bytes_rejects_empty_and_invalid_frames(self):
        self.assertEqual(platform_identity.build_ico_bytes([]), b'')
        self.assertEqual(platform_identity.build_ico_bytes([(0, b'x'), (512, b'y'), (32, b'')]), b'')

    def test_platform_identity_helpers_are_safe_noops_on_other_platforms(self):
        with mock.patch.object(platform_identity.sys, 'platform', 'plan9'):
            self.assertFalse(platform_identity.apply_windows_app_id('CombineNotes.OfflineDesktop'))
            self.assertFalse(platform_identity.apply_windows_window_identity(1234, 'id', 'CombineNotes'))
            self.assertFalse(platform_identity.apply_macos_app_name('CombineNotes'))
            self.assertFalse(platform_identity.apply_macos_menu_bar_title('CombineNotes'))
            self.assertFalse(platform_identity.apply_linux_process_name('CombineNotes'))
            self.assertFalse(platform_identity.apply_pre_qt_identity('CombineNotes', 'id'))


@unittest.skipUnless(HAS_PYSIDE6, 'PySide6 is not installed')
class QtOfflineBoundaryTests(unittest.TestCase):
    def test_app_module_imports_without_network_libraries(self):
        code = (
            'import sys\n'
            'try:\n'
            '    import src.notes.app\n'
            'except ImportError:\n'
            '    sys.exit(0)\n'
            'forbidden = ("httpx", "fastapi", "uvicorn", "requests", "aiohttp")\n'
            'loaded = [m for m in forbidden if m in sys.modules]\n'
            'assert not loaded, f"Unexpected network modules: {loaded}"\n'
        )
        result = subprocess.run([sys.executable, '-c', code], cwd=str(ROOT), capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == '__main__':
    unittest.main()
