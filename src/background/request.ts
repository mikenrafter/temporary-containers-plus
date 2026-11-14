import { TemporaryContainers } from './tmp';
import { BrowserAction } from './browseraction';
import { Container } from './container';
import { History } from './history';
import { Isolation } from './isolation';
import { delay } from './lib';
import { MultiAccountContainers } from './mac';
import { Management } from './management';
import { MouseClick } from './mouseclick';
import { PreferencesSchema, Tab, Debug, OnBeforeRequestResult, WebRequestOnBeforeRequestDetails } from '~/types';
import { Utils } from './utils';

export class Request {
  public lastSeenRequestUrl: {
    [key: string]: string;
  } = {};

  private canceledTabs: {
    [key: number]: {
      requestIds: {
        [key: string]: true;
      };
      urls: {
        [key: string]: true;
      };
    };
  } = {};
  private canceledRequests: {
    [key: string]: boolean;
  } = {};
  private requestIdUrlSeen: {
    [key: string]: boolean;
  } = {};
  private cleanRequests: {
    [key: string]: boolean;
  } = {};

  private cooperativeRequests = new Map<string, Promise<OnBeforeRequestResult>>();
  private latestCooperativeRequest = new Map<number, string>();
  private cooperativeDestinations = new Map<number, { url: string; requestId?: string }>();

  private background: TemporaryContainers;
  private debug: Debug;
  private pref!: PreferencesSchema;
  private container!: Container;
  private mouseclick!: MouseClick;
  private browseraction!: BrowserAction;
  private mac!: MultiAccountContainers;
  private isolation!: Isolation;
  private management!: Management;
  private history!: History;
  private utils!: Utils;

  constructor(background: TemporaryContainers) {
    this.background = background;
    this.debug = background.debug;
  }

  initialize(): void {
    this.pref = this.background.pref;
    this.container = this.background.container;
    this.mouseclick = this.background.mouseclick;
    this.browseraction = this.background.browseraction;
    this.mac = this.background.mac;
    this.isolation = this.background.isolation;
    this.management = this.background.management;
    this.history = this.background.history;
    this.utils = this.background.utils;
  }

  async webRequestOnBeforeRequest(request: WebRequestOnBeforeRequestDetails): Promise<OnBeforeRequestResult> {
    this.debug('[webRequestOnBeforeRequest] incoming request', request);
    const requestIdUrl = `${request.requestId}+${request.url}`;
    if (requestIdUrl in this.requestIdUrlSeen) {
      const pending = this.cooperativeRequests.get(`${request.tabId}:${request.requestId}`);
      if (pending) {
        const decision = await pending;
        if (decision !== undefined) return decision;
        return this.handleRequest(request);
      }
      return false;
    } else {
      this.requestIdUrlSeen[requestIdUrl] = true;
      delay(300000).then(() => {
        delete this.requestIdUrlSeen[requestIdUrl];
      });
    }

    this.mouseclick.beforeHandleRequest(request);

    let returnVal: OnBeforeRequestResult;
    try {
      returnVal = await this.handleRequest(request);
    } catch (error) {
      this.debug('[webRequestOnBeforeRequest] handling request failed', (error as Error).toString());
    }

    this.mouseclick.afterHandleRequest(request);

    if (!this.lastSeenRequestUrl[request.requestId]) {
      delay(300000).then(() => {
        delete this.lastSeenRequestUrl[request.requestId];
      });
    }
    this.lastSeenRequestUrl[request.requestId] = request.url;

    if (typeof returnVal === 'object' && returnVal.cancel) {
      this.cancelRequest(request);
      return returnVal;
    } else if (!returnVal || (typeof returnVal === 'object' && !returnVal.clean)) {
      this.container.markUnclean(request.tabId);
    }

    // make sure we shouldnt cancel anyway
    if (this.shouldCancelRequest(request)) {
      this.debug('[webRequestOnBeforeRequest] canceling', request);
      this.cancelRequest(request);
      return { cancel: true };
    }
    return;
  }

