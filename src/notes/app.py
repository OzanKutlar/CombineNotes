"""Air-gapped native Qt WebEngine desktop window for CombineNotes.

No listening sockets, no HTTP server, and no outbound network requests.
A QWebEngineUrlRequestInterceptor hard-blocks every request that is not
app://notes, data:, or blob: before it can leave Chromium.
"""
import os
from pathlib import Path
import signal
import sys
import tempfile
from urllib.parse import unquote

from PySide6.QtCore import (
    QBuffer,
    QByteArray,
    QCoreApplication,
    QFile,
    QIODevice,
    QRectF,
    Qt,
    QTimer,
    QUrl,
)
from PySide6.QtGui import QIcon, QImage, QPainter, QPixmap
from PySide6.QtWebChannel import QWebChannel
from PySide6.QtWebEngineCore import (
    QWebEnginePage,
    QWebEngineProfile,
    QWebEngineSettings,
    QWebEngineUrlRequestInterceptor,
    QWebEngineUrlRequestJob,
    QWebEngineUrlScheme,
    QWebEngineUrlSchemeHandler,
)
from PySide6.QtWebEngineWidgets import QWebEngineView
from PySide6.QtWidgets import QApplication, QMainWindow

from src.desktop.assets import guess_mime, read_asset, resolve_page_file
from src.notes.bridge import NotesBridge
from src.notes.platform_identity import (
    apply_macos_menu_bar_title,
    apply_pre_qt_identity,
    apply_windows_window_identity,
    build_ico_bytes,
)
from src.notes.security import (
    APP_HOST,
    APP_SCHEME,
    harden_qt_environment,
    is_allowed_navigation_url,
    is_allowed_offline_url,
)
from src.notes.vault import APP_DIR

PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent
PAGES_DIR = PROJECT_ROOT / 'pages'
STATIC_DIR = PAGES_DIR / 'static'
APP_ICON_PATH = STATIC_DIR / 'icons' / 'logo.svg'
APP_ICON_SIZES = (16, 24, 32, 48, 64, 128, 256)

APP_NAME = 'CombineNotes'
APP_USER_MODEL_ID = 'CombineNotes.OfflineDesktop'
START_URL = f'{APP_SCHEME}://{APP_HOST}/index.html'
CHANNEL_SCRIPT_PATH = '/__desktop__/qwebchannel.js'
CHANNEL_SCRIPT_RESOURCE = ':/qtwebchannel/qwebchannel.js'
VAULT_ASSET_PREFIX = '/__vault__/'
OPTIONAL_VENDOR_PREFIX = '/static/vendor/'
OPTIONAL_VENDOR_STUB = b'/* optional local vendor script not installed */\n'

PROFILE_NAME = 'combine-notes-offline'
PROFILE_DIR = APP_DIR / 'notes-profile'
WINDOWS_ICO_PATH = APP_DIR / 'CombineNotes.ico'
WINDOW_SIZE = (1460, 920)
PAGE_ATTRIBUTES = (
    'JavascriptCanAccessClipboard',
    'JavascriptCanPaste',
    'LocalStorageEnabled',
)
SIGNAL_POLL_MS = 200
INTERRUPT_EXIT_CODE = 130
INTERRUPT_SIGNALS = ('SIGINT', 'SIGTERM', 'SIGBREAK')


def _render_svg_image(renderer, size):
    image = QImage(size, size, QImage.Format.Format_ARGB32_Premultiplied)
    image.fill(Qt.GlobalColor.transparent)
    painter = QPainter(image)
    try:
        painter.setRenderHint(QPainter.RenderHint.Antialiasing, True)
        painter.setRenderHint(QPainter.RenderHint.SmoothPixmapTransform, True)
        renderer.render(painter, QRectF(0, 0, size, size))
    finally:
        painter.end()
    return image


def _render_svg_pixmap(renderer, size):
    return QPixmap.fromImage(_render_svg_image(renderer, size))


