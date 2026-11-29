// Impact Graph for Jira — shared graph data logic.
//
// This module holds the Blast Radius traversal (Jira REST `issuelinks`
// + BFS, up to 3 hops) and the per-node "Affects" count, so BOTH the
// panel resolver (src/resolvers/index.js, getGraphData) and the Rovo
// action (src/rovo-actions.js, blastRadius) use the SAME traversal —
// the traversal is written once, here, and never duplicated. Rovo
// actions are separate Forge functions, so they cannot call a resolver;
// importing this module is how they reuse the logic.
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
import api, { route } from '@forge/api';

// Status yang dianggap "selesai" untuk Stale-Link Detector: kalau issue
// berstatus ini TAPI sebuah halaman Confluence masih me-link-nya, link itu
// dianggap usang (stale).
//
// NAMA status tidak bisa dipercaya: Jira mengizinkan nama status diganti
// apa saja ("Selesai", "Done ✓") — nama seperti itu lolos dari regex nama
// Inggris. Yang bisa dipercaya adalah statusCategory Jira
// ("done" / "new" / "indeterminate"), yang selalu mengikuti arti status
// apa pun namanya. Jadi: pakai statusCategory bila ada; regex nama hanya
// fallback bila objek status tidak membawa kategori (mis. data TWG yang
// hanya mengembalikan nama, atau objek issue yang tersemat di issuelinks).
export const DONE_STATUSES = /^(done|closed|resolved)$/i;

export function isDoneStatus(status) {
  if (!status) return false;
  const category = status.statusCategory?.key || status.statusCategory || null;
  if (typeof category === 'string' && category) return category.toLowerCase() === 'done';
  return DONE_STATUSES.test(status.name || '');
}

// Batas simpul per graph supaya function tidak kehabisan waktu (limit
// function Forge 25 detik). Data demo hanya 5 issue; batas ini untuk
// jaga-jaga kalau graph pelanggan besar.
export const MAX_NODES = 50;

// Baca satu issue lewat Jira REST (summary + status + issue links +
// assignee). Mengembalikan null kalau issue tidak bisa dibaca (mis.
// tidak ada, user tidak punya akses, atau jaringan gagal) — pemanggil
// yang memutuskan apa yang dilakukan. try/catch di sini sengaja: satu
// issue yang gagal dibaca tidak boleh menggagalkan seluruh graph (penting
// setelah pembacaan di-paralel — lihat fetchGraphData).
export async function readIssue(key) {
  try {
    const res = await api.asUser().requestJira(
      route`/rest/api/3/issue/${key}?fields=summary,status,issuelinks,assignee`
    );
    if (!res.ok) {
      console.log(`REST readIssue: ${key} -> HTTP ${res.status}`);
      return null;
    }
    return res.json();
  } catch (e) {
    console.log(`REST readIssue: ${key} -> error ${String(e)}`);
    return null;
  }
}

