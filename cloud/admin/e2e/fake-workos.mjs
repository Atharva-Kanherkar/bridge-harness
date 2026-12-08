// A local stand-in for the parts of WorkOS the console and the Worker use, for
// the browser tests only (run.mjs). It signs RS256 access tokens with a key
// made per run and serves their JWKS, runs the AuthKit authorization-code flow
// with PKCE behind a page that lists the test people, and answers the few
// server-key calls the Worker makes. The Worker reaches it through
// WORKOS_API_BASE, which it honours on loopback only.
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const b64url = (buffer) => Buffer.from(buffer).toString('base64url');
const KID = 'e2e-key';

async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function send(res, status, value, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(value));
}

export function startFakeWorkos({ port, clientId, consoleOrigin, apiKey }) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' };
  const base = `http://127.0.0.1:${port}`;
  const issuer = `${base}/user_management/${clientId}`;
  const users = new Map();
  const codes = new Map();
  const refreshTokens = new Map();
  const orgs = new Map();
  const memberships = [];
  const invitations = new Map();
  const log = [];
  let seq = 0;
  const next = (prefix) => `${prefix}_${String((seq += 1)).padStart(6, '0')}`;

  function mint(userId) {
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', kid: KID, typ: 'JWT' }));
    const claims = b64url(
      JSON.stringify({ iss: issuer, sub: userId, sid: next('session'), client_id: clientId, iat: now, exp: now + 300 }),
    );
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${claims}`);
    return `${header}.${claims}.${b64url(signer.sign(privateKey))}`;
  }

  function session(userId) {
    const refresh = b64url(randomBytes(24));
    refreshTokens.set(refresh, userId);
    const user = users.get(userId);
    return {
      access_token: mint(userId),
      refresh_token: refresh,
      user: { id: user.id, email: user.email, first_name: user.first_name, last_name: user.last_name },
    };
  }

  const cors = (origin) =>
    origin === consoleOrigin
      ? {
          'access-control-allow-origin': consoleOrigin,
          'access-control-allow-headers': 'content-type, accept',
          'access-control-allow-methods': 'POST',
          vary: 'Origin',
        }
      : {};

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, base);
    const path = url.pathname;
    log.push(`${req.method} ${path}`);
    try {
      if (req.method === 'GET' && path === `/sso/jwks/${clientId}`) return send(res, 200, { keys: [jwk] });
      if (req.method === 'GET' && path === `/user_management/${clientId}/.well-known/openid-configuration`) {
        return send(res, 200, { issuer, jwks_uri: `${base}/sso/jwks/${clientId}` });
      }
      if (req.method === 'GET' && path === '/user_management/authorize') {
        const params = url.searchParams;
        const ok =
          params.get('client_id') === clientId &&
          params.get('redirect_uri') === `${consoleOrigin}/callback` &&
          params.get('response_type') === 'code' &&
          params.get('code_challenge_method') === 'S256' &&
          params.get('code_challenge') &&
          params.get('state');
        if (!ok) return send(res, 400, { error: 'invalid_request' });
        const links = [...users.values()]
          .map((user) => {
            const approve = new URL('/__e2e/approve', base);
            approve.search = new URLSearchParams({
              user: user.id,
              state: params.get('state'),
              challenge: params.get('code_challenge'),
            }).toString();
            return `<li><a href="${approve}">Sign in as ${user.first_name}</a></li>`;
          })
          .join('');
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(`<!doctype html><title>AuthKit stand-in</title><ul>${links}</ul>`);
      }
      if (req.method === 'GET' && path === '/__e2e/approve') {
        const code = b64url(randomBytes(16));
        codes.set(code, { user: url.searchParams.get('user'), challenge: url.searchParams.get('challenge') });
        const back = new URL('/callback', consoleOrigin);
        back.search = new URLSearchParams({ code, state: url.searchParams.get('state') }).toString();
        res.writeHead(302, { location: back.toString() });
        return res.end();
      }
      if (path === '/user_management/authenticate') {
        const headers = cors(req.headers.origin);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, headers);
          return res.end();
        }
        const input = await body(req);
        if (input.client_id !== clientId) return send(res, 400, { error: 'invalid_client' }, headers);
        if (input.grant_type === 'authorization_code') {
          const pending = codes.get(input.code);
          codes.delete(input.code);
          const expected = pending && b64url(createHash('sha256').update(String(input.code_verifier)).digest());
          if (!pending || expected !== pending.challenge) return send(res, 400, { error: 'invalid_grant' }, headers);
          return send(res, 200, session(pending.user), headers);
        }
        if (input.grant_type === 'refresh_token') {
          const userId = refreshTokens.get(input.refresh_token);
          refreshTokens.delete(input.refresh_token);
          if (!userId) return send(res, 400, { error: 'invalid_grant' }, headers);
          return send(res, 200, session(userId), headers);
        }
        return send(res, 400, { error: 'unsupported_grant_type' }, headers);
      }
      if (req.method === 'GET' && path === '/user_management/sessions/logout') {
        // WorkOS only returns to a sign-out redirect it was given; this is the one the PR asks for.
        if (url.searchParams.get('return_to') !== `${consoleOrigin}/signed-out`) return send(res, 400, { message: 'return_to not allowed' });
        res.writeHead(302, { location: `${consoleOrigin}/signed-out` });
        return res.end();
      }
      // The Worker's server-key calls.
      if (req.headers.authorization !== `Bearer ${apiKey}`) return send(res, 401, { message: 'unauthorized' });
      if (req.method === 'POST' && path === '/organizations') {
        const input = await body(req);
        const org = { id: next('org'), name: input.name };
        orgs.set(org.id, org);
        return send(res, 201, org);
      }
      if (req.method === 'POST' && path === '/user_management/organization_memberships') {
        const input = await body(req);
        const membership = { id: next('om'), user_id: input.user_id, organization_id: input.organization_id, status: 'active' };
        memberships.push(membership);
        return send(res, 201, membership);
      }
      if (req.method === 'GET' && path === '/user_management/organization_memberships') {
        const data = memberships.filter(
          (m) =>
            (!url.searchParams.get('user_id') || m.user_id === url.searchParams.get('user_id')) &&
            (!url.searchParams.get('organization_id') || m.organization_id === url.searchParams.get('organization_id')),
        );
        return send(res, 200, { object: 'list', data, list_metadata: {} });
      }
      if (req.method === 'GET' && path === '/user_management/users') {
        const data = [...users.values()].filter((user) => user.email === url.searchParams.get('email'));
        return send(res, 200, { object: 'list', data, list_metadata: {} });
      }
      if (req.method === 'POST' && path === '/user_management/invitations') {
        const input = await body(req);
        const invitation = { id: next('invitation'), email: input.email, organization_id: input.organization_id, state: 'pending', accept_invitation_url: null };
        invitations.set(invitation.id, invitation);
        return send(res, 201, invitation);
      }
      const invitationPath = /^\/user_management\/invitations\/([^/]+)(?:\/(revoke|resend))?$/.exec(path);
      if (invitationPath) {
        const invitation = invitations.get(decodeURIComponent(invitationPath[1]));
        if (!invitation) return send(res, 404, { message: 'no such invitation' });
        if (req.method === 'GET' && !invitationPath[2]) return send(res, 200, invitation);
        if (req.method === 'POST' && invitationPath[2]) {
          // Revoke and resend act on a pending invitation only, as WorkOS does.
          if (invitation.state !== 'pending') return send(res, 400, { code: 'invite_not_pending' });
          if (invitationPath[2] === 'revoke') invitation.state = 'revoked';
          return send(res, 200, invitation);
        }
      }
      const orgPath = /^\/organizations\/([^/]+)$/.exec(path);
      if (req.method === 'PUT' && orgPath) {
        const org = orgs.get(decodeURIComponent(orgPath[1]));
        if (!org) return send(res, 404, { message: 'no such organization' });
        org.name = (await body(req)).name;
        return send(res, 200, org);
      }
      if (req.method === 'GET' && (path === '/connections' || path === '/directories')) {
        const data =
          path === '/connections'
            ? [{ id: 'conn_e2e', organization_id: url.searchParams.get('organization_id'), connection_type: 'OktaSAML', state: 'active', name: 'Okta' }]
            : [];
        return send(res, 200, { object: 'list', data, list_metadata: {} });
      }
      if (req.method === 'POST' && path === '/portal/generate_link') {
        return send(res, 200, { link: `https://setup.workos.test/portal/${next('link')}` });
      }
      return send(res, 404, { message: `stand-in has no ${req.method} ${path}` });
    } catch (error) {
      return send(res, 500, { message: String(error) });
    }
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () =>
      resolve({
        base,
        log,
        addUser(user) {
          users.set(user.id, user);
        },
        /** An access token for seeding through the API, as a signed-in device would hold. */
        token: (userId) => mint(userId),
        close: () => new Promise((done) => server.close(done)),
      }),
    );
  });
}
