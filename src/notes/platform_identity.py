"""Zero-dependency native OS app identity helpers for CombineNotes.

No Qt and no network libraries are imported here so pure helpers can be
unit-tested on any platform. All OS calls are defensive and require zero
elevated or system-level permissions.
"""
import ctypes
import struct
import sys

MAX_ICO_FRAMES = 16
MAX_ICO_DIM = 256
PR_SET_NAME = 15
MAX_LINUX_COMM_BYTES = 15
VT_LPWSTR = 31

# Windows Shell property store identifiers (propsys.h / propkey.h).
_IID_IPROPERTYSTORE_DATA = (0x886D8EEB, 0x8CF2, 0x4446, (0x8D, 0x02, 0xCD, 0xBA, 0x1D, 0xBD, 0xCF, 0x99))
_PKEY_APPUSERMODEL_FMTID = (0x9F4C2855, 0x9F79, 0x4B39, (0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3))
_PID_RELAUNCH_COMMAND = 2
_PID_RELAUNCH_ICON = 3
_PID_RELAUNCH_DISPLAY_NAME = 4
_PID_APPUSERMODEL_ID = 5


def build_ico_bytes(png_frames):
    """Packs (size, png_bytes) pairs into a multi-resolution Windows ICO buffer."""
    if not png_frames:
        return b''
    valid = []
    for item in png_frames:
        if len(valid) >= MAX_ICO_FRAMES:
            break
        if not isinstance(item, (tuple, list)) or len(item) != 2:
            continue
        size, data = item
        if not isinstance(size, int) or size < 1 or size > MAX_ICO_DIM:
            continue
        if not isinstance(data, (bytes, bytearray)) or not data:
            continue
        valid.append((size, bytes(data)))
    if not valid:
        return b''

    header = struct.pack('<HHH', 0, 1, len(valid))
    offset = 6 + (16 * len(valid))
    entries = []
    payloads = []
    for size, data in valid:
        dim = 0 if size >= MAX_ICO_DIM else size
        entries.append(struct.pack('<BBBBHHII', dim, dim, 0, 0, 1, 32, len(data), offset))
        payloads.append(data)
        offset += len(data)
    return header + b''.join(entries) + b''.join(payloads)


def apply_windows_app_id(app_id):
    """Sets the Windows taskbar AppUserModelID for the current process."""
    if sys.platform != 'win32' or not isinstance(app_id, str) or not app_id.strip():
        return False
    try:
        hr = ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(app_id.strip())
        return hr == 0
    except (AttributeError, OSError):
        return False


def _make_guid(data1, data2, data3, data4):
    class GUID(ctypes.Structure):
        _fields_ = [
            ('Data1', ctypes.c_uint32),
            ('Data2', ctypes.c_uint16),
            ('Data3', ctypes.c_uint16),
            ('Data4', ctypes.c_ubyte * 8),
        ]

    return GUID, GUID(data1, data2, data3, (ctypes.c_ubyte * 8)(*data4))


