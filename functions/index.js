const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');
const https = require('https');
const crypto = require('crypto');

admin.initializeApp();
const db = admin.firestore();

// VDGL_API_KEY is injected from Secret Manager at runtime via runWith({ secrets })
const VDGL_BASE = 'https://uk.api.vehicledataglobal.com';

// Cost per package in GBP (what VDGL charges us)
const PACKAGE_COSTS = {
  DataPackage2: 0.50,
  ValuationDetails: 0.20,
  MotHistoryDetails: 0.06,
  VehicleDetails: 0.15,
  TyreDetails: 0.09,
};

function hashVrm(vrm) {
  return crypto.createHash('sha256').update(vrm.toUpperCase().replace(/\s/g, '')).digest('hex').substring(0, 12);
}

// Wraps the raw HTTPS call in a Promise so async/await callers can use it.
function callVdglHttpRequest(vrm, packageName, mileage) {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({
      ApiKey: (process.env.VDGL_API_KEY || '').trim(),
      PackageName: packageName,
      Vrm: vrm,
    });
    if (mileage) params.set('Mileage', mileage.toString());

    const url = VDGL_BASE + '/r2/lookup?' + params.toString();

    https.get(url, (apiRes) => {
      let data = '';
      apiRes.on('data', (chunk) => { data += chunk; });
      apiRes.on('end', () => resolve({ statusCode: apiRes.statusCode, body: data }));
    }).on('error', reject);
  });
}

// Logs an individual VDGL call and updates daily + per-user monthly counters.
// uid is optional — web proxy calls don't carry one.
async function logVdglCall(packageName, vrm, success, statusCode, source, uid) {
  try {
    const now = new Date();
    const dayKey = now.toISOString().split('T')[0]; // YYYY-MM-DD
    const monthKey = dayKey.substring(0, 7);         // YYYY-MM
    const cost = PACKAGE_COSTS[packageName] || 0;

    // Individual call log
    await db.collection('vdgl_usage').add({
      vrm_hash: hashVrm(vrm),
      package: packageName,
      cost_gbp: cost,
      success: success,
      status_code: statusCode,
      source: source || 'proxy',
      uid: uid || null,
      day: dayKey,
      month: monthKey,
      timestamp: admin.firestore.FieldValue.serverTimestamp(),
    });

    // Daily aggregate counter
    const counterRef = db.collection('vdgl_counters').doc(dayKey);
    const pkgField = 'pkg_' + packageName;
    await counterRef.set({
      calls: admin.firestore.FieldValue.increment(1),
      cost_gbp: admin.firestore.FieldValue.increment(cost),
      success_count: admin.firestore.FieldValue.increment(success ? 1 : 0),
      error_count: admin.firestore.FieldValue.increment(success ? 0 : 1),
      [pkgField]: admin.firestore.FieldValue.increment(1),
      month: monthKey,
      last_call: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

    // Per-user monthly counter (only when uid is known)
    if (uid) {
      const userCounterRef = db.collection('vdgl_user_counters').doc(monthKey + '_' + uid);
      await userCounterRef.set({
        uid: uid,
        month: monthKey,
        calls: admin.firestore.FieldValue.increment(1),
        cost_gbp: admin.firestore.FieldValue.increment(cost),
        last_call: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    }
  } catch (e) {
    console.error('Failed to log VDGL usage:', e);
    // Don't block the response if logging fails
  }
}

// ─── Callable function for Flutter ────────────────────────────────────────────
// Requires Firebase Auth. Logs with uid so every Flutter call is attributed.
exports.vdglLookup = functions.runWith({ secrets: ['VDGL_API_KEY'] }).https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Authentication required');
  }

  const uid = context.auth.uid;
  const vrm = (data.vrm || '').trim().toUpperCase();
  const packageName = data.package || 'DataPackage2';
  const mileage = data.mileage || null;

  if (!vrm) {
    throw new functions.https.HttpsError('invalid-argument', 'Missing vrm parameter');
  }

  try {
    const { statusCode, body } = await Promise.race([
      callVdglHttpRequest(vrm, packageName, mileage),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), 15000)
      ),
    ]);

    if (statusCode === 401) {
      logVdglCall(packageName, vrm, false, statusCode, 'flutter', uid);
      throw new functions.https.HttpsError('unauthenticated', 'API authentication failed');
    }
    if (statusCode === 429) {
      logVdglCall(packageName, vrm, false, statusCode, 'flutter', uid);
      throw new functions.https.HttpsError('resource-exhausted', 'Rate limit exceeded — try again later');
    }
    if (statusCode !== 200) {
      logVdglCall(packageName, vrm, false, statusCode, 'flutter', uid);
      throw new functions.https.HttpsError('unavailable', 'API returned status ' + statusCode);
    }

    const json = JSON.parse(body);
    const responseInfo = json.ResponseInformation || {};
    const isSuccess = responseInfo.IsSuccessStatusCode !== false;
    const vdglStatus = responseInfo.StatusCode;
    const statusMsg = responseInfo.StatusMessage || 'Lookup failed';

    if (!isSuccess || (vdglStatus !== 0 && vdglStatus !== 1)) {
      logVdglCall(packageName, vrm, false, statusCode, 'flutter', uid);
      throw new functions.https.HttpsError('failed-precondition', statusMsg);
    }

    logVdglCall(packageName, vrm, true, statusCode, 'flutter', uid);
    return json;

  } catch (e) {
    if (e instanceof functions.https.HttpsError) throw e;
    // Network error or timeout
    logVdglCall(packageName, vrm, false, 0, 'flutter', uid);
    const msg = e.message === 'timeout' ? 'Request timed out' : 'VDGL request failed';
    throw new functions.https.HttpsError('unavailable', msg);
  }
});

