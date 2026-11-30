function isLoopbackHttps(url) {
  return url.protocol === 'https:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

export function previewBrowserOptions(origin) {
  // Caddy issues the loopback certificate from a local CA.
  return isLoopbackHttps(origin) ? { ignoreHTTPSErrors: true } : {};
}

export function previewMailboxHeaders(origin) {
  const username = process.env.PREVIEW_MAIL_USER;
  const password = process.env.PREVIEW_MAIL_PASSWORD;
  if (!username && !password) return {};
  if (!username || !password || !isLoopbackHttps(origin)) {
    throw new Error('Preview mailbox credentials require a complete login and a loopback HTTPS origin.');
  }
  return { Authorization: 'Basic ' + Buffer.from(username + ':' + password).toString('base64') };
}
