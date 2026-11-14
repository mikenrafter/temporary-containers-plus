// Focused approval page: one installed extension asks to choose containers; the owner approves or denies.
import { getPreferences, savePreferences } from './shared/utils';

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** The URL names the requester, but only an enabled installed extension resolved by Firefox can be approved. */
async function resolveRequester(id: string | null): Promise<{ id: string; name: string } | null> {
  if (!id || id === browser.runtime.id) return null;
  try {
    const info = await browser.management.get(id);
    return info.enabled && info.type === 'extension' && info.id === id ? { id, name: info.name } : null;
  } catch {
    return null;
  }
}

export async function initCooperationRequestPage(): Promise<void> {
  const status = byId('cooperationRequest');
  const decision = byId('cooperationDecision');
  const requester = await resolveRequester(new window.URLSearchParams(window.location.search).get('cooperation'));
  const finish = (message: string) => {
    byId('cooperationExplain').remove();
    byId('cooperationTitle').textContent = 'Container request';
    decision.remove();
    status.textContent = message;
  };
  if (!requester) {
    byId('cooperationRequester').remove();
    finish("This request can't be approved. The extension that asked is not installed and enabled. Ask again from that extension.");
    return;
  }
  byId('cooperationRequester').textContent = requester.name;
  byId('cooperationExplain').textContent = `Allow ${requester.name} to choose the container for individual pages, even when navigation isolation is enabled. You can remove this approval later in Temporary Containers settings.`;

  const approve = byId<HTMLButtonElement>('addCooperationExtension');
  const deny = byId<HTMLButtonElement>('denyCooperationExtension');
  deny.onclick = () => finish(`Request denied. ${requester.name} has not been approved.`);
  approve.onclick = async () => {
    approve.disabled = deny.disabled = true;
    try {
      if (!(await resolveRequester(requester.id))) throw new Error('This extension is no longer enabled.');
      const preferences = await getPreferences();
      const approved = preferences.cooperation?.approvedExtensionIds ?? [];
      if (!approved.includes(requester.id)) {
        await savePreferences({ ...preferences, cooperation: { approvedExtensionIds: [...approved, requester.id] } }, { cooperationChange: true });
      }
      finish(`${requester.name} is approved.`);
    } catch (error) {
      approve.disabled = deny.disabled = false;
      status.textContent = `Couldn't save the approval. ${error instanceof Error ? error.message : String(error)}`;
    }
  };
}

if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', () => void initCooperationRequestPage());
