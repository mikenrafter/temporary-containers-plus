import { expect, sinon, loadBackground } from './setup';

const caller = 'containmarks@example.test';
const encoded = 'https://example.com/article#cm:bookmarktoken:0';
const destination = 'https://example.com/article';
const route = { version: 1, action: 'route', url: destination, cookieStoreId: 'firefox-container-2' };
const source = { id: 41, windowId: 3, index: 0, url: encoded, cookieStoreId: 'firefox-default', active: true };
const request = (tabId = 41, requestId = 'source-request', url = destination): any => ({
  tabId,
  requestId,
  url,
  type: 'main_frame',
  frameId: 0,
  parentFrameId: -1,
  method: 'GET',
  timeStamp: 1,
});

async function harness(approvedExtensionIds = [caller]) {
  const bg = await loadBackground({ preferences: { cooperation: { approvedExtensionIds } } });
  bg.browser.tabs.get.callsFake(async (id: number) =>
    id === 41
      ? { ...source }
      : {
          id,
          windowId: 3,
          index: 1,
          url: 'about:blank',
          cookieStoreId: 'firefox-container-2',
        }
  );
  bg.browser.contextualIdentities.get.resolves({ cookieStoreId: 'firefox-container-2', name: 'Work' });
  bg.browser.tabs.create.resolves({ id: 42, windowId: 3, index: 0, url: 'about:blank', cookieStoreId: 'firefox-container-2' });
  bg.browser.tabs.update.resolves({ id: 42, windowId: 3, index: 0, url: destination, cookieStoreId: 'firefox-container-2' });
  bg.browser.runtime.sendMessage.resolves(route);
  bg.browser.runtime.getURL.callsFake((path: string) => `moz-extension://tc/${path}`);
  bg.browser.management.get.resolves({ id: caller, name: 'ContainMarks', type: 'extension', enabled: true });
  const isolate = sinon.stub(bg.tmp.isolation, 'maybeIsolate').resolves({ cancel: true });
  bg.helper.resetHistory();
  return { ...bg, isolate };
}

