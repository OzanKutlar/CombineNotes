# CombineNotes

A completely offline, air-gapped, Obsidian-style Markdown editor and viewer desktop application built with Python (`PySide6` / Qt WebEngine), vanilla ES modules, and pure Gruvbox CSS.

> [!IMPORTANT]
> **100% Offline by Design.** CombineNotes opens **zero listening sockets**, runs **no local HTTP server**, loads **zero remote scripts or fonts**, and hard-blocks all external network traffic at the Chromium engine level.

## Features

### Air-Gapped Offline Security
- **Socketless Desktop Architecture**: Assets and vault files are served in-process over a custom `app://notes` URL scheme (`NotesSchemeHandler`), and frontend-to-Python calls use an in-process `QWebChannel` RPC bridge (`NotesBridge`).
- **Engine-Level Request Blocking**: `OfflineRequestInterceptor` blocks every request outside `app://notes`, `data:`, and `blob:` before it can leave Chromium.
- **Strict CSP & Chromium Hardening**: Enforces `connect-src 'none'`, `frame-src 'none'`, `object-src 'none'`, and `form-action 'none'`; strips `QTWEBENGINE_REMOTE_DEBUGGING` flags and enables offline Chromium flags (`--disable-background-networking`, `--disable-component-update`, `--disable-domain-reliability`, `--disable-sync`, `--no-pings`).
- **Offline Media & Link Guard**: Remote images in Markdown are replaced with an offline badge, and clicking external links surfaces a toast with a one-click **Copy URL** action rather than opening a browser.
- **Sandboxed Local Vaults**: All filesystem operations are confined to the active vault root (rejecting `..` traversal, absolute paths, symlink escapes, and direct `.git`/`.trash` access), use atomic file writes with external-edit `mtime` conflict detection, and soft-delete items into `.trash/`.

### Local Vault & Workspace
- **Any Local Folder as a Vault**: Open any Markdown folder, switch quickly between recent vaults, and persist open tabs per vault. A starter vault with `Welcome.md` is created automatically at `~/.local/share/combine-notes/vault`.
- **Edit, Split, and Read Modes**: Toggle seamlessly with `Ctrl+E`, resize panes smoothly, and enjoy synchronized scrolling in Split mode.
- **Smart Editor Ergonomics**: `Tab` / `Shift+Tab` indentation, smart bullet/numbered/task list continuation on `Enter`, formatting shortcuts (`Ctrl+B`, `Ctrl+I`, `Ctrl+K`, `Ctrl+Shift+K`), autosave with conflict protection, and interactive task checkboxes directly clickable in Preview/Read mode.
- **Multi-Tab Workspace & History**: Open multiple notes in tabs with dirty indicators, middle-click close, and Back/Forward history (`Alt+Left` / `Alt+Right`).

### Obsidian-Style Knowledge Management
- **Wikilinks & Embeds**: Supports `[[wikilinks]]`, `[[target|alias]]`, `[[target#heading]]`, `![[local-image]]` embeds, and live `[[` note autocomplete.
- **YAML Frontmatter & Tags**: Renders a clean frontmatter properties card and indexes `#tags` and `#nested/tags` in a dedicated sidebar browser.
- **Right Inspector (`Ctrl+Shift+I`)**: Live **Outline** (table of contents with heading jump), **Backlinks** (with line context), and **Outgoing Links**.
- **Interactive Vault Link Graph (`Ctrl+G`)**: Offline HTML5 Canvas force-directed graph with smooth cursor-centered zoom, pan, node dragging, search highlighting, unresolved-link toggling, and click-to-open.
- **Fast Navigation & Daily Notes**: Fuzzy **Quick Switcher** (`Ctrl+O` / `Ctrl+P`), **Full-Text Vault Search** (`Ctrl+Shift+F`) with Match Case & RegEx support, and **Daily Notes** (`Alt+D`) saved to `Daily/YYYY-MM-DD.md`.

