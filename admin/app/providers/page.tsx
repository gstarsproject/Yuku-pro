'use client';

import { useEffect, useState } from 'react';

type ProviderRequest = {
  id: string;
  userId: string;
  headline: string | null;
  experienceYears: number | null;
  displayName: string | null;
  username: string | null;
  documents: { id: string; downloadUrl: string; status: string }[];
};

const API_BASE = process.env.NEXT_PUBLIC_API_BASE_URL?.replace(/\/$/, '') || '';

export default function ProviderVerificationPage() {
  const [token, setToken] = useState('');
  const [items, setItems] = useState<ProviderRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  async function load(accessToken: string) {
    if (!API_BASE) throw new Error('NEXT_PUBLIC_API_BASE_URL belum dikonfigurasi.');
    const response = await fetch(`${API_BASE}/admin/providers/pending`, {
      headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store',
    });
    const body = await response.json();
    if (!response.ok || body.success !== true) throw new Error(body.message || 'Gagal memuat antrean provider.');
    setItems(body.data || []);
  }

  useEffect(() => {
    const saved = sessionStorage.getItem('yuku_admin_token') || '';
    setToken(saved);
    if (!saved) {
      setError('Sesi admin tidak ditemukan. Login melalui dashboard terlebih dahulu.');
      setLoading(false);
      return;
    }
    load(saved).catch((e: Error) => setError(e.message)).finally(() => setLoading(false));
  }, []);

  async function review(id: string, status: 'VERIFIED' | 'REJECTED') {
    if (!token) return;
    if (status === 'REJECTED' && !window.confirm('Tolak pengajuan verifikasi provider ini?')) return;
    if (status === 'VERIFIED' && !window.confirm('Setujui verifikasi provider ini?')) return;
    setBusy(id); setError('');
    try {
      const response = await fetch(`${API_BASE}/admin/providers/${id}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ status }),
      });
      const body = await response.json();
      if (!response.ok || body.success !== true) throw new Error(body.message || 'Gagal menyimpan keputusan.');
      await load(token);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Terjadi kesalahan.');
    } finally {
      setBusy('');
    }
  }

  return <div className="shell">
    <aside className="sidebar">
      <div className="brand">MAVO</div>
      <div className="tagline">Marketplace operations</div>
      <nav className="nav">
        <a href="/">Overview</a><a className="active" href="/providers/">Providers</a><a href="/creators/">Creator Verified</a>
      </nav>
    </aside>
    <main>
      <div className="top"><div><div className="eyebrow">MARKETPLACE OPERATIONS</div><h1>Verifikasi provider</h1><p>Periksa dokumen provider sebelum layanan dapat dipublikasikan.</p></div><a href="/">Kembali ke dashboard</a></div>
      {error && <p className="error-message">{error}</p>}
      {loading ? <p>Memuat pengajuan…</p> : items.length === 0 ? <section className="card"><h2>Belum ada pengajuan</h2><p>Pengajuan provider baru akan muncul di sini.</p></section> :
        <section className="grid" style={{ gridTemplateColumns: '1fr' }}>
          {items.map((item) => <article className="card" key={item.id} style={{ padding: 22 }}>
            <div className="eyebrow">ID provider: {item.id}</div>
            <h2>{item.displayName || item.username || item.userId}</h2>
            <p><strong>Keahlian:</strong> {item.headline || 'Belum diisi'}</p>
            <p><strong>Pengalaman:</strong> {item.experienceYears ?? 0} tahun</p>
            <p><strong>Dokumen:</strong> {item.documents.length ? item.documents.map((doc, index) =>
              <span key={doc.id}> <a href={doc.downloadUrl} target="_blank" rel="noreferrer">Buka dokumen {index + 1}</a>{index < item.documents.length - 1 ? ' · ' : ''}</span>
            ) : 'Belum ada dokumen.'}</p>
            <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
              <button className="primary-button" disabled={busy === item.id} onClick={() => review(item.id, 'VERIFIED')}>{busy === item.id ? 'Memproses…' : 'Setujui provider'}</button>
              <button className="logout-button" disabled={busy === item.id} onClick={() => review(item.id, 'REJECTED')}>Tolak</button>
            </div>
          </article>)}
        </section>}
    </main>
  </div>;
}
