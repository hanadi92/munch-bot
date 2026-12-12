// Small HTTP server: Careem login redirect + callback, and a health check.
import http from 'node:http';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#1d1d1f}h1{font-size:1.4rem}</style></head>
<body><h1>${esc(title)}</h1><p>${esc(body)}</p></body></html>`;
}

/**
 * @param {object} deps
 * @param {import('../careem/oauth.js').CareemAuth} deps.auth
 * @param {ReturnType<import('../config.js').loadConfig>} deps.config
 */
export function createWebServer({ auth, config }) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (status, html, headers = {}) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', ...headers });
      res.end(html);
    };
    try {
      if (req.method !== 'GET') return send(405, page('Not allowed', 'Only GET is supported.'));
      if (url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true }));
      }
      if (url.pathname === config.web.startPath) {
        const target = await auth.authorizeUrl(url.searchParams.get('s') || '');
        if (!target) return send(410, page('Link expired', 'Run /link again in Discord to get a new link.'));
        res.writeHead(302, { location: target, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        return res.end();
      }
      if (url.pathname === config.web.callbackPath) {
        const result = await auth.handleCallback({
          code: url.searchParams.get('code'),
          state: url.searchParams.get('state'),
          error: url.searchParams.get('error'),
        });
        return result.ok
          ? send(200, page('Careem account linked', 'You can close this tab and go back to Discord.'))
          : send(400, page('Linking failed', result.error));
      }
      return send(404, page('Not found', 'Nothing here.'));
    } catch (err) {
      console.error('[web]', err);
      return send(500, page('Something went wrong', 'Try /link again in Discord.'));
    }
  });
}
