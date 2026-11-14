import { expect, loadBackground } from './setup';
import { bootstrapOptionsUI } from './ui-bootstrap';
import { initAdvancedMiscPage } from '~/ui/pages/AdvancedMisc/index';

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const caller = 'containmarks@example.test';

describe('owner approval for navigation cooperation', () => {
  // WHY: CLAIM(cooperation-authorization); names make consent usable but installation never grants it.
  it('approves an installed extension by name without text entry and permits named removal', async () => {
    const bg = await loadBackground();
    bg.browser.management.getAll.resolves([
      { id: caller, name: 'ContainMarks', type: 'extension', enabled: true },
      { id: 'disabled@test', name: 'Disabled', type: 'extension', enabled: false },
    ]);
    bg.browser.management.get.resolves({ id: caller, name: 'ContainMarks', type: 'extension', enabled: true });
    const ui = await bootstrapOptionsUI(bg);
    await ui.loadSection('advanced-misc', initAdvancedMiscPage);
    expect((bg.tmp.storage.local.preferences as any).cooperation).to.deep.equal({ approvedExtensionIds: [] });
    expect(document.getElementById('cooperationExtensionId')).to.equal(null);
    const select = document.getElementById('cooperationExtension') as HTMLSelectElement;
    expect([...select.options].map(option => option.textContent)).to.include('ContainMarks').and.not.include('Disabled');
    select.value = caller;
    select.dispatchEvent(new window.Event('change'));
    const approve = document.getElementById('addCooperationExtension') as HTMLButtonElement;
    expect(approve.textContent).to.equal('Approve ContainMarks');
    approve.click();
    await flush();
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([caller]);
    expect(document.getElementById('cooperationExtensions')!.textContent).to.include('ContainMarks');
    const remove = document.querySelector('#cooperationExtensions button') as HTMLButtonElement;
    expect(remove.textContent).to.equal('Remove approval');
    remove.click();
    await flush();
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([]);
    bg.clock.restore();
  });
});
