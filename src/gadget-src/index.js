// Stale links gadget — Custom UI bootstrap for the dashboard gadget
// "Stale links in this project".
//
// Flow: read the configured project key from the gadget context
// (view.getContext() -> extension.gadgetConfiguration.projectKey,
// saved by the edit view in src/gadget-config-src/ via view.submit),
// ask the resolver for done issues in that project that Confluence
// pages still link to (getProjectStaleLinks), then render them as a
// plain list.
//
// PERILAKU PLATFORM — 1x SAVE WAJIB (terbukti live, verifikasi browser
// v3.0.0, 2026-11-27 07:48 UTC + komunitas developer Atlassian):
// gadget yang mendeklarasikan `edit` dianggap Jira "belum
// dikonfigurasi" sampai konfigurasinya disimpan SEKALI — Jira
// menampilkan placeholder-nya sendiri ("This gadget hasn't been
// configured yet...") INSTEAD OF view ini, jadi fallback ke CLSD di
// bawah TIDAK PERNAH sempat jalan pada pemuatan pertama. Setelah Save
// pertama (form edit sudah terisi CLSD), gadget jalan normal dan
// konfigurasinya tersimpan. TIDAK ADA field manifest untuk konfigurasi
// default/awal, jadi 1x Save adalah langkah setup yang
// didokumentasikan (README + submission note), bukan bug yang bisa
// diperbaiki dari kode. Dashboard demo (id 10100) SUDAH disimpan
// dengan CLSD, jadi jalan normal. Fallback di bawah tetap ada sebagai
// pertahanan bila Jira suatu saat me-render view dengan konfigurasi
// kosong (mis. item lama yang konfigurasinya terhapus).
//
// M6 (pesan jujur): bila project CLSD tidak ada di site ini, gadget
// TIDAK menampilkan "Checked 0 done issue(s) in CLSD" — angka itu
// terlihat rusak padahal yang terjadi adalah project-nya tidak ada.
// Yang ditampilkan adalah pesan jujur: project tidak ditemukan di site
// ini, dan gadget ini disiapkan untuk project demo (CLSD).
//
// DOM API only — issue summaries and page titles are user-controlled
// data, so they are never interpolated into HTML (same rule as the issue
// panel's renderDetails).
import { invoke, view } from '@forge/bridge';
import { projectKeyFromContext } from './config.js';

const statusEl = document.getElementById('status');
const listEl = document.getElementById('list');
const refreshBtn = document.getElementById('refresh-btn');

// Project key from the gadget configuration (edit view), or null
// when never configured — the resolver then defaults to CLSD.
let projectKey = null;

async function load() {
  statusEl.textContent = 'Loading…';
  statusEl.className = 'status';
  listEl.innerHTML = '';
  try {
    const data = await invoke('getProjectStaleLinks', projectKey ? { projectKey } : {});
    if (!data || data.error) {
      statusEl.textContent = `Could not load stale links: ${data?.error || 'unknown error'}`;
      statusEl.className = 'status error';
      return;
    }
    if (data.projectExists === false) {
      // Project tidak ada di site ini (atau user tidak bisa
      // mengaksesnya): katakan terus terang, jangan tampilkan angka 0
      // yang menyesatkan. Pesan ini juga menjelaskan gadget ini untuk
      // project apa — supaya pemilik dashboard tahu kenapa kosong.
      statusEl.textContent =
        `Project ${data.project} was not found on this site, so there is nothing to check. ` +
        `This gadget checks the demo project (${data.project}) — add it to a dashboard on a site that has that project.`;
      const empty = document.createElement('p');
      empty.textContent = 'No stale links to show — the project does not exist on this site.';
      listEl.appendChild(empty);
      return;
    }
    statusEl.textContent =
      `Checked ${data.checked} done issue(s) in ${data.project} — ${data.stale.length} stale link(s) found` +
      (data.staleErrorCount ? `, check failed for ${data.staleErrorCount} issue(s)` : '') +
      (data.truncated ? ' (list truncated at 50)' : '');
    if (!data.stale.length) {
      const empty = document.createElement('p');
      empty.textContent = 'No stale links in this project — no done issue is still linked from a Confluence page.';
      listEl.appendChild(empty);
      return;
    }
    const ul = document.createElement('ul');
    for (const item of data.stale) {
      const li = document.createElement('li');
      const strong = document.createElement('strong');
      strong.textContent = item.key;
      li.appendChild(strong);
      li.appendChild(document.createTextNode(` — ${item.summary || ''} (${item.status || '?'}) — linked from: `));
      (item.confluencePages || []).forEach((p, i) => {
        if (i > 0) li.appendChild(document.createTextNode(', '));
        if (/^https?:\/\//i.test(p.url || '')) {
          const a = document.createElement('a');
          a.href = p.url;
          a.target = '_blank';
          a.rel = 'noopener';
          a.textContent = p.title || p.url;
          li.appendChild(a);
        } else {
          li.appendChild(document.createTextNode(p.title || p.url || ''));
        }
      });
      ul.appendChild(li);
    }
    listEl.appendChild(ul);
  } catch (e) {
    statusEl.textContent = `Could not load stale links: ${String(e)}`;
    statusEl.className = 'status error';
  }
}

refreshBtn.addEventListener('click', () => load());

// Entry point: read the gadget configuration first (project key),
// then load. A missing context (outside the Forge iframe) leaves
// projectKey null — the resolver default (CLSD) applies.
async function init() {
  try {
    const context = await view.getContext();
    projectKey = projectKeyFromContext(context);
  } catch (e) {
    console.log('Stale links gadget: no context, using default project', e);
  }
  await load();
}

init();
