import { useState, useMemo, useEffect } from 'react';
import * as XLSX from 'xlsx';

/**
 * Team gear ordering.
 *  - MerchOrderPage: public page (no sign-in). Employees enter their name and pick items, size, color.
 *  - MerchAdminPage: portal page for administration. Manage items/images, view responses, export Excel / print PDF.
 *
 * PREVIEW MODE: data is kept in this browser's localStorage only (nothing is sent to a server).
 * All storage goes through `merchStore` so it can be pointed at a real backend later.
 */

const HERO_BG = 'linear-gradient(135deg, rgba(15, 23, 42, 0.92) 0%, rgba(30, 41, 59, 0.88) 50%, rgba(51, 65, 85, 0.92) 100%), url("https://images.unsplash.com/photo-1504384308090-c894fdcc538d?w=1920&q=80") center/cover';

export const MEN_SIZES = ['S', 'M', 'L', 'XL', '2XL', '3XL'];
export const WOMEN_SIZES = ['XS', 'S', 'M', 'L', 'XL', '2XL'];
const SIZE_ORDER = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', 'One Size'];

const DEFAULT_CATALOG = {
    items: [
        { id: 'short-sleeve', name: 'Short Sleeve Shirt', oneSize: false, enabled: true, colors: ['Navy', 'Black', 'White', 'Gray', 'Royal Blue'], image: '' },
        { id: 'long-sleeve', name: 'Long Sleeve Shirt', oneSize: false, enabled: true, colors: ['Navy', 'Black', 'White', 'Gray', 'Royal Blue'], image: '' },
        { id: 'sweater', name: 'Sweater', oneSize: false, enabled: true, colors: ['Navy', 'Black', 'Gray'], image: '' },
        { id: 'winter-hat', name: 'Winter Hat', oneSize: true, enabled: true, colors: ['Black', 'Navy', 'Gray'], image: '' },
        { id: 'cap', name: 'Cap', oneSize: true, enabled: true, colors: ['Black', 'Navy', 'Khaki', 'White'], image: '' }
    ]
};

const KEY_CATALOG = 'navonMerchPreview.catalog';
const KEY_ORDERS = 'navonMerchPreview.orders';

