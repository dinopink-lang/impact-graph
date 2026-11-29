// Stale links gadget — edit view (configuration).
//
// Rendered when the user opens the gadget's edit mode (dashboard edit
// -> gadget Configure). One text field: the Jira project key this
// gadget checks for stale links. Saved with view.submit(...), which
// stores it as a dashboard item property; the gadget view then
// receives it on every render via
// context.extension.gadgetConfiguration.projectKey (see
// src/gadget-src/index.js + config.js in the same folder).
//
// Default shown in the field is CLSD (the demo project) — saving
// nothing keeps the previous behaviour. An empty/invalid key is
// refused here with a plain message; the resolver validates again
// server-side before the key ever reaches JQL.
import { view } from '@forge/bridge';
import { projectKeyFromContext, isValidProjectKey } from '../gadget-src/config.js';

const inputEl = document.getElementById('project-key');
const saveBtn = document.getElementById('save-btn');
const statusEl = document.getElementById('status');

function showStatus(message, isError) {
  statusEl.textContent = message;
  statusEl.className = isError ? 'status error' : 'status';
}

async function init() {
  // Prefill with the currently saved key, or CLSD when the gadget
  // has never been configured. A missing context (outside the Forge
  // iframe) also falls back to CLSD — the form stays usable.
  let current = 'CLSD';
  try {
    const context = await view.getContext();
    current = projectKeyFromContext(context) || 'CLSD';
  } catch (e) {
    console.log('Gadget config: no context, defaulting to CLSD', e);
  }
  inputEl.value = current;
  saveBtn.addEventListener('click', async () => {
    const value = (inputEl.value || '').trim().toUpperCase();
    if (!isValidProjectKey(value)) {
      showStatus('Enter a valid Jira project key, for example CLSD (capital letters and digits, starting with a letter).', true);
      return;
    }
    try {
      await view.submit({ projectKey: value });
      showStatus(`Saved — this gadget now checks project ${value}.`, false);
      // Tutup edit view supaya dashboard langsung menampilkan gadget
      // yang sudah dikonfigurasi (bukan diam di mode edit): Jira
      // menampilkan "This gadget hasn't been configured yet" sampai
      // konfigurasi pertama disimpan, dan komunitas Forge memverifikasi
      // bahwa view.close() + view.submit() yang menyelesaikan state
      // itu. Dijaga typeof + try/catch: bila bridge tidak menyediakan
      // close, user tetap bisa menutup mode edit sendiri (tombol Done
      // dashboard) — Save-nya sudah tersimpan.
      setTimeout(() => {
        try {
          if (typeof view.close === 'function') view.close();
        } catch (e) {
          // Abaikan — edit view tetap terbuka, konfigurasi sudah tersimpan.
        }
      }, 900);
    } catch (e) {
      showStatus(`Could not save: ${String(e)}`, true);
    }
  });
}

init();
