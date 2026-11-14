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
      bg.browser.runtime.getURL(`options.html?cooperation=${encodeURIComponent(caller)}#advanced-misc`)
    );
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([]);
    await external(ask, { id: caller });
    expect(bg.browser.tabs.create.callCount).to.equal(1);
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
});
