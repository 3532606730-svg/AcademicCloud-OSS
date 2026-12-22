import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** Structural key port shared by credential domains; this module has no application dependencies. */
export interface SealedSecretKey { version: string; bytes: Uint8Array }
export interface SealedSecret {
  keyVersion: string;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  tag: Uint8Array;
}

/** Callers validate domain-specific secret bounds and retain custody of the deployment key. */
export function sealSecret(key: SealedSecretKey, aad: Uint8Array, secret: string): SealedSecret {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key.bytes, nonce, { authTagLength: 16 });
  cipher.setAAD(aad);
  const plaintext = Buffer.from(secret, "utf8");
  try {
    return { keyVersion: key.version, nonce,
      ciphertext: Buffer.concat([cipher.update(plaintext), cipher.final()]), tag: cipher.getAuthTag() };
  } finally { plaintext.fill(0); }
}

/** Authentication errors stay generic; each credential domain maps them to its existing error. */
export function openSecret(key: SealedSecretKey, sealed: SealedSecret, aad: Uint8Array): string {
  if (sealed.keyVersion !== key.version) throw new Error("sealed_secret_unavailable");
  let plaintext: Buffer | undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.bytes, sealed.nonce, { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(sealed.tag));
    plaintext = Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]);
    return plaintext.toString("utf8");
  } finally { plaintext?.fill(0); }
}