describe('approved navigation cooperation', () => {
  afterEach(() => sinon.clock?.restore());

  // WHY: CLAIM(cooperation-authorization); installation or a body field must not grant routing authority.
  // catches: trusting message.senderId, or defaulting every installed add-on to approved.
  it('denies by default and authenticates the capability query with browser sender.id', async () => {
    const { tmp } = await loadBackground();
    const external = tmp.runtime.onMessageExternal.bind(tmp.runtime) as any;
    expect(await external({ method: 'getCooperationCapabilities', version: 1, senderId: caller }, { id: 'attacker@test' })).to.deep.equal({
      version: 1,
      approved: false,
    });
    (tmp.storage.local.preferences as any).cooperation = { approvedExtensionIds: [caller] };
    expect(await external({ method: 'getCooperationCapabilities', version: 1 }, { id: caller })).to.deep.equal({
      version: 1,
      approved: true,
    });
    expect(await external({ method: 'getCooperationCapabilities', version: 99 }, { id: caller })).to.deep.equal({
      version: 1,
      approved: false,
    });
    expect(await external({ method: 'getCooperationCapabilities', version: 1, senderId: caller }, {})).to.deep.equal({
      version: 1,
      approved: false,
    });
  });

  // WHY: CLAIM(cooperation-authorization); opening a named request must never approve it or trust body identity.
  it('opens and reuses a review for the installed sender without granting approval', async () => {
    const bg = await harness([]);
    bg.browser.management.get.resolves({ id: caller, name: 'ContainMarks', type: 'extension', enabled: true });
    const external = bg.tmp.runtime.onMessageExternal.bind(bg.tmp.runtime) as any;
    const ask = { method: 'requestCooperation', version: 1, name: 'Forged name', extensionId: 'attacker@test' };
    expect(await external(ask, { id: caller })).to.deep.equal({ version: 1, approved: false });
    expect(bg.browser.management.get.firstCall.args).to.deep.equal([caller]);
    expect(bg.browser.tabs.create.firstCall.args[0].url).to.equal(
      bg.browser.runtime.getURL(`cooperation.html?cooperation=${encodeURIComponent(caller)}`)
    );
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([]);
    bg.browser.tabs.get.resolves({ id: 42, url: bg.browser.runtime.getURL(`cooperation.html?cooperation=${encodeURIComponent(caller)}`) });
    await external(ask, { id: caller });
    expect(bg.browser.tabs.create.callCount).to.equal(1);
    expect(bg.browser.tabs.update.firstCall.args[0]).to.equal(42);
    bg.browser.management.get.resolves({ id: caller, name: 'ContainMarks', type: 'extension', enabled: false });
    expect(await external(ask, { id: caller })).to.deep.equal({ version: 1, approved: false });
    expect(bg.browser.tabs.create.callCount).to.equal(1);
    expect(await external(ask, {})).to.deep.equal({ version: 1, approved: false });
  });

  // WHY: CLAIM(cooperation-cancel); no TC recreation may race the callback, including stripped HTTP fragments.
  // catches: returning boolean precedence (allow), using webRequest.url as the complete bookmark URL, removing source first.
  it('resolves a full bookmark URL before isolation and cancels only after installing the destination', async () => {
    const bg = await harness();
    const result = await bg.tmp.request.handleRequest(request());
    expect(result).to.deep.equal({ cancel: true });
    expect(bg.browser.runtime.sendMessage.firstCall.args).to.deep.equal([
      caller,
      {
        method: 'resolveCooperativeNavigation',
        version: 1,
        request: { requestId: 'source-request', tabId: 41, url: encoded },
      },
    ]);
    expect(bg.isolate.callCount).to.equal(0);
    expect(bg.browser.tabs.create.callCount).to.equal(1);
    expect(bg.browser.tabs.create.firstCall.args[0]).to.include({ cookieStoreId: 'firefox-container-2', url: 'about:blank' });
    expect(bg.browser.tabs.update.firstCall.args).to.deep.equal([42, { url: destination }]);
    expect(bg.browser.tabs.remove.firstCall.args).to.deep.equal([41]);
    expect(bg.browser.tabs.create.calledBefore(bg.browser.tabs.update)).to.equal(true);
    expect(bg.browser.tabs.update.calledBefore(bg.browser.tabs.remove)).to.equal(true);
    expect(bg.browser.runtime.sendMessage.lastCall.args).to.deep.equal([
      caller,
      {
        method: 'cooperativeNavigationCompleted',
        version: 1,
        requestId: 'source-request',
        tabId: 41,
        destinationTabId: 42,
      },
    ]);
  });

  // WHY: CLAIM(cooperation-scope); approval applies to one replacement, never another tab or later navigation.
  // catches: a global pause, marking the whole destination container clean, leaving a permanent tab-ID exemption.
  it('exempts destination request redirects but isolates unrelated tabs and later requests', async () => {
    const bg = await harness();
    await bg.tmp.request.handleRequest(request());
    bg.browser.runtime.sendMessage.resolves({ version: 1, action: 'pass' });
    bg.isolate.resetHistory();
    await bg.tmp.request.handleRequest(request(42, 'target-request'));
    await bg.tmp.request.handleRequest(request(42, 'target-request', 'https://example.com/redirect'));
    expect(bg.isolate.callCount).to.equal(0);
    await bg.tmp.request.handleRequest(request(77, 'unrelated'));
    await bg.tmp.request.handleRequest(request(42, 'later'));
    expect(bg.isolate.callCount).to.equal(2);
    expect(bg.isolate.firstCall.args[0].request.tabId).to.equal(77);
    expect(bg.isolate.secondCall.args[0].request.requestId).to.equal('later');
  });

  // WHY: CLAIM(cooperation-cancel); duplicate events while classification is pending must share one operation.
  // catches: deduplicating only after tabs.create, or treating timeout as permission to retry effectful work.
  it('shares an in-flight source request and does not duplicate a route when completion delivery fails', async () => {
    const bg = await harness();
    let release!: (value: unknown) => void;
    bg.browser.runtime.sendMessage.callsFake((_id: string, message: any) =>
      message.method === 'resolveCooperativeNavigation'
        ? new Promise(resolve => {
            release = resolve;
          })
        : Promise.reject(new Error('caller unloaded'))
    );
    const first = bg.tmp.request.handleRequest(request());
    const second = bg.tmp.request.handleRequest(request());
    for (let i = 0; i < 12; i++) await Promise.resolve();
    expect(bg.browser.runtime.sendMessage.callCount).to.equal(1);
    release(route);
    expect(await first).to.deep.equal({ cancel: true });
    expect(await second).to.deep.equal({ cancel: true });
    expect(bg.browser.tabs.create.callCount).to.equal(1);
    expect(bg.browser.tabs.remove.callCount).to.equal(1);
  });

  // WHY: CLAIM(cooperation-authorization); invalid or revoked cooperation cannot silently load an encoded bookmark.
  // catches: accepting any truthy callback object or checking approval only at startup.
  it('rejects invalid destinations, callback failures, revoked approval and stale source navigation', async () => {
    for (const failure of ['url', 'store', 'reject', 'revoke', 'stale'] as const) {
      const bg = await harness();
      bg.browser.runtime.sendMessage.callsFake(async () => {
        if (failure === 'reject') throw new Error('unloaded');
        if (failure === 'revoke') (bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds = [];
        if (failure === 'stale') bg.browser.tabs.get.resolves({ ...source, url: 'https://different.example/' });
        return {
          ...route,
          ...(failure === 'url' ? { url: 'javascript:alert(1)' } : {}),
          ...(failure === 'store' ? { cookieStoreId: 'missing-store' } : {}),
        };
      });
      if (failure === 'store') bg.browser.contextualIdentities.get.rejects(new Error('missing'));
      const result = await bg.tmp.request.handleRequest(request());
      expect(result, failure).to.deep.equal({ cancel: true });
      expect(bg.browser.tabs.create.callCount, failure).to.equal(0);
      expect(bg.browser.tabs.remove.callCount, failure).to.equal(0);
      expect(bg.isolate.callCount, failure).to.equal(failure === 'stale' ? 1 : 0);
      bg.clock.restore();
    }
  });

  // WHY: CLAIM(cooperation-cancel); a nonresponding add-on cannot hang the browser request forever.
  // catches: awaiting callback without a deadline or acting on its late route response.
  it('cancels after the 500ms callback deadline and ignores a late route', async () => {
    const bg = await harness();
    let release!: (value: unknown) => void;
    bg.browser.runtime.sendMessage.returns(
      new Promise(resolve => {
        release = resolve;
      })
    );
    const pending = bg.tmp.request.handleRequest(request());
    await bg.clock.tickAsync(501);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled, 'callback deadline settles the request').to.equal(true);
    expect(bg.isolate.callCount).to.equal(0);
    expect(await pending).to.deep.equal({ cancel: true });
    release(route);
    await bg.clock.tickAsync(1);
    expect(bg.browser.tabs.create.callCount).to.equal(0);
  });

  // WHY: CLAIM(cooperation-cancel); once an operation has started, update failure must not destroy source or replay legacy creation.
  // catches: remove-first execution, default-container fallback after an indeterminate create/update.
  it('retains source on destination navigation failure and never creates a fallback', async () => {
    const bg = await harness();
    bg.browser.tabs.update.rejects(new Error('navigation failed'));
    expect(await bg.tmp.request.handleRequest(request())).to.deep.equal({ cancel: true });
    expect(bg.browser.tabs.create.callCount).to.equal(1);
    expect(bg.browser.tabs.remove.getCalls().some(call => call.args[0] === 41)).to.equal(false);
    expect(bg.browser.runtime.sendMessage.getCalls().some(call => call.args[1]?.method === 'cooperativeNavigationCompleted')).to.equal(
      false
    );
  });
  // WHY: CLAIM(cooperation-cancel); a duplicated explicit pass still obeys normal isolation.
  it('applies normal policy to both overlapping pass callbacks', async () => {
    const bg = await harness();
    bg.browser.runtime.sendMessage.resolves({ version: 1, action: 'pass' });
    const results = await Promise.all([bg.tmp.request.handleRequest(request()), bg.tmp.request.handleRequest(request())]);
    expect(results).to.deep.equal([{ cancel: true }, { cancel: true }]);
    expect(bg.isolate.callCount).to.equal(2);
    expect(bg.browser.tabs.create.callCount).to.equal(0);
  });

  // WHY: CLAIM(cooperation-cancel); creation yielding cannot authorize deletion of a newer source.
  it('discards a blank destination when source changes or approval is revoked during create', async () => {
    for (const change of ['stale', 'revoke']) {
      const bg = await harness();
      bg.browser.tabs.create.callsFake(async () => {
        if (change === 'stale') bg.browser.tabs.get.resolves({ ...source, url: 'https://new.example/' });
        else (bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds = [];
        return { id: 42, windowId: 3, index: 0, url: 'about:blank', cookieStoreId: 'firefox-container-2' };
      });
      expect(await bg.tmp.request.handleRequest(request())).to.deep.equal({ cancel: true });
      expect(bg.browser.tabs.update.callCount).to.equal(0);
      expect(bg.browser.tabs.remove.getCalls().map(call => call.args[0])).to.deep.equal([42]);
      bg.clock.restore();
    }
  });

  // WHY: CLAIM(cooperation-lifecycle); S1 an approval outlives the extension, but ordinary isolation must not.
  // catches: calling a disabled/uninstalled caller and canceling every navigation on the rejection.
  it('applies normal policy when the approved extension is disabled or gone, and still fails closed when it is enabled but silent', async () => {
    for (const state of ['disabled', 'absent'] as const) {
      const bg = await harness();
      if (state === 'disabled') bg.browser.management.get.resolves({ id: caller, type: 'extension', enabled: false });
      else bg.browser.management.get.rejects(new Error('No such addon'));
      bg.browser.runtime.sendMessage.rejects(new Error('Receiving end does not exist'));
      expect(await bg.tmp.request.handleRequest(request()), state).to.deep.equal({ cancel: true });
      expect(bg.isolate.callCount, state).to.equal(1);
      expect(
        bg.browser.runtime.sendMessage.getCalls().filter((call: any) => call.args[1]?.method === 'resolveCooperativeNavigation'),
        state
      ).to.have.length(0);
      expect(bg.browser.browserAction.setBadgeText.getCalls().some((call: any) => call.args[0]?.text === '!'), state).to.equal(false);
      bg.clock.restore();
    }
    const bg = await harness();
    bg.browser.runtime.sendMessage.rejects(new Error('Receiving end does not exist'));
    expect(await bg.tmp.request.handleRequest(request())).to.deep.equal({ cancel: true });
    expect(bg.isolate.callCount).to.equal(0);
    bg.clock.restore();
  });

  // WHY: CLAIM(cooperation-compat); S4 the cooperative temporary container follows the same naming and history prefs as legacy.
  // catches: naming from about:blank (empty %domain%) and dropping deletesHistory.
  it('creates the cooperative temporary container from the route URL with the owner history preference', async () => {
    const bg = await harness();
    bg.browser.runtime.sendMessage.resolves({ ...route, cookieStoreId: 'temporary', url: `${destination}#section` });
    (bg.tmp.storage.local.preferences as any).deletesHistory.automaticMode = 'automatic';
    (bg.tmp.storage.local.preferences as any).container.namePrefix = 'tmp-%domain%-';
    const make = sinon.spy(bg.tmp.container, 'createTempContainer');
    const tab = sinon.spy(bg.tmp.container, 'createTab');
    bg.browser.contextualIdentities.create.callsFake(async (details: any) => ({ ...details, cookieStoreId: 'firefox-container-9' }));
    expect(await bg.tmp.request.handleRequest(request())).to.deep.equal({ cancel: true });
    expect(make.firstCall.args[0]).to.include({ url: `${destination}#section`, deletesHistory: true });
    expect(bg.browser.contextualIdentities.create.firstCall.args[0].name).to.include('example.com');
    expect(tab.firstCall.args[0].contextualIdentity.cookieStoreId).to.equal('firefox-container-9');
    expect(bg.browser.tabs.create.firstCall.args[0]).to.include({ url: 'about:blank', cookieStoreId: 'firefox-container-9', windowId: 3, active: true });
    expect(bg.browser.tabs.create.callCount).to.equal(1);
    expect(bg.isolate.callCount).to.equal(0);
    bg.clock.restore();
  });

  const prefsOf = (bg: any) => JSON.parse(JSON.stringify(bg.tmp.storage.local.preferences));
  const stateChanges = (bg: any) =>
    bg.browser.runtime.sendMessage
      .getCalls()
      .filter((call: any) => call.args[1]?.method === 'cooperationStateChanged')
      .map((call: any) => [call.args[0], call.args[1].approved]);

  // WHY: CLAIM(cooperation-ownership); S5 a stale whole-options save must not erase a newer approval.
  // catches: options page overwriting cooperation from its load-time snapshot.
  it('keeps the stored approval on ordinary saves and changes it only with the explicit flag', async () => {
    const bg = await harness([]);
    const stale = prefsOf(bg);
    (bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds = [caller];
    const send = (payload: any) => bg.tmp.runtime.onMessage({ method: 'savePreferences', payload } as any, {} as any);
    stale.contextMenu = !stale.contextMenu;
    await send({ preferences: stale });
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([caller]);
    expect((bg.tmp.storage.local.preferences as any).contextMenu).to.equal(stale.contextMenu);
    expect(stateChanges(bg)).to.deep.equal([]);
    await send({ preferences: { ...prefsOf(bg), cooperation: { approvedExtensionIds: [] } }, cooperationChange: true });
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([]);
    expect(stateChanges(bg)).to.deep.equal([[caller, false]]);
    await send({ preferences: { ...prefsOf(bg), cooperation: { approvedExtensionIds: [caller] } }, cooperationChange: true });
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([caller]);
    expect(stateChanges(bg)).to.deep.equal([[caller, false], [caller, true]]);
    bg.clock.restore();
  });

  // WHY: CLAIM(cooperation-ownership); managed policy stays authoritative for an explicit cooperation change.
  it('rejects a flagged cooperation change when managed storage locks it, and ignores it when unflagged', async () => {
    const bg = await harness([]);
    (bg.tmp.storage.managedStorage as any).isManaged = true;
    (bg.tmp.storage.managedStorage as any).lockedSettings = ['cooperation.approvedExtensionIds'];
    const send = (payload: any) => bg.tmp.runtime.onMessage({ method: 'savePreferences', payload } as any, {} as any);
    const changed = { ...prefsOf(bg), cooperation: { approvedExtensionIds: [caller] } };
    let error: any;
    try {
      await send({ preferences: changed, cooperationChange: true });
    } catch (e) {
      error = e;
    }
    expect(error, 'flagged change to a locked setting').to.be.instanceOf(Error);
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([]);
    await send({ preferences: changed });
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([]);
    bg.clock.restore();
  });

  // WHY: CLAIM(cooperation-state-sync); S2 import and reset change approvals, so the caller must be told like a save does.
  // catches: a backup import or reset leaving the caller's cached approval stale; notifying on unrelated settings.
  it('notifies only callers whose approval changed, on import and on reset', async () => {
    const bg = await harness([]);
    const imported = prefsOf(bg);
    imported.cooperation = { approvedExtensionIds: [caller] };
    await bg.tmp.runtime.onMessage({ method: 'importPreferences', payload: { preferences: imported, previousVersion: '0.0.1' } } as any, {} as any);
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([caller]);
    expect(stateChanges(bg)).to.deep.equal([[caller, true]]);
    await bg.tmp.runtime.onMessage({ method: 'importPreferences', payload: { preferences: prefsOf(bg), previousVersion: '0.0.1' } } as any, {} as any);
    expect(stateChanges(bg)).to.deep.equal([[caller, true]]);
    await bg.tmp.runtime.onMessage({ method: 'resetStorage' } as any, {} as any);
    expect(stateChanges(bg)).to.deep.equal([[caller, true], [caller, false]]);
    bg.clock.restore();
  });

  // WHY: CLAIM(cooperation-ownership); S2 nit: the consent tab may have been navigated away by the owner.
  it('opens a new review instead of replacing a reused tab the owner navigated elsewhere', async () => {
    const bg = await harness([]);
    bg.browser.management.get.resolves({ id: caller, name: 'ContainMarks', type: 'extension', enabled: true });
    const external = bg.tmp.runtime.onMessageExternal.bind(bg.tmp.runtime) as any;
    await external({ method: 'requestCooperation', version: 1 }, { id: caller });
    bg.browser.tabs.get.resolves({ id: 42, url: 'https://example.org/mine' });
    await external({ method: 'requestCooperation', version: 1 }, { id: caller });
    expect(bg.browser.tabs.update.callCount).to.equal(0);
    expect(bg.browser.tabs.create.callCount).to.equal(2);
    bg.clock.restore();
  });
  // WHY: CLAIM(cooperation-compat); an older backup has no grant field, but normal isolation must keep running.
  // catches: explicit imports saving undefined/malformed cooperation and throwing before ordinary policy.
  it('defaults absent or malformed cooperation on explicit imports and retains ordinary isolation', async () => {
    for (const cooperation of [undefined, null, {}, { approvedExtensionIds: 'invalid' }]) {
      const bg = await harness();
      const imported = prefsOf(bg);
      if (cooperation === undefined) delete imported.cooperation;
      else imported.cooperation = cooperation;
      await bg.tmp.runtime.onMessage({ method: 'savePreferences', payload: { preferences: imported, cooperationChange: true } } as any, {} as any);
      expect((bg.tmp.storage.local.preferences as any).cooperation).to.deep.equal({ approvedExtensionIds: [] });
      expect(stateChanges(bg)).to.deep.equal([[caller, false]]);
      expect(await bg.tmp.request.handleRequest(request())).to.deep.equal({ cancel: true });
      expect(bg.isolate.callCount).to.equal(1);
      bg.clock.restore();
    }
  });

});
