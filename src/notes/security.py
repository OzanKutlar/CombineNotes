"""Offline security policy and Chromium hardening for CombineNotes.

No Qt imports here so every rule can be unit-tested in any Python environment.
"""
import os
import sys
from pathlib import Path

APP_SCHEME = 'app'
APP_HOST = 'notes'
ALLOWED_INLINE_SCHEMES = frozenset(('data', 'blob'))

REMOTE_DEBUG_ENV = 'QTWEBENGINE_REMOTE_DEBUGGING'
CHROMIUM_FLAGS_ENV = 'QTWEBENGINE_CHROMIUM_FLAGS'
REMOTE_DEBUG_MARKER = 'remote-debugging'

# Chromium flags that disable background network services, update checks, and sync.
OFFLINE_CHROMIUM_FLAGS = (
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-domain-reliability',
    '--disable-sync',
    '--no-pings',
)

OPTIONAL_VENDOR_FILES = ('marked.min.js', 'purify.min.js')

STRICT_OFFLINE_CSP = (
    "default-src 'self' app://notes; "
    "script-src 'self' 'unsafe-inline' app://notes; "
    "style-src 'self' 'unsafe-inline' app://notes; "
    "img-src 'self' app://notes data: blob:; "
    "font-src 'self' app://notes data:; "
    "media-src 'self' app://notes; "
    "connect-src 'none'; "
    "frame-src 'none'; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "form-action 'none';"
)


def is_allowed_offline_url(scheme, host=''):
    """Returns True only for in-process app://notes or local inline data/blob URLs."""
    if not isinstance(scheme, str) or not scheme:
        return False
    clean_scheme = scheme.strip().lower()
    if clean_scheme == APP_SCHEME:
        return isinstance(host, str) and host.strip().lower() == APP_HOST
    return clean_scheme in ALLOWED_INLINE_SCHEMES


def is_allowed_navigation_url(scheme, host=''):
    """Returns True only for in-process app://notes and about:blank."""
    if not isinstance(scheme, str) or not scheme:
        return False
    clean_scheme = scheme.strip().lower()
    if clean_scheme == 'about':
        return True
    if clean_scheme == APP_SCHEME:
        return isinstance(host, str) and host.strip().lower() == APP_HOST
    return False


def harden_qt_environment(app_name='CombineNotes'):
    """Removes DevTools debugging knobs and appends offline Chromium flags.

    Returns a sanitized argv list with only the program name so no extra
    command-line flags can reach Chromium.
    """
    os.environ.pop(REMOTE_DEBUG_ENV, None)
    existing = os.environ.get(CHROMIUM_FLAGS_ENV, '').split()
    kept = [flag for flag in existing if REMOTE_DEBUG_MARKER not in flag.lower()]
    for flag in OFFLINE_CHROMIUM_FLAGS:
        if flag not in kept:
            kept.append(flag)
    os.environ[CHROMIUM_FLAGS_ENV] = ' '.join(kept)
    clean_name = str(app_name).strip() if app_name else ''
    return [clean_name or (sys.argv[0] if sys.argv else 'CombineNotes')]


def inspect_vendor_assets(static_dir):
    """Reports which optional local vendor libraries are present."""
    vendor_dir = Path(static_dir) / 'vendor'
    present = []
    missing = []
    for name in OPTIONAL_VENDOR_FILES:
        if (vendor_dir / name).is_file():
            present.append(name)
        else:
            missing.append(name)
    return {'present': present, 'missing': missing}
