const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const cors = require('cors');
const https = require('https');
const crypto = require('crypto');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const PITC_URL = 'https://pitc.com.pk' + '/mepcobill/general';


app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const httpsAgent = new https.Agent({ rejectUnauthorized: false });
const sessions = new Map();

const baseHeaders = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
  'Referer': PITC_URL
};

app.get('/api/captcha', async (req, res) => {
  try {
    const pageRes = await axios.get(PITC_URL, { headers: baseHeaders, httpsAgent });
    const rawCookies = pageRes.headers['set-cookie'] || [];
    const cookieHeader = rawCookies.map(c => c.split(';')[0]).join('; ');

    const $ = cheerio.load(pageRes.data);
    const hiddenFields = {};
    $('input[type="hidden"]').each((_, el) => {
      const name = $(el).attr('name');
      if (name) hiddenFields[name] = $(el).val() || '';
    });

    let captchaSrc = $('img[src*="CaptchaImageHandler"]').attr('src') || '';
    if (!captchaSrc) throw new Error('Captcha image not found on PITC');
    const captchaUrl = new URL(captchaSrc, PITC_URL).href;

    const imgRes = await axios.get(captchaUrl, {
      headers: { ...baseHeaders, Cookie: cookieHeader },
      responseType: 'arraybuffer',
      httpsAgent
    });

    const base64Img = `data:image/png;base64,${Buffer.from(imgRes.data, 'binary').toString('base64')}`;
    const sessionId = crypto.randomUUID();
    sessions.set(sessionId, { cookieHeader, hiddenFields, createdAt: Date.now() });

    res.json({ success: true, sessionId, captchaImage: base64Img });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to load captcha from PITC.' });
  }
});

app.post('/api/check-bill', async (req, res) => {
  const { sessionId, searchType, number, type, captchaCode } = req.body;
  const session = sessions.get(sessionId);

  if (!session) {
    return res.json({ success: false, message: 'Session expired. Please refresh captcha and try again.' });
  }
  sessions.delete(sessionId);

  try {
    const formData = new URLSearchParams();
    for (const [k, v] of Object.entries(session.hiddenFields)) {
      formData.append(k, v);
    }

    if (searchType === 'appno') {
      formData.append('rbSearchByList', 'appno');
      formData.append('appno', number);
    } else {
      formData.append('rbSearchByList', 'refno');
      formData.append('refno', `${number}${type || 'U'}`);
    }
    formData.append('txtCaptcha', captchaCode);
    formData.append('btnSearch', 'Search');

    const postRes = await axios.post(PITC_URL, formData.toString(), {
      headers: {
        ...baseHeaders,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cookie': session.cookieHeader
      },
      httpsAgent
    });

    const $ = cheerio.load(postRes.data);
    if ($('#txtCaptcha').length > 0 || postRes.data.includes('Invalid Captcha') || postRes.data.includes('Record Not Found')) {
      return res.json({ success: false, message: 'Invalid Captcha or Reference Number. Please try again.' });
    }

    // Convert images (QR codes, logos, barcodes) to inline base64
    const imgTasks = [];
    $('img').each((_, el) => {
      const src = $(el).attr('src');
      if (!src || src.startsWith('data:')) return;
      const fullUrl = new URL(src, PITC_URL).href;

      imgTasks.push(
        axios.get(fullUrl, {
          headers: { ...baseHeaders, Cookie: session.cookieHeader },
          responseType: 'arraybuffer',
          timeout: 5000,
          httpsAgent
        })
        .then(r => {
          const mime = r.headers['content-type'] || 'image/png';
          $(el).attr('src', `data:${mime};base64,${Buffer.from(r.data, 'binary').toString('base64')}`);
        })
        .catch(() => {
          // Hide broken meter snapshot cleanly if PITC server blocks it
          $(el).replaceWith('<div style="font-size:11px;color:#777;padding:6px;">Meter snapshot unavailable from PITC</div>');
        })
      );
    });

    await Promise.all(imgTasks);

    $('link[rel="stylesheet"]').each((_, el) => {
      const href = $(el).attr('href');
      if (href) $(el).attr('href', new URL(href, PITC_URL).href);
    });

    res.json({ success: true, billHtml: $.html() });
  } catch (err) {
    res.json({ success: false, message: 'PITC server error. Please try again.' });
  }
});

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
