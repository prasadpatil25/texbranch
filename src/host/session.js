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
//
// Without "Keep me signed in" the sign-in is in each tab's sessionStorage,
// and a project opened in a new tab takes a copy of it: the lock above does
// not help there, since each tab reads its own copy. The first tab to renew
// spent the refresh token and kept the new pair to itself, and the other
// tab's next renewal was refused (bad_refresh_token, seen on the live site
// with the projects page and an editor open past the token's 8 hours). So
// the tabs also talk (`signinPeers()`, a BroadcastChannel): a tab that
// renews says so and the others keep the new pair, and a tab whose refresh
// token is refused asks the others for theirs before giving up.
//
// The request itself is a service worker's (src/host/exchange.js), so that a
// page left before the answer came does not take the new pair with it. And
// only GitHub's refusal ends a sign-in: an answer that is not one (a 502, a
// rate limit's page) said nothing about the refresh token, and used to sign
// the person out all the same.

import { askRelay, renewalWorker } from "./exchange.js";

export const RENEW_LOCK = "rrd-auth-renew";

/** A token taken from another tab must have this long left to be worth taking. */
const STILL_GOOD_MS = 60 * 1000;

function signedOut(message, code = "") {
  return Object.assign(new Error(message), { signedOut: true, ...(code ? { code } : {}) });
}

/** The channel the site's tabs share a renewed sign-in over. */
export const AUTH_CHANNEL = "rrd-auth";

/** How long a tab whose refresh token was refused waits for another tab's answer. */
const ASK_MS = 400;

/** A sign-in's renewable fields, as one tab hands them to another. */
function shared(auth) {
  return { kind: auth.kind, login: auth.login || "", ...(auth.app ? { app: true } : {}), token: auth.token,
    refresh: auth.refresh, expiresAt: auth.expiresAt || 0, refreshExpiresAt: auth.refreshExpiresAt || 0 };
}

/** Theirs is the same account's sign-in, renewed after mine: another refresh token, a later expiry. */
function newer(theirs, mine) {
  return !!(theirs && mine && theirs.kind === mine.kind && (theirs.login || "") === (mine.login || "") &&
    !!theirs.app === !!mine.app && typeof theirs.refresh === "string" && theirs.refresh &&
    theirs.refresh !== mine.refresh && (theirs.expiresAt || 0) > (mine.expiresAt || 0));
}

/**
 * This tab's part in sharing a renewed sign-in (see above): it keeps a pair
 * another tab announces when it is newer than its own, answers a tab that
 * asks with its own pair when that is newer than the asker's, and offers
 * `announce(auth)` and `ask(auth)` to the renewer. Null without
 * BroadcastChannel. A page makes one for its life, whether or not it ever
 * renews: a tab that never renews is the one that must keep the new pair.
 * @param {{stores: object, readAuth: Function, writeAuth: Function, Channel?: Function, wait?: number}} options
 */
