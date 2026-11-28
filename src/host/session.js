// Renewing a GitHub App sign-in, for every tab of the site.
//
// Signed in through the GitHub App, the page holds a user token that expires
// after 8 hours and a refresh token that renews it (6 months). Renewing
// needs the app's client secret, so it goes through the sign-in relay
// (tools/signin-worker/relay.js, grant_type=refresh_token), and it spends
// the refresh token: GitHub answers a new pair and retires the old one. Two
// tabs of the site share one sign-in (localStorage, with "Keep me signed
// in"), so two renewing at once would spend the same refresh token twice and
// sign one of them out. Renewals therefore take one Web Lock for the whole
// site (`RENEW_LOCK`), and inside it read the stored sign-in again: another
// tab may have renewed meanwhile, and its token is then taken as it is.
//
// The host adapter asks for a renewal (src/host/adapter.js renewToken());
// this answers it. A refresh token that is refused or past its own expiry
// is a sign-in that is over, said as such (`signedOut`).

export const RENEW_LOCK = "rrd-auth-renew";

/** A token taken from another tab must have this long left to be worth taking. */
const STILL_GOOD_MS = 60 * 1000;

function signedOut(message) {
  return Object.assign(new Error(message), { signedOut: true });
}

/**
 * The stored sign-in's fields from a token exchange's answer. `app`: it was
 * the GitHub App that signed in -- said by the caller, from the client it
 * used, never guessed from the answer: an OAuth App that opted into expiring
 * tokens answers a refresh token too, and taken for the app, its token was
 * sent to the app's installations endpoint (403, measured on the live
 * site). A refresh token adds it and both expiry times, whichever client.
 */
export function appFields(answer, now = Date.now(), app = false) {
  const fields = app ? { app: true } : {};
  if (!answer || !answer.refresh_token) return fields;
  return {
    ...fields,
    refresh: answer.refresh_token,
    expiresAt: now + (Number(answer.expires_in) || 8 * 3600) * 1000,
    refreshExpiresAt: answer.refresh_token_expires_in ? now + Number(answer.refresh_token_expires_in) * 1000 : 0
  };
}

/**
 * A renewer for the host adapter's `renew`: ({token, force}) -> {token, expiresAt}.
 * @param {{signin: {relay: string, app: {clientId: string}}, stores: object,
 *          readAuth: Function, writeAuth: Function, fetchImpl?: Function, locks?: object, now?: Function}} options
 */
export function githubAppRenewer({ signin, stores, readAuth, writeAuth, fetchImpl, locks, now = () => Date.now() }) {
  const doFetch = fetchImpl || ((...args) => globalThis.fetch(...args));
  const lockManager = locks !== undefined ? locks : (globalThis.navigator && globalThis.navigator.locks) || null;
  return ({ token, force = false } = {}) => {
    const run = async () => {
      const stored = readAuth(stores);
      if (!stored || !stored.refresh) {
        throw signedOut("This browser no longer holds the GitHub sign-in: sign in again on the projects page.");
      }
      // Another tab renewed it meanwhile: its token, unspent.
      if (stored.token !== token && stored.expiresAt > now() + STILL_GOOD_MS) {
        return { token: stored.token, expiresAt: stored.expiresAt };
      }
      if (stored.refreshExpiresAt && now() >= stored.refreshExpiresAt) {
        throw signedOut("Your GitHub sign-in has expired (after six months): sign in again on the projects page.");
      }
      // Renewed by the client that signed in: the GitHub App's, or the OAuth App's.
      const client = stored.app ? signin && signin.app && signin.app.clientId : signin && signin.clientId;
      if (!client) throw signedOut("This site cannot renew the GitHub sign-in: sign in again on the projects page.");
      const response = await doFetch(`${signin.relay}/login/oauth/access_token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({ client_id: client, grant_type: "refresh_token", refresh_token: stored.refresh }).toString()
      });
      const answer = await response.json().catch(() => ({}));
      if (!answer.access_token) {
        throw signedOut(`Your GitHub sign-in could not be renewed (${answer.error || `HTTP ${response.status}`}): ` +
          "sign in again on the projects page.");
      }
      const next = { ...stored, token: answer.access_token, ...appFields(answer, now(), stored.app === true) };
      if (!next.refreshExpiresAt) next.refreshExpiresAt = stored.refreshExpiresAt;
      writeAuth(stores, next);
      return { token: next.token, expiresAt: next.expiresAt };
    };
    return lockManager && lockManager.request ? lockManager.request(RENEW_LOCK, run) : run();
  };
}
