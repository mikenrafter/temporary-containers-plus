import { expect, loadBackground } from './setup';
import { bootstrapOptionsUI } from './ui-bootstrap';
import { initAdvancedMiscPage } from '~/ui/pages/AdvancedMisc/index';

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

describe('owner approval for navigation cooperation', () => {
  // WHY: CLAIM(cooperation-authorization); an API-only allowlist is unusable and installation must never imply consent.
  // catches: silently approving CM, displaying an unsaved list, or missing the revocation control.
  it('starts empty and persists exact caller additions and removals through existing options', async () => {
    const bg = await loadBackground();
    const ui = await bootstrapOptionsUI(bg);
    await ui.loadSection('advanced-misc', initAdvancedMiscPage);
    expect((bg.tmp.storage.local.preferences as any).cooperation).to.deep.equal({ approvedExtensionIds: [] });
    const input = document.getElementById('cooperationExtensionId') as HTMLInputElement;
    expect(input, 'exact-ID grant input').to.not.equal(null);
    input.value = 'containmarks@example.test';
    (document.getElementById('addCooperationExtension') as HTMLButtonElement).click();
    await flush();
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal(['containmarks@example.test']);
    const remove = document.querySelector('#cooperationExtensions button') as HTMLButtonElement;
    expect(remove, 'revocation control').to.not.equal(null);
    remove.click();
    await flush();
    expect((bg.tmp.storage.local.preferences as any).cooperation.approvedExtensionIds).to.deep.equal([]);
    bg.clock.restore();
  });
});
