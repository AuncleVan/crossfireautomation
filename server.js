// server.js
// Patched: minimal fixes to make auto-fill reliable and reduce noisy errors.
// All original endpoints and behavior preserved.

const express = require('express');
const path = require('path');
const puppeteer = require('puppeteer');
const fs = require('fs');

const app = express();
app.use(express.static('public'));
app.use(express.json());

const PORT = process.env.PORT || 3000;
const BASE_EMAIL = process.env.BASE_EMAIL || 'estrerajovan12';
const BASE_URL = 'https://act.playcfl.com/act/a20251031rlr/m.html?code=';

let totalFlameCoins = 0;
const SCREENSHOT_DIR = path.join(__dirname, 'screenshots');
if (!fs.existsSync(SCREENSHOT_DIR)) {
  try { fs.mkdirSync(SCREENSHOT_DIR, { recursive: true }); } catch (e) { console.error('Could not create screenshots dir:', e.message); }
}

function makeGmailAlias() {
  const tag = Date.now().toString() + Math.floor(Math.random() * 10000);
  return `${BASE_EMAIL}+${tag}@gmail.com`;
}

function getWindowPosition(runId) {
  const spacing = 640;
  const rowHeight = 620;
  const col = (runId - 1) % 3;
  const row = Math.floor((runId - 1) / 3);
  return [col * spacing, row * rowHeight];
}

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.post('/farm', async (req, res) => {
  const code = req.body?.code || 'eyikfn';
  const result = await runSingleFarm(code, 1);
  res.json(result);
});

app.post('/farm-batch', async (req, res) => {
  const code = req.body?.code || 'eyikfn';
  let count = parseInt(req.body?.count) || 1;
  count = Math.max(1, count);

  const results = [];
  for (let i = 0; i < count; i++) {
    results.push(runSingleFarm(code, i + 1));
  }

  const resolved = await Promise.all(results);
  res.json({ success: true, count, results: resolved });
});

