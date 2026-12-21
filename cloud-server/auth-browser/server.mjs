import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'patchright-core';
import { WebSocket, WebSocketServer } from 'ws';

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3001);
const SECRET = (process.env.REMOTE_LOGIN_SECRET || '').trim();
const MAX_SESSIONS = Math.max(1, Math.min(5, Number(process.env.MAX_SESSIONS || 2)));
const SESSION_TTL_MS = Math.max(60_000, Math.min(600_000, Number(process.env.SESSION_TTL_MS || 180_000)));
const DEFAULT_WIDTH = 440;
const DEFAULT_HEIGHT = 720;

if (SECRET.length < 16 || SECRET.startsWith('CHANGE_ME')) {
  console.error('[auth-browser] REMOTE_LOGIN_SECRET must be set to at least 16 random characters.');
  process.exit(1);
}

const PROVIDER_URLS = {
  youtube:
    'https://accounts.google.com/ServiceLogin?ltmpl=music&service=youtube&uilel=3&passive=true&continue=https%3A%2F%2Fmusic.youtube.com%2F',
  spotify: 'https://accounts.spotify.com/login?continue=https%3A%2F%2Fopen.spotify.com%2F',
};

const ALLOWED_KEYS = new Set([
  'Enter',
  'Backspace',
  'Tab',
  'Escape',
  'Delete',
  'Home',
  'End',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'SelectAll',
]);

function constantTimeEquals(a, b) {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function checkSecret(req) {
  const header = req.headers['x-remote-login-secret'];
  const val = Array.isArray(header) ? header[0] : header;
  return typeof val === 'string' && constantTimeEquals(val, SECRET);
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 32 * 1024) throw new Error('Body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function clamp(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

/**
 * Formats Playwright cookies for music.youtube.com into a clean Cookie header string.
 * Prefers music.youtube.com cookies over broader .youtube.com cookies on name collisions.
 */
function formatYoutubeCookieHeader(cookies) {
  const scoreDomain = (domain) => {
    const d = (domain || '').toLowerCase();
    if (d === 'music.youtube.com') return 3;
    if (d === '.youtube.com') return 2;
    if (d === 'www.youtube.com') return 1;
    return 0;
  };
  const chosen = new Map();
  for (const c of cookies) {
    if (!c.name || typeof c.value !== 'string') continue;
    const score = scoreDomain(c.domain);
    if (score === 0) continue;
    const prev = chosen.get(c.name);
    if (!prev || score > prev.score || (score === prev.score && c.secure && !prev.secure)) {
      chosen.set(c.name, { value: c.value, score, secure: Boolean(c.secure) });
    }
  }
  return [...chosen.entries()].map(([k, v]) => `${k}=${v.value}`).join('; ');
}

function isYoutubeAppUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return u.hostname === 'music.youtube.com';
  } catch {
    return false;
  }
}

function isSpotifyAppUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return u.hostname === 'open.spotify.com';
  } catch {
    return false;
  }
}

function isSafePublicHttpsUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    if (
      h === 'localhost' ||
      h.endsWith('.local') ||
      h.endsWith('.internal') ||
      /^127\.|^10\.|^192\.168\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\.|^\[?::1\]?$/.test(h)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function cookieMatchesDomain(cookieDomain, allowedDomains) {
  const d = (cookieDomain || '').toLowerCase().replace(/^\./, '');
  if (!d) return false;
  return allowedDomains.some((raw) => {
    const target = String(raw || '').toLowerCase().replace(/^\./, '');
    return target && (d === target || d.endsWith(`.${target}`));
  });
}

/** @type {Map<string, any>} */
const sessions = new Map();

async function createBrowserSession({ provider, width, height, addonAuth = null }) {
  const sessionId = crypto.randomBytes(18).toString('base64url');
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const startUrl = provider === 'addon' ? addonAuth.loginUrl : PROVIDER_URLS[provider];
  const viewport = {
    width: clamp(width, 360, 900, DEFAULT_WIDTH),
    height: clamp(height, 540, 960, DEFAULT_HEIGHT),
  };

  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neptune-auth-'));

  const session = {
    id: sessionId,
    provider,
    addonAuth,
    startUrl,
    viewport,
    expiresAt,
    userDataDir,
    status: 'launching',
    ws: null,
    context: null,
    mainPage: null,
    activePage: null,
    cdp: null,
    pollTimer: null,
    ttlTimer: null,
    disconnectTimer: null,
    capturing: false,
    closed: false,
    lastFrameAt: 0,
  };

  sessions.set(sessionId, session);

  const sendToClient = (obj) => {
    if (session.ws && session.ws.readyState === WebSocket.OPEN) {
      session.ws.send(JSON.stringify(obj));
    }
  };

  const destroy = async (reason = 'Session closed') => {
    if (session.closed) return;
    session.closed = true;
    session.status = 'closed';

    if (session.pollTimer) clearInterval(session.pollTimer);
    if (session.ttlTimer) clearTimeout(session.ttlTimer);
    if (session.disconnectTimer) clearTimeout(session.disconnectTimer);

    sessions.delete(sessionId);

    try {
      await session.cdp?.send('Page.stopScreencast').catch(() => undefined);
      await session.cdp?.detach().catch(() => undefined);
    } catch {
      /* ignore */
    }
    try {
      await session.context?.close().catch(() => undefined);
    } catch {
      /* ignore */
    }
    try {
      await fs.rm(session.userDataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }

    if (session.ws && (session.ws.readyState === WebSocket.OPEN || session.ws.readyState === WebSocket.CONNECTING)) {
      try {
        session.ws.send(JSON.stringify({ type: 'status', status: 'closed', message: reason }));
      } catch {
        /* ignore */
      }
      session.ws.close(1000, reason.slice(0, 120));
    }
  };

  session.destroy = destroy;

  const attachScreencast = async (page) => {
    if (session.closed || !session.context) return;
    if (session.cdp) {
      await session.cdp.send('Page.stopScreencast').catch(() => undefined);
      await session.cdp.detach().catch(() => undefined);
      session.cdp = null;
    }
    session.activePage = page;
    try {
      await page.setViewportSize(viewport);
    } catch {
      /* ignore */
    }
    try {
      const cdp = await session.context.newCDPSession(page);
      session.cdp = cdp;
      cdp.on('Page.screencastFrame', async (frame) => {
        try {
          await cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId });
        } catch {
          /* ignore */
        }
        if (session.closed || !session.ws || session.ws.readyState !== WebSocket.OPEN) return;
        // Backpressure guard for slow mobile networks
        if (session.ws.bufferedAmount > 512 * 1024) return;
        session.lastFrameAt = Date.now();
        sendToClient({
          type: 'frame',
          data: frame.data,
          width: frame.metadata?.deviceWidth || viewport.width,
          height: frame.metadata?.deviceHeight || viewport.height,
        });
      });
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 72,
        maxWidth: viewport.width,
        maxHeight: viewport.height,
        everyNthFrame: 1,
      });
    } catch {
      /* best effort; fallback snapshot handles display */
    }
  };

  const pushFallbackFrame = async () => {
    if (session.closed || !session.activePage || !session.ws || session.ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - session.lastFrameAt < 1800) return;
    try {
      const buf = await session.activePage.screenshot({ type: 'jpeg', quality: 72 });
      session.lastFrameAt = Date.now();
      sendToClient({
        type: 'frame',
        data: buf.toString('base64'),
        width: viewport.width,
        height: viewport.height,
      });
    } catch {
      /* page navigating */
    }
  };

  const checkCapturedCookies = async () => {
    if (session.closed || session.capturing || !session.context || !session.mainPage) return;

    const currentUrl = session.mainPage.url();

    if (provider === 'youtube') {
      if (!isYoutubeAppUrl(currentUrl)) return;
      const cookies = await session.context
        .cookies(['https://music.youtube.com', 'https://www.youtube.com'])
        .catch(() => []);
      const names = new Set(cookies.map((c) => c.name));
      const hasSapisid = names.has('SAPISID') || names.has('__Secure-3PAPISID');
      const hasSid = names.has('SID') || names.has('__Secure-3PSID') || names.has('HSID');
      if (!hasSapisid || !hasSid) return;

      session.capturing = true;
      session.status = 'capturing';
      sendToClient({ type: 'status', status: 'capturing', message: 'Capturing YouTube Music session…' });

      // Wait briefly so YouTube Music finishes setting LOGIN_INFO / VISITOR_INFO1_LIVE
      await new Promise((r) => setTimeout(r, 1500));
      if (session.closed) return;

      const settledCookies = await session.context
        .cookies(['https://music.youtube.com', 'https://www.youtube.com'])
        .catch(() => cookies);
      const cookieHeader = formatYoutubeCookieHeader(settledCookies);

      let accountName = null;
      try {
        accountName = await session.mainPage.evaluate(() => {
          const w = /** @type {any} */ (window);
          const fromCfg = w.ytcfg?.get?.('ACCOUNT_NAME') || w.ytcfg?.data_?.ACCOUNT_NAME;
          if (typeof fromCfg === 'string' && fromCfg.trim()) return fromCfg.trim();
          return null;
        });
      } catch {
        /* optional */
      }

      const finishWith = (payload) => {
        session.status = 'completed';
        session.completedPayload = payload;
        if (session.ws && session.ws.readyState === WebSocket.OPEN) {
          sendToClient(payload);
          setTimeout(() => void destroy('Completed'), 400);
        }
      };

      finishWith({
        type: 'complete',
        provider: 'youtube',
        credentials: {
          cookie: cookieHeader,
          accountName,
        },
      });
      return;
    }

    if (provider === 'spotify') {
      if (!isSpotifyAppUrl(currentUrl)) return;
      const cookies = await session.context
        .cookies(['https://open.spotify.com'])
        .catch(() => []);
      const spDc = cookies.find((c) => c.name === 'sp_dc' && c.value && c.value.length > 10);
      if (!spDc) return;

      session.capturing = true;
      session.status = 'capturing';
      sendToClient({ type: 'status', status: 'capturing', message: 'Capturing Spotify session…' });

      await new Promise((r) => setTimeout(r, 1000));
      if (session.closed) return;

      const settled = await session.context.cookies(['https://open.spotify.com']).catch(() => cookies);
      const finalSpDc = settled.find((c) => c.name === 'sp_dc' && c.value)?.value || spDc.value;

      session.status = 'completed';
      session.completedPayload = {
        type: 'complete',
        provider: 'spotify',
        credentials: {
          sp_dc: finalSpDc,
        },
      };
      if (session.ws && session.ws.readyState === WebSocket.OPEN) {
        sendToClient(session.completedPayload);
        setTimeout(() => void destroy('Completed'), 400);
      }
      return;
    }

    if (provider === 'addon' && session.addonAuth) {
      const { cookieDomains, cookieName, label } = session.addonAuth;
      const cookies = await session.context.cookies().catch(() => []);
      const matching = cookies.filter((c) => cookieMatchesDomain(c.domain, cookieDomains));
      const target = matching.find((c) => c.name === cookieName && c.value && c.value.length > 4);
      if (!target) return;

      session.capturing = true;
      session.status = 'capturing';
      sendToClient({
        type: 'status',
        status: 'capturing',
        message: `Capturing ${label || 'add-on'} session…`,
      });

      await new Promise((r) => setTimeout(r, 1000));
      if (session.closed) return;

      const settled = await session.context.cookies().catch(() => cookies);
      const settledMatching = settled.filter((c) => cookieMatchesDomain(c.domain, cookieDomains));
      const finalTarget = settledMatching.find((c) => c.name === cookieName && c.value) || target;
      const cookieHeader = settledMatching.map((c) => `${c.name}=${c.value}`).join('; ');

      session.status = 'completed';
      session.completedPayload = {
        type: 'complete',
        provider: 'addon',
        credentials: {
          token: finalTarget.value,
          cookie: cookieHeader,
        },
      };
      if (session.ws && session.ws.readyState === WebSocket.OPEN) {
        sendToClient(session.completedPayload);
        setTimeout(() => void destroy('Completed'), 400);
      }
    }
  };

  session.handleCommand = async (cmd) => {
    if (session.closed || !session.activePage) return;
    const page = session.activePage;
    try {
      switch (cmd.type) {
        case 'click': {
          const x = clamp(cmd.x, 0, viewport.width, 0);
          const y = clamp(cmd.y, 0, viewport.height, 0);
          await page.mouse.click(x, y);
          break;
        }
        case 'mousedown': {
          const x = clamp(cmd.x, 0, viewport.width, 0);
          const y = clamp(cmd.y, 0, viewport.height, 0);
          await page.mouse.move(x, y);
          await page.mouse.down();
          break;
        }
        case 'mousemove': {
          const x = clamp(cmd.x, 0, viewport.width, 0);
          const y = clamp(cmd.y, 0, viewport.height, 0);
          await page.mouse.move(x, y);
          break;
        }
        case 'mouseup': {
          const x = clamp(cmd.x, 0, viewport.width, 0);
          const y = clamp(cmd.y, 0, viewport.height, 0);
          await page.mouse.move(x, y);
          await page.mouse.up();
          break;
        }
        case 'wheel': {
          const x = clamp(cmd.x, 0, viewport.width, Math.round(viewport.width / 2));
          const y = clamp(cmd.y, 0, viewport.height, Math.round(viewport.height / 2));
          await page.mouse.move(x, y);
          await page.mouse.wheel(Number(cmd.deltaX) || 0, Number(cmd.deltaY) || 0);
          break;
        }
        case 'type': {
          if (typeof cmd.text === 'string' && cmd.text.length > 0 && cmd.text.length <= 512) {
            await page.keyboard.insertText(cmd.text);
          }
          break;
        }
        case 'key': {
          if (!ALLOWED_KEYS.has(cmd.key)) break;
          if (cmd.key === 'SelectAll') {
            await page.keyboard.press('Control+a');
          } else {
            await page.keyboard.press(cmd.key);
          }
          break;
        }
        case 'reload': {
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => undefined);
          break;
        }
        case 'back': {
          await page.goBack({ waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => undefined);
          break;
        }
        case 'cancel': {
          await destroy('Cancelled by user');
          break;
        }
      }
    } catch {
      /* ignore transient input errors while navigating */
    }
  };

  session.cmdQueue = Promise.resolve();
  session.enqueueCommand = (cmd) => {
    session.cmdQueue = session.cmdQueue.then(() => session.handleCommand(cmd)).catch(() => undefined);
  };

  session.attachSocket = (ws) => {
    if (session.disconnectTimer) {
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
    }
    session.ws = ws;
    if (session.completedPayload) {
      sendToClient(session.completedPayload);
      setTimeout(() => void destroy('Completed'), 400);
      return;
    }
    sendToClient({
      type: 'status',
      status: session.status,
      url: session.activePage?.url?.() || session.startUrl,
      expiresAt: session.expiresAt,
      viewport: session.viewport,
    });
    session.lastFrameAt = 0;
    void pushFallbackFrame();

    ws.on('message', (raw) => {
      try {
        const parsed = JSON.parse(raw.toString('utf8'));
        session.enqueueCommand(parsed);
      } catch {
        /* ignore malformed command */
      }
    });

    ws.on('close', () => {
      if (session.ws === ws) session.ws = null;
      if (!session.closed) {
        // Generous grace period (90s) so switching to Google Prompt / 2FA / password manager on mobile doesn't kill the login
        session.disconnectTimer = setTimeout(() => {
          if (!session.ws && !session.closed) {
            void destroy('Client disconnected');
          }
        }, 90_000);
      }
    });
  };

  session.ttlTimer = setTimeout(() => {
    void destroy('Session timed out');
  }, SESSION_TTL_MS);

  // Launch Chromium asynchronously so POST /sessions responds quickly
  void (async () => {
    try {
      const context = await chromium.launchPersistentContext(userDataDir, {
        headless: false,
        viewport,
        deviceScaleFactor: 1,
        locale: 'en-US',
        ignoreDefaultArgs: ['--enable-automation'],
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--disable-infobars',
          '--no-first-run',
          '--no-default-browser-check',
          `--window-size=${viewport.width},${viewport.height}`,
        ],
      });

      if (session.closed) {
        await context.close().catch(() => undefined);
        return;
      }

      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });

        // Prevent Chromium from opening a native OS/browser Passkey/WebAuthn dialog
        // (which is outside the page DOM and would block clicks on Google's "Try another way").
        // Returning NotAllowedError mimics a user without a passkey / cancelling the prompt,
        // so Google immediately allows Password, Google Prompt on phone, or Authenticator 2FA.
        const pkc = /** @type {any} */ (window.PublicKeyCredential);
        if (pkc) {
          try {
            pkc.isUserVerifyingPlatformAuthenticatorAvailable = () => Promise.resolve(false);
            pkc.isConditionalMediationAvailable = () => Promise.resolve(false);
            if (typeof pkc.getClientCapabilities === 'function') {
              pkc.getClientCapabilities = () =>
                Promise.resolve({
                  conditionalCreate: false,
                  conditionalGet: false,
                  hybridTransport: false,
                  passkeyPlatformAuthenticator: false,
                  userVerifyingPlatformAuthenticator: false,
                });
            }
          } catch {
            /* ignore read-only overrides */
          }
        }

        const creds = navigator.credentials;
        if (creds) {
          const origGet = typeof creds.get === 'function' ? creds.get.bind(creds) : null;
          const origCreate = typeof creds.create === 'function' ? creds.create.bind(creds) : null;
          try {
            Object.defineProperty(creds, 'get', {
              configurable: true,
              value: (options) => {
                if (options && 'publicKey' in options) {
                  return Promise.reject(
                    new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError')
                  );
                }
                return origGet ? origGet(options) : Promise.resolve(null);
              },
            });
            Object.defineProperty(creds, 'create', {
              configurable: true,
              value: (options) => {
                if (options && 'publicKey' in options) {
                  return Promise.reject(
                    new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError')
                  );
                }
                return origCreate ? origCreate(options) : Promise.resolve(null);
              },
            });
          } catch {
            /* ignore */
          }
        }
      });

      session.context = context;
      const page = context.pages()[0] || (await context.newPage());
      session.mainPage = page;
      session.activePage = page;
      page.on('dialog', (dialog) => void dialog.dismiss().catch(() => undefined));

      // Handle OAuth popups (e.g., "Continue with Google" inside Spotify)
      context.on('page', (popup) => {
        if (session.closed) return;
        popup.on('dialog', (dialog) => void dialog.dismiss().catch(() => undefined));
        void attachScreencast(popup);
        popup.on('close', () => {
          if (!session.closed && session.mainPage && !session.mainPage.isClosed()) {
            void attachScreencast(session.mainPage);
            void checkCapturedCookies();
          }
        });
      });

      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame() && !session.closed) {
          sendToClient({
            type: 'status',
            status: session.capturing ? 'capturing' : 'ready',
            url: page.url(),
            expiresAt: session.expiresAt,
            viewport: session.viewport,
          });
          void checkCapturedCookies();
        }
      });

      await attachScreencast(page);
      session.status = 'ready';
      sendToClient({
        type: 'status',
        status: 'ready',
        url: session.startUrl,
        expiresAt: session.expiresAt,
        viewport: session.viewport,
      });

      const centerWidePage = () => {
        if (session.closed) return;
        void page
          .evaluate(() => {
            const extra = document.documentElement.scrollWidth - window.innerWidth;
            if (extra > 24) {
              window.scrollTo(Math.round(extra / 2), window.scrollY);
            }
          })
          .catch(() => undefined);
      };

      page.on('domcontentloaded', () => {
        centerWidePage();
        setTimeout(centerWidePage, 600);
        setTimeout(centerWidePage, 1600);
      });

      await page.goto(session.startUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined);
      centerWidePage();
      await pushFallbackFrame();

      session.pollTimer = setInterval(() => {
        void checkCapturedCookies();
        void pushFallbackFrame();
      }, 900);
    } catch (err) {
      sendToClient({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to launch sign-in browser',
      });
      await destroy('Browser launch failed');
    }
  })();

  return {
    sessionId,
    provider,
    expiresAt,
    viewport,
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, {
        status: 'ok',
        service: 'neptune-auth-browser',
        activeSessions: sessions.size,
        maxSessions: MAX_SESSIONS,
      });
    }

    if (!checkSecret(req)) {
      return sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Invalid secret' } });
    }

    if (req.method === 'POST' && url.pathname === '/sessions') {
      if (sessions.size >= MAX_SESSIONS) {
        return sendJson(res, 429, {
          error: {
            code: 'REMOTE_LOGIN_BUSY',
            message: 'Another sign-in browser is currently active. Please try again in a moment.',
          },
        });
      }
      const body = await readJsonBody(req);
      if (body.provider !== 'youtube' && body.provider !== 'spotify' && body.provider !== 'addon') {
        return sendJson(res, 400, {
          error: { code: 'INVALID_PROVIDER', message: 'provider must be youtube, spotify, or addon' },
        });
      }
      let addonAuth = null;
      if (body.provider === 'addon') {
        const a = body.addonAuth;
        if (
          !a ||
          typeof a !== 'object' ||
          !isSafePublicHttpsUrl(a.loginUrl) ||
          !Array.isArray(a.cookieDomains) ||
          a.cookieDomains.length === 0 ||
          typeof a.cookieName !== 'string' ||
          !a.cookieName.trim()
        ) {
          return sendJson(res, 400, {
            error: { code: 'INVALID_ADDON_AUTH', message: 'Valid HTTPS addonAuth descriptor is required' },
          });
        }
        addonAuth = {
          loginUrl: a.loginUrl,
          cookieDomains: a.cookieDomains.map((d) => String(d).trim()).filter(Boolean),
          cookieName: a.cookieName.trim(),
          label: typeof a.label === 'string' ? a.label.trim().slice(0, 120) : 'Add-on',
        };
      }
      const created = await createBrowserSession({
        provider: body.provider,
        width: body.width,
        height: body.height,
        addonAuth,
      });
      return sendJson(res, 201, created);
    }

    const deleteMatch = /^\/sessions\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    if (req.method === 'DELETE' && deleteMatch) {
      const target = sessions.get(deleteMatch[1]);
      if (target) {
        await target.destroy('Cancelled');
      }
      res.writeHead(204);
      res.end();
      return;
    }

    return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
  } catch (err) {
    return sendJson(res, 500, {
      error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : 'Internal error' },
    });
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

server.on('upgrade', (req, socket, head) => {
  if (!checkSecret(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const match = /^\/ws\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
  const session = match ? sessions.get(match[1]) : null;
  if (!session || session.closed) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    session.attachSocket(ws);
  });
});

async function shutdown() {
  await Promise.all([...sessions.values()].map((s) => s.destroy('Server shutting down')));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3_000).unref();
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

server.listen(PORT, HOST, () => {
  console.log(`[auth-browser] listening on http://${HOST}:${PORT} (maxSessions=${MAX_SESSIONS}, idle=0 Chromium processes)`);
});
