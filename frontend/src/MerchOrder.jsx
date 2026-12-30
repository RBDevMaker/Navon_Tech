import { useState, useMemo, useEffect } from 'react';
import * as XLSX from 'xlsx';
import { fetchAuthSession } from 'aws-amplify/auth';

/**
 * Team gear ordering.
 *  - MerchOrderPage: public page (no sign-in). Employees enter their name and pick items, size, color.
 *  - MerchAdminPage: portal page for administration. Manage items/images, view responses, export Excel / print PDF.
 *
 * Data lives in the Team Gear backend (/api/team-gear/*). The public form can read the catalog and submit an
 * order; everything else needs a signed-in HR / Admin / Security / SuperAdmin account.
 */

const HERO_BG = 'linear-gradient(135deg, rgba(15, 23, 42, 0.92) 0%, rgba(30, 41, 59, 0.88) 50%, rgba(51, 65, 85, 0.92) 100%), url("https://images.unsplash.com/photo-1504384308090-c894fdcc538d?w=1920&q=80") center/cover';

export const MEN_SIZES = ['S', 'M', 'L', 'XL', '2XL', '3XL'];
export const WOMEN_SIZES = ['XS', 'S', 'M', 'L', 'XL', '2XL'];
const SIZE_ORDER = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', 'One Size'];

const DEFAULT_CATALOG = {
    items: [
        { id: 'short-sleeve', name: 'Short Sleeve Shirt', oneSize: false, fit: 'Men', enabled: true, colors: ['Navy', 'Black', 'White', 'Gray', 'Royal Blue'], image: '' },
        { id: 'long-sleeve', name: 'Long Sleeve Shirt', oneSize: false, fit: 'Men', enabled: true, colors: ['Navy', 'Black', 'White', 'Gray', 'Royal Blue'], image: '' },
        { id: 'sweater', name: 'Sweater', oneSize: false, fit: 'Men', enabled: true, colors: ['Navy', 'Black', 'Gray'], image: '' },
        { id: 'winter-hat', name: 'Winter Hat', oneSize: true, fit: 'Hats', enabled: true, colors: ['Black', 'Navy', 'Gray'], image: '' },
        { id: 'cap', name: 'Cap', oneSize: true, fit: 'Hats', enabled: true, colors: ['Black', 'Navy', 'Khaki', 'White'], image: '' }
    ]
};

const API = (import.meta.env.VITE_API_BASE_URL || 'https://js6xgi3x7e.execute-api.us-east-1.amazonaws.com/dev/api') + '/team-gear';

async function api(path, { method = 'GET', body, auth = false } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (auth) {
        const session = await fetchAuthSession();
        const token = session.tokens?.idToken?.toString();
        if (!token) throw new Error('Your session has expired. Please sign out and sign back in.');
        headers.Authorization = token;
    }
    const res = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let data = {};
    try { data = await res.json(); } catch (e) { /* empty body */ }
    if (!res.ok) throw new Error(data.error || data.message || `Request failed (${res.status})`);
    return data;
}

const merchStore = {
    loadCatalog: async () => (await api('/catalog')).items || DEFAULT_CATALOG.items,
    saveCatalog: async (items) => (await api('/catalog', { method: 'PUT', body: { items }, auth: true })).items,
    submitOrder: async (order) => (await api('/order', { method: 'POST', body: order })).order,
    me: async (t) => api(`/me?t=${encodeURIComponent(t)}`),
    loadOrders: async () => (await api('/orders', { auth: true })).orders || [],
    deleteOrder: async (id) => api(`/orders/${encodeURIComponent(id)}`, { method: 'DELETE', auth: true }),
    uploadImage: async (itemId, image) => (await api('/image', { method: 'POST', body: { itemId, image }, auth: true })).url,
    recipients: async () => (await api('/recipients', { auth: true })).recipients || [],
    send: async (mode, emails) => api('/send', { method: 'POST', body: { mode, emails, site: window.location.origin }, auth: true })
};

// Shrink an uploaded picture so it is light enough to store and show quickly.
function fileToResizedDataUrl(file, max = 700) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = reject;
        reader.onload = () => {
            const img = new Image();
            img.onerror = reject;
            img.onload = () => {
                const scale = Math.min(1, max / Math.max(img.width, img.height));
                const canvas = document.createElement('canvas');
                canvas.width = Math.round(img.width * scale);
                canvas.height = Math.round(img.height * scale);
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                resolve(canvas.toDataURL('image/jpeg', 0.85));
            };
            img.src = reader.result;
        };
        reader.readAsDataURL(file);
    });
}

