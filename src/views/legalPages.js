/**
 * PUBLIC LEGAL & ACCOUNT DELETION PAGES (`/privacy`, `/terms`, `/delete-account`)
 *
 * Extracted from `src/app.js` so `createApp()` stays focused on Express wiring.
 */

function renderLegalPage(title, heading, bodyHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} — PhotoHub</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 0; background: #FFFBF7; color: #261810; line-height: 1.65; }
    main { max-width: 740px; margin: 40px auto; padding: 28px 24px; background: #FFFFFF; border-radius: 20px; border: 1px solid #F1E3D6; box-shadow: 0 12px 30px rgba(38,24,16,0.06); }
    h1 { margin-top: 0; color: #EA580C; }
    h2 { margin-top: 24px; font-size: 1.1rem; }
    a { color: #EA580C; font-weight: 600; }
    .meta { color: #786256; font-size: 0.9rem; margin-bottom: 20px; }
  </style>
</head>
<body>
  <main>
    <h1>${heading}</h1>
    <p class="meta">PhotoHub Private Photo Cloud · <a href="/">Back to PhotoHub</a></p>
    ${bodyHtml}
  </main>
</body>
</html>`;
}

function mountLegalRoutes(app) {
  app.get('/privacy', (_req, res) => {
    res.type('html').send(
      renderLegalPage(
        'Privacy Policy',
        'Privacy Policy',
        `<h2>1. Data You Store</h2>
         <p>PhotoHub stores only the photos, videos, albums, and metadata (such as capture date, camera model, and optional EXIF GPS coordinates) that you explicitly upload to your private storage node or configured object storage.</p>
         <h2>2. Authentication</h2>
         <p>When signing in with Google or Apple, PhotoHub stores only your account identifier, email address, display name, and assigned storage node. We never sell your personal data or run third-party ad trackers.</p>
         <h2>3. Account &amp; Data Deletion</h2>
         <p>You can permanently delete your account and all uploaded media at any time inside the iOS app, Android app, or Web Gallery, or by visiting <a href="/delete-account">/delete-account</a>.</p>`
      )
    );
  });

  app.get('/terms', (_req, res) => {
    res.type('html').send(
      renderLegalPage(
        'Terms of Service',
        'Terms of Service',
        `<h2>1. Acceptable Use</h2>
         <p>PhotoHub is a personal photo and video backup cloud. You retain full ownership of all media you upload and are responsible for keeping backups of irreplaceable files.</p>
         <h2>2. Shared Links</h2>
         <p>Public share links you create can be protected with passcodes, expiration timers, and view limits, and can be revoked at any time from the web or mobile app.</p>
         <h2>3. Termination</h2>
         <p>You may delete your account and all stored media at any time via <a href="/delete-account">/delete-account</a> or in-app settings.</p>`
      )
    );
  });

  app.get('/delete-account', (_req, res) => {
    res.type('html').send(
      renderLegalPage(
        'Delete Account & Cloud Data',
        'Delete Account & Cloud Data',
        `<p>You can permanently delete your PhotoHub account and all cloud originals, compressed proxies, albums, share links, and active device sessions in one step:</p>
         <ul>
           <li><strong>Web Gallery:</strong> Sign in at <a href="/gallery">/gallery</a>, open your account menu, and select <strong>Delete Account</strong>.</li>
           <li><strong>iOS App:</strong> Open <strong>Settings → Account → Delete Account &amp; Cloud Data</strong>.</li>
           <li><strong>Android App:</strong> Open <strong>Settings → Account → Delete Account &amp; Cloud Data</strong>.</li>
         </ul>
         <p>Deletion is immediate and irreversible (all stored files, thumbnails, albums, share links, and sessions are purged).</p>`
      )
    );
  });
}

module.exports = { mountLegalRoutes, renderLegalPage };
