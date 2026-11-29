// graph.js — plain-SVG renderer for the Impact Graph.
//
// Layout: one horizontal ROW per hop (0 = the start issue on top, then
// 1, 2, 3 flowing downwards). Nodes sit side by side inside their hop
// row; edges are curves from a node's bottom edge to the next row's top
// edge, labelled with the Jira link relation ("blocks", "relates to",
// ...).
//
// Why rows instead of columns: the Jira issue panel is NARROW (the
// container measured under 600 px in browser verification 2026-11-27).
// Columns per hop made the graph 1032 px wide for 4 hops, so the last
// hop (CLSD-10) was clipped at the right edge even with viewBox scaling
// — the v2.4.0 min-width:600px readability floor forced horizontal
// scroll instead of fitting. Rows flip the growth direction: the graph
// grows DOWNWARDS (vertical scrolling is natural in an issue panel)
// while its width is bounded by the widest hop — 2 nodes = 512 px — so
// everything fits at full size, no scaling, no horizontal scroll. A hop
// with more nodes than fit the container wraps onto extra visual rows
// inside the same hop instead of widening the graph.
//
// No external library is used: the graph is built from plain SVG elements
// so the panel works fully offline inside the Forge iframe (Custom UI
// resources cannot rely on a CDN at runtime).
//
// Colours follow the Atlassian palette: each hop gets its own blue, and a
// stale node (Done issue still linked from a Confluence page) gets a red
// border plus a STALE badge.

// Geometry of one node box. Keep in sync with styles.css.
// Height 100 fits five text lines: key, summary, status, assignee,
// affects ("Affects N issue(s)").
const NODE_W = 220;
const NODE_H = 100;
// Gap between two nodes side by side in the same hop row.
const H_GAP = 40;
// Gap between two hop rows — room for the edge curves and their labels.
const V_GAP = 48;
const TOP = 16;
const LEFT = 16;
// Fallback row width when the container cannot be measured (for example
// in tests without a layout engine). The real panel is narrower than
// this, so the fallback only matters off-screen.
const DEFAULT_ROW_W = 640;

// One colour per hop so the Blast Radius reads at a glance.
const HOP_COLORS = {
  0: '#0747a6',
  1: '#0065ff',
  2: '#00b8d9',
  3: '#97a0af',
};

const STALE_COLOR = '#de350b';

// Amber/dark-brown for "no owner" — distinct from the red STALE badge and
// from the blue hop colours, so an unassigned node reads at a glance.
const UNASSIGNED_COLOR = '#974f0c';

// Status text colour: done-family green, open blue, anything else grey.
// "Done" di sini memakai statusCategory Jira bila ada (M5) — nama status
// bisa diganti ("Selesai", "Done ✓") dan lolos dari regex nama Inggris;
// kategorinya tetap "done". Tanpa kategori, fallback ke regex nama.
function statusColor(status, category) {
  if (typeof category === 'string' && category) return category.toLowerCase() === 'done' ? '#00875a' : (/^open$/i.test(status || '') ? '#0065ff' : '#5e6c84');
  if (/^(done|closed|resolved)$/i.test(status || '')) return '#00875a';
  if (/^open$/i.test(status || '')) return '#0065ff';
  return '#5e6c84';
}

function truncate(text, max) {
  if (!text) return '';
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

// Build an SVG element with attributes and children. Using the SVG
// namespace explicitly is required when creating elements by script.
function svgEl(tag, attrs, children) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    el.setAttribute(key, value);
  }
  for (const child of children || []) {
    el.appendChild(child);
  }
  return el;
}

function textEl(x, y, content, className) {
  const el = svgEl('text', { x, y, class: className });
  el.textContent = content;
  return el;
}