const sizeRank = (s) => { const i = SIZE_ORDER.indexOf(s); return i === -1 ? 99 : i; };
// Item categories (stored in item.fit). Unisex is stored as 'Men' so older orders still read correctly.
export const CATEGORIES = [
    { key: 'Men', label: 'Unisex', option: 'Unisex (S–3XL)', note: "All unisex items fit men's sizing.", sizes: MEN_SIZES },
    { key: 'Women', label: "Women's", option: "Women's (XS–2XL)", note: "Women's items fit women's sizing.", sizes: WOMEN_SIZES },
    { key: 'Jackets', label: "Outerwear (Men's)", section: 'Jackets', option: "Outerwear – Men's (S–3XL): jackets, sweaters, vests", sizes: MEN_SIZES },
    { key: 'JacketsW', label: "Outerwear (Women's)", section: 'Jackets', option: "Outerwear – Women's (XS–2XL): jackets, sweaters, vests", sizes: WOMEN_SIZES },
    { key: 'Hats', label: 'Hats and Caps', option: 'Hats and Caps (one size)', note: 'One size fits all.', sizes: null },
    { key: 'Office', label: 'Office Supplies', option: 'Office Supplies (no size)', note: '', sizes: null },
    { key: 'Misc', label: 'Miscellaneous', option: 'Miscellaneous (no size)', note: '', sizes: null }
];
const CAT = Object.fromEntries(CATEGORIES.map(c => [c.key, c]));
// Sections group categories on the form and in Items & Pictures (both outerwear fits sit under "Outerwear"; internal keys stay Jackets/JacketsW).
const SECTION_INFO = { Jackets: { label: 'Outerwear', note: "Jackets, sweaters and vests. Men's outerwear fits men's sizing. Women's outerwear fits women's sizing." } };
const SECTIONS = [...new Set(CATEGORIES.map(c => c.section || c.key))].map(key => ({ key, ...(SECTION_INFO[key] || { label: CAT[key].label, note: CAT[key].note }) }));
// A newly added item has no fit yet (fit === ''): it waits in "New items" at the bottom and stays off the employee form.
const isNew = (item) => !!item && item.fit === '';
const NEW_SECTION = { key: 'New', label: 'New items', note: 'Choose a Fit and the item moves to its section.' };
const sectionOf = (item) => isNew(item) ? 'New' : (CAT[catOf(item)].section || catOf(item));
const catOf = (item) => CAT[item?.fit] ? item.fit : (item?.oneSize ? 'Hats' : 'Men');
const noSize = (item) => !!item.oneSize || !CAT[catOf(item)].sizes;
const catLabel = (key) => CAT[key]?.label || key || '';
// Tiers: years employed. Each item has a minimum tier; higher tiers include everything below.
export const TIERS = [
    { tier: 1, label: 'Tier 1', range: 'under 1 year' },
    { tier: 2, label: 'Tier 2', range: '1 year' },
    { tier: 3, label: 'Tier 3', range: '2–4 years' },
    { tier: 4, label: 'Tier 4', range: '5–9 years' },
    { tier: 5, label: 'Tier 5', range: '10+ years' }
];
const DEFAULT_TIER = { Men: 1, Women: 1, Office: 1, Jackets: 2, JacketsW: 2, Hats: 2, Misc: 3 };
const TIER_COLORS = ['#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6']; // same colors as the email
// Tier rules: Tier 1 = shirts and Office Supplies (e.g. business cards); Tier 2 = Outerwear (jackets, sweaters, vests) and Hats and Caps; Tier 3 = Miscellaneous. Shirts/sweaters (Unisex, Women's) use the tier set on the item (default Tier 1).
const FIXED_TIER = { Office: 1, Jackets: 2, JacketsW: 2, Hats: 2, Misc: 3 };
const tierOfItem = (item) => { const fixed = FIXED_TIER[catOf(item)]; if (fixed) return fixed; const t = parseInt(item?.tier, 10); return t >= 1 && t <= 5 ? t : 1; };
const gearToken = () => {
    try {
        const q = new URLSearchParams(window.location.search).get('gear');
        if (q) return q;
        const h = window.location.hash.split('?')[1];
        return h ? new URLSearchParams(h).get('gear') : null;
    } catch (e) { return null; }
};
const catRank = (key) => { const i = CATEGORIES.findIndex(c => c.key === key); return i === -1 ? 99 : i; };
const esc = (v) => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const gold = '#d4af37';
const navy = '#1e3a8a';

const Hero = ({ title, accent, subtitle }) => (
    <>
        <section style={{ background: HERO_BG, padding: '4rem 2rem 3rem 2rem', textAlign: 'center' }}>
            <div style={{ maxWidth: '1000px', margin: '0 auto' }}>
                <h2 style={{ fontSize: '3rem', marginBottom: '1rem', color: 'white', fontWeight: 800, letterSpacing: '-0.02em' }}>
                    {title} <span className="gradient-text">{accent}</span>
                </h2>
                {subtitle && <p style={{ fontSize: '1.1rem', color: '#cbd5e1', maxWidth: '800px', margin: '0 auto', lineHeight: 1.7 }}>{subtitle}</p>}
            </div>
        </section>
        <div style={{ height: '3px', background: 'linear-gradient(90deg, transparent 0%, #d4af37 50%, transparent 100%)', boxShadow: '0 0 20px rgba(212, 175, 55, 0.5)' }}></div>
    </>
);

const inputStyle = { width: '100%', padding: '0.7rem', border: '2px solid #e2e8f0', borderRadius: '8px', fontSize: '1rem', fontFamily: 'inherit', boxSizing: 'border-box' };
const labelStyle = { display: 'block', color: '#0f172a', fontWeight: 600, marginBottom: '0.4rem', fontSize: '0.9rem' };