def _ensure_windows_ico(svg_path=APP_ICON_PATH, ico_path=WINDOWS_ICO_PATH):
    if sys.platform != 'win32' or not svg_path or not svg_path.is_file():
        return ''
    try:
        if ico_path.is_file() and ico_path.stat().st_mtime >= svg_path.stat().st_mtime:
            return str(ico_path)
    except OSError:
        pass
    try:
        from PySide6.QtSvg import QSvgRenderer
        renderer = QSvgRenderer(str(svg_path))
        if not renderer.isValid():
            return ''
        frames = []
        for size in APP_ICON_SIZES:
            image = _render_svg_image(renderer, size)
            buf = QBuffer()
            if buf.open(QIODevice.OpenModeFlag.WriteOnly):
                try:
                    if image.save(buf, 'PNG'):
                        frames.append((size, bytes(buf.data().data())))
                finally:
                    buf.close()
        ico_bytes = build_ico_bytes(frames)
        if not ico_bytes:
            return ''
        ico_path.parent.mkdir(parents=True, exist_ok=True)
        handle, tmp_path = tempfile.mkstemp(prefix='CombineNotes.', suffix='.ico.tmp', dir=str(ico_path.parent))
        try:
            with os.fdopen(handle, 'wb') as f:
                f.write(ico_bytes)
            os.replace(tmp_path, ico_path)
        except OSError:
            try:
                os.remove(tmp_path)
            except OSError:
                pass
            return ''
        return str(ico_path)
    except Exception:
        return ''


def _windows_relaunch_command():
    exe = Path(sys.executable)
    if exe.name.lower() == 'python.exe':
        pythonw = exe.with_name('pythonw.exe')
        if pythonw.is_file():
            exe = pythonw
    script = PROJECT_ROOT / 'main.py'
    return f'"{exe}" "{script}"'


def _load_app_icon(path=APP_ICON_PATH):
    if not path or not path.is_file():
        return QIcon()
    try:
        from PySide6.QtSvg import QSvgRenderer
        renderer = QSvgRenderer(str(path))
        if renderer.isValid():
            icon = QIcon()
            for size in APP_ICON_SIZES:
                pixmap = _render_svg_pixmap(renderer, size)
                if not pixmap.isNull():
                    icon.addPixmap(pixmap)
            if not icon.isNull():
                return icon
    except Exception:
        pass
    return QIcon(str(path))


def _register_scheme():
    scheme = QWebEngineUrlScheme(QByteArray(APP_SCHEME.encode('ascii')))
    scheme.setSyntax(QWebEngineUrlScheme.Syntax.Host)
    scheme.setFlags(QWebEngineUrlScheme.Flag.SecureScheme | QWebEngineUrlScheme.Flag.CorsEnabled)
    QWebEngineUrlScheme.registerScheme(scheme)


def _load_channel_script():
    resource = QFile(CHANNEL_SCRIPT_RESOURCE)
    if not resource.open(QIODevice.OpenModeFlag.ReadOnly):
        return None
    try:
        return resource.readAll().data()
    finally:
        resource.close()


def _reply(job, mime, data):
    buf = QBuffer(job)
    buf.setData(QByteArray(data))
    buf.open(QIODevice.OpenModeFlag.ReadOnly)
    job.reply(QByteArray(mime.encode('ascii')), buf)


class OfflineRequestInterceptor(QWebEngineUrlRequestInterceptor):
    """Hard-blocks every network request outside app://notes, data:, and blob:."""

    def __init__(self, verbose=False, parent=None):
        super().__init__(parent)
        self._verbose = verbose

    def interceptRequest(self, info):
        url = info.requestUrl()
        if is_allowed_offline_url(url.scheme(), url.host()):
            return
        if self._verbose:
            print(f'[offline-block] Denied request: {url.toString()}', file=sys.stderr)
        info.block(True)


