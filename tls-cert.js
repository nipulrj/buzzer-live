/* tls-cert.js — a certificate for the LAN, so phones can use their microphone.
 *
 * Recording a buzzer needs getUserMedia, and getUserMedia only exists in a
 * secure context. http://192.168.x.x is not one: in Safari and Chrome alike
 * `navigator.mediaDevices` is undefined there, so there is nothing to permit.
 * Serving the same rooms over https is the only way to hand phones a mic.
 *
 * Three ways to get a certificate, best first:
 *
 *   1. TLS_CERT / TLS_KEY   — your own files, used as given.
 *   2. mkcert               — installs a local CA your devices can trust, so
 *                             once that CA is on the phone there is no warning
 *                             at all. The only route that iOS Safari treats as
 *                             genuinely secure without a per-visit exception.
 *   3. openssl              — a plain self-signed certificate. Browsers warn,
 *                             and someone must click through on every device.
 *
 * Certificates are cached in .certs/ and regenerated when they expire or when
 * the machine's LAN addresses change.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const DAYS = 397; // Safari rejects server certs valid for much longer than this.

function have(bin) {
  try {
    execFileSync('command', ['-v', bin], { stdio: 'ignore', shell: true });
    return true;
  } catch { return false; }
}

/* The names the certificate must cover. A phone reaches the laptop by IP, so
 * the IPs matter more than any hostname here. */
function sanHosts(addresses) {
  const dns = ['localhost'];
  const host = os.hostname();
  if (host && !dns.includes(host)) dns.push(host);
  // Bonjour: iPhones resolve <name>.local on the same Wi-Fi.
  if (host && !host.endsWith('.local')) dns.push(host.replace(/\.local$/, '') + '.local');
  const ips = ['127.0.0.1', '::1', ...addresses];
  return { dns, ips };
}

function fingerprint(addresses) {
  return JSON.stringify({ v: 1, days: DAYS, addresses: [...addresses].sort() });
}

/* Does this machine actually trust the certificate? mkcert having made it is
 * not enough — `mkcert -install` needs a password, and until someone supplies
 * it the CA is sitting on disk untrusted. Worth asking rather than assuming,
 * because the answer decides whether guests meet a warning. */
function trustedHere(certPath) {
  if (process.platform === 'darwin') {
    try {
      execFileSync('security', ['verify-cert', '-c', certPath], { stdio: 'ignore' });
      return true;
    } catch { return false; }
  }
  // Elsewhere, take mkcert at its word; there is no cheap cross-platform check.
  return null;
}

function stillValid(certPath) {
  try {
    // Fails (non-zero) when the certificate expires within the next day.
    execFileSync('openssl', ['x509', '-checkend', '86400', '-noout', '-in', certPath], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

/* Where mkcert keeps its CA, so the banner can point at the file a phone needs. */
function mkcertRoot() {
  try {
    return execFileSync('mkcert', ['-CAROOT'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch { return null; }
}

function makeWithMkcert(dir, keyPath, certPath, hosts) {
  const args = ['-key-file', keyPath, '-cert-file', certPath, ...hosts.dns, ...hosts.ips];
  execFileSync('mkcert', args, { stdio: 'pipe', cwd: dir });
}

function makeWithOpenssl(dir, keyPath, certPath, hosts) {
  const san = [
    ...hosts.dns.map((d) => 'DNS:' + d),
    ...hosts.ips.map((i) => 'IP:' + i),
  ].join(',');

  // A config file rather than -addext: LibreSSL, which ships with macOS, does
  // not take -addext, and macOS is the common case for hosting this.
  const conf = [
    '[req]',
    'distinguished_name = dn',
    'x509_extensions = ext',
    'prompt = no',
    '[dn]',
    'CN = buzzer-live',
    '[ext]',
    'basicConstraints = critical,CA:FALSE',
    'keyUsage = critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage = serverAuth',
    'subjectAltName = ' + san,
  ].join('\n') + '\n';

  const confPath = path.join(dir, 'openssl.cnf');
  fs.writeFileSync(confPath, conf);
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-days', String(DAYS),
      '-keyout', keyPath, '-out', certPath,
      '-config', confPath,
    ], { stdio: 'pipe' });
  } finally {
    try { fs.unlinkSync(confPath); } catch { /* best effort */ }
  }
}

/* Returns { key, cert, method, trusted } or null when https is not possible.
 * `trusted` says whether devices will accept it without a warning: only a
 * mkcert certificate can, and even then only once its CA is installed. */
function ensureCert(dir, addresses) {
  const envCert = process.env.TLS_CERT;
  const envKey = process.env.TLS_KEY;
  if (envCert && envKey) {
    try {
      // Ask, don't assume: a supplied certificate is just as likely to be
      // self-signed as issued by a CA anything trusts.
      const checked = trustedHere(envCert);
      return {
        key: fs.readFileSync(envKey),
        cert: fs.readFileSync(envCert),
        method: 'TLS_CERT/TLS_KEY',
        trusted: checked === null ? true : checked,
        caInstalled: null,
        caRoot: null,
      };
    } catch (e) {
      return { error: 'Could not read TLS_CERT/TLS_KEY: ' + e.message };
    }
  }

  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  const stampPath = path.join(dir, 'hosts.json');
  const want = fingerprint(addresses);

  let reuse = false;
  if (fs.existsSync(keyPath) && fs.existsSync(certPath) && fs.existsSync(stampPath)) {
    try {
      const stamp = fs.readFileSync(stampPath, 'utf8');
      reuse = stamp === want && stillValid(certPath);
    } catch { reuse = false; }
  }

  const mkcert = have('mkcert');
  if (!reuse) {
    if (!mkcert && !have('openssl')) {
      return { error: 'Neither mkcert nor openssl is installed, so no certificate could be made.' };
    }
    fs.mkdirSync(dir, { recursive: true });
    const hosts = sanHosts(addresses);
    try {
      if (mkcert) makeWithMkcert(dir, keyPath, certPath, hosts);
      else makeWithOpenssl(dir, keyPath, certPath, hosts);
    } catch (e) {
      const why = (e.stderr && e.stderr.toString().trim()) || e.message;
      return { error: 'Certificate generation failed: ' + why };
    }
    fs.writeFileSync(stampPath, want);
    try { fs.chmodSync(keyPath, 0o600); } catch { /* best effort */ }
  }

  const madeByMkcert = mkcert;
  const checked = trustedHere(certPath);
  return {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
    method: madeByMkcert ? 'mkcert' : 'openssl (self-signed)',
    // null means "could not check", so fall back to what the source implies.
    trusted: checked === null ? madeByMkcert : checked,
    caInstalled: !madeByMkcert ? null : checked,
    caRoot: madeByMkcert ? mkcertRoot() : null,
  };
}

module.exports = { ensureCert, DAYS };
