"""Pure-Python local Markdown vault engine for CombineNotes.

No Qt and no network libraries are imported here. Every filesystem operation
is strictly confined to the active vault root, uses bounded traversals, and
writes files atomically.
"""
from datetime import date, datetime
import json
import os
from pathlib import Path
import re
import shutil
import tempfile

APP_DIR = Path.home() / '.local' / 'share' / 'combine-notes'
DEFAULT_VAULT_DIR = APP_DIR / 'vault'
STATE_PATH = APP_DIR / 'state.json'

MARKDOWN_EXTENSIONS = frozenset(('.md', '.markdown', '.txt'))
ASSET_EXTENSIONS = frozenset((
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.pdf',
))
IGNORED_DIRS = frozenset(('.git', '.trash', 'node_modules', '__pycache__', '.obsidian', '.venv'))

MAX_PATH_CHARS = 1024
MAX_DEPTH = 32
MAX_FILES = 10000
MAX_NOTE_BYTES = 10 * 1024 * 1024
MAX_ASSET_BYTES = 32 * 1024 * 1024
MAX_SEARCH_MATCHES = 300
MAX_RECENT_VAULTS = 12
MAX_TRASH_COLLISIONS = 999
MAX_SNIPPET_CHARS = 200

RE_FENCE = re.compile(r'^\s{0,3}(`{3,}|~{3,})')
RE_HEADING = re.compile(r'^(#{1,6})\s+(.+?)\s*#*\s*$')
RE_WIKILINK = re.compile(r'(!?)\[\[([^\[\]\n]+)\]\]')
RE_INLINE_CODE = re.compile(r'`[^`\n]+`')
RE_TAG = re.compile(r'(?<![\w/])#([A-Za-z][A-Za-z0-9_/-]{0,63})')
RE_FRONTMATTER_KEY = re.compile(r'^([A-Za-z0-9_-]+)\s*:\s*(.*)$')
RE_SLUG_CLEAN = re.compile(r'[^a-z0-9\s-]')
RE_SLUG_SPACE = re.compile(r'[\s-]+')

WELCOME_NOTE_NAME = 'Welcome.md'
WELCOME_NOTE_CONTENT = """---\ntitle: Welcome to CombineNotes\ntags: [welcome, offline, guide]\n---\n\n# Welcome to CombineNotes\n\n> [!IMPORTANT]\n> **100% Offline Mode Active.** CombineNotes opens zero listening sockets, loads zero remote scripts or fonts, and hard-blocks all external network traffic at the browser engine level.\n\n## Quick Shortcuts\n\n| Action | Shortcut |\n| :--- | :--- |\n| Switch Edit / Split / Read | `Ctrl+E` |\n| Quick Switcher | `Ctrl+O` |\n| Vault Search | `Ctrl+Shift+F` |\n| Interactive Link Graph | `Ctrl+G` |\n| Today's Daily Note | `Alt+D` |\n| New Note | `Ctrl+N` |\n| Save Note | `Ctrl+S` |\n\n## Try Obsidian Features\n\n- Click a wikilink like [[Getting Started]] to create and link a new note.\n- Type `[[` in the editor for live note autocomplete.\n- Click a task checkbox right in Preview or Read mode:\n  - [x] Verify completely offline workspace\n  - [ ] Open your workplace notes folder via **Open Vault**\n  - [ ] Try the interactive **Graph View** (`Ctrl+G`)\n\n> [!TIP]\n> Math relation symbols like $\\rightarrow$, $\\Rightarrow$, $\\le$, $\\neq$, and $\\infty$ render automatically without external math fonts.\n\n```python\ndef verify_offline():\n    return "Zero sockets, zero external traffic"\n```\n"""


class VaultError(RuntimeError):
    """Raised when a vault path or operation is invalid or unsafe."""


