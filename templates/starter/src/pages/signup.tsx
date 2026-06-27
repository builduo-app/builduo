/** Signup page — server-rendered with client-side OAuth triggers and email/password */
export function SignupPage({ enabledProviders }: { enabledProviders: { google: boolean; github: boolean } }) {
  const hasSocial = enabledProviders.google || enabledProviders.github;

  return (
    <div class="auth-container">
      <div class="auth-card">
        <h1 class="auth-title">Create an account</h1>
        <p class="auth-subtitle">Get started for free</p>

        {hasSocial && (
          <div class="auth-providers">
            {enabledProviders.google && (
              <button
                id="google-signup"
                class="auth-btn auth-btn-google"
                type="button"
              >
                <svg class="auth-icon" viewBox="0 0 24 24">
                  <path
                    d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z"
                    fill="#4285F4"
                  />
                  <path
                    d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                    fill="#34A853"
                  />
                  <path
                    d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                    fill="#FBBC05"
                  />
                  <path
                    d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                    fill="#EA4335"
                  />
                </svg>
                Sign up with Google
              </button>
            )}

            {enabledProviders.github && (
              <button
                id="github-signup"
                class="auth-btn auth-btn-github"
                type="button"
              >
                <svg class="auth-icon" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0 0 24 12c0-6.63-5.37-12-12-12z" />
                </svg>
                Sign up with GitHub
              </button>
            )}
          </div>
        )}

        {hasSocial && (
          <div class="auth-divider">
            <span>or</span>
          </div>
        )}

        <form id="signup-form" class="auth-form">
          <div class="auth-field">
            <label for="name" class="auth-label">Full name</label>
            <input
              id="name"
              name="name"
              type="text"
              required
              autocomplete="name"
              class="auth-input"
              placeholder="Jane Doe"
            />
          </div>

          <div class="auth-field">
            <label for="email" class="auth-label">Email</label>
            <input
              id="email"
              name="email"
              type="email"
              required
              autocomplete="email"
              class="auth-input"
              placeholder="you@example.com"
            />
          </div>

          <div class="auth-field">
            <label for="password" class="auth-label">Password</label>
            <input
              id="password"
              name="password"
              type="password"
              required
              minlength={8}
              autocomplete="new-password"
              class="auth-input"
              placeholder="Min. 8 characters"
            />
          </div>

          <div id="signup-error" class="auth-error" style="display:none"></div>

          <button type="submit" class="auth-btn auth-btn-primary">
            Create account
          </button>
        </form>

        <p class="auth-footer">
          Already have an account?{" "}
          <a href="/login" class="auth-link">
            Sign in
          </a>
        </p>
      </div>

      <script
        dangerouslySetInnerHTML={{
          __html: `
          // OAuth providers (only attach listeners if buttons exist)
          var googleBtn = document.getElementById('google-signup');
          if (googleBtn) {
            googleBtn.addEventListener('click', () => {
              window.location.href = '/api/auth/sign-in/social?provider=google';
            });
          }
          var githubBtn = document.getElementById('github-signup');
          if (githubBtn) {
            githubBtn.addEventListener('click', () => {
              window.location.href = '/api/auth/sign-in/social?provider=github';
            });
          }

          // Email/password sign-up with end-to-end encryption
          document.getElementById('signup-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const errorEl = document.getElementById('signup-error');
            errorEl.style.display = 'none';

            const name = document.getElementById('name').value.trim();
            const email = document.getElementById('email').value.trim();
            const password = document.getElementById('password').value;

            try {
              // Fetch the server's public key for password encryption
              const keyRes = await fetch('/api/auth/public-key');
              const keyData = await keyRes.json();

              let body;
              if (keyData.publicKey) {
                // Import the RSA-OAEP public key
                const publicKey = await crypto.subtle.importKey(
                  'jwk',
                  keyData.publicKey,
                  { name: 'RSA-OAEP', hash: 'SHA-256' },
                  false,
                  ['encrypt']
                );

                // Encrypt the password
                const encoded = new TextEncoder().encode(password);
                const encrypted = await crypto.subtle.encrypt(
                  { name: 'RSA-OAEP' },
                  publicKey,
                  encoded
                );

                // Convert to base64
                const encryptedBase64 = btoa(
                  String.fromCharCode(...new Uint8Array(encrypted))
                );

                body = { name, email, password: encryptedBase64, encrypted: true };
              } else {
                // Fallback: no encryption configured (dev mode)
                body = { name, email, password };
              }

              const res = await fetch('/api/auth/sign-up/email', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              });

              if (res.ok) {
                window.location.href = '/';
              } else {
                const data = await res.json().catch(() => ({}));
                errorEl.textContent = data.message || 'Sign up failed. Please try again.';
                errorEl.style.display = 'block';
              }
            } catch (err) {
              errorEl.textContent = 'An unexpected error occurred. Please try again.';
              errorEl.style.display = 'block';
              console.error('Signup error:', err);
            }
          });
        `,
        }}
      />
    </div>
  );
}
