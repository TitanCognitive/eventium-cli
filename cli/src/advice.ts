/**
 * Re-export, so this module path keeps working.
 *
 * The table itself moved to `@eventium/agent-runtime` when the VS Code
 * extension needed it: the extension showed the server's sentence and no
 * remedy, because the advice lived in the CLI. Copying it would have made two
 * tables that drift, and a second list is how `logout --revoke` came to call
 * an unpublished path with two tests agreeing it was fine.
 *
 * Kept as a file rather than deleted because four call sites and a test import
 * it by this path, and a re-export is a smaller change than a rename across
 * all of them.
 */
export { authorizationAdvice } from '@eventium/agent-runtime';
