// Impact Graph for Jira — resolver.
//
// Logika inti di-port dari spike-hello (sudah terbukti via panel + forge
// logs di minggu 1). Traversal graph (BFS + stale + assignee + affects)
// tinggal di src/graph-data.js — dipakai bersama aksi Rovo blastRadius,
// supaya traversal hanya ditulis sekali dan tidak pernah diduplikasi.
//
// Aturan yang dipakai di sini (dari GOAL.md):
// - Semua panggilan REST memakai api.asUser() — token user membawa
//   otorisasi sendiri, jadi hasil yang dikembalikan hanya yang boleh
//   dilihat user tersebut.
// - Blast Radius dibaca dari Jira REST `issuelinks` (bukan persisted
//   Cypher: 3 rute registrasi sudah gagal semua) lalu di-BFS di sini.
// - Stale-Link dibaca dari Jira REST `remotelink` per issue (bukan
//   Confluence API langsung: token lintas-produk Forge dibatasi, 401
//   "scope does not match" — terbukti di spike v7.0.0/v7.1.0).
// - Teamwork Graph hanya lewat curated query dengan nama operasi bentuk
//   [company]_[operation] (query anonim ditolak TWG).
import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { isDoneStatus, readIssue, readConfluencePages, fetchGraphData, teamworkGraphJson } from '../graph-data.js';

const resolver = new Resolver();

// DEBUG ONLY — peninggalan spike minggu 1 (bukan bagian app v1):
// getText/getEcho/getMyIssues/getLinkedIssues/getStaleLinks dipakai
// harness + verifikasi manual saja; panel/gadget/Rovo TIDAK memanggilnya.
// Dibiarkan karena tes mengandalkannya dan menghapusnya berisiko
// merusak harness — ditandai di sini supaya tidak dikira fitur.
resolver.define('getText', () => {
  return 'Hello, world!';
});

// Teamwork Graph spike, stage 1: echo query (Step 2 of the official
// "Call the Teamwork Graph API" tutorial). Proves the app can reach TWG
// as the current user. The echo field needs no graph scopes and no data.
resolver.define('getEcho', async () => {
  const response = await api.asUser().requestTeamworkGraph(`
    query wiwok_echoTest {
      echo(myString: "Hello World!")
    }
  `);
  const data = await response.json();
  console.log('TWG echo response: echo =', data?.data?.echo);
  return data;
});

// Teamwork Graph spike, stage 2: real data — Jira work items assigned to
// the current user, via the curated query (no Cypher registration needed).
// Needs scopes read:graph:user:atlassian + read:graph:issue:jira +
// read:graph:issue-status:jira (for the status subfield).
resolver.define('getMyIssues', async (req) => {
  const accountId = req.context?.accountId;
  if (!accountId) {
    return { error: 'no accountId in resolver context' };
  }
  const userId = `ari:cloud:identity::user/${accountId}`;
  // Paginasi (sama seperti whosWorkingOn di src/rovo-actions.js):
  // satu halaman hanya 25 item — loop mengikuti pageInfo.endCursor
  // selama hasNextPage true, sampai semua item terambil atau cap 100
  // tercapai (4 halaman). Bentuk kembalian dipertahankan (objek TWG
  // yang sama, edges digabung) supaya pemanggil lama tidak rusak;
  // pageInfo akhir jujur: hasNextPage true hanya bila masih ada item
  // di luar cap.
  const PAGE_SIZE = 25;
  const PAGE_CAP = 100;
  const edges = [];
  let after = null;
  let hasNextPage = false;
  let endCursor = null;
  do {
    // Variabel `after` hanya dikirim bila ada cursor (halaman 2+) —
    // sama seperti whosWorkingOn (lihat src/rovo-actions.js): v3.0.0
    // mengirim `after: null` eksplisit dan itu tidak bisa dibuktikan
    // bukan penyebab kegagalan TWG, jadi dikembalikan ke bentuk v2.7.0.
    // Panggilan memakai teamworkGraphJson (satu percobaan ulang + log
    // isi error lengkap).
    const variables = { userId, first: PAGE_SIZE };
    if (after) variables.after = after;
    const data = await teamworkGraphJson(
      () => api.asUser().requestTeamworkGraph(
        `
    query wiwok_assignedWork($userId: ID!, $first: Int, $after: String) {
      atlassianUserAssignedJiraWorkItems(userId: $userId, first: $first, after: $after) {
        edges { node { ... on JiraWorkItem { key summary webUrl status { name } } } }
        pageInfo { hasNextPage endCursor }
      }
    }
    `,
        variables,
        'wiwok_assignedWork'
      ),
      'myIssues assignedWork'
    );
    if (data?.errors) return data;
    const page = data?.data?.atlassianUserAssignedJiraWorkItems || {};
    edges.push(...(page.edges || []));
    hasNextPage = page.pageInfo?.hasNextPage === true;
    endCursor = page.pageInfo?.endCursor || null;
    after = endCursor;
  } while (hasNextPage && edges.length < PAGE_CAP && after);
  const merged = edges.slice(0, PAGE_CAP);
  console.log('TWG myIssues response:', merged.length, 'assigned items');
  return {
    data: {
      atlassianUserAssignedJiraWorkItems: {
        edges: merged,
        pageInfo: { hasNextPage, endCursor },
      },
    },
  };
});