// ─── HTTP proxy for web app ────────────────────────────────────────────────────
// Signed-in users only, because every lookup costs money. The pages reach it on their own origin (the Hosting
// rewrite /api/vdgl), so no cross-origin headers are sent.
const DAILY_LIMIT_PER_USER = 10;   // lookups per signed-in user per day (UTC)
const DAILY_LIMIT_ALL_USERS = 40;  // all non-admin users together per day
const DAILY_LIMIT_ADMIN = 200;     // each admin, for bulk uploads
const PLATE = /^[A-Z0-9]{1,8}$/;

async function signedInUser(req) {
  const match = /^Bearer (.+)$/.exec(req.get('authorization') || '');
  if (!match) return null;
  try {
    const token = await admin.auth().verifyIdToken(match[1]);
    return token.firebase?.sign_in_provider === 'anonymous' ? null : token;
  } catch (e) {
    return null;
  }
}

async function isAdminUser(token) {
  if (!token.email || !token.email_verified) return false;
  const doc = await db.collection('config').doc('admin').get();
  return (doc.data()?.admin_emails || []).includes(token.email);
}

// Counts the lookup before it is made, in one transaction, so parallel requests cannot slip past a limit.
// vdgl_limits is not listed in firestore.rules, so only this server code can read or write it.
function reserveLookup(uid, isAdmin) {
  const day = new Date().toISOString().slice(0, 10);
  const mineRef = db.collection('vdgl_limits').doc(day + '_' + uid);
  const allRef = db.collection('vdgl_limits').doc(day + '_all_users');
  return db.runTransaction(async (tx) => {
    const [mineDoc, allDoc] = await tx.getAll(mineRef, allRef);
    const mine = mineDoc.data()?.calls || 0;
    const everyone = allDoc.data()?.calls || 0;
    const full = isAdmin
      ? mine >= DAILY_LIMIT_ADMIN
      : mine >= DAILY_LIMIT_PER_USER || everyone >= DAILY_LIMIT_ALL_USERS;
    if (full) return false;
    tx.set(mineRef, { calls: mine + 1 });
    if (!isAdmin) tx.set(allRef, { calls: everyone + 1 });
    return true;
  });
}

exports.vdglProxy = functions.runWith({ secrets: ['VDGL_API_KEY'], maxInstances: 5 }).https.onRequest(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const token = await signedInUser(req);
    if (!token) {
      return res.status(401).json({ error: 'Please sign in to look up a vehicle.' });
    }

    const vrm = String(req.query.vrm || '').toUpperCase().replace(/\s/g, '');
    const packageName = String(req.query.package || 'DataPackage2');
    if (!PLATE.test(vrm)) {
      return res.status(400).json({ error: 'Missing or invalid registration' });
    }
    if (!Object.prototype.hasOwnProperty.call(PACKAGE_COSTS, packageName)) {
      return res.status(400).json({ error: 'Unknown data package' });
    }
    if (!(await reserveLookup(token.uid, await isAdminUser(token)))) {
      return res.status(429).json({ error: 'Daily lookup limit reached. Try again tomorrow.' });
    }

    let statusCode = 0;
    try {
      const reply = await callVdglHttpRequest(vrm, packageName);
      statusCode = reply.statusCode;
      // Never pass the key back to the browser, even if the provider echoes the request.
      const key = (process.env.VDGL_API_KEY || '').trim();
      const json = JSON.parse(key ? reply.body.split(key).join('[removed]') : reply.body);
      const success = statusCode === 200 && json.ResponseInformation?.IsSuccessStatusCode !== false;
      logVdglCall(packageName, vrm, success, statusCode, 'web', token.uid);
      return res.status(statusCode).json(json);
    } catch (e) {
      logVdglCall(packageName, vrm, false, statusCode, 'web', token.uid);
      console.error('VDGL request failed:', e.code || e.name);
      return res.status(502).json({ error: 'Vehicle lookup failed' });
    }
  } catch (e) {
    console.error('vdglProxy failed:', e.code || e.name);
    return res.status(500).json({ error: 'Vehicle lookup failed' });
  }
});