def normalize_rel_path(rel_path):
    """Validates and normalizes a relative path using forward slashes."""
    if not isinstance(rel_path, str):
        raise VaultError('Path must be a string')
    cleaned = rel_path.strip().replace('\\', '/')
    if not cleaned or len(cleaned) > MAX_PATH_CHARS:
        raise VaultError('Path is empty or too long')
    if '\x00' in cleaned or any(ord(ch) < 32 for ch in cleaned):
        raise VaultError('Path contains invalid control characters')
    if cleaned.startswith('/') or ':' in cleaned:
        raise VaultError('Only relative paths inside the vault are allowed')
    parts = [part for part in cleaned.split('/') if part not in ('', '.')]
    if not parts:
        raise VaultError('Path cannot refer to the vault root')
    for part in parts:
        if part == '..':
            raise VaultError('Parent directory traversal is not allowed')
        if part in ('.git', '.trash'):
            raise VaultError(f'Access to {part} is restricted')
    return '/'.join(parts)


def resolve_vault_path(vault_root, rel_path, allow_root=False):
    """Resolves a path strictly inside vault_root, refusing symlink escapes."""
    root = Path(vault_root).resolve()
    if not root.is_dir():
        raise VaultError('Vault folder does not exist')
    if allow_root and (rel_path is None or str(rel_path).strip() in ('', '.', '/')):
        return root, ''
    norm = normalize_rel_path(rel_path)
    candidate = root / Path(*norm.split('/'))
    try:
        resolved = candidate.resolve()
        resolved.relative_to(root)
    except (OSError, ValueError, RuntimeError) as exc:
        raise VaultError('Path escapes the active vault') from exc
    return resolved, norm


def slugify_heading(text):
    """Deterministic heading anchor slug."""
    lowered = str(text or '').strip().lower()
    cleaned = RE_SLUG_CLEAN.sub('', lowered)
    slug = RE_SLUG_SPACE.sub('-', cleaned).strip('-')
    return slug or 'section'


def parse_frontmatter(text):
    """Extracts simple YAML frontmatter block and returns (meta, body, body_start_line)."""
    if not isinstance(text, str) or not text.startswith('---'):
        return {}, text or '', 1
    lines = text.splitlines()
    if not lines or lines[0].strip() != '---':
        return {}, text, 1
    end_idx = -1
    for idx in range(1, min(len(lines), 200)):
        if lines[idx].strip() in ('---', '...'):
            end_idx = idx
            break
    if end_idx == -1:
        return {}, text, 1
    meta = {}
    current_list_key = None
    for raw in lines[1:end_idx]:
        stripped = raw.strip()
        if not stripped or stripped.startswith('#'):
            continue
        if stripped.startswith('- ') and current_list_key:
            val = stripped[2:].strip().strip('"\'').lstrip('#')
            if val:
                meta.setdefault(current_list_key, []).append(val)
            continue
        match = RE_FRONTMATTER_KEY.match(raw)
        if not match:
            current_list_key = None
            continue
        key = match.group(1).strip().lower()
        val = match.group(2).strip()
        if not val:
            meta[key] = []
            current_list_key = key
        elif val.startswith('[') and val.endswith(']'):
            items = [
                item.strip().strip('"\'').lstrip('#')
                for item in val[1:-1].split(',')
                if item.strip().strip('"\'')
            ]
            meta[key] = items
            current_list_key = None
        else:
            meta[key] = val.strip('"\'')
            current_list_key = None
    body = '\n'.join(lines[end_idx + 1:])
    return meta, body, end_idx + 2


def _normalize_tag_list(raw_value):
    if isinstance(raw_value, list):
        return [str(v).strip().lstrip('#') for v in raw_value if str(v).strip()]
    if isinstance(raw_value, str) and raw_value.strip():
        return [p.strip().lstrip('#') for p in re.split(r'[\s,]+', raw_value) if p.strip()]
    return []


def _parse_wikilink_inner(raw_inner, is_embed):
    alias = ''
    target_part = raw_inner
    if '|' in raw_inner:
        target_part, alias = raw_inner.split('|', 1)
    heading = ''
    if '#' in target_part:
        target_part, heading = target_part.split('#', 1)
    return {
        'target': target_part.strip(),
        'heading': heading.strip(),
        'alias': alias.strip(),
        'embed': bool(is_embed),
    }


