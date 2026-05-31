/**
 * Generate RSA-OAEP key pair for end-to-end password encryption.
 *
 * Run with: npx tsx scripts/generate-password-keys.ts
 *
 * Copy the output into your .dev.vars / Cloudflare secrets:
 *   PASSWORD_PUBLIC_KEY=<public key JSON>
 *   PASSWORD_PRIVATE_KEY=<private key JSON>
 */

async function main() {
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

  console.log("\n# Add these to your .dev.vars or Cloudflare secrets:\n");
  console.log(`PASSWORD_PUBLIC_KEY=${JSON.stringify(publicKey)}`);
  console.log("");
  console.log(`PASSWORD_PRIVATE_KEY=${JSON.stringify(privateKey)}`);
  console.log("");
}

main().catch(console.error);