class NotesSchemeHandler(QWebEngineUrlSchemeHandler):
    """Serves GET requests for app://notes/ from pages/ and the active vault."""

    def __init__(self, bridge, parent=None):
        super().__init__(parent)
        self._bridge = bridge
        self._channel_script = _load_channel_script()

    def requestStarted(self, job):
        try:
            self._serve(job)
        except Exception:
            job.fail(QWebEngineUrlRequestJob.Error.RequestFailed)

    def _serve(self, job):
        url = job.requestUrl()
        method = job.requestMethod().data().decode('ascii', 'replace').upper()
        if url.host() != APP_HOST or method != 'GET':
            job.fail(QWebEngineUrlRequestJob.Error.RequestDenied)
            return
        path = url.path()
        if path == CHANNEL_SCRIPT_PATH:
            if self._channel_script is None:
                job.fail(QWebEngineUrlRequestJob.Error.UrlNotFound)
                return
            _reply(job, 'text/javascript', self._channel_script)
            return
        if path.startswith(VAULT_ASSET_PREFIX):
            self._serve_vault_asset(job, path[len(VAULT_ASSET_PREFIX):])
            return
        target = resolve_page_file(path, PAGES_DIR)
        if target is None:
            if path.startswith(OPTIONAL_VENDOR_PREFIX) and path.endswith('.js'):
                _reply(job, 'text/javascript', OPTIONAL_VENDOR_STUB)
                return
            job.fail(QWebEngineUrlRequestJob.Error.UrlNotFound)
            return
        data = read_asset(target)
        if data is None:
            job.fail(QWebEngineUrlRequestJob.Error.UrlNotFound)
            return
        _reply(job, guess_mime(target), data)

    def _serve_vault_asset(self, job, encoded_rel):
        rel_path = unquote(encoded_rel)
        target = self._bridge.vault.resolve_asset(rel_path)
        data = read_asset(target) if target is not None else None
        if data is None:
            job.fail(QWebEngineUrlRequestJob.Error.UrlNotFound)
            return
        _reply(job, guess_mime(target), data)


class NotesPage(QWebEnginePage):
    """Never navigates outside app://notes and never opens external browsers."""

    def __init__(self, profile, bridge, verbose=False, parent=None):
        super().__init__(profile, parent)
        self._bridge = bridge
        self._verbose = verbose

    def acceptNavigationRequest(self, url, navigation_type, is_main_frame):
        if is_allowed_navigation_url(url.scheme(), url.host()):
            return True
        if is_main_frame:
            self._bridge.notify_blocked_link(url.toString())
        return False

    def createWindow(self, window_type):
        return None

    def javaScriptConsoleMessage(self, level, message, line, source):
        if self._verbose or level == QWebEnginePage.JavaScriptConsoleMessageLevel.ErrorMessageLevel:
            print(f'[page] {source}:{line} {message}', file=sys.stderr)


class MainWindow(QMainWindow):
    def __init__(self, profile, bridge, icon=None, ico_path='', verbose=False):
        super().__init__()
        self._ico_path = ico_path
        self._native_identity_applied = False
        self.setWindowTitle(f'{APP_NAME} (Offline)')
        self.resize(*WINDOW_SIZE)
        window_icon = icon if icon is not None else _load_app_icon()
        if not window_icon.isNull():
            self.setWindowIcon(window_icon)
        self._view = QWebEngineView(self)
        self._page = NotesPage(profile, bridge, verbose=verbose, parent=self._view)
        self._channel = QWebChannel(self._page)
        self._channel.registerObject('notesBridge', bridge)
        self._page.setWebChannel(self._channel)
        self._page.titleChanged.connect(self._sync_title)
        self._view.setPage(self._page)
        self.setCentralWidget(self._view)
        self._view.load(QUrl(START_URL))

    def showEvent(self, event):
        super().showEvent(event)
        if self._native_identity_applied:
            return
        self._native_identity_applied = True
        if sys.platform == 'win32':
            apply_windows_window_identity(
                int(self.winId()),
                app_id=APP_USER_MODEL_ID,
                display_name=APP_NAME,
                relaunch_command=_windows_relaunch_command(),
                icon_path=f'{self._ico_path},0' if self._ico_path else '',
            )
        elif sys.platform == 'darwin':
            QTimer.singleShot(0, lambda: apply_macos_menu_bar_title(APP_NAME))

    def _sync_title(self, title):
        clean = title.strip() if isinstance(title, str) else ''
        self.setWindowTitle(clean or f'{APP_NAME} (Offline)')