  async handleRequest(request: WebRequestOnBeforeRequestDetails): Promise<OnBeforeRequestResult> {
    if (request.tabId === -1) {
      this.debug('[handleRequest] onBeforeRequest request doesnt belong to a tab, why are you main_frame?', request);
      return false;
    }

    if (request.type === 'main_frame' && /^https?:/.test(request.url)) {
      const exemption = this.cooperativeDestinations.get(request.tabId);
      if (exemption) {
        if (exemption.requestId === request.requestId) return false;
        if (!exemption.requestId && exemption.url.split('#')[0] === request.url.split('#')[0]) {
          exemption.requestId = request.requestId;
          return false;
        }
        this.cooperativeDestinations.delete(request.tabId);
      }
      const key = `${request.tabId}:${request.requestId}`;
      const existing = this.cooperativeRequests.get(key);
      if (existing) {
        const decision = await existing;
        if (decision !== undefined) return decision;
      }
      this.latestCooperativeRequest.set(request.tabId, request.requestId);
      if (!existing && this.pref.cooperation.approvedExtensionIds.length) {
        const operation = this.resolveCooperation(request);
        this.cooperativeRequests.set(key, operation);
        setTimeout(() => this.cooperativeRequests.delete(key), 300000);
        const decision = await operation;
        if (decision !== undefined) return decision;
        this.cooperativeRequests.delete(key);
      }
    }

    this.browseraction.removeBadge(request.tabId);

    if (this.shouldCancelRequest(request)) {
      this.debug('[handleRequest] canceling', request);
      return { cancel: true };
    }

    if (this.container.noContainerTabs[request.tabId]) {
      this.debug('[handleRequest] no container tab, we ignore that', request);
      return false;
    }

    let tab;
    let openerTab;
    try {
      tab = (await browser.tabs.get(request.tabId)) as Tab;
      if (tab && tab.openerTabId) {
        openerTab = (await browser.tabs.get(tab.openerTabId)) as Tab;
      }
      this.debug('[handleRequest] onbeforeRequest requested tab information', tab, openerTab);
    } catch (error) {
      this.debug('[handleRequest] onbeforeRequest retrieving tab information failed, mac was probably faster', error);
    }

    let macAssignment;
    if (this.management.addons.get('@testpilot-containers')?.enabled) {
      try {
        macAssignment = await this.mac.getAssignment(request.url);
      } catch (error) {
        this.debug('[handleRequest] contacting mac failed, probably old version', error);
      }
    }
    if (macAssignment) {
      if (macAssignment.neverAsk) {
        this.debug('[handleRequest] mac neverask assigned', macAssignment);
        return false;
      } else {
        this.debug('[handleRequest] mac assigned', macAssignment);
      }
    }

    if (await this.externalAddonHasPrecedence({ request, tab, openerTab })) {
      return false;
    }

    this.history.maybeAddHistory(tab, request.url);

    if (
      this.pref.ignoreRequests.length &&
      this.pref.ignoreRequests.find(ignorePattern => {
        return this.utils.matchDomainPattern(request.url, ignorePattern);
      })
    ) {
      this.debug('[handleRequest] request url is on the ignoreRequests list', request);
      return false;
    }

    if (tab && this.container.isClean(tab.cookieStoreId)) {
      // removing this clean check can result in endless loops
      this.debug('[handleRequest] not isolating because the tmp container is still clean');
      if (!this.cleanRequests[request.requestId]) {
        this.cleanRequests[request.requestId] = true;
        delay(300000).then(() => {
          delete this.cleanRequests[request.requestId];
        });
      }
      return false;
    }

    if (this.cleanRequests[request.requestId]) {
      this.debug('[handleRequest] not isolating because of clean redirect requests', request);
      return false;
    }

    const isolated = await this.isolation.maybeIsolate({
      tab,
      request,
      openerTab,
      macAssignment,
    });
    if (isolated) {
      this.debug('[handleRequest] we decided to isolate and open new tmpcontainer', request);
      return isolated;
    }

    if (!this.pref.automaticMode.active || !tab) {
      return false;
    }

    if (tab && tab.cookieStoreId !== `${this.background.containerPrefix}-default`) {
      try {
        const container = await browser.contextualIdentities.get(tab.cookieStoreId);
        if (container) {
          this.debug('[handleRequest] onBeforeRequest tab belongs to a non-default container', tab, request);
          return false;
        } else {
          this.debug('[handleRequest] onBeforeRequest found a missing container without catching an exception', tab, request);
          return false;
        }
      } catch (error) {
        this.debug(
          '[handleRequest] onBeforeRequest tab belongs to a container that does not exist',
          tab,
          request,
          (error as Error).toString()
        );
      }
    }

    if (macAssignment) {
      this.debug('[handleRequest] decided to reopen but mac assigned, maybe reopen confirmpage', request, tab, macAssignment);
      return this.mac.maybeReopenConfirmPage(macAssignment, request, tab);
    }

    this.debug('[handleRequest] decided to reload in temp tab', tab, request);
    if (this.cancelRequest(request)) {
      return { cancel: true };
    }

    this.debug('[handleRequest] reload in temp tab', tab, request);
    await this.container.reloadTabInTempContainer({
      tab,
      url: request.url,
      deletesHistory: this.pref.deletesHistory.automaticMode === 'automatic',
      request,
      dontPin: false,
    });

    return { cancel: true };
  }