// Edge router (M2): route an edge so NO segment and NO label ever lands
// inside a node card — the v2.5.0 bug was a plain cubic from a node's
// bottom to the next row's top, which (when a hop wraps) cuts straight
// through the card sitting between the two rows, and its label lands
// inside that card (hidden behind it, since edges render under nodes).
// Rows are TOP + row*(NODE_H+V_GAP); the free gap between row r and r+1
// spans [TOP + r*(NODE_H+V_GAP) + NODE_H, TOP + (r+1)*(NODE_H+V_GAP)].
// Three cases, decided by the VISUAL rows of the two endpoints:
//   - adjacent rows (|rowDiff| == 1): the old cubic — its control points
//     keep it inside the one gap between the two rows.
//   - same row: a "U" under the row — down from the source bottom to
//     the middle of the gap below the row, across, up into the target
//     bottom. The gap below a row is always free (no card sits there).
//   - rows further apart: detour via a channel at the right edge
//     (width - 8): down from the source to the middle of the gap after
//     its row, across to the channel, down/up the channel to the gap
//     before the target row, across, into the target. Every segment
//     runs inside a free gap or in the right padding — never through a
//     card. The label always sits in a free gap (4px above its line),
//     never inside a card, whatever the container width.
// Returns { d, labelX, labelY }. `width` is the SVG's natural width.
function edgeRoute(from, to, totalRows, width) {
  const gapMidAfter = (r) => {
    if (r >= totalRows - 1) return TOP + r * (NODE_H + V_GAP) + NODE_H + TOP / 2;
    return TOP + r * (NODE_H + V_GAP) + NODE_H + V_GAP / 2;
  };
  const gapMidBefore = (r) => (r === 0 ? TOP / 2 : gapMidAfter(r - 1));
  const rowDiff = to.row - from.row;
  if (rowDiff === 0) {
    const g = gapMidAfter(from.row);
    return {
      d: `M ${from.cx} ${from.bottom} L ${from.cx} ${g} L ${to.cx} ${g} L ${to.cx} ${to.bottom}`,
      labelX: (from.cx + to.cx) / 2,
      labelY: g - 4,
    };
  }
  if (Math.abs(rowDiff) === 1) {
    const y1 = rowDiff === 1 ? from.bottom : from.top;
    const y2 = rowDiff === 1 ? to.top : to.bottom;
    const bend = Math.max(24, Math.abs(y2 - y1) / 2);
    const c1 = rowDiff === 1 ? y1 + bend : y1 - bend;
    const c2 = rowDiff === 1 ? y2 - bend : y2 + bend;
    return {
      d: `M ${from.cx} ${y1} C ${from.cx} ${c1}, ${to.cx} ${c2}, ${to.cx} ${y2}`,
      labelX: (from.cx + to.cx) / 2,
      labelY: (y1 + y2) / 2 - 4,
    };
  }
  const channelX = width - 8;
  const g1 = rowDiff > 0 ? gapMidAfter(from.row) : gapMidBefore(from.row);
  const g2 = rowDiff > 0 ? gapMidBefore(to.row) : gapMidAfter(to.row);
  const y1 = rowDiff > 0 ? from.bottom : from.top;
  const y2 = rowDiff > 0 ? to.top : to.bottom;
  return {
    d: `M ${from.cx} ${y1} L ${from.cx} ${g1} L ${channelX} ${g1} L ${channelX} ${g2} L ${to.cx} ${g2} L ${to.cx} ${y2}`,
    labelX: (from.cx + channelX) / 2,
    labelY: g1 - 4,
  };
}
// - data: the getGraphData payload { start, nodes, edges, ... }.
// - onSelect: called with an issue key when the user clicks a node, so the
//   panel can re-centre the graph on that issue.
export function renderGraph(container, data, onSelect) {
  container.innerHTML = '';

  // Group nodes by hop so each hop becomes one column.
  const byHop = new Map();
  for (const node of data.nodes) {
    if (!byHop.has(node.hop)) byHop.set(node.hop, []);
    byHop.get(node.hop).push(node);
  }
  const hops = [...byHop.keys()].sort((a, b) => a - b);

  // Position of every node: { x, y, cx, top, bottom, row } where cx is
  // the horizontal centre and top/bottom are the edge-connection sides
  // (edges flow downwards, from a node's bottom edge to the next row's
  // top edge). `row` is the VISUAL row (a hop can wrap onto several
  // visual rows) — the edge router below uses it to decide whether an
  // edge can go straight down or must detour around the cards in
  // between (M2). Nodes sit side by side inside their hop row; a hop
  // with more nodes than fit the container wraps onto extra visual rows
  // inside the same hop, so the graph never grows wider than the panel.
  //
  // The container width is read live (graph-wrap's clientWidth) so the
  // layout adapts to the real panel instead of assuming a width. When
  // it cannot be measured, DEFAULT_ROW_W is used.
  const containerW = (container && typeof container.clientWidth === 'number' && container.clientWidth > 0)
    ? container.clientWidth
    : DEFAULT_ROW_W;
  // Usable width for node boxes inside one row (SVG padding excluded).
  const availW = Math.max(NODE_W, containerW - LEFT * 2);
  const pos = new Map();
  let rowIndex = 0;
  let maxRowW = 0;
  for (const hop of hops) {
    const row = byHop.get(hop);
    let x = LEFT;
    let y = TOP + rowIndex * (NODE_H + V_GAP);
    for (const node of row) {
      // Wrap: start a new visual row inside this hop when the next node
      // would run past the container width.
      if (x + NODE_W > LEFT + availW && x > LEFT) {
        rowIndex += 1;
        x = LEFT;
        y = TOP + rowIndex * (NODE_H + V_GAP);
      }
      pos.set(node.key, { x, y, cx: x + NODE_W / 2, top: y, bottom: y + NODE_H, row: rowIndex });
      maxRowW = Math.max(maxRowW, x + NODE_W - LEFT);
      x += NODE_W + H_GAP;
    }
    // Next hop starts on a fresh row below this hop's last visual row.
    rowIndex += 1;
  }
  const totalRows = rowIndex;
  const width = LEFT * 2 + maxRowW;
  const height = TOP * 2 + (totalRows > 0 ? totalRows * NODE_H + (totalRows - 1) * V_GAP : 0);
  // The layout above already guarantees the natural width fits the
  // container (rows wrap instead of widening), so the SVG needs no
  // min-width floor — the v2.4.0 floor (min-width:600px) is exactly what
  // forced horizontal scroll and clipped CLSD-10 in panels narrower
  // than 600 px. width:100% + viewBox only scales the graph DOWN if the
  // container shrinks after render (for example on window resize);
  // max-width keeps it at natural size on wide panels so text never
  // enlarges past its designed size. At full size the text renders at
  // its CSS sizes (key 13 px, summary 12 px) — nothing is shrunk to
  // fit. Atribut width/height tetap dipertahankan sebagai fallback.
  const svg = svgEl('svg', {
    width, height, viewBox: `0 0 ${width} ${height}`, role: 'img',
    style: `width:100%;height:auto;max-width:${width}px`,
  });

  // Arrowhead marker, reused by every edge.
  const defs = svgEl('defs', {}, [
    svgEl('marker', {
      id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5,
      markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse',
    }, [svgEl('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: '#97a0af' })]),
  ]);
  svg.appendChild(defs);

  // Edges first (under the nodes). One drawn edge per LINK (M3): the
  // payload's `links` already merges each two-way Jira link into one
  // entry with the outward direction — drawing `edges` instead would
  // draw every link twice, with two labels stacked at the same
  // coordinates. Older payloads (or a missing links field) fall back
  // to `edges`. The route comes from edgeRoute (M2): no segment and no
  // label ever lands inside a node card. Long relation names are cut
  // to 24 characters so the label cannot spill out of its 48 px gap.
  const drawEdges = Array.isArray(data.links) ? data.links : (data.edges || []);
  for (const edge of drawEdges) {
    const from = pos.get(edge.from);
    const to = pos.get(edge.to);
    if (!from || !to || edge.from === edge.to) continue; // target cut off by MAX_NODES; self-loop skipped
    const route = edgeRoute(from, to, totalRows, width);
    const path = svgEl('path', {
      d: route.d,
      fill: 'none', stroke: '#97a0af', 'stroke-width': 1.5, markerEnd: 'url(#arrow)',
    });
    svg.appendChild(path);
    const label = textEl(route.labelX, route.labelY, truncate(edge.relation || 'relates', 24), 'edge-label');
    label.setAttribute('text-anchor', 'middle');
    svg.appendChild(label);
  }

  // Nodes on top of the edges.
  for (const node of data.nodes) {
    const p = pos.get(node.key);
    if (!p) continue;
    const hopColor = HOP_COLORS[node.hop] || HOP_COLORS[3];
    const isStart = node.key === data.start;
    const group = svgEl('g', {
      style: 'cursor: pointer',
      // Keyboard / screen-reader access: a node is a button, not just
      // a mouse target. tabindex="0" puts it in the tab order,
      // role="button" tells assistive tech it is actionable, and the
      // aria-label reads "KEY: summary, status" (plain text via
      // setAttribute — never innerHTML — so a summary cannot inject
      // markup). Enter/Space below call the same onSelect as a click,
      // so mouse behaviour does not change.
      tabindex: '0',
      role: 'button',
      'aria-label': `${node.key}: ${node.summary || ''}, ${node.status || '?'}`,
    });

    // Full "KEY — summary (status)" as a hover tooltip, plus assignee
    // (and their team, from the Teamwork Graph), affects count, and any
    // read warning — so the owner, the team and the downstream impact
    // are visible even in the narrow panel. A node whose issue read
    // failed says so here instead of pretending its data is complete.
    const title = svgEl('title', {}, []);
    title.textContent = `${node.key} — ${node.summary || ''} (${node.status || '?'})${node.assigneeError ? ' — Assignee unknown (read failed)' : node.assignee ? ` — Assignee: ${node.assignee}${node.team ? ` (${node.team})` : ''}` : ' — Unassigned'} — Affects ${node.affects ?? 0} issue(s)${node.stale ? ' — STALE: Confluence page still links this done issue' : ''}${node.readError ? ' — Issue read failed, graph may be incomplete' : ''}`;
    group.appendChild(title);

    // Node box. The start issue gets a thicker outline; a stale node gets
    // a red outline instead of its hop colour.
    group.appendChild(svgEl('rect', {
      x: p.x, y: p.y, width: NODE_W, height: NODE_H, rx: 8,
      fill: '#ffffff',
      stroke: node.stale ? STALE_COLOR : hopColor,
      'stroke-width': isStart ? 3 : 2,
    }));
    // Hop colour bar on the left edge of the box, clipped to the box's
    // own rounded shape: a plain rx:3 bar on an rx:8 box does NOT follow
    // the corners — its squarer corners poke out past the box's curve
    // and leave a notch at the top and bottom (visible in ca's phone
    // screenshot 2026-11-27 ~00:56 WITA). Clipping the bar to the box
    // makes the bar's corners follow the box exactly, with no bump.
    // The clipPath id uses the issue key, which is unique per graph.
    group.appendChild(svgEl('clipPath', { id: `clip-${node.key}` }, [
      svgEl('rect', { x: p.x, y: p.y, width: NODE_W, height: NODE_H, rx: 8 }),
    ]));
    group.appendChild(svgEl('rect', {
      x: p.x, y: p.y, width: 6, height: NODE_H,
      fill: node.stale ? STALE_COLOR : hopColor,
      'clip-path': `url(#clip-${node.key})`,
    }));
    group.appendChild(textEl(p.x + 16, p.y + 22, node.key, 'node-key'));
    group.appendChild(textEl(p.x + 16, p.y + 42, truncate(node.summary || '', 28), 'node-summary'));
    const status = textEl(p.x + 16, p.y + 58, node.status || '?', 'node-status');
    status.setAttribute('fill', statusColor(node.status, node.statusCategory));
    group.appendChild(status);
    // Assignee line (fourth line). "Unassigned" is amber + bold so an
    // ownerless issue stands out even without reading the table. When
    // the assignee's team is known (Teamwork Graph, M1) it is shown
    // after the name: "Wiwok Detok · TWG Demo Team".
    // When the assignee read FAILED (assigneeError, M4) the line shows
    // "Unknown" instead — the issue may have an owner, the data just
    // could not be read, so it must NOT be shown as "Unassigned".
    let assigneeText;
    let assigneeClass;
    if (node.assigneeError) {
      assigneeText = 'Unknown';
      assigneeClass = 'node-assignee-unassigned';
    } else if (node.assignee) {
      assigneeText = truncate(node.team ? `${node.assignee} · ${node.team}` : node.assignee, 28);
      assigneeClass = 'node-assignee';
    } else {
      assigneeText = 'Unassigned';
      assigneeClass = 'node-assignee-unassigned';
    }
    group.appendChild(textEl(p.x + 16, p.y + 76, assigneeText, assigneeClass));
    // Downstream impact (fifth line): how many OTHER issues in this
    // graph would be affected if this issue changed — the same "Affects"
    // numbers the resolver computes (see computeAffects). A leaf node
    // ("Affects 0 issue(s)") is safe to change: nothing depends on it.
    // Definition (honest, see computeAffects): impact flows along the
    // DEPENDENCY direction — "blocks" flows from blocker to blocked,
    // an inward link (the same link seen from the blocked side) flows
    // back to the blocker, "relates to" flows both ways, self-loops
    // are ignored. The direction is read from the link data itself
    // (outwardIssue vs inwardIssue), not guessed from the relation
    // name (R5).
    // When this issue's own read FAILED (readError, M4), the "Affects"
    // number is only a lower bound — its outgoing links are unknown —
    // so the line says so instead of showing a number that pretends
    // to be complete.
    if (node.readError) {
      group.appendChild(textEl(p.x + 16, p.y + 94, 'Read failed — may be incomplete', 'node-warn'));
    } else {
      group.appendChild(textEl(p.x + 16, p.y + 94, `Affects ${node.affects ?? 0} issue(s)`, 'node-affects'));
    }

    // STALE badge in the top-right corner of the box.
    if (node.stale) {
      group.appendChild(svgEl('rect', {
        x: p.x + NODE_W - 52, y: p.y + 8, width: 44, height: 16, rx: 3, fill: STALE_COLOR,
      }));
      const badge = textEl(p.x + NODE_W - 30, p.y + 20, 'STALE', 'node-stale');
      badge.setAttribute('text-anchor', 'middle');
      group.appendChild(badge);
    }

    // NO OWNER badge, same corner — only when the node is NOT stale (a
    // stale node already carries the red STALE badge there; the assignee
    // line below still says "Unassigned" in amber) and the assignee is
    // KNOWN to be missing. When the assignee read failed (assigneeError)
    // there is no badge: the issue may have an owner (M4).
    if (!node.assignee && !node.assigneeError && !node.stale) {
      group.appendChild(svgEl('rect', {
        x: p.x + NODE_W - 70, y: p.y + 8, width: 62, height: 16, rx: 3, fill: UNASSIGNED_COLOR,
      }));
      const badge = textEl(p.x + NODE_W - 39, p.y + 20, 'NO OWNER', 'node-noowner');
      badge.setAttribute('text-anchor', 'middle');
      group.appendChild(badge);
    }

    // Clicking a node re-centres the graph on that issue. Keyboard:
    // Enter or Space does exactly the same (the group is focusable,
    // see tabindex/role above); Space's default scroll is prevented.
    group.addEventListener('click', () => onSelect(node.key));
    group.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        onSelect(node.key);
      }
    });
    svg.appendChild(group);
  }

  container.appendChild(svg);

  // Legend under the graph. Built with DOM APIs (textContent), never
  // innerHTML — the hop numbers and labels are constants today, but
  // the same rule as the tables applies: build, don't interpolate.
  const legend = document.createElement('div');
  legend.className = 'legend';
  const legendTitle = document.createElement('strong');
  legendTitle.textContent = 'Blast radius by hop:';
  legend.appendChild(legendTitle);
  for (const hop of hops) {
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = HOP_COLORS[hop] || HOP_COLORS[3];
    legend.appendChild(swatch);
    legend.appendChild(document.createTextNode(`hop ${hop}`));
  }
  const staleSwatch = document.createElement('span');
  staleSwatch.className = 'swatch';
  staleSwatch.style.background = STALE_COLOR;
  legend.appendChild(staleSwatch);
  legend.appendChild(document.createTextNode('stale link (done issue still linked from Confluence)'));
  const unassignedSwatch = document.createElement('span');
  unassignedSwatch.className = 'swatch';
  unassignedSwatch.style.background = UNASSIGNED_COLOR;
  legend.appendChild(unassignedSwatch);
  legend.appendChild(document.createTextNode('unassigned (no owner)'));
  container.appendChild(legend);

  // What "Affects" means, in one line under the legend — the definition
  // is easy to misread (it is NOT "how many issues this one links to").
  // Same definition as computeAffects in src/graph-data.js.
  const affectsNote = document.createElement('p');
  affectsNote.className = 'affects-note';
  affectsNote.textContent = '“Affects” counts the issues that depend on this one through its links: “blocks” flows from the blocker to the blocked issue, “relates to” counts both ways.';
  container.appendChild(affectsNote);
}

