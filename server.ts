/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

  // Raw body parser for proxying so multipart/related and JSON payloads pass without alteration
  app.use('/api/drive-proxy', express.raw({ type: '*/*', limit: '50mb' }));

  app.all('/api/drive-proxy', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      res.status(401).json({ error: { message: 'Missing Authorization header' } });
      return;
    }

    const targetUrl = req.query.url as string;
    if (!targetUrl || typeof targetUrl !== 'string') {
      res.status(400).json({ error: { message: 'Missing target url parameter' } });
      return;
    }

    // Security check: only allow Google Drive & Google OAuth verification endpoints
    const isAllowed =
      targetUrl.startsWith('https://www.googleapis.com/drive/') ||
      targetUrl.startsWith('https://www.googleapis.com/upload/drive/') ||
      targetUrl.startsWith('https://www.googleapis.com/oauth2/v3/tokeninfo');
    if (!isAllowed) {
      res.status(403).json({ error: { message: 'Forbidden target URL' } });
      return;
    }

    try {
      const headers: Record<string, string> = {
        Authorization: authHeader,
      };
      if (req.headers['content-type']) {
        headers['Content-Type'] = req.headers['content-type'] as string;
      }

      const fetchOpts: RequestInit = {
        method: req.method,
        headers,
      };

      if (
        req.method !== 'GET' &&
        req.method !== 'HEAD' &&
        req.body &&
        Buffer.isBuffer(req.body) &&
        req.body.length > 0
      ) {
        fetchOpts.body = new Uint8Array(req.body);
      }

      const googleRes = await fetch(targetUrl, fetchOpts);
      res.status(googleRes.status);
      const contentType = googleRes.headers.get('content-type');
      if (contentType) {
        res.setHeader('Content-Type', contentType);
      }

      const buffer = await googleRes.arrayBuffer();
      res.send(Buffer.from(buffer));
    } catch (err: unknown) {
      console.error('Drive proxy error:', err);
      const message = err instanceof Error ? err.message : 'Proxy fetch failed';
      res.status(502).json({ error: { message } });
    }
  });

  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.join(__dirname, 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(__dirname, 'dist', 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on port ${port}`);
  });
}

startServer().catch(err => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