// Blast Radius spike via Jira REST (fallback): traverse issue links with a
// breadth-first walk, up to 3 hops from the start issue. Persisted Cypher
// registration is blocked on three routes (TWG Labs SSO 404, endpoint
// rejects API-token Basic auth with 401, cloud browser cannot run page
// JavaScript), so the real app v1 reads links from Jira REST instead.
// Needs scope read:jira-work.
// Payload opsional: { issueKey } — kalau tidak diisi, pakai CLSD-6
// (data tes demo). DEBUG ONLY — lihat catatan di getText: traversal
// produksi ada di fetchGraphData (src/graph-data.js); resolver ini
// hanya dipakai harness + verifikasi manual.
resolver.define('getLinkedIssues', async (req) => {
  const startKey = String(req.payload?.issueKey || 'CLSD-6').toUpperCase().trim();
  const seen = new Set([startKey]);
  const rows = [];
  let frontier = [startKey];
  for (let hop = 1; hop <= 3 && frontier.length; hop++) {
    // Baca semua issue di frontier ini secara paralel (Promise.all) —
    // versi sekuensial (satu await per issue) membuat graph besar
    // kehabisan limit 25 detik function Forge. Hasil diproses berurutan
    // sesuai frontier, jadi urutan rows tetap deterministik. Issue yang
    // gagal dibaca dilewati (readIssue mengembalikan null).
    const issues = await Promise.all(frontier.map((key) => readIssue(key)));
    const next = [];
    for (let i = 0; i < frontier.length; i++) {
      const key = frontier[i];
      const issue = issues[i];
      if (!issue) continue;
      for (const link of issue.fields.issuelinks || []) {
        const other = link.outwardIssue || link.inwardIssue;
        if (!other) continue;
        const otherKey = other.key;
        const rel = link.type
          ? (link.outwardIssue ? link.type.outward : link.type.inward)
          : 'relates';
        if (!seen.has(otherKey)) {
          seen.add(otherKey);
          next.push(otherKey);
          rows.push({
            hop,
            from: key,
            key: otherKey,
            summary: other.fields?.summary || null,
            status: other.fields?.status?.name || null,
            relation: rel,
          });
        }
      }
    }
    frontier = next;
  }
  const data = { start: startKey, count: rows.length, items: rows };
  console.log('REST linkedIssues response:', startKey, '->', rows.length, 'linked issues');
  return data;
});