// Details table under the graph: the same data as a plain table, so the
// information stays readable even if the SVG is too wide, and screen
// readers / keyboard users get the full picture.
//
// SECURITY: rows are built with DOM APIs (textContent / property
// assignment), never innerHTML with issue data — summaries, titles and
// URLs come from Jira/Confluence and are user-controlled, so interpolating
// them into HTML would be an XSS hole inside the panel iframe. Links are
// only rendered as <a> when the URL is http(s); anything else is shown
// as plain text.
function cell(text) {
  const td = document.createElement('td');
  td.textContent = text == null ? '' : String(text);
  return td;
}

// One table cell holding the Confluence pages that link an issue.
// Shared by renderDetails and renderStaleList so both tables render
// page links the same safe way (DOM API only — see the SECURITY note
// above renderDetails).
function pagesCell(pages) {
  const td = document.createElement('td');
  const list = pages || [];
  if (!list.length) {
    td.textContent = '—';
    return td;
  }
  list.forEach((p, i) => {
    if (i > 0) td.appendChild(document.createElement('br'));
    if (/^https?:\/\//i.test(p.url || '')) {
      const a = document.createElement('a');
      a.href = p.url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = p.title || p.url;
      td.appendChild(a);
    } else {
      td.appendChild(document.createTextNode(p.title || p.url || ''));
    }
  });
  return td;
}

