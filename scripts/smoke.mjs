/**
 * Live smoke test against a running server. Exercises the paths that matter most for a
 * first boot: health, auth, dispute read with viewer-scoped capabilities, chat write,
 * proposal + acceptance, and the sealed-vault filter.
 *
 *   node scripts/smoke.mjs [baseUrl]
 */
const BASE = process.argv[2] ?? 'http://localhost:4000';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Password123!';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

async function api(path, { token, method = 'GET', body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}

const login = async (email) => {
  const res = await api('/api/v1/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
  if (res.status !== 200) throw new Error(`login ${email} → ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.accessToken;
};

const run = async () => {
  const health = await api('/healthz');
  check('GET /healthz', health.status === 200 && health.body.status === 'ok');
  const ready = await api('/readyz');
  check('GET /readyz (database reachable)', ready.status === 200, ready.body?.error ?? '');
  const spec = await api('/openapi.json');
  check('GET /openapi.json is OpenAPI 3.1', spec.body?.openapi === '3.1.0');

  const buyer = await login('buyer@trustedpayer.test');
  const seller = await login('seller@trustedpayer.test');
  const admin = await login('admin@trustedpayer.test');
  check('auth: buyer, seller and admin can sign in', !!buyer && !!seller && !!admin);

  const badLogin = await api('/api/v1/auth/login', {
    method: 'POST',
    body: { email: 'buyer@trustedpayer.test', password: 'wrong-password' },
  });
  check(
    'auth: wrong password returns the error envelope',
    badLogin.status === 401 && typeof badLogin.body?.error?.code === 'string',
    badLogin.body?.error?.code,
  );

  const list = await api('/api/v1/disputes', { token: buyer });
  check('GET /disputes returns the buyer’s cases', list.status === 200 && list.body.data.length > 0);

  const tier1 = list.body.data.find((d) => d.tier === 1 && d.status === 'active');
  check('seeded Tier 1 negotiation is present', !!tier1, tier1?.ref);

  const detail = await api(`/api/v1/disputes/${tier1.id}`, { token: buyer });
  check(
    'dispute detail carries viewerRole + capabilities',
    detail.body.viewerRole === 'buyer' && typeof detail.body.capabilities === 'object',
  );

  const stranger = await login('buyer2@trustedpayer.test');
  const forbidden = await api(`/api/v1/disputes/${tier1.id}`, { token: stranger });
  check('a non-party cannot read the dispute', forbidden.status === 403 || forbidden.status === 404, `status ${forbidden.status}`);

  const msg = await api(`/api/v1/disputes/${tier1.id}/messages`, {
    token: buyer,
    method: 'POST',
    body: { text: `Smoke test message ${Date.now()}` },
  });
  check('POST a chat message', msg.status === 201 || msg.status === 200, `status ${msg.status}`);

  const proposal = await api(`/api/v1/disputes/${tier1.id}/proposals`, {
    token: buyer,
    method: 'POST',
    body: {
      track: 'tier1',
      type: 'discount_refund',
      buyerAmount: 40_000,
      sellerAmount: tier1.amountNgn - 40_000,
      notes: 'Smoke test counter-proposal.',
    },
  });
  check('POST a counter-proposal', proposal.status === 201, JSON.stringify(proposal.body?.error ?? '').slice(0, 120));

  const unbalanced = await api(`/api/v1/disputes/${tier1.id}/proposals`, {
    token: buyer,
    method: 'POST',
    body: { track: 'tier1', type: 'discount_refund', buyerAmount: 1, sellerAmount: 1 },
  });
  check(
    'an unbalanced allocation is rejected with ALLOCATION_MISMATCH',
    unbalanced.body?.error?.code === 'ALLOCATION_MISMATCH',
    unbalanced.body?.error?.code,
  );

  // Sealed vault: the responding party must not see the initiator's uploads before transmission.
  const all = await api('/api/v1/disputes', { token: buyer });
  const tier3 = all.body.data.find((d) => d.tier === 3);
  if (tier3) {
    const mine = await api(`/api/v1/disputes/${tier3.id}/evidence`, { token: buyer });
    const seller2 = await login('seller2@trustedpayer.test');
    const theirs = await api(`/api/v1/disputes/${tier3.id}/evidence`, { token: seller2 });
    check('vault: initiator sees their own evidence', mine.status === 200 && mine.body.length >= 1);
    check(
      'vault: responding party sees none of it while sealed',
      theirs.status === 200 && theirs.body.length === 0,
      `saw ${theirs.body?.length}`,
    );
    const adminView = await api(`/api/v1/disputes/${tier3.id}/evidence`, { token: admin });
    check('vault: admin sees everything', adminView.status === 200 && adminView.body.length >= 1);
  }

  const overview = await api('/api/v1/admin/overview', { token: admin });
  check('admin overview is reachable by an admin', overview.status === 200);
  const denied = await api('/api/v1/admin/overview', { token: buyer });
  check('admin overview is closed to a buyer', denied.status === 403, `status ${denied.status}`);

  const cfg = await api('/api/v1/config/public');
  check('public config exposes the form vocabularies', cfg.status === 200 && !!cfg.body.reasons?.length);

  console.log(`\n${failures === 0 ? 'All smoke checks passed.' : `${failures} check(s) failed.`}`);
  process.exit(failures === 0 ? 0 : 1);
};

run().catch((err) => {
  console.error('Smoke run aborted:', err.message);
  process.exit(1);
});