def extract_note_metadata(rel_path, text):
    """Parses frontmatter, headings, tags, and wikilinks while ignoring code blocks."""
    meta, body, body_start_line = parse_frontmatter(text)
    headings = []
    wikilinks = []
    tags = set(_normalize_tag_list(meta.get('tags')))
    aliases = _normalize_tag_list(meta.get('aliases') or meta.get('alias'))
    in_fence = False
    fence_char = ''
    slug_counts = {}

    for offset, line in enumerate(body.splitlines()):
        line_no = body_start_line + offset
        fence_match = RE_FENCE.match(line)
        if fence_match:
            marker = fence_match.group(1)
            if not in_fence:
                in_fence = True
                fence_char = marker[0]
            elif marker[0] == fence_char:
                in_fence = False
                fence_char = ''
            continue
        if in_fence:
            continue

        heading_match = RE_HEADING.match(line)
        if heading_match:
            heading_text = heading_match.group(2).strip()
            base_slug = slugify_heading(heading_text)
            count = slug_counts.get(base_slug, 0)
            slug_counts[base_slug] = count + 1
            slug = base_slug if count == 0 else f'{base_slug}-{count}'
            headings.append({
                'level': len(heading_match.group(1)),
                'text': heading_text,
                'slug': slug,
                'line': line_no,
            })

        prose = RE_INLINE_CODE.sub('', line)
        for link_match in RE_WIKILINK.finditer(prose):
            parsed = _parse_wikilink_inner(link_match.group(2), link_match.group(1) == '!')
            if parsed['target']:
                parsed['line'] = line_no
                parsed['context'] = line.strip()[:MAX_SNIPPET_CHARS]
                wikilinks.append(parsed)

        for tag_match in RE_TAG.finditer(prose):
            tags.add(tag_match.group(1))

    stem = Path(rel_path).stem
    title = str(meta.get('title') or '').strip() or (headings[0]['text'] if headings else stem)
    return {
        'path': rel_path,
        'name': Path(rel_path).name,
        'stem': stem,
        'title': title,
        'aliases': aliases,
        'tags': sorted(tags, key=str.lower),
        'headings': headings,
        'wikilinks': wikilinks,
        'frontmatter': meta,
    }


