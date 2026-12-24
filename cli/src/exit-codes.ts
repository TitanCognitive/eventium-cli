/**
 * Exit codes for refusals a script must act on differently.
 *
 * Before these, every refusal exited 1, so a script could not tell an
 * allowance that resets tonight from a revoked key. The classes come from the
 * runtime's `refusalClass`, which reads the code and the refusal's shape and
 * never the text. The CLI only maps a class to a number here.
 *
 *    0  success
 *    1  any other failure
 *    2  usage error, or an approval the command could not ask for
 *   75  transient: retrying later may work (EX_TEMPFAIL), rate limits included
 *   77  NOT PERMITTED (sysexits EX_NOPERM): the credential was refused, or the
 *       action is not granted for this scope. Fix the credential or the grant.
 *   80  ALLOWANCE SPENT: a counted allowance refused the call and resets on its
 *       own window. A job can wait for the reset.
 *   81  NO ALLOWANCE: the account has no allowance for this, and nothing resets
 *       it. A person has to change the account.
 *  130  cancelled
 *
 * 80 and 81 sit outside sysexits (64-78) on purpose, so they claim no sysexits
 * meaning that does not fit, and below the shell's 126+ range. Exit codes
 * carry what a SCRIPT must do; the refusal's code and message carry what a
 * PERSON must do, so a different remedy is never a reason for a new number.
 */

import type { RefusalClass } from '@eventium/agent-runtime';

export const EX_NOPERM = 77;
export const EX_ALLOWANCE_SPENT = 80;
export const EX_NO_ALLOWANCE = 81;

/** The exit code for a refusal class, or undefined when it is not one of the three. */
export function exitCodeForRefusal(refusal: RefusalClass | null | undefined): number | undefined {
  switch (refusal) {
    case 'not_permitted':
      return EX_NOPERM;
    case 'allowance_spent':
      return EX_ALLOWANCE_SPENT;
    case 'no_allowance':
      return EX_NO_ALLOWANCE;
    default:
      return undefined;
  }
}
