// assets/passkey.js — webauthn passkey login/enroll for la.playa
// (dec 17, 2026). shared by /settings/ (login + enroll) and /remote/
// (login). the server side is api/player/_passkey.js; a passkey login
// mints the same oz token as the passcode, into the same localstorage
// keys. passcode stays the fallback everywhere this is offered.
(function () {
  'use strict';
  var LS_OZ_TOKEN = 'player:ozToken';
  var LS_KNOWN_OZ = 'player:knownOz';

  function supported() {
    return !!(window.PublicKeyCredential && navigator.credentials
      && navigator.credentials.get && navigator.credentials.create);
  }
  function b64urlToBuf(s) {
    var pad = '='.repeat((4 - (s.length % 4)) % 4);
    var raw = window.atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
    var buf = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) buf[i] = raw.charCodeAt(i);
    return buf.buffer;
  }
  function bufToB64url(buf) {
    var bytes = new Uint8Array(buf);
    var raw = '';
    for (var i = 0; i < bytes.length; i++) raw += String.fromCharCode(bytes[i]);
    return window.btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.json().catch(function () { return {}; })
        .then(function (d) { return { status: r.status, d: d }; });
    });
  }
  function storeToken(token) {
    try {
      window.localStorage.setItem(LS_OZ_TOKEN, token);
      window.localStorage.setItem(LS_KNOWN_OZ, '1');
    } catch (e) { /* private mode: session won't persist */ }
  }
  function descriptors(list) {
    return (list || []).map(function (c) {
      var out = { id: b64urlToBuf(c.id), type: 'public-key' };
      if (c.transports && c.transports.length) out.transports = c.transports;
      return out;
    });
  }

  // -> Promise<{token}> ; rejects with a user-readable message.
  function login() {
    if (!supported()) return Promise.reject(new Error('passkeys are not supported in this browser — use the passcode.'));
    return post('/api/player/auth/passkey/options', {}).then(function (out) {
      if (out.status !== 200) throw new Error((out.d && out.d.error) || 'passkey login is unavailable right now.');
      if (!out.d.allow_credentials || !out.d.allow_credentials.length) {
        throw new Error('no passkey enrolled yet — log in with the passcode, then enroll one here.');
      }
      return navigator.credentials.get({
        publicKey: {
          challenge: b64urlToBuf(out.d.challenge),
          rpId: out.d.rp_id,
          allowCredentials: descriptors(out.d.allow_credentials),
          timeout: out.d.timeout,
          userVerification: 'required',
        },
      });
    }).then(function (cred) {
      if (!cred) throw new Error('passkey login cancelled.');
      return post('/api/player/auth/passkey', {
        credential_id: bufToB64url(cred.rawId),
        client_data_json: bufToB64url(cred.response.clientDataJSON),
        authenticator_data: bufToB64url(cred.response.authenticatorData),
        signature: bufToB64url(cred.response.signature),
      });
    }).then(function (out) {
      if (out.status !== 200 || !out.d.token) {
        throw new Error((out.d && out.d.error) || 'passkey login failed — the passcode still works.');
      }
      storeToken(out.d.token);
      return { token: out.d.token };
    });
  }

  // gate: { passcode } from the form, or { oztoken } when this device
  // is already logged in. -> Promise<{token, credential_id}>
  function enroll(gate) {
    if (!supported()) return Promise.reject(new Error('passkeys are not supported in this browser.'));
    return post('/api/player/auth/passkey/enroll/options', gate).then(function (out) {
      if (out.status !== 200) throw new Error((out.d && out.d.error) || 'passkey enrollment is unavailable right now.');
      var o = out.d;
      return navigator.credentials.create({
        publicKey: {
          challenge: b64urlToBuf(o.challenge),
          rp: o.rp,
          user: {
            id: b64urlToBuf(o.user.id),
            name: o.user.name,
            displayName: o.user.display_name || o.user.name,
          },
          pubKeyCredParams: o.pub_key_cred_params,
          timeout: o.timeout,
          attestation: o.attestation || 'none',
          authenticatorSelection: {
            residentKey: (o.authenticator_selection || {}).resident_key || 'preferred',
            requireResidentKey: false,
            userVerification: 'required',
          },
          excludeCredentials: descriptors(o.exclude_credentials),
        },
      });
    }).then(function (cred) {
      if (!cred) throw new Error('passkey enrollment cancelled.');
      var body = {
        credential_id: bufToB64url(cred.rawId),
        client_data_json: bufToB64url(cred.response.clientDataJSON),
        attestation_object: bufToB64url(cred.response.attestationObject),
      };
      if (cred.response.getTransports) {
        try { body.transports = cred.response.getTransports(); } catch (e) { /* optional */ }
      }
      Object.keys(gate || {}).forEach(function (k) { body[k] = gate[k]; });
      return post('/api/player/auth/passkey/enroll', body);
    }).then(function (out) {
      if (out.status !== 200 || !out.d.token) {
        throw new Error((out.d && out.d.error) || 'passkey enrollment failed.');
      }
      storeToken(out.d.token);
      return { token: out.d.token, credential_id: out.d.credential_id };
    });
  }

  window.__playerPasskey = { supported: supported, login: login, enroll: enroll };
})();