def _write_atomic_text(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    data = content.encode('utf-8')
    if len(data) > MAX_NOTE_BYTES:
        raise VaultError(f'Note exceeds maximum size of {MAX_NOTE_BYTES:,} bytes')
    handle, tmp_name = tempfile.mkstemp(prefix=path.name + '.', suffix='.tmp', dir=str(path.parent))
    try:
        with os.fdopen(handle, 'wb') as f:
            f.write(data)
        os.replace(tmp_name, path)
    except OSError:
        try:
            os.remove(tmp_name)
        except OSError:
            pass
        raise


def load_app_state(state_path=STATE_PATH):
    """Loads local CombineNotes UI preferences and recent vault history."""
    default = {
        'last_vault': '',
        'recent_vaults': [],
        'theme': 'dark',
        'view_mode': 'split',
        'vault_tabs': {},
    }
    path = Path(state_path)
    if not path.is_file():
        return default
    try:
        raw = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return default
    if not isinstance(raw, dict):
        return default
    merged = dict(default)
    for key in default:
        if key in raw:
            merged[key] = raw[key]
    if not isinstance(merged['recent_vaults'], list):
        merged['recent_vaults'] = []
    if not isinstance(merged['vault_tabs'], dict):
        merged['vault_tabs'] = {}
    return merged


def save_app_state(state, state_path=STATE_PATH):
    """Atomically persists local CombineNotes preferences."""
    if not isinstance(state, dict):
        raise VaultError('State must be a dictionary')
    path = Path(state_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    _write_atomic_text(path, json.dumps(state, indent=2))


def ensure_default_vault(vault_dir=DEFAULT_VAULT_DIR):
    """Creates the default starter vault with a Welcome note if empty."""
    root = Path(vault_dir)
    root.mkdir(parents=True, exist_ok=True)
    try:
        has_any = any(root.iterdir())
    except OSError:
        has_any = True
    if not has_any:
        _write_atomic_text(root / WELCOME_NOTE_NAME, WELCOME_NOTE_CONTENT)
    return root.resolve()


class LocalVault:
    """Manages a single local Markdown vault directory completely offline."""

    def __init__(self, root_dir):
        root = Path(root_dir).resolve()
        if not root.is_dir():
            raise VaultError(f'Vault directory does not exist: {root}')
        self.root = root
        self._index_cache = {}

    @property
    def name(self):
        return self.root.name or str(self.root)

    def _iter_markdown_files(self):
        """Bounded recursive walk yielding (rel_posix, abs_path, stat_result)."""
        found = 0
        stack = [(self.root, '', 0)]
        while stack and found < MAX_FILES:
            current_dir, prefix, depth = stack.pop()
            if depth > MAX_DEPTH:
                continue
            try:
                entries = sorted(current_dir.iterdir(), key=lambda p: p.name.lower())
            except OSError:
                continue
            subdirs = []
            for entry in entries:
                name = entry.name
                if name in IGNORED_DIRS or name.startswith('.'):
                    continue
                rel = f'{prefix}/{name}' if prefix else name
                try:
                    if entry.is_symlink():
                        resolved = entry.resolve()
                        resolved.relative_to(self.root)
                    stat = entry.stat()
                except (OSError, ValueError, RuntimeError):
                    continue
                if entry.is_dir():
                    subdirs.append((entry, rel, depth + 1))
                elif entry.is_file() and entry.suffix.lower() in MARKDOWN_EXTENSIONS:
                    found += 1
                    yield rel, entry, stat
                    if found >= MAX_FILES:
                        break
            for sub in reversed(subdirs):
                stack.append(sub)

    def list_tree(self):
        """Builds a nested folder/file tree plus a flat list of markdown files."""
        files_flat = []
        counter = [0]

        def scan(directory, prefix, depth):
            if depth > MAX_DEPTH or counter[0] >= MAX_FILES:
                return []
            try:
                entries = list(directory.iterdir())
            except OSError:
                return []
            dirs = []
            files = []
            for entry in entries:
                name = entry.name
                if name in IGNORED_DIRS or name.startswith('.'):
                    continue
                try:
                    if entry.is_symlink():
                        entry.resolve().relative_to(self.root)
                    is_dir = entry.is_dir()
                    is_file = entry.is_file()
                except (OSError, ValueError, RuntimeError):
                    continue
                if is_dir:
                    dirs.append(entry)
                elif is_file and entry.suffix.lower() in MARKDOWN_EXTENSIONS:
                    files.append(entry)
            dirs.sort(key=lambda p: p.name.lower())
            files.sort(key=lambda p: p.name.lower())
            nodes = []
            for sub in dirs:
                if counter[0] >= MAX_FILES:
                    break
                rel = f'{prefix}/{sub.name}' if prefix else sub.name
                nodes.append({
                    'type': 'folder',
                    'name': sub.name,
                    'path': rel,
                    'children': scan(sub, rel, depth + 1),
                })
            for item in files:
                if counter[0] >= MAX_FILES:
                    break
                counter[0] += 1
                rel = f'{prefix}/{item.name}' if prefix else item.name
                try:
                    st = item.stat()
                    mtime = st.st_mtime
                    size = st.st_size
                except OSError:
                    mtime = 0.0
                    size = 0
                entry_obj = {
                    'type': 'file',
                    'name': item.name,
                    'stem': item.stem,
                    'path': rel,
                    'mtime': mtime,
                    'size': size,
                }
                nodes.append(entry_obj)
                files_flat.append(entry_obj)
            return nodes

        tree = scan(self.root, '', 0)
        return {
            'vault_path': str(self.root),
            'vault_name': self.name,
            'tree': tree,
            'files': files_flat,
            'truncated': counter[0] >= MAX_FILES,
        }

    def _get_indexed_note(self, rel, path, stat):
        cached = self._index_cache.get(rel)
        if cached and cached['mtime'] == stat.st_mtime and cached['size'] == stat.st_size:
            return cached['meta']
        if stat.st_size > MAX_NOTE_BYTES:
            return extract_note_metadata(rel, '')
        try:
            text = path.read_text(encoding='utf-8', errors='replace')
        except OSError:
            return extract_note_metadata(rel, '')
        meta = extract_note_metadata(rel, text)
        self._index_cache[rel] = {'mtime': stat.st_mtime, 'size': stat.st_size, 'meta': meta}
        return meta

    def _build_index(self):
        active_paths = set()
        notes = []
        for rel, path, stat in self._iter_markdown_files():
            active_paths.add(rel)
            notes.append(self._get_indexed_note(rel, path, stat))
        stale = [key for key in self._index_cache if key not in active_paths]
        for key in stale:
            del self._index_cache[key]
        return notes

    def read_note(self, rel_path):
        target, norm = resolve_vault_path(self.root, rel_path)
        if not target.is_file():
            raise VaultError(f'Note not found: {norm}')
        try:
            stat = target.stat()
            if stat.st_size > MAX_NOTE_BYTES:
                raise VaultError(f'Note is larger than {MAX_NOTE_BYTES:,} bytes')
            content = target.read_text(encoding='utf-8', errors='replace')
        except OSError as exc:
            raise VaultError(f'Could not read {norm}: {exc}') from exc
        meta = extract_note_metadata(norm, content)
        self._index_cache[norm] = {'mtime': stat.st_mtime, 'size': stat.st_size, 'meta': meta}
        return {
            'path': norm,
            'name': target.name,
            'stem': target.stem,
            'content': content,
            'mtime': stat.st_mtime,
            'size': stat.st_size,
            'meta': meta,
        }

    def write_note(self, rel_path, content, expected_mtime=None, force=False):
        if not isinstance(content, str):
            raise VaultError('Note content must be text')
        target, norm = resolve_vault_path(self.root, rel_path)
        if target.suffix.lower() not in MARKDOWN_EXTENSIONS:
            raise VaultError('Only markdown or text files can be saved')
        if target.is_file() and expected_mtime is not None and not force:
            try:
                current_mtime = target.stat().st_mtime
            except OSError:
                current_mtime = None
            if current_mtime is not None and abs(current_mtime - float(expected_mtime)) > 0.05:
                return {
                    'saved': False,
                    'conflict': True,
                    'path': norm,
                    'disk_mtime': current_mtime,
                }
        try:
            _write_atomic_text(target, content)
            stat = target.stat()
        except OSError as exc:
            raise VaultError(f'Could not save {norm}: {exc}') from exc
        meta = extract_note_metadata(norm, content)
        self._index_cache[norm] = {'mtime': stat.st_mtime, 'size': stat.st_size, 'meta': meta}
        return {
            'saved': True,
            'conflict': False,
            'path': norm,
            'mtime': stat.st_mtime,
            'size': stat.st_size,
            'meta': meta,
        }

    def create_note(self, rel_path, content=''):
        raw = str(rel_path or '').strip()
        if not raw:
            raise VaultError('Note path cannot be empty')
        if Path(raw).suffix.lower() not in MARKDOWN_EXTENSIONS:
            raw = f'{raw}.md'
        target, norm = resolve_vault_path(self.root, raw)
        if target.exists():
            raise VaultError(f'Already exists: {norm}')
        initial = content if content else f'# {target.stem}\n\n'
        try:
            _write_atomic_text(target, initial)
            stat = target.stat()
        except OSError as exc:
            raise VaultError(f'Could not create {norm}: {exc}') from exc
        meta = extract_note_metadata(norm, initial)
        self._index_cache[norm] = {'mtime': stat.st_mtime, 'size': stat.st_size, 'meta': meta}
        return {
            'path': norm,
            'name': target.name,
            'stem': target.stem,
            'content': initial,
            'mtime': stat.st_mtime,
            'size': stat.st_size,
            'meta': meta,
        }

    def create_folder(self, rel_path):
        target, norm = resolve_vault_path(self.root, rel_path)
        if target.exists():
            raise VaultError(f'Already exists: {norm}')
        try:
            target.mkdir(parents=True, exist_ok=False)
        except OSError as exc:
            raise VaultError(f'Could not create folder {norm}: {exc}') from exc
        return {'path': norm, 'name': target.name}

    def rename_path(self, old_rel, new_rel):
        src, old_norm = resolve_vault_path(self.root, old_rel)
        if not src.exists():
            raise VaultError(f'Not found: {old_norm}')
        raw_new = str(new_rel or '').strip()
        if src.is_file() and Path(raw_new).suffix.lower() not in MARKDOWN_EXTENSIONS:
            raw_new = f'{raw_new}{src.suffix}'
        dst, new_norm = resolve_vault_path(self.root, raw_new)
        if dst.exists():
            raise VaultError(f'Destination already exists: {new_norm}')
        try:
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(src), str(dst))
        except (OSError, shutil.Error) as exc:
            raise VaultError(f'Could not rename {old_norm}: {exc}') from exc
        self._index_cache.pop(old_norm, None)
        return {'old_path': old_norm, 'new_path': new_norm, 'is_dir': dst.is_dir()}

    def delete_path(self, rel_path):
        """Safely moves a note or folder into .trash/ inside the vault."""
        src, norm = resolve_vault_path(self.root, rel_path)
        if not src.exists():
            raise VaultError(f'Not found: {norm}')
        trash_dir = self.root / '.trash'
        trash_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime('%Y%m%d_%H%M%S')
        base_name = f'{stamp}_{src.name}'
        dest = trash_dir / base_name
        for idx in range(1, MAX_TRASH_COLLISIONS + 1):
            if not dest.exists():
                break
            dest = trash_dir / f'{stamp}_{idx}_{src.name}'
        if dest.exists():
            raise VaultError('Trash folder has too many name collisions')
        try:
            shutil.move(str(src), str(dest))
        except (OSError, shutil.Error) as exc:
            raise VaultError(f'Could not move {norm} to .trash: {exc}') from exc
        self._index_cache.pop(norm, None)
        return {'deleted_path': norm, 'trash_path': f'.trash/{dest.name}'}

    def open_daily_note(self, day=None):
        target_day = day if isinstance(day, date) else date.today()
        rel = f'Daily/{target_day.isoformat()}.md'
        target, norm = resolve_vault_path(self.root, rel)
        if target.is_file():
            return self.read_note(norm)
        template = (
            f'---\n'
            f'title: {target_day.isoformat()}\n'
            f'tags: [daily]\n'
            f'---\n\n'
            f'# {target_day.strftime("%A, %B %d, %Y")}\n\n'
            f'## Tasks\n\n'
            f'- [ ] \n\n'
            f'## Notes\n\n'
        )
        return self.create_note(norm, template)

    def _build_target_lookup(self, notes):
        by_path = {}
        by_stem = {}
        by_alias = {}
        for note in notes:
            path_lower = note['path'].lower()
            no_ext = path_lower.rsplit('.', 1)[0] if '.' in path_lower else path_lower
            by_path[path_lower] = note['path']
            by_path[no_ext] = note['path']
            by_stem.setdefault(note['stem'].lower(), note['path'])
            for alias in note['aliases']:
                by_alias.setdefault(alias.lower(), note['path'])
        return by_path, by_stem, by_alias

    def _resolve_target(self, target, lookup):
        by_path, by_stem, by_alias = lookup
        cleaned = str(target or '').strip().replace('\\', '/').lstrip('./').lower()
        if not cleaned:
            return None
        if cleaned in by_path:
            return by_path[cleaned]
        stem = cleaned.rsplit('/', 1)[-1]
        if stem.endswith('.md'):
            stem = stem[:-3]
        if stem in by_stem:
            return by_stem[stem]
        return by_alias.get(cleaned) or by_alias.get(stem)

    def resolve_wikilink(self, target):
        notes = self._build_index()
        lookup = self._build_target_lookup(notes)
        resolved = self._resolve_target(target, lookup)
        return {'target': target, 'resolved_path': resolved}

    def get_backlinks(self, rel_path):
        _, norm = resolve_vault_path(self.root, rel_path)
        notes = self._build_index()
        lookup = self._build_target_lookup(notes)
        backlinks = []
        outgoing = []
        seen_out = set()

        for note in notes:
            if note['path'] == norm:
                for link in note['wikilinks']:
                    if link['embed']:
                        continue
                    resolved = self._resolve_target(link['target'], lookup)
                    key = (link['target'], resolved or '')
                    if key in seen_out:
                        continue
                    seen_out.add(key)
                    outgoing.append({
                        'target': link['target'],
                        'heading': link['heading'],
                        'alias': link['alias'],
                        'resolved_path': resolved,
                        'line': link['line'],
                    })
                continue
            for link in note['wikilinks']:
                if link['embed']:
                    continue
                resolved = self._resolve_target(link['target'], lookup)
                if resolved == norm:
                    backlinks.append({
                        'source_path': note['path'],
                        'source_title': note['title'],
                        'line': link['line'],
                        'context': link['context'],
                    })
        return {'path': norm, 'backlinks': backlinks, 'outgoing': outgoing}

    def get_tags(self):
        notes = self._build_index()
        tag_map = {}
        for note in notes:
            for tag in note['tags']:
                tag_map.setdefault(tag, []).append({
                    'path': note['path'],
                    'title': note['title'],
                })
        ordered = [
            {'tag': tag, 'count': len(items), 'notes': items}
            for tag, items in sorted(tag_map.items(), key=lambda kv: (-len(kv[1]), kv[0].lower()))
        ]
        return {'tags': ordered}

    def get_graph(self):
        notes = self._build_index()
        lookup = self._build_target_lookup(notes)
        nodes = {}
        edges = []
        seen_edges = set()

        for note in notes:
            nodes[note['path']] = {
                'id': note['path'],
                'label': note['stem'],
                'title': note['title'],
                'exists': True,
                'degree': 0,
            }

        for note in notes:
            source_id = note['path']
            for link in note['wikilinks']:
                if link['embed']:
                    continue
                resolved = self._resolve_target(link['target'], lookup)
                if resolved:
                    target_id = resolved
                else:
                    target_id = f'unresolved:{link["target"].lower()}'
                    if target_id not in nodes:
                        nodes[target_id] = {
                            'id': target_id,
                            'label': link['target'],
                            'title': link['target'],
                            'exists': False,
                            'target_name': link['target'],
                            'degree': 0,
                        }
                if target_id == source_id:
                    continue
                edge_key = (source_id, target_id)
                if edge_key in seen_edges:
                    continue
                seen_edges.add(edge_key)
                edges.append({'source': source_id, 'target': target_id})
                nodes[source_id]['degree'] += 1
                nodes[target_id]['degree'] += 1

        return {'nodes': list(nodes.values()), 'edges': edges}

    def search(self, query, case_sensitive=False, use_regex=False):
        raw_query = str(query or '').strip()
        if not raw_query:
            return {'query': '', 'results': [], 'total_matches': 0, 'truncated': False}
        flags = 0 if case_sensitive else re.IGNORECASE
        try:
            pattern = re.compile(raw_query if use_regex else re.escape(raw_query), flags)
        except re.error as exc:
            raise VaultError(f'Invalid regular expression: {exc}') from exc

        results = []
        total_matches = 0
        truncated = False
        for rel, path, stat in self._iter_markdown_files():
            if stat.st_size > MAX_NOTE_BYTES:
                continue
            try:
                text = path.read_text(encoding='utf-8', errors='replace')
            except OSError:
                continue
            note_matches = []
            for line_no, line in enumerate(text.splitlines(), start=1):
                match = pattern.search(line)
                if not match:
                    continue
                note_matches.append({
                    'line': line_no,
                    'text': line.strip()[:MAX_SNIPPET_CHARS],
                })
                total_matches += 1
                if total_matches >= MAX_SEARCH_MATCHES:
                    truncated = True
                    break
            if note_matches:
                results.append({
                    'path': rel,
                    'name': path.name,
                    'stem': path.stem,
                    'matches': note_matches,
                })
            if truncated:
                break
        return {
            'query': raw_query,
            'results': results,
            'total_matches': total_matches,
            'truncated': truncated,
        }

    def resolve_asset(self, rel_path):
        """Resolves a local image/attachment inside the vault for app://notes/__vault__/."""
        try:
            target, _ = resolve_vault_path(self.root, rel_path)
        except VaultError:
            return None
        if target.is_file() and target.suffix.lower() in ASSET_EXTENSIONS:
            return target
        # Obsidian-style filename lookup when an embed omits its subfolder.
        needle = Path(str(rel_path)).name.lower()
        if not needle or Path(needle).suffix.lower() not in ASSET_EXTENSIONS:
            return None
        scanned = 0
        stack = [(self.root, 0)]
        while stack and scanned < MAX_FILES:
            current_dir, depth = stack.pop()
            if depth > MAX_DEPTH:
                continue
            try:
                entries = list(current_dir.iterdir())
            except OSError:
                continue
            for entry in entries:
                if entry.name in IGNORED_DIRS or entry.name.startswith('.'):
                    continue
                try:
                    if entry.is_symlink():
                        entry.resolve().relative_to(self.root)
                    if entry.is_dir():
                        stack.append((entry, depth + 1))
                    elif entry.is_file():
                        scanned += 1
                        if entry.name.lower() == needle:
                            return entry
                except (OSError, ValueError, RuntimeError):
                    continue
        return None