/* ------------------------------------------------------------------ */
/* Public order form                                                   */
/* ------------------------------------------------------------------ */
export function MerchOrderPage() {
    const [catalog, setCatalog] = useState(null);
    const [loadError, setLoadError] = useState('');
    const [busy, setBusy] = useState(false);
    useEffect(() => { merchStore.loadCatalog().then(items => setCatalog({ items })).catch(() => setLoadError('The gear list could not be loaded. Please refresh the page.')); }, []);
    const [token] = useState(gearToken);
    const [me, setMe] = useState(null); // { name, firstName, lastName, tier, years } from the personal link
    const [meError, setMeError] = useState('');
    useEffect(() => {
        if (!token) return;
        merchStore.me(token).then(m => { setMe(m); setFirstName(m.firstName || ''); setLastName(m.lastName || ''); }).catch(err => setMeError(err.message));
    }, [token]);
    const myTier = me ? me.tier : 1;
    const [firstName, setFirstName] = useState('');
    const [lastName, setLastName] = useState('');
    const [picks, setPicks] = useState({}); // itemId -> { on, size, color, qty }
    const [error, setError] = useState('');
    const [done, setDone] = useState(null);

    const items = (catalog?.items || []).filter(i => i.enabled && !isNew(i));
    const sizesFor = (item) => CAT[catOf(item)].sizes || [];
    const fitLabel = catLabel;

    const setPick = (id, patch) => setPicks(p => ({ ...p, [id]: { on: false, size: '', color: '', qty: 1, ...(p[id] || {}), ...patch } }));

    const submit = async (e) => {
        e.preventDefault();
        setError('');
        const first = firstName.trim().replace(/\s+/g, ' ');
        const last = lastName.trim().replace(/\s+/g, ' ');
        if (!me && !first) return setError('Please enter your first name.');
        if (!me && !last) return setError('Please enter your full last name.');
        const cleanName = `${first} ${last}`;
        const lines = [];
        for (const item of items) {
            const p = picks[item.id];
            if (!p || !p.on || tierOfItem(item) > myTier) continue;
            const size = noSize(item) ? 'One Size' : p.size;
            if (!size) return setError(`Please choose a size for: ${item.name}.`);
            if (!p.color) return setError(`Please choose a color for: ${item.name}.`);
            lines.push({ itemId: item.id, item: item.name, size, color: p.color, qty: Math.max(1, Math.min(10, Number(p.qty) || 1)) });
        }
        if (lines.length === 0) return setError('Please select at least one item.');
        setBusy(true);
        try {
            const saved = await merchStore.submitOrder({ firstName: first, lastName: last, lines, ...(me ? { token } : {}) });
            setDone(saved);
            window.scrollTo({ top: 0, behavior: 'smooth' });
        } catch (err) {
            setError(err.message || 'Your choices could not be saved. Please try again.');
        } finally {
            setBusy(false);
        }
    };

    if (done) {
        return (
            <div>
                <Hero title="Thank" accent="You" subtitle="Your selections have been received." />
                <section style={{ padding: '3rem 2rem', background: '#f1f5f9' }}>
                    <div style={{ maxWidth: '700px', margin: '0 auto', background: 'white', border: `2px solid ${gold}`, borderRadius: '12px', padding: '2rem', lineHeight: 1.7, color: '#1e293b' }}>
                        <p style={{ fontSize: '1.2rem', fontWeight: 700, margin: '0 0 0.75rem' }}>Thanks, {done.name.split(' ')[0]}!</p>
                        <p style={{ margin: '0 0 1rem' }}>Here is what you chose:</p>
                        <ul style={{ margin: '0 0 1.25rem', paddingLeft: '1.25rem' }}>
                            {done.lines.map((l, i) => <li key={i}>{l.qty} × {l.item} ({fitLabel(l.gender)}) — {l.color}, {l.size}</li>)}
                        </ul>
                        <p style={{ margin: '0 0 1.25rem', color: '#475569' }}>Need to change something? Open this page again and submit with the same first and last name. Your new choices will replace these.</p>
                        <button onClick={() => { setDone(null); }} style={{ background: gold, color: '#0f172a', border: 'none', padding: '0.7rem 1.5rem', borderRadius: '8px', fontWeight: 700, cursor: 'pointer' }}>Make changes</button>
                    </div>
                </section>
            </div>
        );
    }

    return (
        <div>
            <Hero title="Team" accent="Gear" subtitle="Choose the Navon apparel you'd like. Select the items, sizes and colors you want. Unisex and Women's items each use their own sizes." />
            <section style={{ padding: '3rem 2rem', background: '#f1f5f9' }}>
                <form onSubmit={submit} style={{ maxWidth: '1100px', margin: '0 auto' }}>
                    <div style={{ background: 'white', border: `2px solid ${gold}`, borderRadius: '12px', padding: '1.75rem', marginBottom: '2rem' }}>
                        <h3 style={{ margin: '0 0 1rem', color: '#0f172a', fontSize: '1.3rem' }}>About you</h3>
                        <div style={{ background: '#fef9e7', border: `1px solid ${gold}`, borderRadius: '8px', padding: '0.8rem 1rem', marginBottom: '1rem', color: '#1e293b', fontSize: '0.95rem', lineHeight: 1.6 }}>
                            {me
                                ? <><strong>You're {TIERS[myTier - 1].label}</strong> ({TIERS[myTier - 1].range} with Navon). Items above your tier are grayed out.</>
                                : <><strong>Tier 1 items are shown.</strong> {meError ? meError : 'Open the personal link from your Team Gear email to see the items for your tier.'}</>}
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(100px, 1fr))', gap: '0.5rem', marginTop: '0.75rem' }}>
                                {TIERS.map(t => {
                                    const mine = me && t.tier === myTier;
                                    return (
                                        <div key={t.tier} style={{ background: TIER_COLORS[t.tier - 1], color: 'white', borderRadius: '8px', padding: '0.55rem 0.4rem', textAlign: 'center', border: mine ? '3px solid #0f172a' : '3px solid transparent', boxShadow: mine ? '0 4px 12px rgba(15,23,42,0.3)' : 'none' }}>
                                            <div style={{ fontWeight: 800, fontSize: '1.05rem' }}>{t.label}</div>
                                            <div style={{ fontSize: '0.85rem' }}>{t.range}</div>
                                            {mine && <div style={{ fontSize: '0.75rem', fontWeight: 700, marginTop: '0.2rem' }}>★ You</div>}
                                        </div>
                                    );
                                })}
                            </div>
                            <div style={{ fontSize: '0.85rem', color: '#475569', marginTop: '0.5rem', textAlign: 'center' }}>Each tier also gets everything in the tiers below it.</div>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '1rem' }}>
                            <div><label style={labelStyle}>First name *</label><input style={{ ...inputStyle, ...(me ? { background: '#f1f5f9' } : {}) }} value={firstName} readOnly={!!me} onChange={e => setFirstName(e.target.value)} autoComplete="given-name" /></div>
                            <div><label style={labelStyle}>Last name *</label><input style={{ ...inputStyle, ...(me ? { background: '#f1f5f9' } : {}) }} value={lastName} readOnly={!!me} onChange={e => setLastName(e.target.value)} autoComplete="family-name" /></div>
                        </div>
                    </div>

                    {!catalog && !loadError && <p style={{ textAlign: 'center', color: '#64748b' }}>Loading the gear list…</p>}
                    {loadError && <p style={{ textAlign: 'center', color: '#b91c1c', fontWeight: 600 }}>{loadError}</p>}
                    {SECTIONS.filter(sec => items.some(i => sectionOf(i) === sec.key)).map(sec => { const f = sec.key; return (
                    <div key={f} style={{ marginBottom: '2rem' }}>
                    <h3 style={{ color: '#0f172a', fontSize: '1.3rem', margin: '0 0 1rem', borderBottom: `3px solid ${gold}`, paddingBottom: '0.4rem', display: 'flex', alignItems: 'baseline', gap: '0.75rem', flexWrap: 'wrap' }}>
                        {sec.label}
                        {sec.note && <span style={{ fontSize: '0.9rem', fontWeight: 500, color: '#475569', fontStyle: 'italic' }}>{sec.note}</span>}
                    </h3>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: '1.5rem' }}>
                        {items.filter(i => sectionOf(i) === f).map(item => {
                            const locked = tierOfItem(item) > myTier;
                            const p = locked ? { on: false, size: '', color: '', qty: 1 } : (picks[item.id] || { on: false, size: '', color: '', qty: 1 });
                            return (
                                <div key={item.id} title={locked ? `For ${TIERS[tierOfItem(item) - 1].label} and up` : ''} style={{ background: locked ? '#f1f5f9' : 'white', border: `2px solid ${p.on ? gold : '#e2e8f0'}`, borderRadius: '12px', overflow: 'hidden', boxShadow: p.on ? '0 4px 15px rgba(212,175,55,0.25)' : 'none', display: 'flex', flexDirection: 'column', opacity: locked ? 0.45 : 1, filter: locked ? 'grayscale(1)' : 'none' }}>
                                    <div style={{ height: '220px', background: '#f8fafc', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                        {item.image
                                            ? <img src={item.image} alt={item.name} style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} />
                                            : <span style={{ color: '#94a3b8', fontSize: '0.9rem' }}>Picture coming soon</span>}
                                    </div>
                                    <div style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.75rem', flex: 1 }}>
                                        <label style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', fontWeight: 700, fontSize: '1.1rem', color: '#0f172a', cursor: 'pointer' }}>
                                            <input type="checkbox" checked={p.on} disabled={locked} onChange={e => setPick(item.id, { on: e.target.checked })} style={{ width: '20px', height: '20px', accentColor: navy }} />
                                            {item.name}
                                        </label>
                                        {CAT[catOf(item)].section && <span style={{ fontSize: '0.8rem', color: '#475569' }}>{catOf(item) === 'JacketsW' ? "Women's sizing (XS–2XL)" : "Men's sizing (S–3XL)"}</span>}
                                        <span style={{ fontSize: '0.78rem', fontWeight: 700, color: locked ? '#64748b' : '#047857' }}>{locked ? `🔒 ${TIERS[tierOfItem(item) - 1].label} and up` : `✓ ${TIERS[tierOfItem(item) - 1].label}${tierOfItem(item) < 5 ? ' and up' : ''}`}</span>
                                        {p.on && (
                                            <div style={{ display: 'grid', gridTemplateColumns: noSize(item) ? '1fr 80px' : '1fr 1fr 80px', gap: '0.6rem' }}>
                                                {!noSize(item) && (
                                                    <div>
                                                        <label style={labelStyle}>Size</label>
                                                        <select style={inputStyle} value={p.size} onChange={e => setPick(item.id, { size: e.target.value })}>
                                                            <option value="">Select</option>
                                                            {sizesFor(item).map(s => <option key={s} value={s}>{s}</option>)}
                                                        </select>
                                                    </div>
                                                )}
                                                <div>
                                                    <label style={labelStyle}>Color</label>
                                                    <select style={inputStyle} value={p.color} onChange={e => setPick(item.id, { color: e.target.value })}>
                                                        <option value="">Select</option>
                                                        {item.colors.map(c => <option key={c} value={c}>{c}</option>)}
                                                    </select>
                                                </div>
                                                <div>
                                                    <label style={labelStyle}>Qty</label>
                                                    <input style={inputStyle} type="number" min="1" max="10" value={p.qty} onChange={e => setPick(item.id, { qty: e.target.value })} />
                                                </div>
                                            </div>
                                        )}
                                        {noSize(item) && (catOf(item) === 'Hats' || item.oneSize) && catOf(item) !== 'Office' && catOf(item) !== 'Misc' && <span style={{ color: '#64748b', fontSize: '0.8rem' }}>One size fits all</span>}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                    </div>
                    ); })}

                    {error && <div style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c', padding: '0.8rem 1rem', borderRadius: '8px', marginTop: '1.5rem', fontWeight: 600 }}>{error}</div>}
                    <div style={{ textAlign: 'center', marginTop: '2rem' }}>
                        <button type="submit" disabled={busy || !catalog} style={{ background: `linear-gradient(135deg, ${gold} 0%, #b8941f 100%)`, color: 'white', border: 'none', padding: '1rem 3rem', borderRadius: '8px', fontWeight: 700, fontSize: '1.1rem', cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.7 : 1, boxShadow: '0 4px 15px rgba(212,175,55,0.3)' }}>{busy ? 'Saving…' : 'Submit My Choices'}</button>
                    </div>
                </form>
            </section>
        </div>
    );
}

/* ------------------------------------------------------------------ */
/* Admin page                                                          */
/* ------------------------------------------------------------------ */
export function MerchAdminPage({ onBack }) {
    const [tab, setTab] = useState('responses');
    const [catalog, setCatalog] = useState({ items: [] });
    const [orders, setOrders] = useState([]);
    const [loading, setLoading] = useState(true);
    const [recips, setRecips] = useState(null);
    const [picked, setPicked] = useState(null); // Set of emails chosen for the send (null = everyone, until the list loads)
    const [testSent, setTestSent] = useState(false);
    const [sending, setSending] = useState(false);
    const [sendResult, setSendResult] = useState(null);
    const reload = async () => {
        setLoading(true);
        try {
            const [items, ords] = await Promise.all([merchStore.loadCatalog(), merchStore.loadOrders()]);
            setCatalog({ items }); setOrders(ords);
        } catch (err) { setMsg(err.message); }
        finally { setLoading(false); }
    };
    useEffect(() => { reload(); }, []);
    useEffect(() => { if (tab === 'send' && !recips) merchStore.recipients().then(list => { setRecips(list); setPicked(new Set(list.map(r => r.email))); }).catch(err => setMsg(err.message)); }, [tab]);
    const [sort, setSort] = useState({ key: 'item', dir: 'asc' });
    const [filters, setFilters] = useState({ item: '', gender: '', color: '', size: '' });
    const [msg, setMsg] = useState('');

    useEffect(() => { const t = setTimeout(() => setMsg(''), 4000); return () => clearTimeout(t); }, [msg]);

    // one row per item line
    const rows = useMemo(() => orders.flatMap(o => o.lines.map(l => ({
        id: o.id, name: o.name, tier: o.tier || 1, gender: l.gender || o.gender, item: l.item, size: l.size, color: l.color, qty: l.qty, date: o.createdAt.slice(0, 10)
    }))), [orders]);

    const options = (key) => [...new Set(rows.map(r => r[key]))].sort((a, b) => key === 'size' ? sizeRank(a) - sizeRank(b) : String(a).localeCompare(String(b)));

    const shown = useMemo(() => {
        const f = rows.filter(r => (!filters.item || r.item === filters.item) && (!filters.gender || r.gender === filters.gender) && (!filters.color || r.color === filters.color) && (!filters.size || r.size === filters.size));
        const dir = sort.dir === 'asc' ? 1 : -1;
        return [...f].sort((a, b) => {
            let c = sort.key === 'size' ? sizeRank(a.size) - sizeRank(b.size)
                : sort.key === 'qty' ? a.qty - b.qty
                : String(a[sort.key]).localeCompare(String(b[sort.key]));
            if (c === 0) c = String(a.item).localeCompare(String(b.item)) || String(a.color).localeCompare(String(b.color)) || catRank(a.gender) - catRank(b.gender) || sizeRank(a.size) - sizeRank(b.size) || a.name.localeCompare(b.name);
            return c * dir;
        });
    }, [rows, filters, sort]);

    // totals to order: item + color + gender + size
    const totals = useMemo(() => {
        const map = new Map();
        shown.forEach(r => {
            const k = [r.item, r.color, r.gender, r.size].join('|');
            const cur = map.get(k) || { item: r.item, color: r.color, gender: r.gender, size: r.size, qty: 0 };
            cur.qty += r.qty; map.set(k, cur);
        });
        // Category order (Unisex, Women's, Hats and Caps, Office Supplies, Miscellaneous); inside each: item, color, size
        return [...map.values()].sort((a, b) => catRank(a.gender) - catRank(b.gender) || a.item.localeCompare(b.item) || a.color.localeCompare(b.color) || sizeRank(a.size) - sizeRank(b.size));
    }, [shown]);

    const totalQty = shown.reduce((n, r) => n + r.qty, 0);
    const toggleSort = (key) => setSort(s => s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' });
    const arrow = (key) => sort.key === key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '';

    const exportExcel = () => {
        const wb = XLSX.utils.book_new();
        const detail = shown.map(r => ({ Name: r.name, Tier: r.tier, Category: catLabel(r.gender), Item: r.item, Size: r.size, Color: r.color, Qty: r.qty, 'Date Submitted': r.date }));
        const ws1 = XLSX.utils.json_to_sheet(detail);
        ws1['!cols'] = [{ wch: 26 }, { wch: 10 }, { wch: 22 }, { wch: 10 }, { wch: 14 }, { wch: 6 }, { wch: 14 }];
        ws1['!autofilter'] = { ref: ws1['!ref'] };
        XLSX.utils.book_append_sheet(wb, ws1, 'Orders');
        const tot = totals.map(t => ({ Item: t.item, Color: t.color, Category: catLabel(t.gender), Size: t.size, 'Total Qty': t.qty }));
        tot.push({ Item: 'TOTAL', Color: '', Category: '', Size: '', 'Total Qty': totalQty });
        const ws2 = XLSX.utils.json_to_sheet(tot);
        ws2['!cols'] = [{ wch: 22 }, { wch: 14 }, { wch: 10 }, { wch: 10 }, { wch: 10 }];
        ws2['!autofilter'] = { ref: ws2['!ref'] };
        XLSX.utils.book_append_sheet(wb, ws2, 'Totals to Order');
        XLSX.writeFile(wb, `Navon_Team_Gear_Orders_${new Date().toISOString().slice(0, 10)}.xlsx`);
    };

    const printPdf = () => {
        const w = window.open('', '_blank');
        if (!w) { setMsg('Your browser blocked the print window. Allow pop-ups for this site and try again.'); return; }
        const g = (v) => catLabel(v);
        const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Navon Team Gear Orders</title>
<style>@page{size:landscape;margin:12mm}body{font-family:Arial,sans-serif;color:#0f172a;font-size:12px}h1{margin:0 0 4px;font-size:20px;color:#1e3a8a}h2{font-size:15px;margin:18px 0 6px;color:#1e3a8a}p{margin:0 0 8px;color:#475569}
table{border-collapse:collapse;width:100%;margin-bottom:10px}th,td{border:1px solid #cbd5e1;padding:5px 8px;text-align:left}th{background:#e2e8f0}tr:nth-child(even) td{background:#f8fafc}.r{text-align:right}.tot td{font-weight:700;background:#fef3c7}.pb{page-break-before:always}</style></head><body>
<h1>Navon Technologies — Team Gear Orders</h1><p>Printed ${new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })} • ${shown.length} lines • ${totalQty} pieces</p>
<h2>Totals to order</h2><table><tr><th>Item</th><th>Color</th><th>Category</th><th>Size</th><th class="r">Qty</th></tr>
${totals.map(t => `<tr><td>${esc(t.item)}</td><td>${esc(t.color)}</td><td>${g(t.gender)}</td><td>${esc(t.size)}</td><td class="r">${t.qty}</td></tr>`).join('')}
<tr class="tot"><td colspan="4">TOTAL</td><td class="r">${totalQty}</td></tr></table>
<h2 class="pb">Who ordered what</h2><table><tr><th>Name</th><th>Category</th><th>Item</th><th>Size</th><th>Color</th><th class="r">Qty</th><th>Date</th></tr>
${shown.map(r => `<tr><td>${esc(r.name)}</td><td>${g(r.gender)}</td><td>${esc(r.item)}</td><td>${esc(r.size)}</td><td>${esc(r.color)}</td><td class="r">${r.qty}</td><td>${esc(r.date)}</td></tr>`).join('')}</table>
<script>window.onload=function(){window.print()}</script></body></html>`;
        w.document.open(); w.document.write(html); w.document.close();
    };

    const removeOrder = async (id, name) => {
        if (!window.confirm(`Delete all of ${name}'s choices?`)) return;
        try { await merchStore.deleteOrder(id); setOrders(o => o.filter(x => x.id !== id)); }
        catch (err) { setMsg(err.message); }
    };

    const saveItems = async (items) => {
        const prev = catalog;
        setCatalog({ items });
        try { setCatalog({ items: await merchStore.saveCatalog(items) }); }
        catch (err) { setCatalog(prev); setMsg(err.message); }
    };
    const updateItem = (id, patch) => saveItems(catalog.items.map(i => i.id === id ? { ...i, ...patch } : i));
    const addItem = () => saveItems([...catalog.items, { id: `item-${Date.now()}`, name: 'New Item', oneSize: false, fit: '', enabled: true, colors: ['Black', 'Navy'], image: '' }]);
    const deleteItem = (id, name) => {
        if (!window.confirm(`Remove "${name}" from the order form?`)) return;
        saveItems(catalog.items.filter(i => i.id !== id));
    };
    const uploadImage = async (id, file) => {
        if (!file) return;
        if (!file.type.startsWith('image/')) { setMsg('Please choose an image file (JPG or PNG).'); return; }
        try {
            setMsg('Uploading picture…');
            const url = await merchStore.uploadImage(id, await fileToResizedDataUrl(file, 900));
            await updateItem(id, { image: url });
            setMsg('Picture saved.');
        } catch (e) { setMsg(e.message || 'Could not upload that picture. Try a different file.'); }
    };

    const sendTest = async () => {
        setSending(true); setSendResult(null);
        try { const r = await merchStore.send('test'); setTestSent(true); setSendResult({ kind: 'test', ...r }); }
        catch (err) { setMsg(err.message); }
        finally { setSending(false); }
    };
    const sendSelected = async () => {
        const emails = [...(picked || [])];
        if (!emails.length) return;
        const all = emails.length === recips?.length;
        if (!window.confirm(`Send the Team Gear email to ${all ? 'all ' : ''}${emails.length} employee${emails.length === 1 ? '' : 's'} now? This cannot be undone.`)) return;
        setSending(true); setSendResult(null);
        try { const r = await merchStore.send(all ? 'all' : 'selected', all ? undefined : emails); setSendResult({ kind: 'all', ...r }); }
        catch (err) { setMsg(err.message); }
        finally { setSending(false); }
    };
    const togglePick = (email) => setPicked(prev => { const n = new Set(prev); if (n.has(email)) n.delete(email); else n.add(email); return n; });
    const th = (key, label, extra = {}) => (
        <th onClick={() => toggleSort(key)} style={{ textAlign: extra.right ? 'right' : 'left', padding: '0.7rem 0.9rem', background: '#e2e8f0', color: '#0f172a', cursor: 'pointer', userSelect: 'none', whiteSpace: 'nowrap', fontSize: '0.85rem' }}>{label}{arrow(key)}</th>
    );
    const td = { padding: '0.55rem 0.9rem', borderTop: '1px solid #e2e8f0', fontSize: '0.9rem' };
    const filterSelect = (key, label) => (
        <select value={filters[key]} onChange={e => setFilters(f => ({ ...f, [key]: e.target.value }))} style={{ ...inputStyle, width: 'auto', padding: '0.5rem', fontSize: '0.9rem' }}>
            <option value="">{label}: All</option>
            {options(key).map(o => <option key={o} value={o}>{key === 'gender' ? catLabel(o) : o}</option>)}
        </select>
    );
    const tabBtn = (id, label) => (
        <button onClick={() => setTab(id)} style={{ background: tab === id ? navy : 'white', color: tab === id ? 'white' : navy, border: `2px solid ${navy}`, padding: '0.6rem 1.4rem', borderRadius: '8px', fontWeight: 700, cursor: 'pointer' }}>{label}</button>
    );

    return (
        <div>
            <Hero title="Team Gear" accent="Orders" subtitle="See what everyone chose, manage the items and pictures, and export what you need to order." />
            <section style={{ padding: '2.5rem 2rem', background: '#f1f5f9', minHeight: '60vh' }}>
                <div style={{ maxWidth: '1200px', margin: '0 auto' }}>
                    <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', alignItems: 'center', marginBottom: '1.5rem' }}>
                        {onBack && <button onClick={onBack} style={{ background: gold, color: '#0f172a', border: 'none', padding: '0.6rem 1.2rem', borderRadius: '8px', fontWeight: 700, cursor: 'pointer' }}>← Back to Portal</button>}
                        {tabBtn('responses', `Responses (${orders.length})`)}
                        {tabBtn('items', 'Items & Pictures')}
                        {tabBtn('send', 'Send Email')}
                        <a href="#merch" target="_blank" rel="noopener noreferrer" style={{ marginLeft: 'auto', color: navy, fontWeight: 600 }}>Open the employee form ↗</a>
                    </div>
                    {msg && <div style={{ background: '#eff6ff', border: '1px solid #bfdbfe', color: '#1e40af', padding: '0.7rem 1rem', borderRadius: '8px', marginBottom: '1rem', fontWeight: 600 }}>{msg}</div>}

                    {loading && <p style={{ color: '#64748b' }}>Loading…</p>}

                    {tab === 'send' && (
                        <div style={{ background: 'white', border: `2px solid ${gold}`, borderRadius: '12px', padding: '1.75rem', color: '#1e293b', lineHeight: 1.6 }}>
                            <h3 style={{ margin: '0 0 0.5rem', color: navy }}>Email the order form to employees</h3>
                            <p style={{ margin: '0 0 1rem', color: '#475569' }}>Sends "Pick your Navon team gear" with a button to the order form. It goes to every active employee whose work email ends in navontech.com.</p>
                            <ol style={{ margin: '0 0 1.25rem', paddingLeft: '1.25rem' }}>
                                <li>Optional: <strong>send a test to yourself</strong> to see how it looks.</li>
                                <li>Tick the employees below (or <strong>Select all</strong>), then <strong>send</strong>.</li>
                            </ol>
                            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', marginBottom: '1.25rem' }}>
                                <button onClick={sendTest} disabled={sending} style={{ background: 'white', color: navy, border: `2px solid ${navy}`, padding: '0.7rem 1.4rem', borderRadius: '8px', fontWeight: 700, cursor: sending ? 'wait' : 'pointer' }}>Send test to me</button>
                                <button onClick={sendSelected} disabled={sending || !picked?.size} style={{ background: picked?.size ? gold : '#e2e8f0', color: '#0f172a', border: 'none', padding: '0.7rem 1.4rem', borderRadius: '8px', fontWeight: 700, cursor: (sending || !picked?.size) ? 'not-allowed' : 'pointer' }}>Send to {picked?.size || 0} selected</button>
                            </div>
                            {sending && <p style={{ color: '#64748b' }}>Sending… please keep this page open.</p>}
                            {sendResult?.kind === 'test' && <p style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', color: '#166534', padding: '0.7rem 1rem', borderRadius: '8px' }}>Test sent to {sendResult.to?.join(', ')}. Check your inbox (and spam folder), then send to everyone.</p>}
                            {sendResult?.kind === 'all' && <p style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', color: '#166534', padding: '0.7rem 1rem', borderRadius: '8px' }}>Sent to {sendResult.sent} employee{sendResult.sent === 1 ? '' : 's'}.{sendResult.failed?.length ? ` Could not send to: ${sendResult.failed.join(', ')}.` : ''}</p>}
                            <h4 style={{ margin: '1.25rem 0 0.5rem', color: navy }}>Who will get it {recips ? `(${picked?.size || 0} of ${recips.length} selected)` : ''}</h4>
                            {recips && (
                                <div style={{ display: 'flex', gap: '0.75rem', marginBottom: '0.6rem' }}>
                                    <button onClick={() => setPicked(new Set(recips.map(r => r.email)))} style={{ background: 'white', color: navy, border: `1px solid ${navy}`, borderRadius: '6px', padding: '0.3rem 0.8rem', fontWeight: 600, cursor: 'pointer' }}>Select all</button>
                                    <button onClick={() => setPicked(new Set())} style={{ background: 'white', color: navy, border: `1px solid ${navy}`, borderRadius: '6px', padding: '0.3rem 0.8rem', fontWeight: 600, cursor: 'pointer' }}>Select none</button>
                                </div>
                            )}
                            {!recips ? <p style={{ color: '#64748b' }}>Loading list…</p> : (
                                <div style={{ columns: '2 240px', fontSize: '0.9rem', color: '#334155' }}>
                                    {recips.map(r => <label key={r.email} style={{ display: 'block', breakInside: 'avoid', padding: '0.15rem 0', cursor: 'pointer' }}><input type="checkbox" checked={!!picked?.has(r.email)} onChange={() => togglePick(r.email)} style={{ marginRight: '0.5rem' }} />{r.name || '(no name)'} <span style={{ color: '#94a3b8' }}>&lt;{r.email}&gt;</span></label>)}
                                </div>
                            )}
                        </div>
                    )}

                    {tab === 'responses' && (
                        <div style={{ background: 'white', border: `2px solid ${gold}`, borderRadius: '12px', padding: '1.5rem' }}>
                            <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap', alignItems: 'center', marginBottom: '1rem' }}>
                                {filterSelect('item', 'Item')}{filterSelect('gender', 'Category')}{filterSelect('color', 'Color')}{filterSelect('size', 'Size')}
                                {(filters.item || filters.gender || filters.color || filters.size) && <button onClick={() => setFilters({ item: '', gender: '', color: '', size: '' })} style={{ background: 'transparent', border: 'none', color: navy, textDecoration: 'underline', cursor: 'pointer', fontWeight: 600 }}>Clear filters</button>}
                                <div style={{ marginLeft: 'auto', display: 'flex', gap: '0.6rem' }}>
                                    <button onClick={exportExcel} disabled={!shown.length} style={{ background: '#16a34a', color: 'white', border: 'none', padding: '0.6rem 1.2rem', borderRadius: '8px', fontWeight: 700, cursor: shown.length ? 'pointer' : 'not-allowed', opacity: shown.length ? 1 : 0.5 }}>Export Excel</button>
                                    <button onClick={printPdf} disabled={!shown.length} style={{ background: navy, color: 'white', border: 'none', padding: '0.6rem 1.2rem', borderRadius: '8px', fontWeight: 700, cursor: shown.length ? 'pointer' : 'not-allowed', opacity: shown.length ? 1 : 0.5 }}>Print / Save PDF</button>
                                </div>
                            </div>
                            {rows.length === 0 ? (
                                <p style={{ color: '#64748b', textAlign: 'center', padding: '2rem 0' }}>No responses yet. Open the employee form and submit a test order to see it here.</p>
                            ) : (
                                <>
                                    <p style={{ color: '#475569', margin: '0 0 0.75rem', fontSize: '0.9rem' }}><strong>{totalQty}</strong> pieces across <strong>{shown.length}</strong> lines. Click a column heading to sort.</p>
                                    <div style={{ overflowX: 'auto' }}>
                                        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                                            <thead><tr>{th('name', 'Name')}{th('tier', 'Tier')}{th('gender', 'Category')}{th('item', 'Item')}{th('size', 'Size')}{th('color', 'Color')}{th('qty', 'Qty', { right: true })}{th('date', 'Date')}<th style={{ background: '#e2e8f0' }}></th></tr></thead>
                                            <tbody>
                                                {shown.map((r, i) => (
                                                    <tr key={i}>
                                                        <td style={td}>{r.name}</td><td style={td}>{r.tier}</td><td style={td}>{catLabel(r.gender)}</td><td style={td}>{r.item}</td>
                                                        <td style={td}>{r.size}</td><td style={td}>{r.color}</td><td style={{ ...td, textAlign: 'right' }}>{r.qty}</td><td style={td}>{r.date}</td>
                                                        <td style={{ ...td, textAlign: 'right' }}><button onClick={() => removeOrder(r.id, r.name)} title="Delete this person's choices" style={{ background: 'transparent', border: 'none', color: '#dc2626', cursor: 'pointer', fontSize: '0.8rem' }}>Delete</button></td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                    <h3 style={{ margin: '2rem 0 0.75rem', color: navy }}>Totals to order</h3>
                                    <div style={{ overflowX: 'auto' }}>
                                        <table style={{ width: '100%', maxWidth: '640px', borderCollapse: 'collapse' }}>
                                            <thead><tr>{['Category', 'Item', 'Color', 'Size', 'Qty'].map(h => <th key={h} style={{ textAlign: h === 'Qty' ? 'right' : 'left', padding: '0.6rem 0.9rem', background: '#e2e8f0', fontSize: '0.85rem' }}>{h}</th>)}</tr></thead>
                                            <tbody>
                                                {totals.map((t, i) => <tr key={i}><td style={td}>{catLabel(t.gender)}</td><td style={td}>{t.item}</td><td style={td}>{t.color}</td><td style={td}>{t.size}</td><td style={{ ...td, textAlign: 'right', fontWeight: 700 }}>{t.qty}</td></tr>)}
                                                <tr><td colSpan={4} style={{ ...td, fontWeight: 800, background: '#fef3c7' }}>TOTAL</td><td style={{ ...td, textAlign: 'right', fontWeight: 800, background: '#fef3c7' }}>{totalQty}</td></tr>
                                            </tbody>
                                        </table>
                                    </div>
                                </>
                            )}
                        </div>
                    )}

                    {tab === 'items' && (
                        <div>
                            <p style={{ color: '#475569', margin: '0 0 1rem', fontSize: '0.9rem' }}>Changes here save automatically and show on the employee form right away. There is no Save button.</p>
                            {[...SECTIONS, NEW_SECTION].filter(c => catalog.items.some(i => sectionOf(i) === c.key)).map(c => (
                            <div key={c.key} style={{ marginBottom: '2rem' }}>
                            <h3 style={{ color: navy, fontSize: '1.2rem', margin: '0 0 0.75rem', borderBottom: `3px solid ${gold}`, paddingBottom: '0.35rem', display: 'flex', alignItems: 'baseline', gap: '0.75rem', flexWrap: 'wrap' }}>
                                {c.label}
                                {c.note && <span style={{ fontSize: '0.85rem', fontWeight: 500, color: '#475569', fontStyle: 'italic' }}>{c.note}</span>}
                            </h3>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: '1.5rem' }}>
                                {catalog.items.filter(i => sectionOf(i) === c.key).map(item => (
                                    <div key={item.id} style={{ background: 'white', border: `2px solid ${item.enabled ? gold : '#cbd5e1'}`, borderRadius: '12px', padding: '1.25rem', opacity: item.enabled ? 1 : 0.65 }}>
                                        <div style={{ height: '170px', background: '#f8fafc', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: '0.75rem', overflow: 'hidden' }}>
                                            {item.image ? <img src={item.image} alt={item.name} style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} /> : <span style={{ color: '#94a3b8', fontSize: '0.85rem' }}>No picture yet</span>}
                                        </div>
                                        <label style={{ ...labelStyle, cursor: 'pointer', color: navy, textDecoration: 'underline' }}>
                                            {item.image ? 'Replace picture' : 'Upload picture'}
                                            <input type="file" accept="image/*" style={{ display: 'none' }} onChange={e => { uploadImage(item.id, e.target.files[0]); e.target.value = ''; }} />
                                        </label>
                                        <label style={labelStyle}>Item name</label>
                                        <input style={{ ...inputStyle, marginBottom: '0.6rem' }} value={item.name} onChange={e => updateItem(item.id, { name: e.target.value })} />
                                        <label style={labelStyle}>Colors (separate with commas)</label>
                                        <input style={{ ...inputStyle, marginBottom: '0.6rem' }} defaultValue={item.colors.join(', ')} onBlur={e => updateItem(item.id, { colors: e.target.value.split(',').map(s => s.trim()).filter(Boolean) })} />
                                        <label style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', fontSize: '0.9rem', marginBottom: '0.4rem' }}><input type="checkbox" checked={item.oneSize} onChange={e => updateItem(item.id, { oneSize: e.target.checked })} /> One size (hats, caps)</label>
                                        <label style={labelStyle}>Fit</label>
                                        <select style={{ ...inputStyle, marginBottom: '0.6rem' }} value={isNew(item) ? '' : catOf(item)} onChange={e => updateItem(item.id, { fit: e.target.value })}>
                                            {isNew(item) && <option value="">Choose a fit…</option>}
                                            {CATEGORIES.map(c => <option key={c.key} value={c.key}>{c.option}</option>)}
                                        </select>
                                        <label style={labelStyle}>Tier (minimum years employed)</label>
                                        {FIXED_TIER[catOf(item)]
                                            ? <div style={{ ...inputStyle, marginBottom: '0.6rem', background: '#f1f5f9', color: '#334155' }}>{TIERS[tierOfItem(item) - 1].label} ({TIERS[tierOfItem(item) - 1].range}) and up <span style={{ color: '#64748b', fontSize: '0.8rem' }}>(set by {catLabel(catOf(item))})</span></div>
                                            : <select style={{ ...inputStyle, marginBottom: '0.6rem' }} value={tierOfItem(item)} onChange={e => updateItem(item.id, { tier: Number(e.target.value) })}>
                                                {TIERS.map(t => <option key={t.tier} value={t.tier}>{t.label} ({t.range}) and up</option>)}
                                            </select>}
                                        <label style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', fontSize: '0.9rem', marginBottom: '0.75rem' }}><input type="checkbox" checked={item.enabled} onChange={e => updateItem(item.id, { enabled: e.target.checked })} /> Show on the order form</label>
                                        <button onClick={() => deleteItem(item.id, item.name)} style={{ background: 'transparent', border: '1px solid #fecaca', color: '#dc2626', padding: '0.4rem 0.8rem', borderRadius: '6px', cursor: 'pointer', fontSize: '0.8rem' }}>Remove item</button>
                                    </div>
                                ))}
                            </div>
                            </div>
                            ))}
                            <div style={{ textAlign: 'center', marginTop: '1.5rem' }}>
                                <button onClick={addItem} style={{ background: gold, color: '#0f172a', border: 'none', padding: '0.8rem 1.8rem', borderRadius: '8px', fontWeight: 700, cursor: 'pointer' }}>+ Add another item</button>
                            </div>
                        </div>
                    )}
                </div>
            </section>
        </div>
    );
}