  private async resolveCooperation(request: WebRequestOnBeforeRequestDetails): Promise<OnBeforeRequestResult> {
    let destination: Tab | undefined;
    let started = false;
    try {
      const source = await browser.tabs.get(request.tabId);
      const pendingUrl = (source as browser.tabs.Tab & { pendingUrl?: string }).pendingUrl;
      const fullUrl = [pendingUrl, source.url].find(url => url?.split('#')[0] === request.url.split('#')[0]) || request.url;
      for (const id of [...this.pref.cooperation.approvedExtensionIds]) {
        // An approval outlives its extension; only an enabled caller can be asked, and only it can fail closed.
        const installed = await browser.management.get(id).catch(() => null);
        if (installed?.enabled !== true || installed.type !== 'extension') continue;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let result: any;
        try {
          result = await Promise.race([
            browser.runtime.sendMessage(id, {
              method: 'resolveCooperativeNavigation',
              version: 1,
              request: { requestId: request.requestId, tabId: request.tabId, url: fullUrl },
            }),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('Routing callback timed out')), 500);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        if (!this.pref.cooperation.approvedExtensionIds.includes(id)) throw new Error('Routing approval was revoked');
        const current = await browser.tabs.get(request.tabId);
        if (
          this.latestCooperativeRequest.get(request.tabId) !== request.requestId ||
          (current.url !== source.url && (current as any).pendingUrl !== fullUrl && current.url !== fullUrl)
        )
          return;
        if (result?.version !== 1) throw new Error('Invalid routing response version');
        if (result.action === 'pass') continue;
        if (
          result.action !== 'route' ||
          typeof result.url !== 'string' ||
          !/^https?:$/.test(new URL(result.url).protocol) ||
          typeof result.cookieStoreId !== 'string'
        )
          throw new Error('Invalid routing destination');
        if (result.cookieStoreId !== 'temporary') {
          const identity = await browser.contextualIdentities.get(result.cookieStoreId);
          if (!identity || identity.cookieStoreId !== result.cookieStoreId) throw new Error('Unknown destination container');
        }
        if (!this.pref.cooperation.approvedExtensionIds.includes(id)) throw new Error('Routing approval was revoked');
        if (this.latestCooperativeRequest.get(request.tabId) !== request.requestId) return;
        started = true;
        destination =
          result.cookieStoreId === 'temporary'
            ? await this.createTemporaryDestination(result.url, source as Tab)
            : ((await browser.tabs.create({
                url: 'about:blank',
                cookieStoreId: result.cookieStoreId,
                windowId: source.windowId,
                index: source.index,
                active: source.active,
              })) as Tab);
        if (!destination || !Number.isInteger(destination.id)) throw new Error('Destination tab was not created');
        const afterCreate = await browser.tabs.get(request.tabId);
        if (!this.pref.cooperation.approvedExtensionIds.includes(id)) throw new Error('Routing approval was revoked');
        if (
          this.latestCooperativeRequest.get(request.tabId) !== request.requestId ||
          (afterCreate.url !== source.url && (afterCreate as any).pendingUrl !== fullUrl && afterCreate.url !== fullUrl)
        ) {
          await browser.tabs.remove(destination.id);
          return { cancel: true };
        }
        const destinationId = destination.id;
        const exemption = { url: result.url };
        this.cooperativeDestinations.set(destinationId, exemption);
        setTimeout(() => {
          if (this.cooperativeDestinations.get(destinationId) === exemption) this.cooperativeDestinations.delete(destinationId);
        }, 300000);
        await browser.tabs.update(destinationId, { url: result.url });
        // The source may have moved on while the destination was being created.
        if (this.latestCooperativeRequest.get(request.tabId) === request.requestId) {
          try {
            await browser.tabs.remove(request.tabId);
          } catch (error) {
            this.debug('[cooperation] source removal failed', error);
          }
        }
        try {
          void browser.runtime
            .sendMessage(id, {
              method: 'cooperativeNavigationCompleted',
              version: 1,
              requestId: request.requestId,
              tabId: request.tabId,
              destinationTabId: destinationId,
            })
            .catch(error => this.debug('[cooperation] completion delivery failed', error));
        } catch (error) {
          this.debug('[cooperation] completion delivery failed', error);
        }
        return { cancel: true };
      }
      return;
    } catch (error) {
      console.error('[cooperation] Navigation canceled:', error);
      void Promise.resolve(browser.browserAction.setBadgeText({ tabId: request.tabId, text: '!' })).catch(() => {});
      void Promise.resolve(
        browser.browserAction.setTitle({ tabId: request.tabId, title: `Container routing failed: ${String(error)}` })
      ).catch(() => {});
      if (started && destination) {
        this.cooperativeDestinations.delete(destination.id);
        try {
          await browser.tabs.remove(destination.id);
        } catch {
          /* Destination already closed. */
        }
      }
      return { cancel: true };
    }
  }

  /** Names the container from the real route URL and honors the history preference, as the legacy external path does. */
  private async createTemporaryDestination(url: string, source: Tab): Promise<Tab> {
    const contextualIdentity = await this.container.createTempContainer({
      url,
      deletesHistory: this.pref.deletesHistory.automaticMode === 'automatic',
    });
    return this.container.createTab({ url: 'about:blank', tab: source, active: source.active, dontPin: true, contextualIdentity });
  }

  cancelRequest(request: WebRequestOnBeforeRequestDetails): boolean {
    if (!request || typeof request.requestId === 'undefined' || typeof request.tabId === 'undefined') {
      this.debug('[cancelRequest] invalid request', request);
      return false;
    }

    if (!this.canceledRequests[request.requestId]) {
      this.canceledRequests[request.requestId] = true;
      // requestIds are unique per session, so we have no pressure to remove them
      setTimeout(() => {
        this.debug('[webRequestOnBeforeRequest] cleaning up canceledRequests', request);
        delete this.canceledRequests[request.requestId];
      }, 300000);
    }

    if (!this.canceledTabs[request.tabId]) {
      this.debug('[cancelRequest] marked request as canceled', request);
      // workaround until https://bugzilla.mozilla.org/show_bug.cgi?id=1437748 is resolved
      this.canceledTabs[request.tabId] = {
        requestIds: {
          [request.requestId]: true,
        },
        urls: {
          [request.url]: true,
        },
      };
      // cleanup canceledTabs later
      setTimeout(() => {
        this.debug('[webRequestOnBeforeRequest] cleaning up canceledTabs', request);
        delete this.canceledTabs[request.tabId];
      }, 2000);
      return false;
    } else {
      this.debug('[cancelRequest] already canceled', request, this.canceledTabs);
      let cancel = false;
      if (this.shouldCancelRequest(request)) {
        // same requestId or url from the same tab, this is a redirect that we have to cancel to prevent opening two tabs
        cancel = true;
        this.debug('[cancelRequest] probably redirect, aborting', request);
      }
      // we decided to cancel the request at this point, register canceled request
      this.canceledTabs[request.tabId].requestIds[request.requestId] = true;
      this.canceledTabs[request.tabId].urls[request.url] = true;
      return cancel;
    }
  }

  shouldCancelRequest(request: WebRequestOnBeforeRequestDetails): boolean {
    if (!request || typeof request.requestId === 'undefined' || typeof request.tabId === 'undefined') {
      this.debug('[shouldCancelRequest] invalid request', request);
      return false;
    }

    if (
      this.canceledRequests[request.requestId] ||
      (this.canceledTabs[request.tabId] &&
        (this.canceledTabs[request.tabId].requestIds[request.requestId] || this.canceledTabs[request.tabId].urls[request.url]))
    ) {
      return true;
    }
    return false;
  }

  cleanupCooperativeTab(tabId: number): void {
    this.cooperativeDestinations.delete(tabId);
    this.latestCooperativeRequest.delete(tabId);
  }

  cleanupCanceled(request: WebRequestOnBeforeRequestDetails): void {
    const exemption = this.cooperativeDestinations.get(request.tabId);
    if (exemption?.requestId === request.requestId) this.cooperativeDestinations.delete(request.tabId);
    if (this.canceledTabs[request.tabId]) {
      delete this.canceledTabs[request.tabId];
    }
  }

  async externalAddonHasPrecedence({
    request,
    tab,
    openerTab,
  }: {
    request: WebRequestOnBeforeRequestDetails;
    tab?: Tab;
    openerTab?: Tab;
  }): Promise<boolean> {
    const parsedUrl = new URL(request.url);

    if (this.management.addons.get('containerise@kinte.sh')?.enabled) {
      try {
        const hostmap = await browser.runtime.sendMessage('containerise@kinte.sh', {
          method: 'getHostMap',
          url: request.url,
        });
        if (typeof hostmap === 'object' && hostmap.cookieStoreId && hostmap.enabled) {
          this.debug('[handleRequest] assigned with containerise we do nothing', hostmap);
          return true;
        } else {
          this.debug('[handleRequest] not assigned with containerise', hostmap);
        }
      } catch (error) {
        this.debug('[handleRequest] contacting containerise failed, probably old version', error);
      }
    }

    if (this.management.addons.get('{e70111b3-b362-47a7-bbdc-a6fb7249d47a}')?.enabled) {
      try {
        const hostmap = await browser.runtime.sendMessage('{e70111b3-b362-47a7-bbdc-a6fb7249d47a}', {
          method: 'getHostMap',
          url: request.url,
        });
        if (typeof hostmap === 'object' && hostmap.cookieStoreId && hostmap.enabled) {
          this.debug('[handleRequest] assigned with container-redirect we do nothing', hostmap);
          return true;
        } else {
          this.debug('[handleRequest] not assigned with container-redirect', hostmap);
        }
      } catch (error) {
        this.debug('[handleRequest] contacting container-redirect failed, probably old version', error);
      }
    }

    if (this.management.addons.get('block_outside_container@jspengun.org')?.enabled) {
      try {
        const response = await browser.runtime.sendMessage('block_outside_container@jspenguin.org', {
          action: 'rule_exists',
          domain: parsedUrl.hostname,
        });
        if (response.rule_exists) {
          this.debug('[handleRequest] assigned with block_outside_container we do nothing');
          return true;
        } else {
          this.debug('[handleRequest] not assigned with block_outside_container');
        }
      } catch (error) {
        this.debug('[handleRequest] contacting block_outside_container failed', error);
      }
    }

    const parsedTabUrl = tab && /^https?:/.test(tab.url) && new URL(tab.url);
    const parsedOpenerTabUrl = openerTab && /^https?:/.test(openerTab.url) && new URL(openerTab.url);
    for (const containWhat of ['@contain-facebook', '@contain-google', '@contain-twitter', '@contain-youtube', '@contain-amazon']) {
      const addon = this.management.addons.get(containWhat);
      if (!addon || !addon.enabled || !addon.REs) {
        continue;
      }
      for (const RE of addon.REs) {
        if (
          RE.test(parsedUrl.hostname) ||
          (parsedTabUrl && RE.test(parsedTabUrl.hostname)) ||
          (parsedOpenerTabUrl && RE.test(parsedOpenerTabUrl.hostname))
        ) {
          this.debug('[handleRequest] handled by active container addon, ignoring', containWhat, RE, request.url);
          return true;
        }
      }
    }

    return false;
  }
}