def _build_profile(parent, bridge, verbose=False):
    profile = QWebEngineProfile(PROFILE_NAME, parent)
    try:
        PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    profile.setPersistentStoragePath(str(PROFILE_DIR / 'storage'))
    profile.setCachePath(str(PROFILE_DIR / 'cache'))
    profile.setHttpCacheType(QWebEngineProfile.HttpCacheType.MemoryHttpCache)
    settings = profile.settings()
    for name in PAGE_ATTRIBUTES:
        attribute = getattr(QWebEngineSettings.WebAttribute, name, None)
        if attribute is not None:
            settings.setAttribute(attribute, True)
    interceptor = OfflineRequestInterceptor(verbose=verbose, parent=profile)
    profile.setUrlRequestInterceptor(interceptor)
    handler = NotesSchemeHandler(bridge, parent=profile)
    profile.installUrlSchemeHandler(QByteArray(APP_SCHEME.encode('ascii')), handler)
    return profile


class _InterruptGuard:
    def __init__(self, app):
        self._app = app
        self.interrupted = False
        self._previous = {}
        self._timer = QTimer(app)
        self._timer.timeout.connect(self._wake)
        self._timer.start(SIGNAL_POLL_MS)
        for name in INTERRUPT_SIGNALS:
            self._install(name)

    def _install(self, name):
        signum = getattr(signal, name, None)
        if signum is None:
            return
        try:
            self._previous[signum] = signal.signal(signum, self._handle)
        except (ValueError, OSError, RuntimeError):
            pass

    def _wake(self):
        pass

    def _handle(self, signum, frame):
        if self.interrupted:
            os._exit(INTERRUPT_EXIT_CODE)
        self.interrupted = True
        self._app.quit()

    def restore(self):
        self._timer.stop()
        for signum, previous in self._previous.items():
            try:
                signal.signal(signum, previous if previous is not None else signal.SIG_DFL)
            except (ValueError, OSError, RuntimeError, TypeError):
                pass
        self._previous.clear()


def _dispose(window):
    if window is None:
        return
    try:
        from shiboken6 import Shiboken
        if Shiboken.isValid(window):
            Shiboken.delete(window)
    except Exception:
        pass


def run_notes(vault_path=None, verbose=False):
    """Launches the completely offline CombineNotes window and blocks until closed."""
    qt_argv = harden_qt_environment(APP_NAME)
    apply_pre_qt_identity(APP_NAME, windows_app_id=APP_USER_MODEL_ID)
    _register_scheme()
    QCoreApplication.setApplicationName(APP_NAME)
    QApplication.setApplicationDisplayName(APP_NAME)
    QApplication.setAttribute(Qt.ApplicationAttribute.AA_ShareOpenGLContexts)
    app = QApplication(qt_argv)
    app.setApplicationName(APP_NAME)
    app.setApplicationDisplayName(APP_NAME)
    app.setDesktopFileName(PROFILE_NAME)
    icon = _load_app_icon()
    if not icon.isNull():
        app.setWindowIcon(icon)
    ico_path = _ensure_windows_ico()

    window_ref = [None]
    bridge = NotesBridge(initial_vault=vault_path, window_getter=lambda: window_ref[0], parent=app)
    guard = None
    try:
        profile = _build_profile(app, bridge, verbose=verbose)
        window = MainWindow(profile, bridge, icon=icon, ico_path=ico_path, verbose=verbose)
        window_ref[0] = window
        window.show()
        guard = _InterruptGuard(app)
        print(
            f'CombineNotes (Offline) open — Vault: {bridge.vault.root}\n'
            'Zero listening sockets. All external network requests are blocked.'
        )
        if guard.interrupted:
            return INTERRUPT_EXIT_CODE
        code = app.exec()
        return INTERRUPT_EXIT_CODE if guard.interrupted else code
    finally:
        _dispose(window_ref[0])
        if guard is not None:
            guard.restore()