def apply_windows_window_identity(hwnd, app_id, display_name, relaunch_command='', icon_path=''):
    """Sets Shell IPropertyStore relaunch metadata on a Windows top-level HWND."""
    if sys.platform != 'win32' or not hwnd:
        return False
    try:
        hwnd_val = int(hwnd)
    except (TypeError, ValueError):
        return False
    if hwnd_val <= 0:
        return False

    guid_cls, iid_store = _make_guid(*_IID_IPROPERTYSTORE_DATA)
    _, fmtid_aumid = _make_guid(*_PKEY_APPUSERMODEL_FMTID)

    class PROPERTYKEY(ctypes.Structure):
        _fields_ = [('fmtid', guid_cls), ('pid', ctypes.c_uint32)]

    class PROPVARIANT(ctypes.Structure):
        _fields_ = [
            ('vt', ctypes.c_uint16),
            ('wReserved1', ctypes.c_uint16),
            ('wReserved2', ctypes.c_uint16),
            ('wReserved3', ctypes.c_uint16),
            ('pwszVal', ctypes.c_wchar_p),
            ('padding', ctypes.c_void_p),
        ]

    store_ptr = ctypes.c_void_p()
    try:
        shell32 = ctypes.windll.shell32
        get_store = shell32.SHGetPropertyStoreForWindow
        get_store.argtypes = [ctypes.c_void_p, ctypes.POINTER(guid_cls), ctypes.POINTER(ctypes.c_void_p)]
        get_store.restype = ctypes.c_long
        hr = get_store(ctypes.c_void_p(hwnd_val), ctypes.byref(iid_store), ctypes.byref(store_ptr))
        if hr != 0 or not store_ptr.value:
            return False
    except (AttributeError, OSError):
        return False

    try:
        vtable = ctypes.cast(store_ptr, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
        release_fn = ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(vtable[2])
        set_value_fn = ctypes.WINFUNCTYPE(
            ctypes.c_long,
            ctypes.c_void_p,
            ctypes.POINTER(PROPERTYKEY),
            ctypes.POINTER(PROPVARIANT),
        )(vtable[6])
        commit_fn = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p)(vtable[7])
    except (AttributeError, OSError, ValueError):
        return False

    try:
        props = [
            (_PID_APPUSERMODEL_ID, app_id),
            (_PID_RELAUNCH_DISPLAY_NAME, display_name),
            (_PID_RELAUNCH_COMMAND, relaunch_command),
            (_PID_RELAUNCH_ICON, icon_path),
        ]
        for pid, value in props:
            if not isinstance(value, str) or not value.strip():
                continue
            key = PROPERTYKEY(fmtid_aumid, pid)
            buf = ctypes.create_unicode_buffer(value.strip())
            pv = PROPVARIANT()
            pv.vt = VT_LPWSTR
            pv.pwszVal = ctypes.cast(buf, ctypes.c_wchar_p)
            set_value_fn(store_ptr, ctypes.byref(key), ctypes.byref(pv))
        commit_fn(store_ptr)
        return True
    except (OSError, ValueError):
        return False
    finally:
        try:
            release_fn(store_ptr)
        except (OSError, ValueError):
            pass


def _load_objc_runtime(load_appkit=False):
    """Loads libobjc + Foundation (and optionally AppKit) with ARM64-safe prototypes."""
    objc = ctypes.CDLL('/usr/lib/libobjc.A.dylib')
    ctypes.CDLL('/System/Library/Frameworks/Foundation.framework/Foundation')
    if load_appkit:
        ctypes.CDLL('/System/Library/Frameworks/AppKit.framework/AppKit')

    objc.objc_getClass.argtypes = [ctypes.c_char_p]
    objc.objc_getClass.restype = ctypes.c_void_p
    objc.sel_registerName.argtypes = [ctypes.c_char_p]
    objc.sel_registerName.restype = ctypes.c_void_p

    addr = ctypes.cast(objc.objc_msgSend, ctypes.c_void_p).value
    msg_id_0 = ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)(addr)
    msg_id_cstr = ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_char_p)(addr)
    msg_id_long = ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ssize_t)(addr)
    msg_long_0 = ctypes.CFUNCTYPE(ctypes.c_ssize_t, ctypes.c_void_p, ctypes.c_void_p)(addr)
    msg_bool_sel = ctypes.CFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)(addr)
    msg_void_0 = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_void_p)(addr)
    msg_void_id = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)(addr)
    msg_void_id_id = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)(addr)

    ns_string_cls = objc.objc_getClass(b'NSString')
    sel_utf8 = objc.sel_registerName(b'stringWithUTF8String:')

    def ns_str(text):
        if not ns_string_cls:
            return None
        return msg_id_cstr(ns_string_cls, sel_utf8, text.encode('utf-8'))

    return {
        'cls': objc.objc_getClass,
        'sel': objc.sel_registerName,
        'ns_str': ns_str,
        'id_0': msg_id_0,
        'id_long': msg_id_long,
        'long_0': msg_long_0,
        'bool_sel': msg_bool_sel,
        'void_0': msg_void_0,
        'void_id': msg_void_id,
        'void_id_id': msg_void_id_id,
    }


