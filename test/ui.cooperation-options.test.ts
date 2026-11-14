/* global __dirname */
import fs from 'fs';
import path from 'path';
import { expect, loadBackground } from './setup';
import { bootstrapOptionsUI } from './ui-bootstrap';
import { initAdvancedMiscPage } from '~/ui/pages/AdvancedMisc/index';
import { initCooperationRequestPage } from '~/ui/cooperation';

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const caller = 'containmarks@example.test';
const html = fs.readFileSync(path.join(__dirname, '../src/ui/cooperation.html'), 'utf8');

async function requestPage(id: string | null = caller, installed: any = { id: caller, name: 'ContainMarks', type: 'extension', enabled: true }) {
  const bg = await loadBackground();
  bg.browser.management.get.callsFake(async (requested: string) => {
    if (installed && requested === installed.id) return installed;
    throw new Error('not installed');
  });
  window.history.replaceState(null, '', id === null ? '?' : `?cooperation=${encodeURIComponent(id)}`);
  await bootstrapOptionsUI(bg);
  document.documentElement.innerHTML = html;
  await initCooperationRequestPage();
  await flush();
  return bg;
}
const grants = (bg: any) => (bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds;
const byId = (id: string) => document.getElementById(id) as HTMLElement;

describe('focused owner approval for navigation cooperation', () => {
  afterEach(() => window.history.replaceState(null, '', window.location.pathname));

  // WHY: CLAIM(cooperation-authorization); consent is one decision about the Firefox-identified requester, with no identity entry.
  // catches: a settings page, text/select inputs, name taken from the URL, approval before a click.
  it('shows only Approve and Deny for the installed requester, and Approve stores that one grant', async () => {
    const bg = await requestPage();
    expect(grants(bg)).to.deep.equal([]);
    expect(byId('cooperationRequester').textContent).to.equal('ContainMarks');
    expect(document.querySelectorAll('input, select, textarea, a')).to.have.length(0);
    expect(Array.from(document.querySelectorAll('button')).map(b => b.textContent)).to.deep.equal(['Approve', 'Deny']);
    expect(document.getElementById('cooperationExtensions')).to.equal(null);
    expect(document.querySelector('.nav-button')).to.equal(null);
    byId('addCooperationExtension').click();
    await flush();
    expect(grants(bg)).to.deep.equal([caller]);
    expect(byId('cooperationRequest').textContent).to.equal('ContainMarks is approved.');
    expect(document.querySelectorAll('button')).to.have.length(0);
    bg.clock.restore();
  });

  // WHY: CLAIM(cooperation-authorization); Deny leaves no grant and no live Approve.
  it('denies without a grant', async () => {
    const bg = await requestPage();
    byId('denyCooperationExtension').click();
    await flush();
    expect(grants(bg)).to.deep.equal([]);
    expect(byId('cooperationRequest').textContent).to.equal('Request denied. ContainMarks has not been approved.');
    expect(document.querySelectorAll('button')).to.have.length(0);
    bg.clock.restore();
  });

  // WHY: CLAIM(cooperation-authorization); the URL is untrusted, so unresolved, disabled and non-extension ids cannot be approved.
  // catches: approving an id because it appears in the URL, or falling back to showing the id as the name.
  it('offers no choice for a missing, unknown, disabled or non-extension requester', async () => {
    for (const [id, installed] of [
      [null, undefined],
      ['gone@example.test', { id: caller, name: 'ContainMarks', type: 'extension', enabled: true }],
      [caller, { id: caller, name: 'ContainMarks', type: 'extension', enabled: false }],
      [caller, { id: caller, name: 'A theme', type: 'theme', enabled: true }],
    ] as const) {
      const bg = await requestPage(id, installed);
      expect(document.querySelectorAll('button'), String(id)).to.have.length(0);
      expect(byId('cooperationRequest').textContent).to.match(/can't be approved/);
      expect(document.body.textContent).to.not.include('gone@example.test');
      expect(grants(bg)).to.deep.equal([]);
      bg.clock.restore();
    }
  });

  // WHY: CLAIM(cooperation-authorization); an extension name is data and must not become markup.
  it('renders the Firefox-provided name as text', async () => {
    const bg = await requestPage(caller, { id: caller, name: '<img src=x onerror=alert(1)>', type: 'extension', enabled: true });
    expect(document.querySelector('img')).to.equal(null);
    expect(byId('cooperationRequester').textContent).to.equal('<img src=x onerror=alert(1)>');
    bg.clock.restore();
  });

  // WHY: CLAIM(cooperation-revocation); the full settings page keeps named revocation but cannot approve.
  // catches: leaving the old approve chooser in settings, or losing the Remove approval path.
  it('keeps named removal in TC settings without an approval request', async () => {
    const bg = await loadBackground({ preferences: { cooperation: { approvedExtensionIds: [caller] } } });
    bg.browser.management.getAll.resolves([{ id: caller, name: 'ContainMarks', type: 'extension', enabled: true }]);
    window.history.replaceState(null, '', `?cooperation=${encodeURIComponent(caller)}`);
    const ui = await bootstrapOptionsUI(bg);
    await ui.loadSection('advanced-misc', initAdvancedMiscPage);
    expect(document.getElementById('addCooperationExtension')).to.equal(null);
    expect(document.getElementById('denyCooperationExtension')).to.equal(null);
    const remove = document.querySelector('#cooperationExtensions button') as HTMLButtonElement;
    expect(remove.textContent).to.equal('Remove approval');
    expect(document.querySelector('#cooperationExtensions')!.textContent).to.include('ContainMarks');
    remove.click();
    await flush();
    expect(grants(bg)).to.deep.equal([]);
    bg.clock.restore();
  });

  // Sends UI saves through the real runtime handler, recording what the page asked for.
  const throughRuntime = (bg: any) => {
    const sent: any[] = [];
    const bootstrapped = (browser.runtime.sendMessage as any);
    (browser.runtime.sendMessage as any) = async (msg: any) => {
      if (msg?.method !== 'savePreferences') return bootstrapped(msg);
      sent.push(msg.payload);
      return bg.tmp.runtime.onMessage(msg, {});
    };
    return { sent, restore: () => ((browser.runtime.sendMessage as any) = bootstrapped) };
  };

  // WHY: CLAIM(cooperation-ownership); S5 only the focused approval and named removal may change grants, so both must say so.
  // catches: UI tests that mock the background's own state and never exercise the runtime carry-over.
  it('marks approval and named removal as cooperation changes so the real runtime applies them', async () => {
    const bg = await requestPage();
    const route = throughRuntime(bg);
    try {
      byId('addCooperationExtension').click();
      await flush();
      expect(grants(bg)).to.deep.equal([caller]);
      expect(route.sent.map(payload => payload.cooperationChange)).to.deep.equal([true]);
    } finally {
      route.restore();
    }
    bg.browser.management.getAll.resolves([{ id: caller, name: 'ContainMarks', type: 'extension', enabled: true }]);
    const ui = await bootstrapOptionsUI(bg);
    await ui.loadSection('advanced-misc', initAdvancedMiscPage);
    const removal = throughRuntime(bg);
    try {
      (document.querySelector('#cooperationExtensions button') as HTMLButtonElement).click();
      await flush();
      expect(grants(bg)).to.deep.equal([]);
      expect(removal.sent.map(payload => payload.cooperationChange)).to.deep.equal([true]);
    } finally {
      removal.restore();
      bg.clock.restore();
    }
  });

  // WHY: CLAIM(cooperation-ownership); S5 the open settings page must show a grant made in another tab and not erase it on the next save.
  it('refreshes the grant list when the settings tab becomes visible and keeps the grant across a stale save', async () => {
    const bg = await loadBackground();
    bg.browser.management.getAll.resolves([{ id: caller, name: 'ContainMarks', type: 'extension', enabled: true }]);
    const ui = await bootstrapOptionsUI(bg);
    await ui.loadSection('advanced-misc', initAdvancedMiscPage);
    expect(document.querySelector('#cooperationExtensions')!.textContent).to.not.include('ContainMarks');
    const route = throughRuntime(bg);
    try {
      (bg.tmp.storage.local.preferences as any).cooperation = { approvedExtensionIds: [caller] };
      document.dispatchEvent(new window.Event('visibilitychange'));
      await flush();
      expect(document.querySelector('#cooperationExtensions')!.textContent).to.include('ContainMarks');
      const box = document.querySelector('#contextMenu') as HTMLInputElement;
      box.checked = !box.checked;
      box.dispatchEvent(new window.Event('change'));
      await flush();
      expect(route.sent).to.have.length(1);
      expect(route.sent[0].cooperationChange).to.not.equal(true);
      expect(grants(bg)).to.deep.equal([caller]);
    } finally {
      route.restore();
      bg.clock.restore();
    }
  });

  // WHY: CLAIM(cooperation-authorization); the sentence under the requester line must name that requester.
  it('names the actual requester in the explanation', async () => {
    const bg = await requestPage(caller, { id: caller, name: 'Other Router', type: 'extension', enabled: true });
    expect(byId('cooperationExplain').textContent).to.include('Allow Other Router to choose');
    expect(byId('cooperationExplain').textContent).to.not.include('ContainMarks');
    bg.clock.restore();
  });
});
