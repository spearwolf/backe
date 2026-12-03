/**
 * SSH-Fingerprint über `node:crypto`. Liegt außerhalb von `ssh.ts`, damit die reine Hülle für das
 * Web-Bundle (backe.md §2.20) keinen Node-Import zieht.
 */
import { createHash } from 'node:crypto';
import { parseSshPublicKey } from './ssh.ts';

const fingerprintOf = (blob: Uint8Array) =>
  `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;

/** `SHA256:` + Base64 ohne Padding über den Blob, wie `ssh-keygen -lf`. */
export function sshFingerprint(line: string): string {
  return fingerprintOf(parseSshPublicKey(line).blob);
}

/**
 * Fingerprint des Keys, den eine armierte SSH-Signatur (`ssh-keygen -Y sign`) selbst trägt: nach
 * `SSHSIG` und der Version der Public Key als SSH-String. `undefined`, wenn sie so nicht aussieht.
 */
export function signatureFingerprint(armored: string): string | undefined {
  const raw = Buffer.from(armored.replace(/-----[A-Z ]+-----|\s/g, ''), 'base64');
  if (raw.length < 14 || raw.toString('latin1', 0, 6) !== 'SSHSIG') return undefined;
  const end = 14 + raw.readUInt32BE(10);
  return end > raw.length ? undefined : fingerprintOf(raw.subarray(14, end));
}
