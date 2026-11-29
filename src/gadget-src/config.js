// Gadget configuration — pure helper (no Forge bridge, no DOM):
// read the configured project key out of a gadget context object.
//
// The gadget view and the edit view both receive the same context
// shape from view.getContext(): `context.extension.gadgetConfiguration`
// is the object last saved with view.submit(...) in the edit view
// (stored by Jira as dashboard item properties — see the official
// jira:dashboardGadget docs). Before the gadget is ever configured
// that object is empty/missing, so this returns null and the caller
// falls back to the resolver default (CLSD) — an existing dashboard
// keeps working without being reconfigured.
//
// Kept in its own module so the harness can unit-test it in plain
// Node (the bridge + DOM parts live in index.js files that cannot be
// imported outside the Forge iframe).
export function projectKeyFromContext(context) {
  const raw = context?.extension?.gadgetConfiguration?.projectKey;
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toUpperCase();
  return key ? key : null;
}

// Client-side shape check for a project key, mirroring the resolver's
// PROJECT_KEY_RE (src/resolvers/index.js): capital letters/digits,
// starting with a letter. The resolver re-validates server-side —
// this only gives the edit view an early, friendly error.
export function isValidProjectKey(key) {
  return /^[A-Z][A-Z0-9]*$/.test(String(key || ''));
}