### Rich Offline Markdown & Gruvbox Themes
- **Zero-Dependency GFM Renderer**: Built-in XSS-safe parser supporting tables, task lists, strikethrough, `==highlights==`, and fenced code blocks (with optional local `marked` + `DOMPurify` support).
- **GitHub Alert Callouts**: Styled `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, and `[!CAUTION]` blocks.
- **Collapsible Code Blocks**: Language labels, line counts, collapse/expand toggles, and one-click Copy.
- **Offline LaTeX Math Symbols**: Automatically converts common LaTeX relations and operators (`\rightarrow`, `\Rightarrow`, `\le`, `\ge`, `\neq`, `\approx`, `\infty`, etc.) into Unicode with no external fonts.
- **Three Built-In Gruvbox Themes**: Cycle smoothly between **Gruvbox Dark**, **Midnight Hard**, and **Gruvbox Light**.

## Installation & Quick Start

### Prerequisites
- Python 3.9+
- `PySide6>=6.5` (the only runtime dependency)

### Setup

**Windows (PowerShell):**
```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

**macOS / Linux:**
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

### Launching CombineNotes

```bash
# Launch with your last-used or default starter vault
python main.py

# Open a specific local Markdown folder as a vault
python main.py /path/to/your/vault

# Log JS console output and any blocked offline requests
python main.py --verbose
```

#### Convenience Launchers
- **Windows**: `.\scripts\combine-notes.ps1 [-VaultPath "C:\path\to\vault"] [-VerboseLog]`
- **macOS / Linux**:
  ```bash
  chmod +x scripts/combine-notes.command
  ./scripts/combine-notes.command
  ```

### Optional Local Vendor Libraries

CombineNotes works **100% offline out of the box** using its built-in GFM parser. If you prefer upstream `marked` and `DOMPurify`, you can optionally download local copies once on an online machine:

```bash
python scripts/fetch_vendor.py
```

Files are written locally into `pages/static/vendor/` and loaded exclusively through `app://notes`.

## Keyboard Shortcuts

| Action | Shortcut |
| :--- | :--- |
| Cycle View Mode (Edit / Split / Read) | `Ctrl+E` |
| Quick Switcher (fuzzy open / `Shift+Enter` create) | `Ctrl+O` or `Ctrl+P` |
| Full-Text Vault Search | `Ctrl+Shift+F` |
| Toggle Files Explorer | `Ctrl+Shift+E` |
| Toggle Right Inspector (Outline / Backlinks / Links) | `Ctrl+Shift+I` |
| Interactive Vault Link Graph | `Ctrl+G` |
| Open Today's Daily Note | `Alt+D` |
| Create New Note | `Ctrl+N` |
| Save Active Note | `Ctrl+S` |
| Close Active Tab | `Ctrl+W` |
| Navigate Back / Forward | `Alt+Left` / `Alt+Right` |
| Bold / Italic (in editor) | `Ctrl+B` / `Ctrl+I` |
| Insert Link / Inline Code (in editor) | `Ctrl+K` / `Ctrl+Shift+K` |
| Indent / Outdent (in editor) | `Tab` / `Shift+Tab` |
| Dismiss Modal, Menu, or Autocomplete | `Esc` |

## Project Structure

```text
CombineNotes/
├── main.py                        # CLI entry point
├── requirements.txt               # Single runtime dependency (PySide6)
├── src/
│   ├── desktop/assets.py          # Safe static asset resolution & MIME lookup
│   └── notes/
│       ├── app.py                 # Air-gapped Qt WebEngine window & app://notes handler
│       ├── bridge.py              # Socketless QWebChannel JSON-RPC bridge
│       ├── security.py            # Offline URL policy, CSP, and Chromium hardening
│       └── vault.py               # Sandboxed local vault engine (CRUD, links, tags, graph, search)
├── pages/
│   ├── index.html                 # Strict-CSP offline workspace shell
│   └── static/
│       ├── css/                   # Gruvbox theme tokens and standalone app styles
│       ├── icons/logo.svg         # Application icon
│       └── js/                    # Modular offline frontend (editor, explorer, graph, inspector, markdown)
├── scripts/                       # OS launchers & optional vendor download helper
└── tests/test_notes_offline.py    # Automated offline security & local vault test suite
```

## Running Tests

The automated test suite verifies strict socket isolation, zero external URLs in frontend code, CSP presence, Chromium hardening, path traversal rejection, conflict handling, backlinks, tags, graph building, and search:

```bash
python -m unittest discover -s tests -v
```