const merchStore = {
    loadCatalog() {
        try { return JSON.parse(localStorage.getItem(KEY_CATALOG)) || DEFAULT_CATALOG; } catch (e) { return DEFAULT_CATALOG; }
    },
    saveCatalog(catalog) {
        try { localStorage.setItem(KEY_CATALOG, JSON.stringify(catalog)); return true; } catch (e) { return false; }
    },
    loadOrders() {
        try { return JSON.parse(localStorage.getItem(KEY_ORDERS)) || []; } catch (e) { return []; }
    },
    saveOrders(orders) {
        try { localStorage.setItem(KEY_ORDERS, JSON.stringify(orders)); return true; } catch (e) { return false; }
    }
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

const previewBanner = (
    <div style={{ background: '#fffbeb', borderBottom: '2px solid #fbbf24', color: '#92400e', textAlign: 'center', padding: '0.6rem 1rem', fontSize: '0.85rem', fontWeight: 600 }}>
        PREVIEW — nothing is sent anywhere yet. Choices are saved only in this browser so you can try it out.
    </div>
);

const inputStyle = { width: '100%', padding: '0.7rem', border: '2px solid #e2e8f0', borderRadius: '8px', fontSize: '1rem', fontFamily: 'inherit', boxSizing: 'border-box' };
const labelStyle = { display: 'block', color: '#0f172a', fontWeight: 600, marginBottom: '0.4rem', fontSize: '0.9rem' };

/* ------------------------------------------------------------------ */
/* Public order form                                                   */
/* ------------------------------------------------------------------ */
export function MerchOrderPage() {
    const [catalog] = useState(() => merchStore.loadCatalog());
    const [firstName, setFirstName] = useState('');
    const [lastName, setLastName] = useState('');
    const [gender, setGender] = useState('');
    const [picks, setPicks] = useState({}); // itemId -> { on, size, color, qty }
    const [error, setError] = useState('');
    const [done, setDone] = useState(null);

    const items = catalog.items.filter(i => i.enabled);
    const sizes = gender === 'Women' ? WOMEN_SIZES : MEN_SIZES;

    const setPick = (id, patch) => setPicks(p => ({ ...p, [id]: { on: false, size: '', color: '', qty: 1, ...(p[id] || {}), ...patch } }));

    const submit = (e) => {
        e.preventDefault();
        setError('');
        const first = firstName.trim().replace(/\s+/g, ' ');
        const last = lastName.trim().replace(/\s+/g, ' ');
        if (!first) return setError('Please enter your first name.');
        if (!last) return setError('Please enter your full last name.');
        const cleanName = `${first} ${last}`;
        if (!gender) return setError("Please choose Men's or Women's sizing.");
        const lines = [];
        for (const item of items) {
            const p = picks[item.id];
            if (!p || !p.on) continue;
            const size = item.oneSize ? 'One Size' : p.size;
            if (!size) return setError(`Please choose a size for: ${item.name}.`);
            if (!p.color) return setError(`Please choose a color for: ${item.name}.`);
            lines.push({ itemId: item.id, item: item.name, size, color: p.color, qty: Math.max(1, Math.min(10, Number(p.qty) || 1)) });
        }
        if (lines.length === 0) return setError('Please select at least one item.');
        const orderId = cleanName.toLowerCase();
        const order = { id: orderId, name: cleanName, gender, lines, createdAt: new Date().toISOString() };
        const orders = merchStore.loadOrders().filter(o => o.id !== orderId); // submitting again with the same name replaces the earlier order
        orders.push(order);
        if (!merchStore.saveOrders(orders)) return setError('Could not save your order in this browser. Please try again.');
        setDone(order);
        window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    if (done) {
        return (
            <div>
                <Hero title="Thank" accent="You" subtitle="Your selections have been received." />
                {previewBanner}
                <section style={{ padding: '3rem 2rem', background: '#f1f5f9' }}>
                    <div style={{ maxWidth: '700px', margin: '0 auto', background: 'white', border: `2px solid ${gold}`, borderRadius: '12px', padding: '2rem', lineHeight: 1.7, color: '#1e293b' }}>
                        <p style={{ fontSize: '1.2rem', fontWeight: 700, margin: '0 0 0.75rem' }}>Thanks, {done.name.split(' ')[0]}!</p>
                        <p style={{ margin: '0 0 1rem' }}>Here is what you chose ({done.gender === 'Women' ? "Women's" : "Men's"} sizing):</p>
                        <ul style={{ margin: '0 0 1.25rem', paddingLeft: '1.25rem' }}>
                            {done.lines.map((l, i) => <li key={i}>{l.qty} × {l.item} — {l.color}, {l.size}</li>)}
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
            <Hero title="Team" accent="Gear" subtitle="Choose the Navon apparel you'd like. Pick your sizing, then select the items, sizes and colors you want." />
            {previewBanner}
            <section style={{ padding: '3rem 2rem', background: '#f1f5f9' }}>
                <form onSubmit={submit} style={{ maxWidth: '1100px', margin: '0 auto' }}>
                    <div style={{ background: 'white', border: `2px solid ${gold}`, borderRadius: '12px', padding: '1.75rem', marginBottom: '2rem' }}>
                        <h3 style={{ margin: '0 0 1rem', color: '#0f172a', fontSize: '1.3rem' }}>About you</h3>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '1rem' }}>
                            <div><label style={labelStyle}>First name *</label><input style={inputStyle} value={firstName} onChange={e => setFirstName(e.target.value)} autoComplete="given-name" /></div>
                            <div><label style={labelStyle}>Last name *</label><input style={inputStyle} value={lastName} onChange={e => setLastName(e.target.value)} autoComplete="family-name" /></div>
                            <div>
                                <label style={labelStyle}>Sizing *</label>
                                <select style={inputStyle} value={gender} onChange={e => { setGender(e.target.value); setPicks(p => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, { ...v, size: '' }]))); }}>
                                    <option value="">Select…</option>
                                    <option value="Men">Men's sizes</option>
                                    <option value="Women">Women's sizes</option>
                                </select>
                            </div>
                        </div>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: '1.5rem' }}>
                        {items.map(item => {
                            const p = picks[item.id] || { on: false, size: '', color: '', qty: 1 };
                            return (
                                <div key={item.id} style={{ background: 'white', border: `2px solid ${p.on ? gold : '#e2e8f0'}`, borderRadius: '12px', overflow: 'hidden', boxShadow: p.on ? '0 4px 15px rgba(212,175,55,0.25)' : 'none', display: 'flex', flexDirection: 'column' }}>
                                    <div style={{ height: '220px', background: '#f8fafc', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                        {item.image
                                            ? <img src={item.image} alt={item.name} style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} />
                                            : <span style={{ color: '#94a3b8', fontSize: '0.9rem' }}>Picture coming soon</span>}
                                    </div>
                                    <div style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.75rem', flex: 1 }}>
                                        <label style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', fontWeight: 700, fontSize: '1.1rem', color: '#0f172a', cursor: 'pointer' }}>
                                            <input type="checkbox" checked={p.on} onChange={e => setPick(item.id, { on: e.target.checked })} style={{ width: '20px', height: '20px', accentColor: navy }} />
                                            {item.name}
                                        </label>
                                        {p.on && (
                                            <div style={{ display: 'grid', gridTemplateColumns: item.oneSize ? '1fr 80px' : '1fr 1fr 80px', gap: '0.6rem' }}>
                                                {!item.oneSize && (
                                                    <div>
                                                        <label style={labelStyle}>Size</label>
                                                        <select style={inputStyle} value={p.size} onChange={e => setPick(item.id, { size: e.target.value })}>
                                                            <option value="">{gender ? 'Select' : 'Pick sizing first'}</option>
                                                            {gender && sizes.map(s => <option key={s} value={s}>{s}</option>)}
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
                                        {item.oneSize && <span style={{ color: '#64748b', fontSize: '0.8rem' }}>One size fits all</span>}
                                    </div>
                                </div>
                            );
                        })}
                    </div>

                    {error && <div style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c', padding: '0.8rem 1rem', borderRadius: '8px', marginTop: '1.5rem', fontWeight: 600 }}>{error}</div>}
                    <div style={{ textAlign: 'center', marginTop: '2rem' }}>
                        <button type="submit" style={{ background: `linear-gradient(135deg, ${gold} 0%, #b8941f 100%)`, color: 'white', border: 'none', padding: '1rem 3rem', borderRadius: '8px', fontWeight: 700, fontSize: '1.1rem', cursor: 'pointer', boxShadow: '0 4px 15px rgba(212,175,55,0.3)' }}>Submit My Choices</button>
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
    const [catalog, setCatalog] = useState(() => merchStore.loadCatalog());
    const [orders, setOrders] = useState(() => merchStore.loadOrders());
    const [sort, setSort] = useState({ key: 'item', dir: 'asc' });
    const [filters, setFilters] = useState({ item: '', gender: '', color: '', size: '' });
    const [msg, setMsg] = useState('');

    useEffect(() => { const t = setTimeout(() => setMsg(''), 4000); return () => clearTimeout(t); }, [msg]);

    // one row per item line
    const rows = useMemo(() => orders.flatMap(o => o.lines.map(l => ({
        id: o.id, name: o.name, gender: o.gender, item: l.item, size: l.size, color: l.color, qty: l.qty, date: o.createdAt.slice(0, 10)
    }))), [orders]);

    const options = (key) => [...new Set(rows.map(r => r[key]))].sort((a, b) => key === 'size' ? sizeRank(a) - sizeRank(b) : String(a).localeCompare(String(b)));

    const shown = useMemo(() => {
        const f = rows.filter(r => (!filters.item || r.item === filters.item) && (!filters.gender || r.gender === filters.gender) && (!filters.color || r.color === filters.color) && (!filters.size || r.size === filters.size));
        const dir = sort.dir === 'asc' ? 1 : -1;
        return [...f].sort((a, b) => {
            let c = sort.key === 'size' ? sizeRank(a.size) - sizeRank(b.size)
                : sort.key === 'qty' ? a.qty - b.qty
                : String(a[sort.key]).localeCompare(String(b[sort.key]));
            if (c === 0) c = String(a.item).localeCompare(String(b.item)) || String(a.color).localeCompare(String(b.color)) || a.gender.localeCompare(b.gender) || sizeRank(a.size) - sizeRank(b.size) || a.name.localeCompare(b.name);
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
        return [...map.values()].sort((a, b) => a.item.localeCompare(b.item) || a.color.localeCompare(b.color) || a.gender.localeCompare(b.gender) || sizeRank(a.size) - sizeRank(b.size));
    }, [shown]);

    const totalQty = shown.reduce((n, r) => n + r.qty, 0);
    const toggleSort = (key) => setSort(s => s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' });
    const arrow = (key) => sort.key === key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '';

    const exportExcel = () => {
        const wb = XLSX.utils.book_new();
        const detail = shown.map(r => ({ Name: r.name, Gender: r.gender === 'Women' ? "Women's" : "Men's", Item: r.item, Size: r.size, Color: r.color, Qty: r.qty, 'Date Submitted': r.date }));
        const ws1 = XLSX.utils.json_to_sheet(detail);
        ws1['!cols'] = [{ wch: 26 }, { wch: 10 }, { wch: 22 }, { wch: 10 }, { wch: 14 }, { wch: 6 }, { wch: 14 }];
        ws1['!autofilter'] = { ref: ws1['!ref'] };
        XLSX.utils.book_append_sheet(wb, ws1, 'Orders');
        const tot = totals.map(t => ({ Item: t.item, Color: t.color, Gender: t.gender === 'Women' ? "Women's" : "Men's", Size: t.size, 'Total Qty': t.qty }));
        tot.push({ Item: 'TOTAL', Color: '', Gender: '', Size: '', 'Total Qty': totalQty });
        const ws2 = XLSX.utils.json_to_sheet(tot);
        ws2['!cols'] = [{ wch: 22 }, { wch: 14 }, { wch: 10 }, { wch: 10 }, { wch: 10 }];
        ws2['!autofilter'] = { ref: ws2['!ref'] };
        XLSX.utils.book_append_sheet(wb, ws2, 'Totals to Order');
        XLSX.writeFile(wb, `Navon_Team_Gear_Orders_${new Date().toISOString().slice(0, 10)}.xlsx`);
    };

    const printPdf = () => {
        const w = window.open('', '_blank');
        if (!w) { setMsg('Your browser blocked the print window. Allow pop-ups for this site and try again.'); return; }
        const g = (v) => v === 'Women' ? "Women's" : "Men's";
        const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Navon Team Gear Orders</title>
<style>@page{size:landscape;margin:12mm}body{font-family:Arial,sans-serif;color:#0f172a;font-size:12px}h1{margin:0 0 4px;font-size:20px;color:#1e3a8a}h2{font-size:15px;margin:18px 0 6px;color:#1e3a8a}p{margin:0 0 8px;color:#475569}
table{border-collapse:collapse;width:100%;margin-bottom:10px}th,td{border:1px solid #cbd5e1;padding:5px 8px;text-align:left}th{background:#e2e8f0}tr:nth-child(even) td{background:#f8fafc}.r{text-align:right}.tot td{font-weight:700;background:#fef3c7}.pb{page-break-before:always}</style></head><body>
<h1>Navon Technologies — Team Gear Orders</h1><p>Printed ${new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })} • ${shown.length} lines • ${totalQty} pieces</p>
<h2>Totals to order</h2><table><tr><th>Item</th><th>Color</th><th>Gender</th><th>Size</th><th class="r">Qty</th></tr>
${totals.map(t => `<tr><td>${esc(t.item)}</td><td>${esc(t.color)}</td><td>${g(t.gender)}</td><td>${esc(t.size)}</td><td class="r">${t.qty}</td></tr>`).join('')}
<tr class="tot"><td colspan="4">TOTAL</td><td class="r">${totalQty}</td></tr></table>
<h2 class="pb">Who ordered what</h2><table><tr><th>Name</th><th>Gender</th><th>Item</th><th>Size</th><th>Color</th><th class="r">Qty</th><th>Date</th></tr>
${shown.map(r => `<tr><td>${esc(r.name)}</td><td>${g(r.gender)}</td><td>${esc(r.item)}</td><td>${esc(r.size)}</td><td>${esc(r.color)}</td><td class="r">${r.qty}</td><td>${esc(r.date)}</td></tr>`).join('')}</table>
<script>window.onload=function(){window.print()}</script></body></html>`;
        w.document.open(); w.document.write(html); w.document.close();
    };

    const removeOrder = (id, name) => {
        if (!window.confirm(`Delete all of ${name}'s choices?`)) return;
        const next = orders.filter(o => o.id !== id);
        merchStore.saveOrders(next); setOrders(next);
    };

    const updateItem = (id, patch) => {
        const next = { ...catalog, items: catalog.items.map(i => i.id === id ? { ...i, ...patch } : i) };
        if (!merchStore.saveCatalog(next)) { setMsg('Could not save (browser storage is full). Try a smaller picture.'); return; }
        setCatalog(next);
    };
    const addItem = () => {
        const next = { ...catalog, items: [...catalog.items, { id: `item-${Date.now()}`, name: 'New Item', oneSize: false, enabled: true, colors: ['Black', 'Navy'], image: '' }] };
        merchStore.saveCatalog(next); setCatalog(next);
    };
    const deleteItem = (id, name) => {
        if (!window.confirm(`Remove "${name}" from the order form?`)) return;
        const next = { ...catalog, items: catalog.items.filter(i => i.id !== id) };
        merchStore.saveCatalog(next); setCatalog(next);
    };
    // Download every saved picture as a file named after its item (e.g. short-sleeve.jpg) so it can be moved onto the live site.
    const downloadPictures = () => {
        const withPics = catalog.items.filter(i => i.image);
        if (!withPics.length) { setMsg('No pictures to download yet.'); return; }
        withPics.forEach((item, idx) => {
            setTimeout(() => {
                const a = document.createElement('a');
                a.href = item.image;
                a.download = `${item.id}.jpg`;
                document.body.appendChild(a); a.click(); a.remove();
            }, idx * 400);
        });
        setMsg(`Downloading ${withPics.length} picture${withPics.length === 1 ? '' : 's'}. If your browser asks, allow multiple downloads.`);
    };
    const uploadImage = async (id, file) => {
        if (!file) return;
        if (!file.type.startsWith('image/')) { setMsg('Please choose an image file (JPG or PNG).'); return; }
        try { updateItem(id, { image: await fileToResizedDataUrl(file) }); setMsg('Picture saved.'); }
        catch (e) { setMsg('Could not read that picture. Try a different file.'); }
    };

    const th = (key, label, extra = {}) => (
        <th onClick={() => toggleSort(key)} style={{ textAlign: extra.right ? 'right' : 'left', padding: '0.7rem 0.9rem', background: '#e2e8f0', color: '#0f172a', cursor: 'pointer', userSelect: 'none', whiteSpace: 'nowrap', fontSize: '0.85rem' }}>{label}{arrow(key)}</th>
    );
    const td = { padding: '0.55rem 0.9rem', borderTop: '1px solid #e2e8f0', fontSize: '0.9rem' };
    const filterSelect = (key, label) => (
        <select value={filters[key]} onChange={e => setFilters(f => ({ ...f, [key]: e.target.value }))} style={{ ...inputStyle, width: 'auto', padding: '0.5rem', fontSize: '0.9rem' }}>
            <option value="">{label}: All</option>
            {options(key).map(o => <option key={o} value={o}>{key === 'gender' ? (o === 'Women' ? "Women's" : "Men's") : o}</option>)}
        </select>
    );
    const tabBtn = (id, label) => (
        <button onClick={() => setTab(id)} style={{ background: tab === id ? navy : 'white', color: tab === id ? 'white' : navy, border: `2px solid ${navy}`, padding: '0.6rem 1.4rem', borderRadius: '8px', fontWeight: 700, cursor: 'pointer' }}>{label}</button>
    );

    return (
        <div>
            <Hero title="Team Gear" accent="Orders" subtitle="See what everyone chose, manage the items and pictures, and export what you need to order." />
            {previewBanner}
            <section style={{ padding: '2.5rem 2rem', background: '#f1f5f9', minHeight: '60vh' }}>
                <div style={{ maxWidth: '1200px', margin: '0 auto' }}>
                    <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', alignItems: 'center', marginBottom: '1.5rem' }}>
                        {onBack && <button onClick={onBack} style={{ background: gold, color: '#0f172a', border: 'none', padding: '0.6rem 1.2rem', borderRadius: '8px', fontWeight: 700, cursor: 'pointer' }}>← Back to Portal</button>}
                        {tabBtn('responses', `Responses (${orders.length})`)}
                        {tabBtn('items', 'Items & Pictures')}
                        <a href="#merch" onClick={() => { }} style={{ marginLeft: 'auto', color: navy, fontWeight: 600 }}>Open the employee form ↗</a>
                    </div>
                    {msg && <div style={{ background: '#eff6ff', border: '1px solid #bfdbfe', color: '#1e40af', padding: '0.7rem 1rem', borderRadius: '8px', marginBottom: '1rem', fontWeight: 600 }}>{msg}</div>}

                    {tab === 'responses' && (
                        <div style={{ background: 'white', border: `2px solid ${gold}`, borderRadius: '12px', padding: '1.5rem' }}>
                            <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap', alignItems: 'center', marginBottom: '1rem' }}>
                                {filterSelect('item', 'Item')}{filterSelect('gender', 'Gender')}{filterSelect('color', 'Color')}{filterSelect('size', 'Size')}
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
                                            <thead><tr>{th('name', 'Name')}{th('gender', 'Gender')}{th('item', 'Item')}{th('size', 'Size')}{th('color', 'Color')}{th('qty', 'Qty', { right: true })}{th('date', 'Date')}<th style={{ background: '#e2e8f0' }}></th></tr></thead>
                                            <tbody>
                                                {shown.map((r, i) => (
                                                    <tr key={i}>
                                                        <td style={td}>{r.name}</td><td style={td}>{r.gender === 'Women' ? "Women's" : "Men's"}</td><td style={td}>{r.item}</td>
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
                                            <thead><tr>{['Item', 'Color', 'Gender', 'Size', 'Qty'].map(h => <th key={h} style={{ textAlign: h === 'Qty' ? 'right' : 'left', padding: '0.6rem 0.9rem', background: '#e2e8f0', fontSize: '0.85rem' }}>{h}</th>)}</tr></thead>
                                            <tbody>
                                                {totals.map((t, i) => <tr key={i}><td style={td}>{t.item}</td><td style={td}>{t.color}</td><td style={td}>{t.gender === 'Women' ? "Women's" : "Men's"}</td><td style={td}>{t.size}</td><td style={{ ...td, textAlign: 'right', fontWeight: 700 }}>{t.qty}</td></tr>)}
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
                            <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap', margin: '0 0 1rem' }}>
                                <p style={{ color: '#475569', margin: 0, fontSize: '0.9rem', flex: '1 1 300px' }}>Changes here save automatically. There is no Save button. (In this preview they are kept in this browser only.)</p>
                                <button onClick={downloadPictures} style={{ background: 'white', color: navy, border: `2px solid ${navy}`, padding: '0.5rem 1.1rem', borderRadius: '8px', fontWeight: 700, cursor: 'pointer' }}>Download pictures</button>
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: '1.5rem' }}>
                                {catalog.items.map(item => (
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
                                        <label style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', fontSize: '0.9rem', marginBottom: '0.75rem' }}><input type="checkbox" checked={item.enabled} onChange={e => updateItem(item.id, { enabled: e.target.checked })} /> Show on the order form</label>
                                        <button onClick={() => deleteItem(item.id, item.name)} style={{ background: 'transparent', border: '1px solid #fecaca', color: '#dc2626', padding: '0.4rem 0.8rem', borderRadius: '6px', cursor: 'pointer', fontSize: '0.8rem' }}>Remove item</button>
                                    </div>
                                ))}
                            </div>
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
