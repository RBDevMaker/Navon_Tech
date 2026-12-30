/**
 * Team Gear ordering.
 *
 * Public (no sign-in):
 *   GET  /api/team-gear/catalog   -> items, colors, picture URLs
 *   GET  /api/team-gear/me?t=...  -> who a personal email link belongs to, and their tier
 *   POST /api/team-gear/order     -> save one person's choices (same name replaces earlier choices)
 *
 * Tiers come from years employed (directory start date): Tier 1 under 1 year, Tier 2 1 year, Tier 3 2-4 years,
 * Tier 4 5-9 years, Tier 5 10+ years. No start date = Tier 1. Each item has a minimum tier; higher tiers get
 * everything the lower tiers get. Orders without a personal link are treated as Tier 1.
 *
 * Staff only (Cognito authorizer + HR/Admin/security/SuperAdmin group):
 *   GET  /api/team-gear/orders    -> all orders
 *   DELETE /api/team-gear/orders/{id}
 *   PUT  /api/team-gear/catalog   -> save items (name, colors, one-size, shown)
 *   POST /api/team-gear/image     -> upload a picture for an item
 *   GET  /api/team-gear/recipients -> who the email would go to
 *   POST /api/team-gear/send      -> email the form link (mode: "test" = only the sender, "all" = everyone, "selected" = the emails listed)
 */
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand, DeleteCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { SESClient, SendEmailCommand } = require('@aws-sdk/client-ses');
const crypto = require('crypto');

const region = process.env.AWS_REGION || 'us-east-1';
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
const s3 = new S3Client({ region });
const ses = new SESClient({ region });

const TABLE = process.env.TEAM_GEAR_TABLE;            // orders + catalog
const DIRECTORY_TABLE = process.env.DIRECTORY_TABLE;  // employee profiles
const BUCKET = process.env.S3_BUCKET || 'navon-tech-images';
const IMAGE_PREFIX = 'public/images/team-gear/';
const FORM_URL = process.env.FORM_URL || 'https://navontech.com/#merch';
const SENDER = 'Navon Technologies Merch <merch@navontech.com>'; // From address for Team Gear emails (staff addresses are never shown)
const STAFF_GROUPS = ['hr', 'admin', 'security', 'superadmin', 'merchmanager']; // merchmanager = Team Gear Manager add-on group