// Stale-Link Detector spike via Jira REST only. The Confluence-API path
// is BLOCKED by a Forge cross-product limit: a resolver invoked from the
// Jira panel runs in the Jira installation context, so its asApp token
// cannot carry a Confluence scope ("Unauthorized; scope does not match",
// proven 2026-11-25 ~09:50 WITA), and its asUser Confluence token is
// refused by the token service (NEEDS_AUTHENTICATION_ERR, even after the
// user consented twice). So the detector reads the linkage from the Jira
// side instead: a Confluence page that Smart-Links a Jira issue shows up
// on the issue as a remote link ("mentioned on ..."). For each issue we
// read its status + its remote links and flag it stale when the issue
// is Done but a Confluence page still references it. "Done" di sini
// berarti statusCategory Jira = Done (M5) — BUKAN nama status: nama bisa
// diganti ("Selesai", "Done ✓") dan lolos dari regex nama Inggris.
// Payload opsional: { issueKeys: [...] } — kalau tidak diisi, pakai
// CLSD-6 + CLSD-8 (data tes demo: CLSD-8 Done dan masih di-link halaman).
// DEBUG ONLY — lihat catatan di getText: deteksi stale produksi ada di
// fetchGraphData (panel) dan getProjectStaleLinks (gadget).
resolver.define('getStaleLinks', async (req) => {
  const keys = Array.isArray(req.payload?.issueKeys) && req.payload.issueKeys.length
    ? req.payload.issueKeys.map((k) => String(k).toUpperCase().trim())
    : ['CLSD-6', 'CLSD-8'];
  // Paralel per key (bukan sekuensial): satu key yang lambat tidak boleh
  // menahan yang lain, dan pola sekuensial di sini salah arah — pola
  // paralel yang sama dipakai fetchGraphData + getProjectStaleLinks.
  const links = await Promise.all(keys.map(async (key) => {
    const ires = await api.asUser().requestJira(route`/rest/api/3/issue/${key}?fields=summary,status`);
    if (!ires.ok) {
      return { key, error: `issue read HTTP ${ires.status}` };
    }
    const issue = await ires.json();
    const status = issue.fields.status?.name || null;
    const pages = await readConfluencePages(key);
    if (pages === null) {
      return { key, error: 'remotelink read failed' };
    }
    const stale = isDoneStatus(issue.fields.status) && pages.length > 0;
    return { key, summary: issue.fields.summary, status, confluencePages: pages, stale };
  }));
  const data = { links };
  console.log('REST staleLinks response:', links.length, 'issues,', links.filter((l) => l.stale).length, 'stale');
  return data;
});

