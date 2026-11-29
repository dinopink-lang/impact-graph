// Rovo action (spike): list Jira work items assigned to a person, or to
// the user asking. Reuses the proven curated query from the TWG spike
// (stage 2: getMyIssues). Kept minimal: one action, no team queries.
import api, { route } from '@forge/api';
import { fetchGraphData, impactReachable, isDoneStatus, teamworkGraphJson } from './graph-data.js';

const ASSIGNED_WORK_QUERY = `
  query wiwok_assignedWork($userId: ID!, $first: Int, $after: String) {
    atlassianUserAssignedJiraWorkItems(userId: $userId, first: $first, after: $after) {
      edges { node { ... on JiraWorkItem { key summary webUrl status { name } } } }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

// Resolve a name or email to one Jira user, as the person asking (they only
// find who they can see). Needs scope read:jira-user.
async function findPerson(text) {
  const res = await api.asUser().requestJira(route`/rest/api/3/user/search?query=${text}&maxResults=5`);
  if (!res.ok) return { error: `user search failed (${res.status})` };
  const users = (await res.json()).filter((u) => u.accountType === 'atlassian' && u.active);
  if (users.length === 0) return { error: `no active person matches "${text}"` };
  if (users.length > 1) {
    return { error: `"${text}" matches ${users.length} people: ${users.map((u) => u.displayName).join(', ')}. Ask which one.` };
  }
  return { accountId: users[0].accountId, name: users[0].displayName };
}

async function personName(accountId) {
  const res = await api.asUser().requestJira(route`/rest/api/3/user?accountId=${accountId}`);
  return res.ok ? (await res.json()).displayName : accountId;
}

export async function whosWorkingOn(payload) {
  const notes = [];
  let person;
  const asked = String(payload?.person || '').trim();
  if (asked) {
    person = await findPerson(asked);
    if (person.error) return { error: person.error };
  } else {
    const id = payload?.context?.accountId || null;
    if (!id) return { error: 'I could not tell who is asking. Give me a name.' };
    person = { accountId: id, name: await personName(id) };
  }

  // Paginasi Teamwork Graph: satu halaman hanya 25 item (`first: 25`
  // + cursor `after`), jadi pengguna dengan > 25 item tidak pernah
  // melihat sisanya sebelum perbaikan ini — variabel `after` memang
  // dideklarasikan di query tapi tidak pernah diisi. Sekarang: loop
  // mengikuti pageInfo.endCursor selama hasNextPage true, sampai
  // SEMUA item terambil atau cap PAGE_CAP tercapai (4 halaman x 25 =
  // 100 item — batas wajar supaya satu aksi Rovo tidak menghabiskan
  // waktu/kuota dengan ribuan item). hasMore tetap jujur: true bila
  // server masih bilang ada halaman berikut SETELAH cap tercapai —
  // artinya ada item di luar cap yang tidak ditampilkan.
  const userId = `ari:cloud:identity::user/${person.accountId}`;
  const PAGE_SIZE = 25;
  const PAGE_CAP = 100;
  const edges = [];
  let after = null;
  let hasNextPage = false;
  do {
    // Variabel `after` HANYA dikirim bila ada cursor (halaman 2+).
    // v3.0.0 mengirim `after: null` eksplisit di halaman pertama —
    // perilaku itu berbeda dari v2.7.0 (yang tidak mengirim `after`
    // sama sekali) dan tidak bisa dibuktikan bukan penyebab kegagalan
    // TWG di verifikasi browser v3.0.0, jadi dikembalikan ke bentuk
    // v2.7.0. Panggilan TWG memakai teamworkGraphJson (satu percobaan
    // ulang + log isi error lengkap) — kegagalan sesaat terbukti live
    // dan errornya dulu tidak tercatat di log sama sekali, sehingga
    // agent menjawab "I don't have permission..." tanpa jejak.
    const variables = { userId, first: PAGE_SIZE };
    if (after) variables.after = after;
    const data = await teamworkGraphJson(
      () => api.asUser().requestTeamworkGraph(ASSIGNED_WORK_QUERY, variables, 'wiwok_assignedWork'),
      'rovo assignedWork'
    );
    if (data.errors) {
      return { error: `Teamwork Graph error: ${JSON.stringify(data.errors)}` };
    }
    const page = data?.data?.atlassianUserAssignedJiraWorkItems || {};
    edges.push(...(page.edges || []));
    hasNextPage = page.pageInfo?.hasNextPage === true;
    after = page.pageInfo?.endCursor || null;
  } while (hasNextPage && edges.length < PAGE_CAP && after);
  const pageEdges = edges.slice(0, PAGE_CAP);
  const edgeCount = pageEdges.length;
  console.log('TWG rovo assignedWork response:', edgeCount, 'assigned items');
  // Pisahkan item yang masih terbuka dari yang sudah selesai: daftar yang
  // dikembalikan adalah "assigned OPEN items" — item Done/Closed/Resolved
  // tidak boleh ikut terdaftar sebagai pekerjaan berjalan, tapi dihitung
  // (assignedDoneCount) supaya agent bisa menyebutkannya dengan jujur.
  // hasMore memberi tahu agent apakah daftar ini lengkap atau baru
  // 100 pertama (cap paginasi) — tanpa sinyal ini agent terpaksa
  // selalu bilang "mungkin tidak lengkap" walau datanya sudah lengkap.
  // "Selesai" di sini memakai isDoneStatus (statusCategory bila ada,
  // fallback regex nama) — sama seperti deteksi stale panel, supaya
  // status yang diganti namanya tidak lolos (M5). TWG hanya
  // mengembalikan nama status, jadi di sini yang bekerja adalah
  // fallback nama; kategorinya tidak tersedia dari query ini.
  const all = pageEdges.map((e) => ({
    key: e.node.key,
    summary: e.node.summary,
    status: e.node.status?.name || null,
    webUrl: e.node.webUrl,
  }));
  const isDone = (status) => isDoneStatus({ name: status });
  const items = all.filter((i) => !isDone(i.status));
  const doneCount = all.length - items.length;
  // hasMore = halaman terakhir masih bilang ada halaman berikut — itu
  // hanya bisa terjadi bila cap 100 tercapai (loop berhenti karena
  // cap, bukan karena data habis), jadi true di sini artinya jujur
  // "ada item di luar 100 yang tidak ditampilkan".
  const hasMore = hasNextPage;
  return { person: person.name, assignedOpen: items, assignedDoneCount: doneCount, hasMore, notes };
}

// Rovo action: blast radius of one issue — "what breaks if I change X?"
// Reuses fetchGraphData from src/graph-data.js (the SAME BFS traversal
// the panel uses), so the agent's answer can never disagree with the
// graph: same nodes, same edges, same stale flags. No traversal logic
// is duplicated here; only the shaping of the answer for the agent.
// Needs an issue key (for example CLSD-6) — guessing a key would make
// the agent answer about the wrong issue, so a missing key is an error
// that asks for one instead of a silent default.
export async function blastRadius(payload) {
  const key = String(payload?.issue || payload?.issueKey || '').trim().toUpperCase();
  if (!key) {
    return { error: 'Give me an issue key, for example CLSD-6.' };
  }
  const data = await fetchGraphData(key);
  if (data.error) {
    return { error: data.error };
  }
  const byKey = new Map(data.nodes.map((n) => [n.key, n]));
  const start = byKey.get(key);
  // Affected = other issues reachable from this issue along the impact
  // direction (see impactReachable in graph-data.js) — the same
  // "Affects" numbers the node cards show. Ordered by hop, then key,
  // so the list reads top-down like the graph.
  const affectedKeys = (impactReachable(data.nodes, data.edges).get(key) || []);
  const affected = affectedKeys.map((k) => {
    const n = byKey.get(k);
    return { key: k, summary: n?.summary || null, status: n?.status || null, hop: n?.hop ?? null };
  });
  // Stale links among the affected issues: done issues that Confluence
  // pages still link to — the same flag the Stale Links tab shows.
  const stale = affected
    .filter((a) => byKey.get(a.key)?.stale)
    .map((a) => ({
      key: a.key,
      summary: a.summary,
      confluencePages: (byKey.get(a.key)?.confluencePages || []).map((p) => ({ title: p.title, url: p.url })),
    }));
  const result = {
    issue: key,
    summary: start?.summary || null,
    status: start?.status || null,
    affectedCount: affected.length,
    affected,
    staleCount: stale.length,
    stale,
    truncated: data.truncated === true,
    // readError*: issue yang gagal dibaca saat traversal — graf bisa
    // terpotong di bawahnya. Agent HARUS menyebutkannya bila > 0 (lihat
    // prompts/prompt.md), jangan diam-diam menyajikan daftar yang
    // mungkin tidak lengkap sebagai lengkap (M4).
    readErrorCount: data.readErrorCount || 0,
    readErrorKeys: data.readErrorKeys || [],
  };
  console.log('TWG rovo blastRadius response:', key, '-> affected', result.affectedCount, ', stale', result.staleCount, ', read errors:', result.readErrorCount, ', truncated:', result.truncated);
  return result;
}