// Judul halaman Confluence dari URL-nya. Judul yang dikembalikan remote
// link untuk Smart Link Confluence sering generik ("Page") — padahal URL
// biasanya membawa petunjuk: bentuk cantik
// .../pages/<id>/<slug-judul> (slug = judul asli) atau bentuk lama
// .../pages/viewpage.action?pageId=<id> (bentuk yang benar-benar
// dikembalikan remotelink di demo site — lihat forge logs 2026-11-26).
// Kalau judul yang diterima sudah bermakna, pakai itu; kalau generik/
// kosong, turunkan dari slug URL; kalau URL-nya pun tidak punya slug,
// pakai "Page <id>" supaya halaman tetap bisa dibedakan satu sama lain.
// Catatan jujur: tanpa memanggil Confluence API (jalur yang diblokir
// Forge lintas-produk), judul asli halaman TIDAK bisa didapat dari bentuk
// viewpage.action — "Page <id>" adalah perbaikan label, bukan judul asli.
export function derivePageTitle(url, fallbackTitle) {
  if (fallbackTitle && !/^page$/i.test(fallbackTitle.trim())) return fallbackTitle;
  try {
    const u = String(url || '');
    const slug = u.match(/\/pages\/\d+\/([^/?#]+)/);
    if (slug) return decodeURIComponent(slug[1].replace(/\+/g, ' '));
    const id = u.match(/pageId=(\d+)/) || u.match(/\/pages\/(\d+)/);
    if (id) return `Page ${id[1]}`;
  } catch (e) {
    // Abaikan — fallback di bawah yang dipakai.
  }
  return fallbackTitle || null;
}

// URL browse sebuah issue dari field `self` Jira REST. Contoh:
//   self = https://one-atlas-vfne.atlassian.net/rest/api/3/issue/66400
//   -> https://one-atlas-vfne.atlassian.net/browse/CLSD-6
// Caranya: ambil origin dari `self`, buang path /rest/api/3/issue/<id>,
// tambah /browse/<key>. Mengembalikan null bila `self` tidak berbentuk
// itu (mis. payload lama tanpa self) — pemanggil menampilkan key sebagai
// teks polos saja, bukan link yang salah.
export function issueBrowseUrl(self, key) {
  try {
    const m = String(self || '').match(/^(https?:\/\/[^/]+)\/rest\/api\/3\/issue\/\d+/);
    if (m) return `${m[1]}/browse/${key}`;
  } catch (e) {
    // Abaikan — null di bawah yang dipakai.
  }
  return null;
}

// URL browse dengan cadangan serverInfo (perbaikan kegagalan 1,
// verifikasi browser v3.0.0): bundle panel SUDAH berisi kode link
// (keyCell — terbukti di bundle ter-deploy), tapi SEMUA node tampil
// sebagai teks polos — artinya `node.webUrl` null di payload live,
// padahal harness (fixture membawa `self`) lolos. Penyebab pastinya
// belum terbukti dari log (resolver lama tidak mencatat webUrl) —
// kemungkinan besar `self` tidak ada di respons live — jadi webUrl
// TIDAK BOLEH bergantung hanya pada `self`: bila `self` tidak ada,
// pakai baseUrl situs dari serverInfo (`<baseUrl>/browse/<key>`).
// Bila keduanya tidak ada, kembalikan null (tampil teks polos seperti
// sebelumnya — bukan link yang salah).
export function browseUrl(self, key, siteBaseUrl) {
  return issueBrowseUrl(self, key)
    || (siteBaseUrl ? `${siteBaseUrl}/browse/${key}` : null);
}

// Base URL situs Jira ini (mis. https://one-atlas-vfne.atlassian.net)
// dari endpoint serverInfo — dipakai sebagai CADANGAN untuk webUrl
// bila field `self` Jira tidak ada (lihat browseUrl di atas).
// Mengembalikan null bila panggilan gagal — pemanggil lalu memakai
// `self` saja seperti sebelumnya, bukan error. Satu panggilan per
// fetchGraphData, paralel dengan bacaan issue awal.
export async function getSiteBaseUrl() {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/serverInfo`);
    if (!res.ok) {
      console.log(`REST serverInfo -> HTTP ${res.status}, no baseUrl fallback`);
      return null;
    }
    const info = await res.json();
    const baseUrl = typeof info?.baseUrl === 'string' ? info.baseUrl.replace(/\/$/, '') : null;
    return baseUrl || null;
  } catch (e) {
    console.log(`REST serverInfo -> error ${String(e)}, no baseUrl fallback`);
    return null;
  }
}

// Panggilan Teamwork Graph dengan SATU kali percobaan ulang + log isi
// error yang lengkap.
//
// Latar belakang (verifikasi browser v3.0.0, 2026-11-27 07:44–07:49
// UTC): query `atlassianUserInTeams` mengembalikan `errors` pada 3
// dari 5 pemanggilan dengan input yang SAMA (akun + query tidak
// berubah) — 2 pemanggilan lain berhasil. Kode v3.0.0 hanya mencatat
// "errors, team skipped" TANPA isi errornya, jadi akar masalahnya
// tidak bisa diketahui dari `forge logs`; dan aksi Rovo
// whos-working-on mengembalikan error TWG itu ke agent tanpa log
// apa pun, sehingga agent menjawab "I don't have permission..." tanpa
// jejak di log. Sejak perbaikan ini: tiap percobaan yang gagal
// mencatat ISI LENGKAP `data.errors` (bukan hanya "errors"), dan
// dicoba sekali lagi — kegagalan sesaat (transient) tidak langsung
// menggagalkan fitur. `requestFn` mengembalikan response Forge
// (punya .json()); yang dikembalikan helper ini adalah JSON yang
// sudah di-parse (atau `{ errors: [...] }` bila kedua percobaan
// gagal/lempar).
export async function teamworkGraphJson(requestFn, label) {
  let data = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await requestFn();
      data = await response.json();
    } catch (e) {
      console.log(`TWG ${label}: attempt ${attempt} threw ${String(e)}`);
      if (attempt === 2) return { errors: [{ message: String(e) }] };
      continue;
    }
    if (!data?.errors) return data;
    console.log(`TWG ${label}: attempt ${attempt} errors ${JSON.stringify(data.errors)}`);
  }
  return data;
}

// Baca remote link satu issue, saring hanya yang mengarah ke Confluence
// (URL mengandung /wiki/). Halaman Confluence yang me-link sebuah issue
// muncul di sini sebagai "mentioned on ..." — ini cara kita tahu halaman
// mana saja yang masih mereferensikan issue tersebut tanpa memanggil
// Confluence API langsung. Mengembalikan null kalau pembacaan gagal
// (pemanggil menandai node dengan staleError, bukan diam-diam "tidak
// stale").
export async function readConfluencePages(key) {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/${key}/remotelink`);
    if (!res.ok) {
      console.log(`REST remotelink: ${key} -> HTTP ${res.status}`);
      return null;
    }
    const remotes = (await res.json()) || [];
    return remotes
      .filter((r) => (r.object?.url || '').includes('/wiki/'))
      .map((r) => ({ url: r.object.url, title: derivePageTitle(r.object.url, r.object.title) }));
  } catch (e) {
    console.log(`REST remotelink: ${key} -> error ${String(e)}`);
    return null;
  }
}

// "Affects" — berapa issue BERBEDA yang bisa kena dampak kalau sebuah
// issue diubah. Definisi (dipakai node card + aksi Rovo blastRadius):
//
// Dampak mengalir searah DEPENDENSI, bukan searah edge mentah. Jira
// menyimpan tiap link di KEDUA issue, jadi daftar edge memuat tiap link
// dua kali (satu per arah): "A blocks B" muncul sebagai A->B "blocks"
// DAN B->A "is blocked by". Keduanya adalah SATU link yang sama dilihat
// dari dua sisi — bukan dua dampak. Kalau dampak dihitung dengan
// mengikuti edge mentah apa adanya, graph demo jadi strongly connected
// dan SEMUA node dapat angka 4 — angka yang tidak membedakan apa-apa
// dan menyesatkan. Jadi:
//   - edge "blocks" (dan relasi lain yang bukan bentuk inward):
//     dampak mengalir searah edge (dari blocker ke yang di-block).
//   - edge inward (link yang sama dilihat dari sisi yang di-block,
//     mis. "is blocked by"): dampak mengalir BERLAWANAN arah edge
//     (kembali ke blocker). Arah inward TIDAK ditebak dari nama
//     relasi — tiap edge membawa flag `inward` dari struktur data
//     Jira (link.inwardIssue = edge masuk, link.outwardIssue = edge
//     keluar); regex nama Inggris "/^is ... by$/" hanya fallback
//     untuk edge tanpa flag (payload lama / tes unit).
//   - "relates to" dan relasi simetris lain: nama outward dan inward
//     tipe link-nya SAMA, jadi tidak punya arah yang bermakna —
//     dampak mengalir dua arah, konsisten dengan blast radius panel,
//     yang juga mengikuti link relates-to. (Simetri dibaca dari DATA
//     tipe link — link.type.outward === link.type.inward — bukan dari
//     daftar nama; lihat flag `symmetric` di impactReachable.)
//   - self-loop diabaikan (issue tidak memengaruhi dirinya sendiri).
// Angka yang dihasilkan untuk rantai demo 5 node (CLSD-6..10):
// CLSD-6: 4, CLSD-7: 0, CLSD-8: 4, CLSD-9: 1, CLSD-10: 0.
// (CLSD-7 dan CLSD-10 adalah daun — tidak ada issue yang bergantung
// pada mereka, jadi mengubah mereka aman; CLSD-6 "Affects 4" sama
// dengan jumlah issue lain di blast radius-nya.)
//
// Mengembalikan Map<key, string[]> — tiap issue dipetakan ke daftar
// issue lain yang terjangkau lewat arah dampak, diurutkan menurut hop
// lalu key supaya hasilnya deterministik (dipakai aksi Rovo untuk
// daftar "affected").
export function impactReachable(nodes, edges) {
  const adj = new Map();
  for (const n of nodes) adj.set(n.key, new Set());
  for (const e of edges) {
    if (!adj.has(e.from) || !adj.has(e.to) || e.from === e.to) continue;
    // Relasi simetris (nama outward = nama inward, mis. "relates to"):
    // tidak punya arah yang bermakna — dampak mengalir dua arah, apa
    // pun flag inward-nya. Ini DATA dari tipe link Jira, bukan daftar
    // nama di kode: fetchGraphData mengisi `symmetric` dari
    // link.type.outward === link.type.inward.
    if (e.symmetric === true) {
      adj.get(e.from).add(e.to);
      adj.get(e.to).add(e.from);
      continue;
    }
    // Arah inward berasal dari DATA, bukan dari nama: tiap edge yang
    // dibuat fetchGraphData membawa flag `inward` (true bila link
    // Jira-nya inwardIssue, false bila outwardIssue). Regex nama
    // Inggris "/^is ... by$/" hanya fallback untuk edge tanpa flag
    // (payload lama / tes unit) — tipe link kustom ("is child of" /
    // "is parent of") atau Jira berbahasa lain tetap benar arahnya
    // selama flag-nya ada (R5, review round 3).
    const inward = typeof e.inward === 'boolean'
      ? e.inward
      : /^is\s+.+\s+by$/i.test(e.relation || '');
    const [src, dst] = inward ? [e.to, e.from] : [e.from, e.to];
    adj.get(src).add(dst);
  }
  const hopOf = new Map(nodes.map((n) => [n.key, n.hop ?? 0]));
  const out = new Map();
  for (const n of nodes) {
    const seen = new Set();
    const queue = [...adj.get(n.key)];
    while (queue.length) {
      const k = queue.shift();
      if (seen.has(k) || k === n.key) continue;
      seen.add(k);
      for (const m of adj.get(k) || []) if (!seen.has(m)) queue.push(m);
    }
    out.set(n.key, [...seen].sort((a, b) => (hopOf.get(a) - hopOf.get(b)) || (a < b ? -1 : 1)));
  }
  return out;
}

// Hitung "Affects N" per node dari impactReachable di atas: jumlah issue
// berbeda yang terjangkau. Dipakai fetchGraphData untuk mengisi
// node.affects (ditampilkan di tiap kartu node).
export function computeAffects(nodes, edges) {
  const reach = impactReachable(nodes, edges);
  const out = new Map();
  for (const n of nodes) out.set(n.key, (reach.get(n.key) || []).length);
  return out;
}

// Normalisasi SATU link Jira menjadi bentuk yang digambar (M3): satu
// entri per pasangan link, dengan arah KELUAR. Jira menyimpan tiap link
// di kedua issue — dari sisi issue yang di-block, link yang sama muncul
// sebagai inward ("is blocked by"); dari sisi blocker sebagai outward
// ("blocks"). Keduanya SATU link yang sama, jadi digambar sekali saja,
// dari blocker ke yang di-block, dengan nama outward. "relates to"
// tidak punya arah yang bermakna (nama outward = inward), jadi dipakai
// apa adanya. Link tanpa type Jira ("relates") juga dipakai apa adanya.
function normalizeLink(key, otherKey, link) {
  if (link.outwardIssue) {
    return { from: key, to: otherKey, relation: link.type?.outward || 'relates' };
  }
  return { from: otherKey, to: key, relation: link.type?.outward || 'relates' };
}

// Tim assignee via Teamwork Graph (M1 — SATU fitur TWG beneran, pakai
// scope read:graph:team:atlassian yang SUDAH dideklarasikan).
// Curated query atlassianUserInTeams (katalog resmi developer.atlassian.com
// /platform/teamwork-graph/curated-queries — "Teams the user belongs to,
// most recently updated first"; bentuk field diverifikasi juga dari
// tutorial Codegeist TWG yang sama polanya dengan assignedWork yang
// sudah terbukti jalan): mengembalikan tim-tim user, pertama = yang
// terakhir diperbarui. Satu panggilan per assignee unik, paralel.
// Gagal (query tidak dikenal / tanpa data / tanpa izin / TWG error) ->
// tim kosong, TANPA menggagalkan graph: panel tetap tampil tanpa tim.
// Hanya tim pertama yang dipakai (yang paling relevan).
const USER_TEAMS_QUERY = `
  query wiwok_userTeams($userId: ID!, $first: Int) {
    atlassianUserInTeams(userId: $userId, first: $first) {
      edges { node { ... on AtlassianTeam { id displayName } } }
    }
  }
`;

async function fetchTeamsByAccount(accountIds) {
  const out = new Map();
  if (!accountIds.length) return out;
  const results = await Promise.all(accountIds.map(async (accountId) => {
    try {
      const userId = `ari:cloud:identity::user/${accountId}`;
      // Satu percobaan ulang bila TWG mengembalikan errors (lihat
      // teamworkGraphJson — kegagalan sesaat terbukti live 3 dari 5
      // pemanggilan); isi error lengkap dicatat di log oleh helper.
      const data = await teamworkGraphJson(
        () => api.asUser().requestTeamworkGraph(
          USER_TEAMS_QUERY,
          { userId, first: 5 },
          'wiwok_userTeams'
        ),
        'userTeams'
      );
      if (data?.errors) {
        console.log(`TWG userTeams: ${accountId} -> errors after retry, team skipped`);
        return [accountId, []];
      }
      const edges = data?.data?.atlassianUserInTeams?.edges || [];
      return [accountId, edges.map((e) => e.node?.displayName).filter(Boolean)];
    } catch (e) {
      console.log(`TWG userTeams: ${accountId} -> error ${String(e)}, team skipped`);
      return [accountId, []];
    }
  }));
  for (const [accountId, names] of results) out.set(accountId, names);
  return out;
}

// fetchGraphData — gabungan untuk frontend Custom UI dan aksi Rovo
// blastRadius. Satu panggilan ini mengembalikan seluruh graph:
//   - nodes: semua issue dari start sampai 3 hop, masing-masing dengan
//     key, summary, status, assignee (nama tampil, atau null kalau tidak
//     ada pemilik), hop (0 = issue awal), parentKey (issue yang
//     me-link-nya), relation (relasi dari parent), confluencePages
//     (halaman yang me-link issue ini), stale (true kalau kategori status
//     issue adalah Done tapi halaman Confluence masih me-link-nya),
//     dan affects (jumlah issue lain yang kena dampak — lihat
//     computeAffects di atas). Plus: links (satu entri per pasangan link
//     Jira, untuk digambar), readError/readErrorCount/readErrorKeys
//     (issue yang gagal dibaca saat traversal — graf bisa terpotong),
//     assigneeError (bacaan ulang gagal, assignee tidak diketahui —
//     BUKAN unassigned), statusCategory (kategori status Jira, untuk
//     deteksi stale), dan team (tim pertama assignee via Teamwork Graph,
//     atau null), dan webUrl (URL browse issue — dari field `self` Jira,
//     atau baseUrl serverInfo bila `self` tidak ada; untuk link di
//     tabel detail).
//   - edges: garis penghubung antar issue, dengan label relasi + hop +
//     flag `inward` (true bila link Jira-nya inwardIssue — arah dampak
//     dibaca dari flag ini, bukan dari nama relasi) dan `symmetric`
//     (true bila nama outward = nama inward tipe link-nya — dampak
//     mengalir dua arah; lihat impactReachable, R5).
//   - truncated: true kalau graph dipotong di MAX_NODES.
// Issue awal yang tidak bisa dibaca mengembalikan { error, count: 0 }.
export async function fetchGraphData(startKey) {
  // Langkah 1 — Blast Radius: BFS sampai 3 hop lewat issuelinks.
  // nodes disimpan di Map supaya tiap issue hanya muncul sekali, dengan
  // hop terkecil (jalur terpendek dari issue awal).
  const nodes = new Map();
  const edges = [];
  // Base URL situs (serverInfo) diambil paralel dengan bacaan issue
  // awal — dipakai sebagai cadangan webUrl bila `self` Jira tidak ada
  // (kegagalan 1, v3.0.0). Gagal di sini tidak menggagalkan graph:
  // getSiteBaseUrl mengembalikan null dan webUrl memakai `self` saja.
  const [start, siteBaseUrl] = await Promise.all([readIssue(startKey), getSiteBaseUrl()]);
  if (!start) {
    return { start: startKey, count: 0, nodes: [], edges: [], truncated: false, error: `cannot read issue ${startKey}` };
  }
  // webUrl per node: `self` dulu, baseUrl serverInfo sebagai cadangan
  // (lihat browseUrl). `fallbackCount` dicatat untuk log diagnostik —
  // bila > 0, berarti `self` tidak ada di respons live dan cadangan
  // yang menyelamatkan link tabel (kegagalan 1, v3.0.0).
  let fallbackCount = 0;
  const toBrowseUrl = (self, key) => {
    const fromSelf = issueBrowseUrl(self, key);
    if (fromSelf) return fromSelf;
    if (siteBaseUrl) {
      fallbackCount++;
      return `${siteBaseUrl}/browse/${key}`;
    }
    return null;
  };
  nodes.set(startKey, {
    key: startKey,
    summary: start.fields.summary || null,
    status: start.fields.status?.name || null,
    // Kategori status dari bacaan penuh (lihat isDoneStatus) — objek
    // issue lengkap membawanya, objek yang tersemat di issuelinks
    // biasanya tidak.
    statusCategory: start.fields.status?.statusCategory?.key || null,
    // URL browse issue (untuk link di tabel detail) — diturunkan dari
    // field `self` Jira, atau baseUrl serverInfo bila `self` tidak ada
    // (toBrowseUrl — kegagalan 1, v3.0.0).
    webUrl: toBrowseUrl(start.self, startKey),
    hop: 0,
    parentKey: null,
    relation: null,
    // readError/assigneeError/team diisi di langkah 2 (enrich).
    readError: false,
    assigneeError: false,
    team: null,
  });
  let truncated = false;
  // Edge dicatat lewat addEdge supaya tidak ada duplikat: satu pasang
  // issue bisa terbaca dari dua sisi (BFS + langkah pelengkap di bawah),
  // dan Jira sendiri bisa mengembalikan entri link yang sama dua kali.
  const edgeKeys = new Set();
  const addEdge = (from, to, relation, hop, inward, symmetric) => {
    const key = `${from}|${to}|${relation}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    // `inward`: true bila link Jira-nya inwardIssue (edge masuk ke
    // issue yang dibaca), false bila outwardIssue. impactReachable
    // memakai flag ini untuk arah dampak (R5) — bukan nama relasi.
    // `symmetric`: true bila nama outward dan inward tipe link-nya
    // SAMA (mis. "relates to" / "relates to") — link seperti itu tidak
    // punya arah yang bermakna, jadi dampak mengalir dua arah apa pun
    // flag inward-nya. Tanpa ini, edge inward "relates to" yang
    // dibalik akan meruntuhkan kedua arah jadi satu (CLSD-8 sempat
    // turun dari "Affects 4" ke 2). Bila tipe link tidak diketahui,
    // symmetric=true (perilaku lama: "relates" mengalir dua arah).
    edges.push({ from, to, relation, hop, inward: inward === true, symmetric: symmetric !== false });
  };
  // "links": SATU entri per pasangan link Jira — inilah yang digambar
  // frontend dan dihitung ringkasan (M3). `edges` di atas tetap ada
  // (satu entri per arah) karena impactReachable butuh arah per link.
  // Definisi: dua arah dari SATU link Jira yang sama (mis. "blocks" +
  // "is blocked by") digabung jadi satu link dengan arah keluar; dua
  // link yang BENAR-BENAR berbeda antara pasangan yang sama (mis.
  // "blocks" DAN "relates to", atau "blocks" dua arah berlawanan) tetap
  // dua link — kunci dedupe memuat arah ternormalisasi + nama relasi.
  const links = [];
  const linkKeys = new Set();
  const addLink = (from, to, relation, hop) => {
    const key = `${from}->${to}|${relation}`;
    if (linkKeys.has(key)) return;
    linkKeys.add(key);
    links.push({ from, to, relation, hop });
  };
  // readErrorKeys: key issue yang GAGAL dibaca saat traversal (BFS +
  // langkah 1b) — bukan saat enrich. Issue seperti itu tetap muncul
  // sebagai node (dari data tersemat di parent), tapi link keluarnya
  // tidak diketahui, jadi cabang di bawahnya bisa hilang diam-diam.
  // Frontend + Rovo harus menampilkannya sebagai peringatan (M4).
  const readErrorKeys = new Set();
  let frontier = [startKey];
  for (let hop = 1; hop <= 3 && frontier.length; hop++) {
    // Paralel per hop (alasan sama seperti getLinkedIssues): graph besar
    // dengan pembacaan sekuensial berisiko melewati limit 25 detik
    // function Forge. Issue awal sengaja dibaca dua kali (sekali di atas
    // untuk validasi, sekali di sini sebagai frontier hop 1) — biayanya
    // satu panggilan, dan menjaga loop tetap sederhana.
    const issues = await Promise.all(frontier.map(async (key) => {
      const issue = await readIssue(key);
      if (!issue) readErrorKeys.add(key);
      return issue;
    }));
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
        // Edge dicatat walau simpul tujuan sudah pernah dilihat (graph
        // bisa punya lebih dari satu jalur ke issue yang sama).
        // symmetric: nama outward dan inward tipe link-nya sama
        // ("relates to"/"relates to") berarti link simetris — tanpa
        // tipe link, anggap simetris (perilaku lama "relates").
        addEdge(key, otherKey, rel, hop, !!link.inwardIssue, link.type ? link.type.outward === link.type.inward : true);
        const norm = normalizeLink(key, otherKey, link);
        addLink(norm.from, norm.to, norm.relation, hop);
        if (!nodes.has(otherKey)) {
          nodes.set(otherKey, {
            key: otherKey,
            summary: other.fields?.summary || null,
            status: other.fields?.status?.name || null,
            statusCategory: other.fields?.status?.statusCategory?.key || null,
            // URL browse dari `self` issue tersemat (Jira menyertakan
            // self di outwardIssue/inwardIssue); bacaan penuh di
            // langkah 2 menyegarkannya lagi bila tersedia. Bila `self`
            // tidak ada, toBrowseUrl memakai baseUrl serverInfo
            // sebagai cadangan (kegagalan 1, v3.0.0).
            webUrl: toBrowseUrl(other.self, otherKey),
            hop,
            parentKey: key,
            relation: rel,
            readError: false,
            assigneeError: false,
            team: null,
          });
          next.push(otherKey);
          if (nodes.size >= MAX_NODES) {
            truncated = true;
            break;
          }
        }
      }
      if (truncated) break;
    }
    if (truncated) break;
    frontier = next;
  }

  // Langkah 1b — Lengkapi edge balik dari simpul hop terakhir. BFS di
  // atas hanya membaca issuelinks simpul di frontier hop 1..3; simpul
  // yang ditemukan di hop 3 (mis. CLSD-10) tidak pernah dibaca sendiri,
  // jadi edge balik mereka hilang: data Jira punya 4 pasang link x 2
  // arah = 8 edge terarah (terbukti di forge logs 2026-11-26 16:12:10
  // UTC — edge CLSD-10 -> CLSD-9 "is blocked by" tidak ada di respons).
  // Baca frontier terakhir sekali lagi (paralel) dan tambahkan edge yang
  // kedua ujungnya sudah dikenal saja — TANPA menambah simpul baru, jadi
  // graph tidak melebar melewati 3 hop. addEdge menjaga tidak ada
  // duplikat dengan edge yang sudah dicatat BFS. Satu ronde baca paralel
  // lagi masih jauh di bawah limit 25 detik. `links` (satu entri per
  // pasangan link, M3) ikut dilengkapi di sini supaya ringkasan
  // "N link(s)" cocok dengan yang digambar.
  if (frontier.length) {
    const lastIssues = await Promise.all(frontier.map(async (key) => {
      const issue = await readIssue(key);
      if (!issue) readErrorKeys.add(key);
      return issue;
    }));
    for (let i = 0; i < frontier.length; i++) {
      const key = frontier[i];
      const issue = lastIssues[i];
      if (!issue) continue;
      const srcHop = nodes.get(key)?.hop ?? 3;
      for (const link of issue.fields.issuelinks || []) {
        const other = link.outwardIssue || link.inwardIssue;
        if (!other || !nodes.has(other.key)) continue;
        const rel = link.type
          ? (link.outwardIssue ? link.type.outward : link.type.inward)
          : 'relates';
        addEdge(key, other.key, rel, srcHop, !!link.inwardIssue, link.type ? link.type.outward === link.type.inward : true);
        const norm = normalizeLink(key, other.key, link);
        addLink(norm.from, norm.to, norm.relation, srcHop);
      }
    }
  }

  // Langkah 2 — Stale-Link + assignee: untuk tiap simpul, cek remote
  // link-nya dan baca ulang issue-nya untuk assignee. Assignee TIDAK bisa
  // diandalkan dari objek issue yang tersemat di issuelinks (Jira hanya
  // menyertakan sebagian field di sana), jadi dibaca penuh di sini —
  // paralel bersama remotelink, satu ronde Promise.all untuk keduanya.
  // Hanya simpul yang berstatus Done/Closed/Resolved DAN masih di-link
  // halaman Confluence yang di-flag stale. Dibaca paralel (maks 50
  // simpul) supaya tidak menambah waktu sekuensial; hasil dipasangkan
  // kembali berurutan sesuai nodeList.
  const nodeList = [...nodes.values()];
  const enrichList = await Promise.all(nodeList.map(async (node) => {
    const [pages, full] = await Promise.all([readConfluencePages(node.key), readIssue(node.key)]);
    return {
      pages,
      assignee: full?.fields?.assignee?.displayName || null,
      assigneeAccountId: full?.fields?.assignee?.accountId || null,
      statusCategory: full?.fields?.status?.statusCategory?.key || null,
      // `self` bacaan penuh — sumber paling bisa diandalkan untuk
      // webUrl (lebih lengkap dari objek tersemat di issuelinks).
      self: full?.self || null,
      // readOk false = bacaan ulang issue ini gagal. Bedakan dari
      // "tidak ada pemilik": node dengan readOk false mungkin punya
      // pemilik, datanya saja yang tidak terbaca (M4).
      readOk: full !== null,
    };
  }));
  for (let i = 0; i < nodeList.length; i++) {
    const node = nodeList[i];
    const { pages, assignee, statusCategory, readOk, self } = enrichList[i];
    node.confluencePages = pages === null ? [] : pages;
    // URL browse: bacaan penuh didahulukan (sumber paling bisa
    // diandalkan); kalau bacaan penuh tidak memberi URL dan node belum
    // punya webUrl, toBrowseUrl mencoba `self` lalu baseUrl serverInfo
    // (cadangan — kegagalan 1, v3.0.0). Node yang sudah punya webUrl
    // dari `self` tidak dihitung sebagai fallback.
    const refreshed = issueBrowseUrl(self, node.key);
    if (refreshed) node.webUrl = refreshed;
    else if (!node.webUrl) node.webUrl = toBrowseUrl(self, node.key);
    // Assignee: nama tampil dari Jira, atau null kalau tidak ada pemilik
    // (frontend menampilkan "Unassigned" + penanda). Kalau bacaan ulang
    // gagal, JANGAN tampilkan "Unassigned" — issue itu mungkin punya
    // pemilik. Tandai assigneeError supaya frontend menampilkan
    // "Unknown" tanpa penanda NO OWNER (M4).
    node.assignee = assignee;
    node.assigneeError = !readOk;
    // readError: bacaan issue ini gagal saat traversal (BFS/langkah 1b)
    // — link keluarnya tidak diketahui, cabang di bawahnya bisa hilang.
    node.readError = readErrorKeys.has(node.key);
    // Kategori status dari bacaan penuh; kalau bacaan gagal, pakai yang
    // tersemat di issuelinks (bisa null — isDoneStatus lalu fallback ke
    // regex nama, M5).
    if (statusCategory) node.statusCategory = statusCategory;
    // Stale: hanya issue yang kategori statusnya Done DAN masih di-link
    // halaman Confluence. Nama status TIDAK dipakai (M5): "Selesai" /
    // "Done ✓" lolos dari regex nama Inggris, tapi kategorinya tetap
    // "done" — dan sebaliknya, status bernama "Done" di kategori "new"
    // TIDAK dianggap selesai.
    const done = isDoneStatus({ name: node.status, statusCategory: node.statusCategory });
    node.stale = done && node.confluencePages.length > 0;
    // staleError hanya bila issue-nya Done DAN cek halaman gagal: untuk
    // node Open, "check failed" tidak ada artinya (Open tidak mungkin
    // stale) — menampilkan "Unknown — check failed" di sana menyesatkan.
    if (pages === null && done) {
      node.staleError = true;
    }
  }

  // Langkah 2b — Tim assignee via Teamwork Graph (M1): satu panggilan
  // per assignee unik, paralel. Hanya tim pertama yang dipakai (query
  // mengembalikan tim yang terakhir diperbarui duluan). Gagal -> team
  // null, graf tetap tampil tanpa tim (lihat fetchTeamsByAccount).
  const teamByAccount = await fetchTeamsByAccount(
    [...new Set(enrichList.map((e) => e.assigneeAccountId).filter(Boolean))]
  );
  for (let i = 0; i < nodeList.length; i++) {
    const acct = enrichList[i].assigneeAccountId;
    nodeList[i].team = acct ? (teamByAccount.get(acct)?.[0] || null) : null;
  }

  // Langkah 3 — "Affects" per node (lihat computeAffects): dihitung dari
  // daftar edge FINAL (sesudah langkah 1b), supaya edge balik hop 3 ikut
  // terhitung. Angka ini tampil di tiap kartu node.
  const affects = computeAffects(nodeList, edges);
  for (const node of nodeList) {
    node.affects = affects.get(node.key) ?? 0;
  }

  // Diagnostik kegagalan 1 (v3.0.0): bila ada node yang webUrl-nya
  // datang dari cadangan serverInfo, berarti `self` Jira tidak ada di
  // respons live — log ini yang membuktikan jalur mana yang dipakai.
  // (Jumlah node ber-webUrl juga dicatat resolver di getGraphData.)
  if (fallbackCount > 0) {
    console.log(`REST graphData: webUrl fallback to serverInfo baseUrl for ${fallbackCount} node(s) — Jira \`self\` missing in live responses`);
  }

  return {
    start: startKey,
    count: nodeList.length,
    nodes: nodeList,
    edges,
    // links: SATU entri per pasangan link Jira (M3) — inilah yang
    // digambar frontend dan dihitung ringkasan ("N link(s)"). `edges`
    // tetap ada (satu entri per arah) untuk impactReachable.
    links,
    // readError*: issue yang gagal dibaca saat traversal — graf bisa
    // terpotong di bawahnya. Frontend menampilkan peringatan, Rovo
    // menyebutkannya (M4).
    readErrorCount: readErrorKeys.size,
    readErrorKeys: [...readErrorKeys],
    truncated,
  };
}