const SIZES = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', 'One Size'];
// Each item has a category in "fit": 'Men' (shown as Unisex), 'Women', 'Jackets' (Outerwear, men's sizes), 'JacketsW' (Outerwear, women's sizes), 'Hats', 'Office' or 'Misc'.
// Unisex and Women's use their own size lists; the others have no size ("One Size").
const FIT_SIZES = { Men: ['S', 'M', 'L', 'XL', '2XL', '3XL'], Women: ['XS', 'S', 'M', 'L', 'XL', '2XL'], Jackets: ['S', 'M', 'L', 'XL', '2XL', '3XL'], JacketsW: ['XS', 'S', 'M', 'L', 'XL', '2XL'], Hats: null, Office: null, Misc: null };
// Default minimum tier per category when an item has no tier set.
const DEFAULT_TIER = { Men: 1, Women: 1, Office: 1, Jackets: 2, JacketsW: 2, Hats: 2, Misc: 3 };
// Tier rules: Tier 1 = shirts and Office Supplies (e.g. business cards); Tier 2 = Outerwear (jackets, sweaters, vests) and Hats and Caps; Tier 3 = Miscellaneous. Shirts/sweaters (Unisex, Women's) use the tier set on the item (default Tier 1).
const FIXED_TIER = { Office: 1, Jackets: 2, JacketsW: 2, Hats: 2, Misc: 3 };
const tierOfItem = (i) => { const fixed = FIXED_TIER[catOf(i)]; if (fixed) return fixed; const t = parseInt(i && i.tier, 10); return t >= 1 && t <= 5 ? t : 1; };
function tierFromStart(startDate) {
    const s = String(startDate || '').trim();
    let d = null;
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    else if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) d = new Date(Date.UTC(+m[3], +m[1] - 1, +m[2]));
    if (!d || isNaN(d)) return { tier: 1, years: null };
    const now = new Date();
    let years = now.getUTCFullYear() - d.getUTCFullYear();
    if (now.getUTCMonth() < d.getUTCMonth() || (now.getUTCMonth() === d.getUTCMonth() && now.getUTCDate() < d.getUTCDate())) years--;
    if (years < 0) years = 0;
    const tier = years >= 10 ? 5 : years >= 5 ? 4 : years >= 2 ? 3 : years >= 1 ? 2 : 1;
    return { tier, years };
}
// Personal email links: a random token that maps to one employee's work email.
async function personFromToken(token) {
    const t = String(token || '').trim();
    if (!/^[a-f0-9]{48}$/.test(t)) return null;
    const link = (await doc.send(new GetCommand({ TableName: TABLE, Key: { PK: 'LINK', SK: t } }))).Item;
    if (!link) return null;
    const prof = (await doc.send(new GetCommand({ TableName: DIRECTORY_TABLE, Key: { PK: `EMPLOYEE#${link.email}`, SK: 'PROFILE' } }))).Item;
    if (!prof || prof.active === false || prof.employmentType === 'Archived') return null;
    const name = String(prof.name || link.name || '').trim();
    const parts = name.split(/\s+/);
    return { email: link.email, name, firstName: parts[0] || '', lastName: parts.slice(1).join(' '), ...tierFromStart(prof.startDate) };
}
// Links point to the site the email was sent from, but only to our own sites.
const SITES = ['https://navontech.com', 'https://www.navontech.com', 'https://sandbox.do40ee6734ich.amplifyapp.com', 'https://main.do40ee6734ich.amplifyapp.com'];
const siteFrom = (v) => SITES.includes(String(v || '').replace(/\/+$/, '')) ? String(v).replace(/\/+$/, '') : SITES[0];
async function newLink(email, name, site) {
    const token = crypto.randomBytes(24).toString('hex');
    await doc.send(new PutCommand({ TableName: TABLE, Item: { PK: 'LINK', SK: token, email, name, createdAt: new Date().toISOString() } }));
    return `${siteFrom(site)}/?gear=${token}#merch`;
}
const catOf = (i) => (i && i.fit in FIT_SIZES) ? i.fit : (i && i.oneSize ? 'Hats' : 'Men');
const DEFAULT_ITEMS = [
    { id: 'short-sleeve', name: 'Short Sleeve Shirt', oneSize: false, enabled: true, colors: ['Navy', 'Black', 'White', 'Gray', 'Royal Blue'], image: '' },
    { id: 'long-sleeve', name: 'Long Sleeve Shirt', oneSize: false, enabled: true, colors: ['Navy', 'Black', 'White', 'Gray', 'Royal Blue'], image: '' },
    { id: 'sweater', name: 'Sweater', oneSize: false, enabled: true, colors: ['Navy', 'Black', 'Gray'], image: '' },
    { id: 'winter-hat', name: 'Winter Hat', oneSize: true, fit: 'Hats', enabled: true, colors: ['Black', 'Navy', 'Gray'], image: '' },
    { id: 'cap', name: 'Cap', oneSize: true, fit: 'Hats', enabled: true, colors: ['Black', 'Navy', 'Khaki', 'White'], image: '' }
];

const HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Content-Type': 'application/json'
};
const reply = (statusCode, body) => ({ statusCode, headers: HEADERS, body: JSON.stringify(body) });
const str = (v, max) => String(v ?? '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function staffFrom(event) {
    const claims = event.requestContext?.authorizer?.claims;
    if (!claims) return null;
    let groups = claims['cognito:groups'] || [];
    if (typeof groups === 'string') groups = groups.replace(/[[\]]/g, '').split(/[,\s]+/);
    groups = groups.map(g => String(g).trim().toLowerCase()).filter(Boolean);
    const email = String(claims.email || '').toLowerCase();
    if (!groups.some(g => STAFF_GROUPS.includes(g))) return null;
    return { email, groups };
}

