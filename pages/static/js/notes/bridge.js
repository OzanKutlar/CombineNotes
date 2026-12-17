/**
 * Socketless QWebChannel RPC client for CombineNotes.
 * Communicates exclusively with Python's NotesBridge in-process.
 */

const CHANNEL_SCRIPT = '/__desktop__/qwebchannel.js';
const READY_TIMEOUT_MS = 15000;
const CALL_TIMEOUT_MS = 30000;

const pending = new Map();
const blockedLinkListeners = new Set();
let requestCounter = 0;
let readyPromise = null;

function nextRequestId() {
    requestCounter = (requestCounter + 1) % 1000000000;
    return 'cn_' + Date.now().toString(36) + '_' + requestCounter.toString(36);
}

function onBridgeResponse(requestId, payloadJson) {
    const entry = pending.get(requestId);
    if (!entry) return;
    pending.delete(requestId);
    clearTimeout(entry.timer);
    try {
        const parsed = JSON.parse(payloadJson || '{}');
        if (parsed.ok) {
            entry.resolve(parsed.data);
        } else {
            entry.reject(new Error(parsed.error || 'Vault operation failed'));
        }
    } catch (err) {
        entry.reject(new Error('Invalid bridge response: ' + err.message));
    }
}

function onExternalLinkBlocked(url) {
    blockedLinkListeners.forEach(fn => {
        try {
            fn(url);
        } catch (err) {
            console.error('Blocked-link listener failed', err);
        }
    });
}

export function initBridge() {
    if (readyPromise) return readyPromise;
    readyPromise = new Promise((resolve, reject) => {
        const transport = window.qt && window.qt.webChannelTransport;
        if (!transport) {
            reject(new Error('CombineNotes must be launched via Python desktop mode (python main.py).'));
            return;
        }
        const timer = setTimeout(() => {
            reject(new Error('Timed out waiting for offline desktop bridge.'));
        }, READY_TIMEOUT_MS);

        const script = document.createElement('script');
        script.src = CHANNEL_SCRIPT;
        script.onerror = () => {
            clearTimeout(timer);
            reject(new Error('Could not load Qt WebChannel script.'));
        };
        script.onload = () => {
            try {
                new window.QWebChannel(transport, (channel) => {
                    clearTimeout(timer);
                    const obj = channel.objects.notesBridge;
                    if (!obj) {
                        reject(new Error('notesBridge object is missing from QWebChannel.'));
                        return;
                    }
                    obj.response.connect(onBridgeResponse);
                    obj.externalLinkBlocked.connect(onExternalLinkBlocked);
                    resolve(obj);
                });
            } catch (err) {
                clearTimeout(timer);
                reject(err);
            }
        };
        document.head.appendChild(script);
    });
    return readyPromise;
}

export async function callBridge(method, params) {
    const bridge = await initBridge();
    const id = nextRequestId();
    const json = JSON.stringify(params || {});
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error('Bridge request timed out: ' + method));
        }, CALL_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        try {
            bridge.call(id, method, json);
        } catch (err) {
            clearTimeout(timer);
            pending.delete(id);
            reject(err);
        }
    });
}

export function onBlockedExternalLink(listener) {
    if (typeof listener === 'function') {
        blockedLinkListeners.add(listener);
    }
}
