// ponytail: Firefox has no chrome.sidePanel; manifest sidebar_action opens the panel on action click there.
chrome.sidePanel?.setPanelBehavior({openPanelOnActionClick: true})?.catch(() => {});

// One click at a time: an attach that lands while the previous session is still attached or
// still detaching fails with "Another debugger is already attached" and the click is dropped.
// With no configured think/move delay the content-script dispatches clicks back to back.
let click_queue = Promise.resolve();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.from !== 'popup' || !msg.debuggerClick) return;
    const click = click_queue.then(() => dispatch_debugger_click(msg.debuggerClick, sendResponse));
    click_queue = click.catch(() => {}); // a failed click must not block the ones behind it
    return true; // async sendResponse
});

async function dispatch_debugger_click({tabId, x, y}, sendResponse) {
    if (!Number.isInteger(tabId) || !Number.isFinite(x) || !Number.isFinite(y)) {
        sendResponse({ok: false, error: 'bad debugger click'});
        return;
    }
    const debugee = {tabId};
    try {
        await debugger_call('attach', debugee, '1.3');
    } catch (e) {
        // A failed attach means this session (if any) belongs to DevTools: detaching here
        // closed it, and showed the "Mephisto started debugging" bar with no panel behind it.
        sendResponse({ok: false, error: e.message});
        return;
    }
    try {
        await debugger_call('sendCommand', debugee, 'Input.dispatchMouseEvent', {type: 'mousePressed', button: 'left', clickCount: 1, x, y});
        try {
            await debugger_call('sendCommand', debugee, 'Input.dispatchMouseEvent', {type: 'mouseReleased', button: 'left', clickCount: 1, x, y});
        } catch (e) {
            // A page that navigates between the two halves leaves the button held down: drop
            // the press too, or every later click arrives with a button that never went up.
            await debugger_call('sendCommand', debugee, 'Input.dispatchMouseEvent', {type: 'mouseReleased', button: 'left', clickCount: 1, x, y}).catch(() => {});
            throw e;
        }
        sendResponse({ok: true});
    } catch (e) {
        sendResponse({ok: false, error: e.message});
    } finally {
        // ponytail: only detach what we attached; DevTools' own session must survive.
        await debugger_call('detach', debugee).catch(() => {});
    }
}

function debugger_call(method, debugee, ...args) {
    return new Promise((resolve, reject) => {
        chrome.debugger[method](debugee, ...args, result => {
            const err = chrome.runtime.lastError;
            err ? reject(new Error(err.message)) : resolve(result);
        });
    });
}