async function loadCatalog() {
    const r = await doc.send(new GetCommand({ TableName: TABLE, Key: { PK: 'CATALOG', SK: 'CATALOG' } }));
    return r.Item?.items || DEFAULT_ITEMS;
}

function cleanItems(items) {
    if (!Array.isArray(items) || items.length > 30) throw new Error('Invalid item list');
    const seen = new Set();
    return items.map(i => {
        const id = str(i.id, 60).toLowerCase().replace(/[^a-z0-9-]/g, '-') || `item-${Date.now()}`;
        if (seen.has(id)) throw new Error('Duplicate item id');
        seen.add(id);
        const image = str(i.image, 400);
        return {
            id,
            name: str(i.name, 60) || 'Item',
            oneSize: !!i.oneSize,
            fit: i.fit === '' ? '' : catOf(i), // '' = newly added, no fit chosen yet (not on the order form)
            tier: tierOfItem(i),
            enabled: i.enabled !== false,
            colors: (Array.isArray(i.colors) ? i.colors : []).map(c => str(c, 30)).filter(Boolean).slice(0, 15),
            image: image.startsWith(`https://${BUCKET}.s3.`) ? image : ''
        };
    });
}

async function recipients() {
    const out = new Map();
    let ExclusiveStartKey;
    do {
        const r = await doc.send(new ScanCommand({
            TableName: DIRECTORY_TABLE,
            FilterExpression: 'begins_with(PK, :p)',
            ExpressionAttributeValues: { ':p': 'EMPLOYEE#' },
            ExclusiveStartKey
        }));
        for (const i of r.Items || []) {
            const work = String(i.employeeId || i.PK.replace('EMPLOYEE#', '')).trim().toLowerCase();
            if (!/^[^\s@]+@navontech\.com$/.test(work)) continue;
            if (i.employmentType === 'Archived' || i.active === false) continue;
            if (work.split('@')[0].includes('root')) continue;
            if (!out.has(work)) out.set(work, String(i.preferredName || i.name || '').trim());
        }
        ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return [...out.entries()].map(([email, name]) => ({ email, name })).sort((a, b) => a.name.localeCompare(b.name));
}

function emailHtml(firstName, url = FORM_URL) {
    // Table-only layout with bgcolor attributes so Outlook and Gmail show the colors and keep the numbers inside the box.
    const step = (n, color, text) => `<tr>
<td width="44" valign="top" style="padding:0 0 14px 0;"><table cellpadding="0" cellspacing="0"><tr><td width="32" height="32" align="center" valign="middle" bgcolor="${color}" style="background-color:${color};border-radius:16px;color:#ffffff;font-size:15px;font-weight:700;line-height:32px;">${n}</td></tr></table></td>
<td valign="top" style="padding:5px 0 14px 0;color:#1e293b;font-size:15px;line-height:1.55;">${text}</td></tr>`;
    const tiers = [['1', 'Under 1 yr', '#0ea5e9'], ['2', '1 yr', '#10b981'], ['3', '2&ndash;4 yrs', '#f59e0b'], ['4', '5&ndash;9 yrs', '#ef4444'], ['5', '10+ yrs', '#8b5cf6']];
    const tierCells = tiers.map(([t, r, c]) => `<td width="20%" align="center" bgcolor="${c}" style="background-color:${c};padding:10px 4px;color:#ffffff;border-left:2px solid #ffffff;"><div style="font-size:15px;font-weight:800;">Tier ${t}</div><div style="font-size:12px;">${r}</div></td>`).join('');
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background-color:#e0e7ff;font-family:'Segoe UI',Tahoma,Geneva,Verdana,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#e0e7ff" style="background-color:#e0e7ff;"><tr><td align="center" style="padding:32px 16px;">
<table width="600" cellpadding="0" cellspacing="0" bgcolor="#ffffff" style="max-width:600px;width:100%;background-color:#ffffff;">
<tr><td align="center" bgcolor="#1e3a8a" style="background-color:#1e3a8a;padding:34px 24px 28px;">
<div style="color:#d4af37;font-size:28px;font-weight:800;letter-spacing:2px;">NAVON TECHNOLOGIES</div>
<div style="color:#ffffff;font-size:14px;letter-spacing:4px;margin-top:8px;">&#128085; TEAM GEAR &#129506;</div></td></tr>
<tr><td height="6" bgcolor="#d4af37" style="background-color:#d4af37;font-size:0;line-height:0;">&nbsp;</td></tr>
<tr><td style="padding:32px 36px 8px;">
<div style="color:#1e3a8a;font-size:24px;font-weight:800;margin:0 0 14px;">Hi ${esc(firstName) || 'there'}! &#127881;</div>
<div style="color:#334155;font-size:16px;line-height:1.6;">We're ordering <strong style="color:#1e3a8a;">Navon team gear</strong> and want you to pick what you'd like. The items you can choose depend on your <strong style="color:#b8860b;">tier</strong>, which is based on how long you've been with Navon. The longer you've been here, the more you can pick from.</div>
</td></tr>
<tr><td style="padding:20px 36px 4px;">
<table width="100%" cellpadding="0" cellspacing="0"><tr>${tierCells}</tr></table>
<div style="color:#64748b;font-size:12px;text-align:center;margin-top:6px;">Each tier also gets everything in the tiers below it.</div>
</td></tr>
<tr><td style="padding:20px 36px 4px;">
<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#fef9e7" style="background-color:#fef9e7;border:2px solid #d4af37;"><tr><td style="padding:20px 20px 6px;">
<div style="color:#1e3a8a;font-size:17px;font-weight:800;margin:0 0 14px;">How it works</div>
<table width="100%" cellpadding="0" cellspacing="0">
${step(1, '#1e3a8a', 'Click the button below. <strong>No sign-in needed.</strong> This link is just for you, so please don&rsquo;t forward it.')}
${step(2, '#1e3a8a', 'Your name and tier are filled in for you.')}
${step(3, '#1e3a8a', 'Tick the items you want, then pick a size, color and quantity for each.')}
${step(4, '#1e3a8a', 'Submit. Need to change something? Open the same link again and your new choices replace the old ones.')}
</table></td></tr></table>
</td></tr>
<tr><td align="center" style="padding:26px 36px;">
<table cellpadding="0" cellspacing="0"><tr><td align="center" bgcolor="#d4af37" style="background-color:#d4af37;border-radius:8px;">
<a href="${esc(url)}" style="display:inline-block;padding:16px 42px;color:#0f172a;font-size:17px;font-weight:800;text-decoration:none;">Choose My Gear &rarr;</a>
</td></tr></table></td></tr>
<tr><td style="padding:0 36px 28px;color:#475569;font-size:14px;line-height:1.6;text-align:center;">Questions? Contact <a href="mailto:merch@navontech.com" style="color:#1e3a8a;font-weight:700;">merch@navontech.com</a>.</td></tr>
<tr><td align="center" bgcolor="#1e3a8a" style="background-color:#1e3a8a;padding:18px 24px;color:#d4af37;font-size:12px;letter-spacing:1px;">Navon Technologies &bull; Where Smart Meets Solutions</td></tr>
</table></td></tr></table></body></html>`;
}
function emailText(firstName, url = FORM_URL) {
    return `Hi ${firstName || 'there'},

We're ordering Navon team gear and want you to pick what you'd like. The items you can choose depend on your tier, which is based on how long you've been with Navon.

Choose your gear here (no sign-in needed, this link is just for you): ${url}

Your name and tier are filled in for you. Pick a size, color and quantity for each item you want. Need to change something? Open the same link again and your new choices replace the old ones.

Questions? Contact merch@navontech.com.

Navon Technologies`;
}

async function sendOne(to, name, site) {
    const first = String(name || '').split(' ')[0];
    const url = await newLink(to, name, site);
    await ses.send(new SendEmailCommand({
        Source: SENDER,
        Destination: { ToAddresses: [to] },
        Message: {
            Subject: { Data: 'Pick your Navon team gear' },
            Body: { Html: { Data: emailHtml(first, url) }, Text: { Data: emailText(first, url) } }
        }
    }));
}

exports.handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') return reply(200, {});
    const method = event.httpMethod;
    const path = (event.path || '').replace(/\/+$/, '');

    try {
        // ---------- public ----------
        if (method === 'GET' && path.endsWith('/team-gear/catalog')) {
            return reply(200, { items: await loadCatalog() });
        }

        if (method === 'GET' && path.endsWith('/team-gear/me')) {
            const p = await personFromToken(event.queryStringParameters?.t);
            if (!p) return reply(404, { error: 'This link is not valid. Please use the link from your most recent Team Gear email.' });
            return reply(200, { name: p.name, firstName: p.firstName, lastName: p.lastName, tier: p.tier, years: p.years });
        }
        if (method === 'POST' && path.endsWith('/team-gear/order')) {
            const body = JSON.parse(event.body || '{}');
            const person = body.token ? await personFromToken(body.token) : null;
            if (body.token && !person) return reply(400, { error: 'This link is not valid. Please use the link from your most recent Team Gear email.' });
            const myTier = person ? person.tier : 1;
            const first = person ? str(person.firstName, 40) : str(body.firstName, 40);
            const last = person ? str(person.lastName, 60) : str(body.lastName, 60);
            if (!first || !last) return reply(400, { error: 'Please enter your first and last name.' });

            const items = await loadCatalog();
            const byId = Object.fromEntries(items.filter(i => i.enabled).map(i => [i.id, i]));
            if (!Array.isArray(body.lines) || body.lines.length === 0 || body.lines.length > 20) return reply(400, { error: 'Please select at least one item.' });
            const lines = [];
            for (const l of body.lines) {
                const item = byId[str(l.itemId, 60)];
                if (!item || item.fit === '') return reply(400, { error: 'One of the items is no longer available. Please refresh the page.' });
                if (tierOfItem(item) > myTier) return reply(400, { error: `${item.name} is for Tier ${tierOfItem(item)} and up.` });
                const fit = catOf(item);
                const noSize = item.oneSize || !FIT_SIZES[fit];
                const size = noSize ? 'One Size' : str(l.size, 10);
                const color = str(l.color, 30);
                if (!(noSize || FIT_SIZES[fit].includes(size))) return reply(400, { error: `Please choose a size for ${item.name}.` });
                if (!item.colors.includes(color)) return reply(400, { error: `Please choose a color for ${item.name}.` });
                const qty = Math.max(1, Math.min(10, parseInt(l.qty, 10) || 1));
                lines.push({ itemId: item.id, item: item.name, gender: fit, size, color, qty });
            }
            const name = `${first} ${last}`;
            const id = name.toLowerCase();
            const fits = [...new Set(lines.map(l => l.gender))];
            const gender = fits.length === 1 ? fits[0] : 'Mixed';
            const order = { PK: 'ORDER', SK: id, id, name, gender, tier: myTier, ...(person ? { email: person.email } : {}), lines, createdAt: new Date().toISOString() };
            await doc.send(new PutCommand({ TableName: TABLE, Item: order }));
            return reply(200, { ok: true, order: { id, name, gender, tier: myTier, lines, createdAt: order.createdAt } });
        }

        // ---------- staff only ----------
        const staff = staffFrom(event);
        if (!staff) return reply(403, { error: 'Only HR, Admin, Security or SuperAdmin accounts can do this.' });

        if (method === 'GET' && path.endsWith('/team-gear/orders')) {
            const out = [];
            let ExclusiveStartKey;
            do {
                const r = await doc.send(new QueryCommand({
                    TableName: TABLE, KeyConditionExpression: 'PK = :p', ExpressionAttributeValues: { ':p': 'ORDER' }, ExclusiveStartKey
                }));
                out.push(...(r.Items || []).map(({ PK, SK, ...o }) => o));
                ExclusiveStartKey = r.LastEvaluatedKey;
            } while (ExclusiveStartKey);
            return reply(200, { orders: out });
        }

        if (method === 'DELETE' && /\/team-gear\/orders\/[^/]+$/.test(path)) {
            const id = decodeURIComponent(path.split('/').pop()).toLowerCase();
            await doc.send(new DeleteCommand({ TableName: TABLE, Key: { PK: 'ORDER', SK: id } }));
            return reply(200, { ok: true });
        }

        if (method === 'PUT' && path.endsWith('/team-gear/catalog')) {
            const body = JSON.parse(event.body || '{}');
            const items = cleanItems(body.items);
            await doc.send(new PutCommand({ TableName: TABLE, Item: { PK: 'CATALOG', SK: 'CATALOG', items, updatedAt: new Date().toISOString(), updatedBy: staff.email } }));
            return reply(200, { items });
        }

        if (method === 'POST' && path.endsWith('/team-gear/image')) {
            const body = JSON.parse(event.body || '{}');
            const itemId = str(body.itemId, 60).toLowerCase().replace(/[^a-z0-9-]/g, '-');
            const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.image || ''));
            if (!itemId || !m) return reply(400, { error: 'Please choose a JPG, PNG or WebP picture.' });
            const buf = Buffer.from(m[2], 'base64');
            if (buf.length > 3 * 1024 * 1024) return reply(400, { error: 'That picture is too large. Please use one under 3 MB.' });
            const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
            const key = `${IMAGE_PREFIX}${itemId}-${Date.now()}.${ext}`;
            await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: buf, ContentType: `image/${m[1]}`, CacheControl: 'public, max-age=31536000' }));
            return reply(200, { url: `https://${BUCKET}.s3.${region}.amazonaws.com/${key}` });
        }

        if (method === 'GET' && path.endsWith('/team-gear/recipients')) {
            return reply(200, { recipients: await recipients() });
        }

        if (method === 'POST' && path.endsWith('/team-gear/send')) {
            const body = JSON.parse(event.body || '{}');
            if (body.mode === 'test') {
                if (!staff.email) return reply(400, { error: 'Your account has no email address.' });
                await sendOne(staff.email, 'there', body.site);
                return reply(200, { sent: 1, failed: [], to: [staff.email] });
            }
            if (body.mode !== 'all' && body.mode !== 'selected') return reply(400, { error: 'Unknown send mode.' });
            let list = await recipients();
            if (body.mode === 'selected') {
                // Only people who are on the active-employee list can be picked, so nobody outside can be added.
                const pick = new Set((Array.isArray(body.emails) ? body.emails : []).map(e => String(e).trim().toLowerCase()));
                list = list.filter(r => pick.has(r.email));
                if (!list.length) return reply(400, { error: 'Choose at least one employee.' });
            }
            const failed = [];
            let sent = 0;
            for (const r of list) {
                try { await sendOne(r.email, r.name, body.site); sent++; }
                catch (e) { console.error('send failed', r.email, e.name); failed.push(r.email); }
                await new Promise(res => setTimeout(res, 120)); // stay under the SES send rate
            }
            console.log(JSON.stringify({ event: 'TEAM_GEAR_EMAIL_SENT', by: staff.email, sent, failed: failed.length }));
            return reply(200, { sent, failed });
        }

        return reply(404, { error: 'Not found' });
    } catch (err) {
        console.error('team-gear error', err);
        return reply(500, { error: 'Something went wrong. Please try again.' });
    }
};
