import { expect, loadBackground } from './setup';
import { bootstrapOptionsUI } from './ui-bootstrap';
import { initAdvancedMiscPage } from '~/ui/pages/AdvancedMisc/index';

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const caller = 'containmarks@example.test';

async function requestPage() {
  const bg = await loadBackground();
  bg.browser.management.getAll.resolves([
    { id: caller, name: 'ContainMarks', type: 'extension', enabled: true },
    { id: 'disabled@test', name: 'Disabled', type: 'extension', enabled: false },
  ]);
  bg.browser.management.get.resolves({ id: caller, name: 'ContainMarks', type: 'extension', enabled: true });
  window.history.replaceState(null, '', `?cooperation=${encodeURIComponent(caller)}`);
  const ui = await bootstrapOptionsUI(bg);
  await ui.loadSection('advanced-misc', initAdvancedMiscPage);
  return bg;
}

describe('owner approval for navigation cooperation', () => {
  afterEach(() => window.history.replaceState(null, '', window.location.pathname));

  // WHY: CLAIM(cooperation-authorization); consent is a decision about the requester, never manual identity selection.
  it('asks only for approval or denial of the installed requester and permits removal', async () => {
    const bg = await requestPage();
    expect((bg.tmp.storage.local.preferences as any).cooperation).to.deep.equal({ approvedExtensionIds: [] });
    expect(document.getElementById('cooperationRequest')!.textContent).to.equal('Allow ContainMarks to choose containers?');
    expect(document.querySelector('#cooperationDecision input, #cooperationDecision select')).to.equal(null);
    expect(document.getElementById('cooperationExtension')).to.equal(null);
    const approve = document.getElementById('addCooperationExtension') as HTMLButtonElement;
    expect(approve.textContent).to.equal('Approve');
    expect(document.getElementById('denyCooperationExtension')!.textContent).to.equal('Deny');
    approve.click();
    await flush();
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([caller]);
    expect((document.getElementById('cooperationDecision') as HTMLElement).hidden).to.equal(true);
    const remove = document.querySelector('#cooperationExtensions button') as HTMLButtonElement;
    expect(remove.textContent).to.equal('Remove approval');
    remove.click();
    await flush();
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([]);
    bg.clock.restore();
  });

  // WHY: CLAIM(cooperation-authorization); Deny dismisses the request without creating a grant.
  it('denies without changing approval state or leaving an active approval action', async () => {
    const bg = await requestPage();
    (document.getElementById('denyCooperationExtension') as HTMLButtonElement).click();
    await flush();
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([]);
    expect(document.getElementById('cooperationRequest')!.textContent).to.equal('Request denied. ContainMarks has not been approved.');
    expect((document.getElementById('cooperationDecision') as HTMLElement).hidden).to.equal(true);
    (document.getElementById('addCooperationExtension') as HTMLButtonElement).click();
    await flush();
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([]);
    bg.clock.restore();
  });
});