export function signinPeers({ stores, readAuth, writeAuth, Channel = globalThis.BroadcastChannel, wait = ASK_MS }) {
  if (typeof Channel !== "function") return null;
  let channel;
  try { channel = new Channel(AUTH_CHANNEL); } catch { return null; }
  const pending = new Map();
  const mine = () => { try { return readAuth(stores); } catch { return null; } };
  channel.onmessage = ({ data }) => {
    if (!data || typeof data !== "object" || !data.auth) return;
    if (data.type === "renewed") {
      const own = mine();
      // The account's own fields only: this tab's repository and its choice of store stay.
      if (own && own.refresh && newer(data.auth, own)) {
        const { token, refresh, expiresAt, refreshExpiresAt } = data.auth;
        try { writeAuth(stores, { ...own, token, refresh, expiresAt, refreshExpiresAt }); } catch { /* no storage */ }
      }
    } else if (data.type === "ask") {
      const own = mine();
      if (own && own.refresh && newer(own, data.auth)) channel.postMessage({ type: "answer", id: data.id, auth: shared(own) });
    } else if (data.type === "answer" && pending.has(data.id)) {
      pending.get(data.id)(data.auth);
    }
  };
  return {
    announce(auth) {
      try { channel.postMessage({ type: "renewed", auth: shared(auth) }); } catch { /* closed */ }
    },
    /** Another tab's newer pair for this sign-in, or null when none answers in time. */
    ask(auth) {
      const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
      // The asker's own token is not sent: what to compare by is enough.
      const { token, ...about } = shared(auth);
      return new Promise((resolve) => {
        const timer = setTimeout(() => { pending.delete(id); resolve(null); }, wait);
        pending.set(id, (theirs) => {
          if (!newer(theirs, auth)) return;
          clearTimeout(timer);
          pending.delete(id);
          resolve(theirs);
        });
        try { channel.postMessage({ type: "ask", id, auth: about }); } catch { clearTimeout(timer); pending.delete(id); resolve(null); }
      });
    },
    close() { try { channel.close(); } catch { /* closed */ } }
  };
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
 * `peers`: this page's signinPeers(), so a renewal is shared with the other
 * tabs and a refused one asks them first.
 * @param {{signin: {relay: string, app: {clientId: string}}, stores: object,
 *          readAuth: Function, writeAuth: Function, fetchImpl?: Function, locks?: object,
 *          now?: Function, peers?: object, worker?: object}} options
 */
export function githubAppRenewer({ signin, stores, readAuth, writeAuth, fetchImpl, locks, now = () => Date.now(), peers = null,
                                   worker = renewalWorker() }) {
  const doFetch = fetchImpl || ((...args) => globalThis.fetch(...args));
  const lockManager = locks !== undefined ? locks : (globalThis.navigator && globalThis.navigator.locks) || null;
  return ({ token, force = false } = {}) => {
    const run = async () => {
      const stored = readAuth(stores);
      if (!stored || !stored.refresh) {
        throw signedOut("This browser no longer holds the GitHub sign-in: sign in again.");
      }
      // Another tab renewed it meanwhile: its token, unspent.
      if (stored.token !== token && stored.expiresAt > now() + STILL_GOOD_MS) {
        return { token: stored.token, expiresAt: stored.expiresAt };
      }
      if (stored.refreshExpiresAt && now() >= stored.refreshExpiresAt) {
        throw signedOut("Your GitHub sign-in has expired (after six months): sign in again.");
      }
      // Renewed by the client that signed in: the GitHub App's, or the OAuth App's.
      const client = stored.app ? signin && signin.app && signin.app.clientId : signin && signin.clientId;
      if (!client) throw signedOut("This site cannot renew the GitHub sign-in: sign in again.");
      const exchange = async (refresh) => {
        const request = { url: `${signin.relay}/login/oauth/access_token`, client, refresh, keep: stored.remember === true };
        const { status, answer, at } = await worker.exchange(request) || await askRelay(request, doFetch, now);
        if (!answer.access_token && (!answer.error || status === 429)) {
          throw new Error(`The GitHub sign-in could not be renewed just now (HTTP ${status}). It is tried again with the next request.`);
        }
        return { answer, at };
      };
      /** The new pair in the browser's keeping; then the worker need not hold it. */
      const store = (from, { answer, at }) => {
        const next = { ...from, token: answer.access_token, ...appFields(answer, at, from.app === true) };
        if (!next.refreshExpiresAt) next.refreshExpiresAt = from.refreshExpiresAt;
        writeAuth(stores, next);
        worker.taken(from.refresh);
        if (peers) peers.announce(next);
        return next;
      };
      let base = stored;
      let got = await exchange(base.refresh);
      if (!got.answer.access_token && peers) {
        // Spent by another tab, which kept the new pair in its own storage.
        const theirs = await peers.ask(stored);
        if (theirs) {
          base = { ...stored, token: theirs.token, refresh: theirs.refresh,
            expiresAt: theirs.expiresAt, refreshExpiresAt: theirs.refreshExpiresAt || stored.refreshExpiresAt };
          writeAuth(stores, base);
          if (base.expiresAt > now() + STILL_GOOD_MS) return { token: base.token, expiresAt: base.expiresAt };
          got = await exchange(base.refresh);
        }
      }
      const refused = () => signedOut("Your GitHub sign-in could not be renewed: GitHub no longer accepts it. Sign in again.", got.answer.error);
      if (!got.answer.access_token) throw refused();
      let next = store(base, got);
      // An answer that waited for a page longer than its token lives (the
      // browser closed on it yesterday): its refresh token is still good.
      if (got.answer.refresh_token && next.expiresAt <= now()) {
        got = await exchange(next.refresh);
        if (!got.answer.access_token) throw refused();
        next = store(next, got);
      }
      return { token: next.token, expiresAt: next.expiresAt };
    };
    return lockManager && lockManager.request ? lockManager.request(RENEW_LOCK, run) : run();
  };
}
