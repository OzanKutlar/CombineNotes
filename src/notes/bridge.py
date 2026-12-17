"""Socketless QWebChannel RPC bridge between the offline UI and LocalVault."""
import json
from pathlib import Path

from PySide6.QtCore import QObject, Signal, Slot
from PySide6.QtWidgets import QFileDialog

from src.notes.vault import (
    LocalVault,
    MAX_RECENT_VAULTS,
    VaultError,
    ensure_default_vault,
    load_app_state,
    save_app_state,
)

MAX_PARAMS_CHARS = 16 * 1024 * 1024


class NotesBridge(QObject):
    """Exposed to JavaScript as channel.objects.notesBridge."""

    response = Signal(str, str)
    externalLinkBlocked = Signal(str)

    def __init__(self, initial_vault=None, window_getter=None, parent=None):
        super().__init__(parent)
        self._window_getter = window_getter
        self._state = load_app_state()
        self.vault = self._open_initial_vault(initial_vault)

    def _open_initial_vault(self, requested):
        candidates = []
        if requested:
            candidates.append(Path(requested))
        if self._state.get('last_vault'):
            candidates.append(Path(self._state['last_vault']))
        for cand in candidates:
            try:
                if cand.is_dir():
                    return self._activate_vault(cand)
            except (OSError, VaultError):
                continue
        default_dir = ensure_default_vault()
        return self._activate_vault(default_dir)

    def _activate_vault(self, folder_path):
        vault = LocalVault(folder_path)
        self.vault = vault
        vault_str = str(vault.root)
        self._state['last_vault'] = vault_str
        recent = [v for v in self._state.get('recent_vaults', []) if v != vault_str]
        recent.insert(0, vault_str)
        self._state['recent_vaults'] = recent[:MAX_RECENT_VAULTS]
        try:
            save_app_state(self._state)
        except VaultError:
            pass
        return vault

    def notify_blocked_link(self, url_text):
        """Notifies the UI when Chromium blocks an external link navigation."""
        self.externalLinkBlocked.emit(str(url_text or ''))

    @Slot(str, str, str)
    def call(self, request_id, method, params_json):
        """Handles a single JSON-RPC call from the frontend."""
        try:
            params = self._decode_params(params_json)
            data = self._dispatch(str(method or ''), params)
            payload = {'ok': True, 'data': data}
        except VaultError as exc:
            payload = {'ok': False, 'error': str(exc)}
        except Exception as exc:
            payload = {'ok': False, 'error': f'{type(exc).__name__}: {exc}'}
        self.response.emit(str(request_id), json.dumps(payload))

    @staticmethod
    def _decode_params(params_json):
        if not params_json:
            return {}
        if len(params_json) > MAX_PARAMS_CHARS:
            raise VaultError('Request payload is too large')
        try:
            parsed = json.loads(params_json)
        except ValueError as exc:
            raise VaultError('Malformed JSON parameters') from exc
        if not isinstance(parsed, dict):
            raise VaultError('Parameters must be a JSON object')
        return parsed

    def _dispatch(self, method, params):
        handlers = {
            'getState': self._op_get_state,
            'pickVault': self._op_pick_vault,
            'openVault': self._op_open_vault,
            'getTree': self._op_get_tree,
            'readNote': self._op_read_note,
            'writeNote': self._op_write_note,
            'createNote': self._op_create_note,
            'createFolder': self._op_create_folder,
            'renamePath': self._op_rename_path,
            'deletePath': self._op_delete_path,
            'openDailyNote': self._op_open_daily_note,
            'searchVault': self._op_search_vault,
            'getBacklinks': self._op_get_backlinks,
            'getTags': self._op_get_tags,
            'getGraph': self._op_get_graph,
            'resolveWikilink': self._op_resolve_wikilink,
            'savePrefs': self._op_save_prefs,
        }
        handler = handlers.get(method)
        if handler is None:
            raise VaultError(f'Unknown bridge method: {method}')
        return handler(params)

    def _vault_snapshot(self):
        tree_info = self.vault.list_tree()
        vault_key = str(self.vault.root)
        saved_tabs = self._state.get('vault_tabs', {}).get(vault_key, [])
        return {
            **tree_info,
            'recent_vaults': self._state.get('recent_vaults', []),
            'theme': self._state.get('theme', 'dark'),
            'view_mode': self._state.get('view_mode', 'split'),
            'saved_tabs': saved_tabs if isinstance(saved_tabs, list) else [],
        }

    def _op_get_state(self, _params):
        return self._vault_snapshot()

    def _op_pick_vault(self, _params):
        parent = self._window_getter() if callable(self._window_getter) else None
        chosen = QFileDialog.getExistingDirectory(
            parent,
            'Open Local Markdown Vault',
            str(self.vault.root),
        )
        if not chosen:
            return {'cancelled': True}
        self._activate_vault(chosen)
        return {'cancelled': False, **self._vault_snapshot()}

    def _op_open_vault(self, params):
        folder = str(params.get('path') or '').strip()
        if not folder:
            raise VaultError('Vault path is required')
        self._activate_vault(folder)
        return self._vault_snapshot()

    def _op_get_tree(self, _params):
        return self.vault.list_tree()

    def _op_read_note(self, params):
        return self.vault.read_note(params.get('path'))

    def _op_write_note(self, params):
        return self.vault.write_note(
            params.get('path'),
            params.get('content'),
            expected_mtime=params.get('expectedMtime'),
            force=bool(params.get('force', False)),
        )

    def _op_create_note(self, params):
        return self.vault.create_note(params.get('path'), params.get('content', ''))

    def _op_create_folder(self, params):
        return self.vault.create_folder(params.get('path'))

    def _op_rename_path(self, params):
        return self.vault.rename_path(params.get('oldPath'), params.get('newPath'))

    def _op_delete_path(self, params):
        return self.vault.delete_path(params.get('path'))

    def _op_open_daily_note(self, _params):
        return self.vault.open_daily_note()

    def _op_search_vault(self, params):
        return self.vault.search(
            params.get('query', ''),
            case_sensitive=bool(params.get('caseSensitive', False)),
            use_regex=bool(params.get('useRegex', False)),
        )

    def _op_get_backlinks(self, params):
        return self.vault.get_backlinks(params.get('path'))

    def _op_get_tags(self, _params):
        return self.vault.get_tags()

    def _op_get_graph(self, _params):
        return self.vault.get_graph()

    def _op_resolve_wikilink(self, params):
        return self.vault.resolve_wikilink(params.get('target', ''))

    def _op_save_prefs(self, params):
        if 'theme' in params and params['theme'] in ('dark', 'hard', 'light'):
            self._state['theme'] = params['theme']
        if 'viewMode' in params and params['viewMode'] in ('edit', 'split', 'read'):
            self._state['view_mode'] = params['viewMode']
        if 'openTabs' in params and isinstance(params['openTabs'], list):
            vault_key = str(self.vault.root)
            self._state.setdefault('vault_tabs', {})[vault_key] = [
                str(p) for p in params['openTabs'][:50] if isinstance(p, str)
            ]
        save_app_state(self._state)
        return {'saved': True}