// getProjectStaleLinks — untuk dashboard gadget "Stale links in this
// project". Cari semua issue Done di satu project lewat JQL, lalu cek
// remote link tiap issue secara paralel (pola yang sama seperti
// getGraphData — JANGAN sekuensial, project besar bisa melewati limit 25
// detik function Forge). Hanya issue yang masih di-link halaman
// Confluence yang dikembalikan sebagai stale.
// Payload: { projectKey } — kalau tidak diisi, pakai CLSD (project demo).
// Tidak butuh scope baru: pencarian JQL + remotelink sudah tercakup
// read:jira-work. Project yang tidak ada / tidak bisa dibaca
// mengembalikan projectExists: false + checked 0 + daftar kosong (bukan
// error) supaya gadget menampilkan pesan jujur "project tidak ditemukan
// di site ini", bukan "Checked 0 done issue(s) in CLSD" yang terlihat
// rusak (M6). projectKey divalidasi SEBELUM diinterpolasi ke JQL:
// hanya huruf kapital/angka, diawali huruf (format key Jira) — apa pun
// di luar itu ditolak dengan error, bukan diselipkan ke JQL.
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9]*$/;
resolver.define('getProjectStaleLinks', async (req) => {
  const projectKey = String(req.payload?.projectKey || 'CLSD').toUpperCase().trim();
  if (!PROJECT_KEY_RE.test(projectKey)) {
    const data = { project: projectKey, projectExists: false, checked: 0, stale: [], staleErrorCount: 0, truncated: false, error: `invalid project key "${projectKey}"` };
    console.log('REST projectStaleLinks response: invalid project key', projectKey);
    return data;
  }
  // Project harus ada (dan bisa dibaca user ini) sebelum JQL dijalankan:
  // tanpa cek ini, project yang tidak ada di site lain menghasilkan
  // "checked 0" yang tidak bisa dibedakan dari project yang memang
  // tidak punya stale link.
  const pres = await api.asUser().requestJira(route`/rest/api/3/project/${projectKey}`);
  if (!pres.ok) {
    const data = { project: projectKey, projectExists: false, checked: 0, stale: [], staleErrorCount: 0, truncated: false };
    console.log('REST projectStaleLinks response: project not found or not accessible', projectKey);
    return data;
  }
  // JQL memakai statusCategory, bukan nama status: nama status bisa
  // berbeda antar project/workflow ("Resolved"/"Closed" belum tentu ada
  // — JQL dengan nilai status yang tidak ada ditolak Jira dengan 400),
  // sedangkan statusCategory = Done selalu berarti keluarga status
  // selesai, apa pun nama statusnya di project itu.
  const jql = `project = ${projectKey} AND statusCategory = Done`;
  // PENTING — cara panggil search API (akar masalah HTTP 400 gadget):
  // endpoint pencarian lama GET /rest/api/3/search SUDAH DIHAPUS dari
  // Jira Cloud; yang berlaku adalah POST /rest/api/3/search/jql dengan
  // JSON body (jql + fields + maxResults). Versi lama kode ini memakai
  // GET dengan encodeURIComponent(jql) DI DALAM route`` — dan `route`
  // dari @forge/api ikut meng-encode nilai interpolasi di bagian query
  // (lihat safeUrl.js: escapeParameter mode 'query'), sehingga JQL
  // ter-encode DUA kali (project%2520%253D...) dan Jira menolaknya 400
  // (terbukti di forge logs 16:13-16:14 UTC + diuji langsung di Node:
  // route() menghasilkan %2520). POST dengan body JSON menghilangkan
  // URL-encoding sepenuhnya, jadi tidak ada lagi yang bisa ter-encode
  // ganda. Jangan pernah meng-encode JQL ke dalam URL lagi.
  const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jql, fields: ['summary', 'status'], maxResults: 50 }),
  });
  if (!res.ok) {
    const data = { project: projectKey, projectExists: true, checked: 0, stale: [], staleErrorCount: 0, truncated: false, error: `issue search HTTP ${res.status}` };
    console.log('REST projectStaleLinks response: issue search HTTP', res.status, 'for project', projectKey);
    return data;
  }
  const body = await res.json();
  const found = body.issues || [];
  const pagesList = await Promise.all(found.map((issue) => readConfluencePages(issue.key)));
  const stale = [];
  let staleErrorCount = 0;
  for (let i = 0; i < found.length; i++) {
    const issue = found[i];
    const pages = pagesList[i];
    if (pages === null) {
      // Gagal cek remote link: jangan diam-diam dianggap "tidak stale"
      // (pelajaran review round 2, butir 4) — hitung terpisah supaya
      // gadget bisa mengatakannya terus terang.
      staleErrorCount++;
      continue;
    }
    if (pages.length > 0) {
      stale.push({
        key: issue.key,
        summary: issue.fields?.summary || null,
        status: issue.fields?.status?.name || null,
        confluencePages: pages,
      });
    }
  }
  const data = {
    project: projectKey,
    projectExists: true,
    checked: found.length,
    stale,
    staleErrorCount,
    // Endpoint baru TIDAK mengembalikan `total` — hanya `issues` +
    // `nextPageToken` / `isLast`. Jadi truncated dibaca dari sana: ada
    // token halaman berikut (atau isLast false) berarti masih ada hasil
    // yang tidak dikembalikan. Fallback `body.total` dipertahankan untuk
    // bentuk respons lama, supaya tidak salah menghitung bila Atlassian
    // mengubah bentuk respons lagi.
    truncated: !!body.nextPageToken || body.isLast === false || (body.total || found.length) > found.length,
  };
  console.log('REST projectStaleLinks response:', projectKey, '-> checked', data.checked, ', stale', data.stale.length, ', check failed', data.staleErrorCount);
  return data;
});

// getGraphData — gabungan untuk frontend Custom UI. Traversal lengkapnya
// tinggal di src/graph-data.js (fetchGraphData) supaya aksi Rovo
// blastRadius memakai logika yang SAMA — resolver ini hanya membungkus:
// baca issueKey dari payload, panggil fetchGraphData, log, kembalikan.
// Payload: { issueKey } — issue awal. Kalau tidak diisi, pakai CLSD-6.
resolver.define('getGraphData', async (req) => {
  const startKey = String(req.payload?.issueKey || 'CLSD-6').toUpperCase().trim();
  const data = await fetchGraphData(startKey);
  if (data.error) {
    console.log('REST graphData response:', startKey, '-> error', data.error);
  } else {
    // webUrl: X/Y ikut dicatat — kegagalan 1 (v3.0.0) adalah semua node
    // tampil teks polos karena webUrl null di payload live; angka ini
    // yang membuktikan link tabel punya URL atau tidak, tanpa perlu
    // membuka panel. (Bila fallback serverInfo dipakai, fetchGraphData
    // mencatat baris lognya sendiri.)
    console.log('REST graphData response:', startKey, '->', data.count, 'nodes,', data.edges.length, 'directed edges,', (data.links || []).length, 'links, webUrl:', data.nodes.filter((n) => n.webUrl).length, '/', data.nodes.length, ', read errors:', data.readErrorCount || 0, ', truncated:', data.truncated);
  }
  return data;
});

export const handler = resolver.getDefinitions();