// One table cell holding the assignee of an issue. Shared by
// renderDetails and renderStaleList so both tables render the assignee
// the same safe way (DOM API only — see the SECURITY note above
// renderDetails).
// - assignee known: name, plus the team (Teamwork Graph, M1) on a
//   second line when known.
// - no assignee: "Unassigned" in amber.
// - assignee read FAILED (assigneeError, M4): "Unknown — check failed"
//   — the issue may have an owner; it must NOT read as "Unassigned".
function assigneeCell(node) {
  const td = document.createElement('td');
  if (node.assigneeError) {
    const un = document.createElement('span');
    un.className = 'stale-no';
    un.textContent = 'Unknown — check failed';
    td.appendChild(un);
  } else if (node.assignee) {
    td.appendChild(document.createTextNode(node.assignee));
    if (node.team) {
      td.appendChild(document.createElement('br'));
      const team = document.createElement('span');
      team.className = 'team';
      team.textContent = node.team;
      td.appendChild(team);
    }
  } else {
    const un = document.createElement('span');
    un.className = 'unassigned';
    un.textContent = 'Unassigned';
    td.appendChild(un);
  }
  return td;
}

// One table cell holding an issue key. When the node carries a
// webUrl (derived from the issue's Jira `self` field — see
// issueBrowseUrl in src/graph-data.js), the key is a link to the
// issue in Jira (new tab, noopener); otherwise it stays plain bold
// text. Built with DOM APIs only (same XSS rule as the rest of this
// file): the URL is only used as a link when it is http(s) — anything
// else renders as text, so a crafted webUrl cannot become a
// `javascript:` link.
function keyCell(node) {
  const td = document.createElement('td');
  const keyStrong = document.createElement('strong');
  keyStrong.textContent = node.key;
  if (/^https?:\/\//i.test(node.webUrl || '')) {
    const a = document.createElement('a');
    a.setAttribute('href', node.webUrl);
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener');
    a.appendChild(keyStrong);
    td.appendChild(a);
  } else {
    td.appendChild(keyStrong);
  }
  return td;
}

