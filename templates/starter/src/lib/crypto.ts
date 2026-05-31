/**
 * End-to-end password encryption using RSA-OAEP.
 *
 * The client encrypts the password with the server's public key before
 * transmission. The server decrypts with its private key before handing
 * the plaintext to better-auth's password hashing layer.
 *
 * This provides defense-in-depth: even if TLS is compromised or a proxy
 * logs request bodies, the password remains encrypted.
 */

/**
 * Generates an RSA-OAEP key pair and returns both keys as JWK.
 * Run this once to generate keys, then store them in env vars.
 *
 * Usage (one-time setup):
 *   const { publicKey, privateKey } = await generateKeyPair();
 *   // Store publicKey as PASSWORD_PUBLIC_KEY env var (JSON string)
 *   // Store privateKey as PASSWORD_PRIVATE_KEY env var (JSON string)
 */
export async function generateKeyPair() {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "RSA-OAEP",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["encrypt", "decrypt"],
  );

  const publicKey = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const privateKey = await crypto.subtle.exportKey("jwk", keyPair.privateKey);

  return { publicKey, privateKey };
}

/**
 * Import the private key from JWK format for decryption.
 */
export async function importPrivateKey(jwk: JsonWebKey): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["decrypt"],
  );
}

/**
 * Decrypt a password that was encrypted client-side with the public key.
 * The encrypted payload is expected as a base64-encoded string.
 */
export async function decryptPassword(
  encryptedBase64: string,
  privateKeyJwk: JsonWebKey,
): Promise<string> {
  const privateKey = await importPrivateKey(privateKeyJwk);
  const encryptedBuffer = base64ToArrayBuffer(encryptedBase64);

  const decryptedBuffer = await crypto.subtle.decrypt(
    { name: "RSA-OAEP" },
    privateKey,
    encryptedBuffer,
  );

  return new TextDecoder().decode(decryptedBuffer);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}