async function runSingleFarm(code, runId) {
  const email = makeGmailAlias();
  const [posX, posY] = getWindowPosition(runId);
  let browser;

  try {
    browser = await puppeteer.launch({
      headless: false,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        `--window-position=${posX},${posY}`,
        '--window-size=640,600',
        '--disable-dev-shm-usage',
        '--disable-gpu'
      ],
      defaultViewport: { width: 640, height: 600 }
    });

    const page = await browser.newPage();

    // Defensive logging: filter noisy favicon/failed-to-load messages
    page.on('console', msg => {
      try {
        const text = msg.text ? msg.text() : String(msg);
        const type = msg.type ? msg.type() : 'log';
        const lower = (text || '').toLowerCase();
        // suppress common noise
        if (lower.includes('failed to load resource') || lower.includes('favicon.ico')) return;
        if (type === 'error' || type === 'warning') {
          console.log(`[RUN ${runId}] console.${type}: ${text}`);
        }
      } catch (e) {
        // ignore
      }
    });

    page.on('pageerror', e => console.warn(`[RUN ${runId}] pageerror: ${e && e.message ? e.message : e}`));
    page.on('error', e => console.warn(`[RUN ${runId}] error: ${e && e.message ? e.message : e}`));

    // Ignore benign aborted requests (net::ERR_ABORTED) and log others
    page.on('requestfailed', req => {
      try {
        const f = req.failure();
        const url = req.url();
        const errText = f && f.errorText ? f.errorText : '';
        if (errText && errText.includes('ERR_ABORTED')) {
          // benign; debug log only
          console.log(`[RUN ${runId}] Ignored aborted request: ${url}`);
          return;
        }
        console.warn(`[RUN ${runId}] requestfailed: ${url} ${errText}`);
      } catch (e) {
        // ignore
      }
    });

    // Expose Node-side compatibility function first so page scripts can call it immediately if needed
    await page.exposeFunction('fillEmailAfterClick', async () => {
      try {
        await page.evaluate(() => {
          try {
            if (typeof window.__autoFillFill === 'function') {
              window.__autoFillFill();
            }
          } catch (e) { /* ignore */ }
        });
      } catch (e) {
        // ignore
      }
    });

    // Navigate to the target page
    await page.goto(`${BASE_URL}${code}`, {
      waitUntil: 'networkidle2',
      timeout: 60000
    });

    // --- Robust in-page auto-fill setup ---
    // Runs inside page context: store email, define fill function, attach delegated listener + MutationObserver
    await page.evaluate((emailValue) => {
      // store email
      window.__autoFillEmail = emailValue;

      // helper to set input value and dispatch events
      function setInputValue(el, value) {
        try {
          el.focus();
          const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          if (nativeSetter) {
            nativeSetter.call(el, value);
          } else {
            el.value = value;
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          // blur to trigger some frameworks' validation
          el.dispatchEvent(new Event('blur', { bubbles: true }));
        } catch (e) {
          // swallow
        }
      }

      // robust finder: tries several selectors and heuristics
      function findEmailInput() {
        const selectors = [
          'input[type="email"]',
          'input[name="email"]',
          'input[placeholder*="mail"]',
          'input[placeholder*="email"]',
          'input[id*="email"]',
          'input[class*="email"]'
        ];
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          if (el) return el;
        }
        // fallback: visible input with "@" in placeholder or label nearby
        const inputs = Array.from(document.querySelectorAll('input')).filter(i => i.offsetParent !== null);
        for (const i of inputs) {
          const ph = (i.getAttribute('placeholder') || '').toLowerCase();
          if (ph.includes('@') || ph.includes('email') || ph.includes('mail')) return i;
        }
        // fallback: any visible input
        if (inputs.length) return inputs[0];
        return null;
      }

      // The actual fill function that will be called on click
      window.__autoFillFill = function () {
        try {
          const el = findEmailInput();
          if (!el) {
            // If input not found, try again a few times (some pages render inputs after click)
            let tries = 0;
            const t = setInterval(() => {
              tries++;
              const el2 = findEmailInput();
              if (el2) {
                setInputValue(el2, window.__autoFillEmail || '');
                clearInterval(t);
              } else if (tries >= 6) {
                clearInterval(t);
              }
            }, 250);
            return false;
          }
          setInputValue(el, window.__autoFillEmail || '');
          return true;
        } catch (e) {
          return false;
        }
      };

      // Broadened register detection and attach both delegated listener and MutationObserver
      if (!window.__autoFillListenerAttached) {
        window.__autoFillListenerAttached = true;

        function isRegisterButton(el) {
          if (!el) return false;
          const txt = (el.textContent || '').trim().toLowerCase();
          // match many common phrases
          const phrases = ['register for free', 'register', 'sign up', 'sign-up', 'signup', 'claim', 'get link', 'generate', 'invite', 'get code', 'copy link', 'share'];
          for (const p of phrases) {
            if (txt === p) return true;
            if (txt.includes(p) && txt.length < 60) return true;
          }
          return false;
        }

        // Delegated click listener (captures dynamic clicks)
        document.addEventListener('click', (ev) => {
          try {
            const btn = ev.target.closest('button, a, div[role="button"], span[role="button"]');
            if (btn && isRegisterButton(btn)) {
              try {
                if (typeof window.__autoFillFill === 'function') window.__autoFillFill();
              } catch (e) { /* ignore */ }
            }
          } catch (e) { /* ignore */ }
        }, true);

        // MutationObserver to attach to newly added nodes that might not be clicked directly
        const observer = new MutationObserver((mutations) => {
          try {
            for (const m of mutations) {
              for (const node of Array.from(m.addedNodes || [])) {
                try {
                  if (!(node instanceof Element)) continue;
                  // if the added node itself is a register-like button, call fill
                  if (isRegisterButton(node)) {
                    try { if (typeof window.__autoFillFill === 'function') window.__autoFillFill(); } catch (e) {}
                  }
                  // or if it contains such a button, call fill
                  const candidate = node.querySelector && node.querySelector('button, a, div[role="button"], span[role="button"]');
                  if (candidate && isRegisterButton(candidate)) {
                    try { if (typeof window.__autoFillFill === 'function') window.__autoFillFill(); } catch (e) {}
                  }
                } catch (e) { /* ignore per-node errors */ }
              }
            }
          } catch (e) { /* ignore */ }
        });
        try {
          observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
        } catch (e) {
          // ignore if observe fails
        }
      }
    }, email);

    // Optional: take a screenshot after 10 seconds (for debugging or proof)
    setTimeout(async () => {
      try {
        const file = `${SCREENSHOT_DIR}/run${runId}_${Date.now()}.png`;
        await page.screenshot({ path: file });
        console.log(`[RUN ${runId}] Screenshot saved: ${file}`);
      } catch (e) {
        console.warn(`[RUN ${runId}] Screenshot failed: ${e && e.message ? e.message : e}`);
      }
    }, 10000);

    // Optional: auto-close after 5 minutes if user forgets
    const autoCloseTimeout = setTimeout(async () => {
      try {
        await browser.close();
        console.log(`[RUN ${runId}] Auto-closed after timeout.`);
      } catch {} // ignore
    }, 5 * 60 * 1000);

    await new Promise(resolve => browser.on('disconnected', resolve));
    clearTimeout(autoCloseTimeout);

    totalFlameCoins += 10;

    return {
      success: true,
      runId,
      email,
      coinsEarned: 10,
      totalCoins: totalFlameCoins,
      message: 'Browser closed manually. Run complete.'
    };
  } catch (err) {
    if (browser) await browser.close().catch(() => {});
    return {
      success: false,
      runId,
      email,
      coinsEarned: 0,
      totalCoins: totalFlameCoins,
      error: err && err.message ? err.message : String(err)
    };
  }
}

app.listen(PORT, () => {
  console.log(`🔥 Server running at http://localhost:${PORT}`);
});