export function renderDetails(container, data) {
  container.innerHTML = '';
  const heading = document.createElement('h2');
  heading.textContent = 'Linked issues';
  container.appendChild(heading);

  if (!data.nodes.length) {
    const empty = document.createElement('p');
    empty.textContent = 'No linked issues found.';
    container.appendChild(empty);
    return;
  }

  const table = document.createElement('table');
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const label of ['Issue', 'Summary', 'Status', 'Assignee', 'Hop', 'Linked by', 'Stale', 'Confluence pages']) {
    const th = document.createElement('th');
    th.textContent = label;
    headRow.appendChild(th);
  }
  head.appendChild(headRow);
  table.appendChild(head);

  const body = document.createElement('tbody');
  for (const node of data.nodes) {
    const row = document.createElement('tr');

    row.appendChild(keyCell(node));

    // Summary. A node whose own issue read failed gets a plain
    // "read failed" note here too (M4) — its summary/status come from
    // the parent's embedded data and may be stale.
    const summaryCell = document.createElement('td');
    summaryCell.appendChild(document.createTextNode(node.summary || ''));
    if (node.readError) {
      const warn = document.createElement('span');
      warn.className = 'stale-no';
      warn.textContent = ' — read failed';
      summaryCell.appendChild(warn);
    }
    row.appendChild(summaryCell);
    row.appendChild(cell(node.status || ''));

    row.appendChild(assigneeCell(node));

    row.appendChild(cell(node.hop));

    row.appendChild(cell(
      node.parentKey ? `${node.parentKey} (${node.relation || 'relates'})` : '— start issue'
    ));

    const staleCell = document.createElement('td');
    if (node.staleError) {
      const warn = document.createElement('span');
      warn.className = 'stale-no';
      warn.textContent = 'Unknown — check failed';
      staleCell.appendChild(warn);
    } else if (node.stale) {
      const yes = document.createElement('span');
      yes.className = 'stale-yes';
      yes.textContent = 'Yes — page still links a done issue';
      staleCell.appendChild(yes);
    } else {
      const no = document.createElement('span');
      no.className = 'stale-no';
      no.textContent = 'No';
      staleCell.appendChild(no);
    }
    row.appendChild(staleCell);

    row.appendChild(pagesCell(node.confluencePages));

    body.appendChild(row);
  }
  table.appendChild(body);
  container.appendChild(table);
}

