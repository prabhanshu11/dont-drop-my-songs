// Spotify Web API calls, for any person's store. Base URLs come from env so tests point them at a
// local mock (SPOTIFY_ACCOUNTS_BASE, SPOTIFY_API_BASE); nothing in tests reaches Spotify.
//
// Each store keeps its own refresh token in its kv table ('spotify_refresh_token'). Without a
// client secret (PKCE) Spotify hands out a new refresh token on every refresh, so refreshes for one
// store are serialised and the access token is reused until shortly before it expires.
const axios = require('axios');
const querystring = require('querystring');

const ACCOUNTS = () => (process.env.SPOTIFY_ACCOUNTS_BASE || 'https://accounts.spotify.com').replace(/\/+$/, '');
const API = () => (process.env.SPOTIFY_API_BASE || 'https://api.spotify.com').replace(/\/+$/, '');
const CLIENT_ID = () => process.env.CLIENT_ID;
const CLIENT_SECRET = () => process.env.CLIENT_SECRET;
const HAS_SECRET = () => !!CLIENT_SECRET() && !/^your_/.test(CLIENT_SECRET());
const REFRESH_KEY = 'spotify_refresh_token';

const tokenAuth = extra => (HAS_SECRET()
  ? { data: extra, headers: { Authorization: 'Basic ' + Buffer.from(CLIENT_ID() + ':' + CLIENT_SECRET()).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' } }
  : { data: { ...extra, client_id: CLIENT_ID() }, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });

async function tokenRequest(extra) {
  const auth = tokenAuth(extra);
  const r = await axios({ method: 'post', url: ACCOUNTS() + '/api/token', data: querystring.stringify(auth.data), headers: auth.headers, timeout: 20000 });
  return r.data;
}

const exchangeCode = (code, redirectUri, verifier) =>
  tokenRequest({ code, redirect_uri: redirectUri, grant_type: 'authorization_code', ...(verifier ? { code_verifier: verifier } : {}) });

const cache = new WeakMap();   // store -> { token, exp, chain }

function storeLogin(store, tokens) {
  if (tokens.refresh_token) store.kvSet(REFRESH_KEY, tokens.refresh_token);
  const c = cache.get(store) || { chain: Promise.resolve() };
  if (tokens.access_token) Object.assign(c, { token: tokens.access_token, exp: Date.now() + ((tokens.expires_in || 3600) - 120) * 1000 });
  cache.set(store, c);
}
const hasLogin = store => !!store.kvGet(REFRESH_KEY);

// A fresh access token for this store's stored login, or null if there is none / it was refused.
function accessToken(store) {
  const c = cache.get(store) || { chain: Promise.resolve() };
  cache.set(store, c);
  const run = async () => {
    if (c.token && c.exp > Date.now()) return c.token;
    const rt = store.kvGet(REFRESH_KEY);
    if (!rt) return null;
    try {
      const d = await tokenRequest({ grant_type: 'refresh_token', refresh_token: rt });
      if (d.refresh_token && d.refresh_token !== rt) store.kvSet(REFRESH_KEY, d.refresh_token);
      c.token = d.access_token;
      c.exp = Date.now() + ((d.expires_in || 3600) - 120) * 1000;
      return c.token;
    } catch (e) {
      console.error('Error refreshing token:', e.message);
      return null;
    }
  };
  const p = c.chain.then(run, run);
  c.chain = p.catch(() => {});
  return p;
}
function forgetToken(store) { const c = cache.get(store); if (c) { c.token = null; c.exp = 0; } }

const get = (pathOrUrl, token, opts = {}) => axios.get(/^https?:/.test(pathOrUrl) ? pathOrUrl : API() + pathOrUrl,
  { headers: { Authorization: `Bearer ${token}` }, timeout: 20000, ...opts });

async function fetchAllLikedTracks(token) {
  let allTracks = [];
  let expectedTotal = null;
  let nextUrl = API() + '/v1/me/tracks?limit=50';
  while (nextUrl) {
    const response = await get(nextUrl, token);
    allTracks = [...allTracks, ...response.data.items];
    if (typeof response.data.total === 'number') expectedTotal = response.data.total;
    nextUrl = response.data.next;
  }
  // A short list must never be saved as a check: every missing song would be
  // reported as removed. Spotify states the total on each page; refuse a mismatch.
  if (expectedTotal !== null && allTracks.length !== expectedTotal) {
    throw new Error(`Incomplete liked-songs fetch: got ${allTracks.length} of ${expectedTotal}; check not saved`);
  }
  return allTracks;
}

module.exports = { ACCOUNTS, API, CLIENT_ID, HAS_SECRET, REFRESH_KEY, exchangeCode, storeLogin, hasLogin, accessToken, forgetToken, get, fetchAllLikedTracks, axios };