def apply_macos_app_name(app_name):
    """Updates macOS NSBundle infoDictionary and NSProcessInfo name before Qt starts."""
    if sys.platform != 'darwin' or not isinstance(app_name, str) or not app_name.strip():
        return False
    clean_name = app_name.strip()
    pool = None
    rt = None
    try:
        rt = _load_objc_runtime(load_appkit=False)
        pool_cls = rt['cls'](b'NSAutoreleasePool')
        if pool_cls:
            pool = rt['id_0'](rt['id_0'](pool_cls, rt['sel'](b'alloc')), rt['sel'](b'init'))

        ns_name = rt['ns_str'](clean_name)
        if not ns_name:
            return False

        updated = False
        sel_responds = rt['sel'](b'respondsToSelector:')
        sel_set_obj = rt['sel'](b'setObject:forKey:')

        bundle_cls = rt['cls'](b'NSBundle')
        if bundle_cls:
            main_bundle = rt['id_0'](bundle_cls, rt['sel'](b'mainBundle'))
            info = rt['id_0'](main_bundle, rt['sel'](b'infoDictionary')) if main_bundle else None
            if info and rt['bool_sel'](info, sel_responds, sel_set_obj):
                for key_name in ('CFBundleName', 'CFBundleDisplayName'):
                    ns_key = rt['ns_str'](key_name)
                    if ns_key:
                        rt['void_id_id'](info, sel_set_obj, ns_name, ns_key)
                        updated = True

        proc_cls = rt['cls'](b'NSProcessInfo')
        sel_set_proc = rt['sel'](b'setProcessName:')
        if proc_cls:
            proc = rt['id_0'](proc_cls, rt['sel'](b'processInfo'))
            if proc and rt['bool_sel'](proc, sel_responds, sel_set_proc):
                rt['void_id'](proc, sel_set_proc, ns_name)
                updated = True

        return updated
    except (AttributeError, OSError, ValueError):
        return False
    finally:
        if pool and rt:
            try:
                rt['void_0'](pool, rt['sel'](b'drain'))
            except (OSError, ValueError):
                pass


def apply_macos_menu_bar_title(app_name):
    """Syncs the Cocoa top-left application menu title after QApplication initializes."""
    if sys.platform != 'darwin' or not isinstance(app_name, str) or not app_name.strip():
        return False
    clean_name = app_name.strip()
    pool = None
    rt = None
    try:
        rt = _load_objc_runtime(load_appkit=True)
        pool_cls = rt['cls'](b'NSAutoreleasePool')
        if pool_cls:
            pool = rt['id_0'](rt['id_0'](pool_cls, rt['sel'](b'alloc')), rt['sel'](b'init'))

        ns_app_cls = rt['cls'](b'NSApplication')
        if not ns_app_cls:
            return False
        ns_app = rt['id_0'](ns_app_cls, rt['sel'](b'sharedApplication'))
        main_menu = rt['id_0'](ns_app, rt['sel'](b'mainMenu')) if ns_app else None
        if not main_menu:
            return False
        if rt['long_0'](main_menu, rt['sel'](b'numberOfItems')) <= 0:
            return False

        app_item = rt['id_long'](main_menu, rt['sel'](b'itemAtIndex:'), 0)
        ns_name = rt['ns_str'](clean_name)
        if not app_item or not ns_name:
            return False

        sel_set_title = rt['sel'](b'setTitle:')
        rt['void_id'](app_item, sel_set_title, ns_name)
        submenu = rt['id_0'](app_item, rt['sel'](b'submenu'))
        if submenu:
            rt['void_id'](submenu, sel_set_title, ns_name)
        return True
    except (AttributeError, OSError, ValueError):
        return False
    finally:
        if pool and rt:
            try:
                rt['void_0'](pool, rt['sel'](b'drain'))
            except (OSError, ValueError):
                pass


def apply_linux_process_name(app_name):
    """Sets the Linux kernel thread/process name via prctl(PR_SET_NAME)."""
    if not sys.platform.startswith('linux') or not isinstance(app_name, str) or not app_name.strip():
        return False
    try:
        libc = ctypes.CDLL('libc.so.6')
        encoded = app_name.strip().encode('utf-8')[:MAX_LINUX_COMM_BYTES]
        buf = ctypes.create_string_buffer(encoded)
        return libc.prctl(PR_SET_NAME, ctypes.byref(buf), 0, 0, 0) == 0
    except (AttributeError, OSError):
        return False


def apply_pre_qt_identity(app_name, windows_app_id=''):
    """Applies OS-native application naming before QApplication is constructed."""
    if sys.platform == 'win32':
        return apply_windows_app_id(windows_app_id)
    if sys.platform == 'darwin':
        return apply_macos_app_name(app_name)
    if sys.platform.startswith('linux'):
        return apply_linux_process_name(app_name)
    return False