// Stale Links tab: only the stale nodes of the current blast radius —
// done issues that Confluence pages still link to. Same data as the
// Graph tab, filtered, so the tab always agrees with the graph. Empty
// state is a plain sentence, never a blank panel.
export function renderStaleList(container, data) {
  container.innerHTML = '';
  const heading = document.createElement('h2');
  heading.textContent = 'Stale links';
  container.appendChild(heading);

  const intro = document.createElement('p');
  intro.textContent = 'Done issues in this blast radius that Confluence pages still link to. The linked docs may describe work that is already finished — update the page or remove the link.';
  container.appendChild(intro);

  const staleErrorCount = data.nodes.filter((n) => n.staleError).length;
  if (staleErrorCount) {
    const warn = document.createElement('p');
    warn.className = 'stale-no';
    warn.textContent = `Stale check failed for ${staleErrorCount} issue(s) — their status is unknown, so they are not listed here.`;
    container.appendChild(warn);
  }

  const staleNodes = data.nodes.filter((n) => n.stale);
  if (!staleNodes.length) {
    const empty = document.createElement('p');
    empty.textContent = 'No stale links in this blast radius — every done issue here is either not linked from Confluence or still open.';
    container.appendChild(empty);
    return;
  }

  const table = document.createElement('table');
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const label of ['Issue', 'Summary', 'Status', 'Assignee', 'Confluence pages']) {
    const th = document.createElement('th');
    th.textContent = label;
    headRow.appendChild(th);
  }
  head.appendChild(headRow);
  table.appendChild(head);

  const body = document.createElement('tbody');
  for (const node of staleNodes) {
    const row = document.createElement('tr');
    row.appendChild(keyCell(node));
    row.appendChild(cell(node.summary || ''));
    row.appendChild(cell(node.status || ''));
    row.appendChild(assigneeCell(node));
    row.appendChild(pagesCell(node.confluencePages));
    body.appendChild(row);
  }
  table.appendChild(body);
  container.appendChild(table);
}
