/**
 * What to tell a developer when the API-key authorization gate refuses.
 *
 * Lives in the runtime, not in a client, because there are two clients and a
 * second copy of this table is a second opinion. The CLI re-exports it so its
 * own imports keep working; the VS Code extension consults the same function
 * and renders it with a native action button where one of these remedies maps
 * to a command.
 *
 * The wording is terminal-flavoured and names CLI commands. That is deliberate
 * rather than unfinished: a VS Code user has the CLI, the sentence stays true,
 * and the alternative -- per-surface wording -- means two tables that drift,
 * which is the defect being removed here. Where a surface has a better path,
 * it offers it as an ACTION alongside this text instead of rewriting it.
 *
 * Four reasons, four different remedies, and getting them confused sends
 * someone to do work that cannot help. Exported so it can be tested directly:
 * an earlier version of this lived inline, was never actually added because a
 * patch silently failed to apply, and shipped in a commit whose message said
 * it was there. Nothing caught it because nothing asserted it.
 */
import { EXTERNAL_ACCESS_PORTAL_URL } from './developer-access.js';

export function authorizationAdvice(code: string): string | null {
  switch (code) {
    case 'AUTHENTICATION_REQUIRED':
      return (
        // The case this was MISSING, which is the case that needed it. The
        // sign-in hint was keyed on NOT_AUTHENTICATED, which this CLI raises
        // locally when it holds no credential at all -- and that error's own
        // message already says to run `eventium login`. So the hint fired
        // where it was redundant and stayed silent where it was not: a
        // developer whose stored credential the server refused got the
        // server's sentence and nothing else.
        //
        // CORRECTED 2026-12-11. The old wording LED with "it may have expired or
        // been revoked — run `eventium login` to replace it", which is one cause
        // of several and the wrong default for the case that now survives most
        // often. Measured against production: the memory/MCP path refuses the
        // OAuth memory token while the developer API key reaches Atlas, so the
        // live cause here is a wrong credential KIND, or an account not
        // registered for the operation — and `eventium login` re-mints the SAME
        // kind and fails identically, sending the developer in a circle. So this
        // leads with DIAGNOSIS and names the cause a re-login cannot fix, while
        // still offering login for a genuinely stale credential.
        //
        // Deliberately different wording from the no-credential case. "You are
        // not signed in" would be wrong and confusing when the credential is
        // sitting in the keychain; what happened is that the server refused
        // the one being presented.
        'The credential this machine presented was rejected by the server.\n' +
        'Run ‘eventium doctor’ to see which credential and lane is being used — it\n' +
        'distinguishes the causes, which have different fixes.\n' +
        'If the credential is genuinely expired or revoked, ‘eventium login’ replaces it.\n' +
        'But a credential that still works for other operations is more often refused here\n' +
        'because this one needs a different credential KIND, or an account grant the key does\n' +
        'not carry — and a new sign-in mints the same kind again, so it will not change that.\n'
      );
    case 'ACCOUNT_EXECUTION_NOT_ENABLED':
      // Produced locally, by `context.ts`: the developer IS signed in with an
      // account, and account-token execution is held until the gateway
      // enforces execution scopes (2026-12-23). Never "not signed in".
      return 'Your account sign-in still reaches Atlas memory. To run the agent now, add a developer API key from the Developer Portal.\n';
    case 'SIGN_IN_EXPIRED':
      // Produced locally, by `context.ts`, when the developer DID sign in and
      // that sign-in has lapsed. Kept apart from NOT_AUTHENTICATED (2026-12-23):
      // telling a signed-in developer they are "not signed in" sends them looking
      // for a credential they already have. There is no refresh grant, so a new
      // sign-in is the remedy, and an API key remains an alternative.
      return 'Account sign-ins expire and are not renewed silently: sign in again, or use a developer API key instead.\n';
    case 'NOT_AUTHENTICATED':
      // Produced locally, by `context.ts`, when there is no credential for
      // this origin. Its message already names the remedy, so this adds the
      // part the message cannot: credentials are keyed per origin, which is
      // why one can be "signed in" and still have nothing for the endpoint
      // actually configured.
      return 'Credentials are stored per API origin, so a credential for another endpoint will not be found here.\n';
    case 'KEY_SCOPE_INSUFFICIENT':
      return (
        'Your API key does not carry the scope this operation needs.\n' +
        'Create a key with the right scopes in the Developer Portal, then run\n' +
        '\u2018eventium login --api-key <key>\u2019.\n' +
        // Said because it is a dead end a developer would otherwise spend time
        // in: no published operation reports the calling key's own scopes.
        // `GET /api/api-keys` does return them and refuses key callers
        // outright, so a key cannot ask what it is authorised for. The browser
        // Portal is the only place, and that is worth one sentence here rather
        // than a search for a flag that does not exist.
        'This CLI cannot show what your current key carries: no published endpoint reports\n' +
        'a key\u2019s own scopes. The Portal\u2019s keys page is the only place to see them.\n'
      );
    case 'OPERATION_NOT_DESCRIBED':
      return (
        // The route is a developer route that nobody has written down. Minting
        // a key cannot help and neither can a different one, but this is not
        // the dead end the other contract refusal is: the remedy is a
        // description, and saying so is the difference between "ask for this
        // to be documented" and "give up".
        'This operation is a developer route that is not described in the published API\n' +
        'contract, so the gateway is refusing it in strict mode.\n' +
        'No key will authorise it \u2014 it needs to be added to the published contract.\n' +
        'The contract is the OpenAPI document at /api/openapi.json, readable without a\n' +
        'credential; this operation is simply absent from it.\n'
      );
    case 'OUTSIDE_PUBLISHED_CONTRACT':
      return (
        // The other branch, and genuinely a dead end: the route classifies as
        // administrative or internal, so no key is an integration route for it
        // and no amount of documentation changes that.
        'The gateway classifies this operation as administrative or internal, not as part\n' +
        'of the developer API.\n' +
        'No key will authorise it \u2014 this needs a platform change, not a new credential.\n' +
        // Deliberately NOT pointing at /api/openapi.json here, which the other
        // contract refusal does. For that one the operation is eligible and
        // undescribed, so the document is where the gap is. For this one the
        // route is classified out of the developer surface, so sending someone
        // to read the contract would suggest the remedy is a description. It
        // is not: nothing a developer or a document can do changes it.
        'If you believe this should be a developer operation, that is a product decision\n' +
        'rather than a documentation gap.\n'
      );
    case 'SANDBOX_CREDENTIAL_NOT_ACCEPTED':
      return (
        // Every sandbox key shares one account, so the server accepts one only
        // for reading its own capabilities: anything else it could read or
        // write about that account would be every holder's.
        'A sandbox key is accepted only for reading its own capabilities. Every sandbox key\n' +
        'shares one account, so anything else it could read or write would be shared with\n' +
        `every other holder. Create a developer key on the API Keys page: ${EXTERNAL_ACCESS_PORTAL_URL}\n`
      );
    case 'EXTERNAL_ACCESS_REQUIRES_SESSION':
      return (
        'Turning external (MCP) access on or off needs a signed-in session, not an API key.\n' +
        `Change it on the API Keys page: ${EXTERNAL_ACCESS_PORTAL_URL}\n`
      );
    case 'CREDENTIAL_MANAGEMENT_SESSION_ONLY':
      return (
        // Contract 2026-12-24.2 made POST /api/api-keys session-only too, so the
        // sentence names creating as well as listing and revoking. DELETE keeps
        // one exception, a key revoking itself (the published classification:
        // "X-Api-Key only on its own key"), hence "any key but its own".
        // `eventium logout --revoke` is NOT that case: it revokes the sign-in
        // token at the authorization server's revocation endpoint, and uses
        // DELETE only as a fallback for deployments without one.
        'Credential management needs a signed-in browser session: an API key cannot create\n' +
        'keys, list them, or revoke any key but its own. Manage your keys on the API Keys\n' +
        `page: ${EXTERNAL_ACCESS_PORTAL_URL}\n`
      );
    case 'IDEMPOTENCY_KEY_REUSED':
      return (
        // A NEW ERROR PATH THIS CLIENT CREATED FOR ITSELF, which is why it
        // needed advice the moment the change landed. Until the runtime began
        // sending `Idempotency-Key`, the gateway could never emit this and no
        // user could ever see it.
        //
        // The server's own sentence is "use a new key", which is correct for a
        // caller that chose one and wrong for everyone here: the runtime mints
        // the key, so a user never picked it and cannot pick another. What
        // they need to know is what the refusal PROTECTED them from, and that
        // the work may already exist.
        //
        // Reached only on a RETRY inside one invocation: the first attempt was
        // charged, the stream failed before delivering an event, and the retry
        // was refused rather than charging a second time. Re-running the
        // command mints a fresh key and starts a genuinely new turn, so the
        // actionable warning is to look before doing that.
        'This turn was already charged, so the automatic retry was refused rather than\n' +
        'billing you twice. That refusal is the protection working, not a failure.\n' +
        'The earlier attempt may have completed server-side even though nothing\n' +
        'reached this terminal \u2014 check the session with \u2018eventium sessions\u2019 before\n' +
        're-running, because running again starts a NEW turn and charges for it.\n'
      );
    case 'TURN_TOO_LARGE':
      return (
        // This previously asserted "the ceiling sits above the widest
        // routed context window, so this cannot refuse a turn any model would
        // have accepted" -- and told the USER the same thing as "larger than any
        // model could accept". Neither was guarded, and the user-facing half was
        // the worse of the two: a product claiming something it cannot know.
        //
        // Measured: THIS CLIENT HOLDS NEITHER OPERAND. There is no byte ceiling
        // constant anywhere in this runtime -- searched with a positive control
        // that finds the constants which do exist -- and `context_window` is a
        // field read off the SERVER's model descriptor, not a catalogue this
        // client defines. The relationship is a server invariant between gateway
        // configuration and the routed catalogue, so no test here can assert it.
        // It belongs to the API server, which holds both operands.
        //
        // The proposed remedy -- assert `ceiling >= max(context_window)` -- is
        // therefore not implementable here, and would have been unsound anyway:
        // `types.ts:140` makes `context_window` OPTIONAL, so `max()` silently
        // skips every model lacking it, and those are the models most likely to
        // be new.
        //
        // So the repair is to STOP MAKING THE CLAIM rather than to guard it.
        // What remains is what this client can observe: the gateway refused on
        // size, before any provider was called. The actionable half below is
        // unchanged and was never the problem.
        'The gateway refused this turn on size before calling a provider, so retrying\n' +
        'will not help.\n' +
        'It usually means a conversation is being resent and grown each turn \u2014 start\n' +
        'a new session, or fork an existing one at an earlier turn with\n' +
        '\u2018eventium sessions --fork <id> --at <turn>\u2019.\n'
      );
    case 'SANDBOX_DEPENDENCY_UNAVAILABLE':
      return (
        // Narrowly classified by the gateway: only 502/503/504 from the
        // storage layer. Worth saying that this one IS worth retrying,
        // because the neighbouring sandbox failure is not.
        'A service the sandbox depends on was briefly unavailable. This one is\n' +
        'transient: running the same command again is the right response.\n'
      );
    case 'SANDBOX_STEP_FAILED':
      return (
        // A 502 that is NOT transient, which is the whole reason this needs
        // saying: the status suggests retrying and the code means the step
        // genuinely failed.
        'A step inside the sandbox failed. Despite the 502 this is not a transient\n' +
        'fault, and retrying in a loop will keep failing \u2014 the step itself needs\n' +
        'looking at.\n'
      );
    case 'OAUTH_TIMEOUT':
      return (
        // The message at the raise site says "No sign-in was completed within
        // Ns." That states WHAT HAPPENED and not WHAT TO DO, which is the
        // reported acceptance finding in the login flow rather than on a 403.
        'The sign-in window closed or was never completed, so no credential was\n' +
        'issued. Nothing is wrong with your account or your key.\n' +
        'Run the login again and finish in the window it opens — leave it open\n' +
        'until the CLI says it is done. If a corporate sign-on page redirected you\n' +
        'somewhere else, complete that first and then retry.\n'
      );
    case 'OAUTH_STATE_MISMATCH':
      return (
        // Usually mundane and occasionally not, and the advice has to carry
        // both without crying wolf: a stale tab is the common cause, and a
        // repeated mismatch on a fresh attempt is worth reporting.
        'The authorization response belonged to a different sign-in attempt, so it\n' +
        'was discarded rather than trusted. That is the check working.\n' +
        'The usual cause is an old browser tab from an earlier attempt, or two\n' +
        'logins running at once. Close any stale sign-in tabs, run the login once,\n' +
        'and use only the window it opens.\n' +
        'If it happens again on a clean attempt, report it rather than retrying —\n' +
        'a mismatch that persists is not a stale tab.\n'
      );
    case 'OAUTH_DENIED':
      return (
        // The message interpolates the server's own `error`, so the advice must
        // NOT promise that a retry fixes it. Consent declined and client
        // unregistered arrive through the same branch and only one is a retry;
        // saying "try again" for the other would be the client naming the
        // wrong cause.
        'The authorization server refused the request, and the reason it gave is in\n' +
        'the message above.\n' +
        'If you declined the consent screen, run the login again and approve it.\n' +
        'If the reason names the CLIENT rather than your choice — unauthorized,\n' +
        'unregistered, or an unexpected redirect — retrying will not change it: the\n' +
        'client registration is the matter to raise, not your account.\n'
      );
    case 'OAUTH_INVALID_GRANT':
      return (
        // The code was minted seconds earlier by a flow this process drove, so
        // "invalid" almost never means the client sent the wrong thing. The
        // exchange is NOT retryable on its own -- an authorization code is
        // single-use and, if it was rejected, is gone -- so the remedy is the
        // whole flow again, which is a different instruction from "retry".
        //
        // Carefully not asserting a cause to the developer. The cause can be
        // server-side, and a sentence about server internals is not what helps someone
        // trying to sign in. What helps is knowing that one failure means
        // start over and a repeated failure means something real.
        'The authorization code was rejected. Codes are single-use, so this one cannot be\n' +
        'retried — run ‘eventium login’ again to start a fresh sign-in.\n' +
        'If it fails repeatedly rather than occasionally, it is not transient: report it with\n' +
        'the request id above.\n'
      );
    case 'NO_DEFAULT_MODEL':
      return (
        // Until a server-side fix, the gateway flagged `claude-opus-5` as
        // the default UNCONDITIONALLY -- including when the Anthropic
        // provider was not configured. A client honouring that flag would
        // select an unavailable model and fail at the provider rather than
        // at selection: an outage instead of a choice.
        //
        // The fix puts the flag on a model that runs and publishes that as
        // a guarantee. It is COMMITTED AND UNDEPLOYED, so production still
        // emits the old shape -- and the client still reads the flag only on
        // an AVAILABLE model regardless, because a guard against a server bug
        // costs three words and the server bug already happened once.
        //
        // Either way a Gemini-only platform arrives here correctly: two
        // usable models, no stated preference.
        'The gateway offers several models and has not said which is the default,\n' +
        'so nothing picked one for you.\n' +
        'Choose one \u2014 \u2018eventium config set model <id>\u2019, or the model chip in\n' +
        'the VS Code panel.\n'
      );
    case 'AMBIGUOUS_DEFAULT_MODEL':
      return (
        'The gateway named more than one model as its default, which is a server-side\n' +
        'contradiction rather than a choice you can resolve. Pin one explicitly and\n' +
        'report the contradiction.\n'
      );
    case 'NO_MODEL_AVAILABLE':
      return (
        // Distinct from having no preference: here nothing is runnable at
        // all, and the remedy is provider configuration rather than a
        // selection anyone can make in a picker.
        'The gateway reports no runnable model. That is a platform configuration\n' +
        'matter rather than a credential or a client setting \u2014 a provider is\n' +
        'missing its configuration, and the reasons above name which.\n'
      );
    case 'ATLAS_ENTITLEMENT_UNVERIFIED':
      return (
        // The ONLY one of the three where retrying is right, and the only
        // one where saying anything about the account would be a guess:
        // the lookup failed, so nothing is known about the entitlement at
        // all. On older server builds this was indistinguishable from a
        // genuinely absent entitlement -- the check answered "no" on a
        // failed lookup and on zero rows alike.
        'The server could not check your account entitlement \u2014 the lookup itself\n' +
        'failed, which on this platform usually means a database timeout rather than\n' +
        'anything about your account.\n' +
        'Try again. If it keeps happening it is an infrastructure problem to report,\n' +
        'not an entitlement to buy.\n'
      );
    case 'ATLAS_ENTITLEMENT_ABSENT':
      return (
        // The confusion worth pre-empting: a developer holding a working
        // API key reads a 403 as a key problem and mints another one.
        // This is an ACCOUNT entitlement, checked after authentication
        // and entirely separate from what the key carries.
        'Your account has no Eventium entitlement recorded, so paid API operations\n' +
        'are refused after authentication.\n' +
        'This is not about your API key and a new key will not change it \u2014 your\n' +
        'credential was accepted, and the refusal came afterwards. It needs to be\n' +
        'granted on the account.\n'
      );
    case 'PLAN_LIMITS_NOT_CONFIGURED':
      return (
        // Fail-closed, not unavailable: the platform refuses rather than
        // serve an account it cannot meter. Saying "temporary" here is what
        // invited the retry loop this case exists to end.
        'Your account has no request allowance configured for this operation, so the\n' +
        'platform refuses it rather than serve it unmetered. This is not an outage, and\n' +
        'retrying will not change it. Your credential was accepted, so a new key will not\n' +
        'help either. The allowance has to be configured on the account by Eventium.\n'
      );
    case 'ATLAS_ENTITLEMENT_UNSPECIFIED':
      return (
        // The server refused and did NOT say which of its three causes
        // applied — today's deployed shape, `{"error": "Atlas access
        // required"}` with no reason field.
        //
        // So this says what is known and refuses to guess the rest. Naming
        // one cause here would be the expensive mistake this file exists to
        // avoid: "your entitlement is absent" told to a fully entitled
        // developer whose lookup merely failed.
        //
        // What it CAN state, because it is a property of the path rather
        // than of the account, is the lane. Measured against a release
        // candidate: `/api/dev/agent/` is exempt from this gate, so
        // a refusal there is about the running build; `/v1/` and Atlas
        // memory are gated deliberately and no deploy changes them.
        'The server refused on your account entitlement but did not say which cause\n' +
        'applied, so this cannot tell you whether the entitlement is missing, inactive,\n' +
        'or merely could not be looked up.\n' +
        'What it does NOT mean is that your API key is wrong — the credential was\n' +
        'accepted and the refusal came afterwards, so minting another will not help.\n' +
        // The path is written WITHOUT enclosing parentheses deliberately. The
        // CLI's contract test scans source for `/api/...` literals and cannot
        // tell a call from a sentence; it skips any path ending in `/` as
        // mid-concatenation, so `/api/dev/agent/ ` passes while
        // `(/api/dev/agent/)` was extracted as `/api/dev/agent/)`, matched
        // nothing published, and failed the gate. The guard was right and the
        // prose was wrong — a path in a user-facing string is indistinguishable
        // from a path being called, so the sentence moved rather than the test.
        'Which remedy applies depends on WHICH path was refused. Agent execution\n' +
        'under /api/dev/agent/ is exempt from this gate, so a refusal there is about\n' +
        'the build currently deployed. Atlas memory and the /v1/ session API require an\n' +
        'entitlement on the account, which no release will change.\n' +
        'Try once in case the lookup simply failed. If it persists, it is an account\n' +
        'matter or a deployment one, and the path tells you which.\n'
      );
    case 'ATLAS_ENTITLEMENT_INACTIVE':
      return (
        'Your account entitlement exists but is not active, so paid API operations\n' +
        'are refused after authentication.\n' +
        'Reactivating it is an account matter rather than a client or key one \u2014\n' +
        'minting a new key will not help.\n'
      );
    default:
      return null;
  }
}
