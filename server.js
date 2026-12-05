require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { pool, ensureDatabaseReady, DB_ENGINE_LABEL } = require('./database/db');

const app = express();
const PORT = process.env.PORT || 3000;
const IS_VERCEL = Boolean(process.env.VERCEL);

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public'), {
    etag: false,
    maxAge: 0,
    setHeaders: (res) => {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
    }
}));

const DB_DIR = path.join(__dirname, 'database');
const PENGEPUL_GEOJSON = path.join(DB_DIR, 'titik_pengepul_sabut_kelapa.geojson');
const PENGEPUL_CSV = path.join(DB_DIR, 'titik_pengepul_sabut_kelapa.csv');
const REKOMENDASI_GEOJSON = path.join(DB_DIR, 'rekomendasi_lokasi_pabrik.geojson');

function readJSON(filePath) {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

function writeJSONSafe(filePath, data) {
    if (IS_VERCEL) return;
    try {
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
    } catch (_) {
        // Abaikan jika filesystem read-only di lingkungan cloud
    }
}

function normalizeName(str) {
    return String(str || '').trim().toLowerCase();
}

function parseWeightParam(val, fallback) {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    return Number.isNaN(n) ? fallback : n;
}

function getGeometryCentroid(geom) {
    try {
        if (!geom || !geom.coordinates) return [105.26, -5.42];
        let ring = [];
        if (geom.type === 'Polygon') {
            ring = geom.coordinates[0] || [];
        } else if (geom.type === 'MultiPolygon') {
            let bestLen = -1;
            for (const poly of geom.coordinates) {
                const outer = (poly && poly[0]) || [];
                if (outer.length > bestLen) {
                    bestLen = outer.length;
                    ring = outer;
                }
            }
        }
        if (!ring.length) return [105.26, -5.42];
        let sumLon = 0;
        let sumLat = 0;
        for (const pt of ring) {
            sumLon += Number(pt[0]) || 0;
            sumLat += Number(pt[1]) || 0;
        }
        return [
            Number((sumLon / ring.length).toFixed(5)),
            Number((sumLat / ring.length).toFixed(5))
        ];
    } catch (_) {
        return [105.26, -5.42];
    }
}

function formatDbError(err) {
    if (err && err.code === 'ECONNREFUSED') {
        return 'Gagal terhubung ke PostgreSQL. Pastikan service PostgreSQL di Laragon sudah dijalankan (klik Start All).';
    }
    return (err && err.message) || 'Terjadi kesalahan server database';
}

const nonApiPrefixes = [
    '/kabupaten',
    '/kecamatan',
    '/kebun',
    '/jalan',
    '/pengepul',
    '/produksi',
    '/stats',
    '/rekomendasi',
    '/database',
    '/download'
];

// Teruskan request tanpa awalan /api ke /api/... sebelum middleware & route /api dijalankan
app.use((req, res, next) => {
    const matched = nonApiPrefixes.some(
        prefix => req.path === prefix || req.path.startsWith(`${prefix}/`)
    );
    if (matched) {
        req.url = `/api${req.url}`;
    }
    next();
});

// Middleware otomatis memastikan tabel & data awal PostgreSQL siap sebelum melayani API
app.use('/api', async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    try {
        await ensureDatabaseReady();
        next();
    } catch (err) {
        res.status(500).json({ success: false, error: formatDbError(err) });
    }
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

async function getPeriodsMeta() {
    const { rows } = await pool.query(
        'SELECT tahun, MAX(is_simulated)::int AS sim FROM produksi_tahunan GROUP BY tahun ORDER BY tahun ASC'
    );
    const periods = rows.map(r => r.tahun);
    const simulated = rows.filter(r => Number(r.sim) === 1).map(r => r.tahun);
    return { periods, simulated };
}

async function getAllPointsGeoJSON() {
    const { rows } = await pool.query('SELECT * FROM fasilitas_pengepul ORDER BY id_pengepul ASC');
    return {
        type: 'FeatureCollection',
        name: 'titik_pengepul_sabut_kelapa',
        crs: { type: 'name', properties: { name: 'urn:ogc:crs:OGC:1.3:CRS84' } },
        features: rows.map(r => ({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [Number(r.longitude), Number(r.latitude)] },
            properties: {
                id_pengepul: r.id_pengepul,
                nama_fasilitas: r.nama_fasilitas,
                jenis: r.jenis,
                desa: r.desa,
                kecamatan: r.kecamatan,
                kabupaten: r.kabupaten,
                kapasitas_ton_bulan: Number(r.kapasitas_ton_bulan),
                produk_dihasilkan: r.produk_dihasilkan,
                status_operasional: r.status_operasional,
                kontak: r.kontak,
                is_simulated: Number(r.is_simulated) === 1
            }
        }))
    };
}

async function syncPengepulFilesFromPostgres() {
    if (IS_VERCEL) return;
    try {
        const geo = await getAllPointsGeoJSON();
        writeJSONSafe(PENGEPUL_GEOJSON, geo);
        const header = 'id_pengepul,nama_fasilitas,jenis,desa,kecamatan,kabupaten,kapasitas_ton_bulan,produk_dihasilkan,status_operasional,kontak,longitude,latitude';
        const esc = v => {
            const s = String(v == null ? '' : v);
            return s.includes(',') || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const rows = geo.features.map(f => {
            const p = f.properties;
            const c = f.geometry.coordinates;
            return [
                p.id_pengepul, p.nama_fasilitas, p.jenis, p.desa, p.kecamatan,
                p.kabupaten, p.kapasitas_ton_bulan, p.produk_dihasilkan,
                p.status_operasional, p.kontak, c[0], c[1]
            ].map(esc).join(',');
        });
        fs.writeFileSync(PENGEPUL_CSV, [header, ...rows].join('\n'), 'utf-8');
    } catch (_) {
        // Sinkronisasi lokal bersifat opsional agar aman di server cloud
    }
}

async function computeDynamicKabScoring(tahun, weights = { bahan: 50, jalan: 30, pengepul: 20 }) {
    const { periods, simulated } = await getPeriodsMeta();
    const activeYear = periods.includes(String(tahun))
        ? String(tahun)
        : (periods[periods.length - 1] || '2023');

    const totalW = (Number(weights.bahan) + Number(weights.jalan) + Number(weights.pengepul)) || 100;
    const wb = Number(weights.bahan) / totalW;
    const wj = Number(weights.jalan) / totalW;
    const wp = Number(weights.pengepul) / totalW;

    const [wilRes, prodRes, ptRes] = await Promise.all([
        pool.query('SELECT * FROM wilayah_kabupaten'),
        pool.query('SELECT tahun, nama_kab, produksi_ton FROM produksi_tahunan'),
        pool.query('SELECT kabupaten, kapasitas_ton_bulan FROM fasilitas_pengepul')
    ]);

    const wilRows = wilRes.rows;
    const prodRows = prodRes.rows;
    const ptRows = ptRes.rows;

    const prodMap = {};
    prodRows.forEach(r => {
        if (!prodMap[r.nama_kab]) prodMap[r.nama_kab] = {};
        prodMap[r.nama_kab][r.tahun] = Number(r.produksi_ton) || 0;
    });

    const maxProd = Math.max(
        ...wilRows.map(w => (prodMap[w.nama_kab] && prodMap[w.nama_kab][activeYear]) || 0),
        1
    );

    const hasilKab = wilRows.map(w => {
        const rec = prodMap[w.nama_kab] || {};
        const prodVal = Number(rec[activeYear]) || 0;
        const skorBahan = Number(((prodVal / maxProd) * 100).toFixed(2));
        const skorJalan = Number(w.skor_jalan || 50);

        const matchingPts = ptRows.filter(pt => normalizeName(pt.kabupaten) === normalizeName(w.nama_kab));
        const cntPts = matchingPts.length;
        const capPts = matchingPts.reduce((acc, pt) => acc + (Number(pt.kapasitas_ton_bulan) || 0), 0);

        let skorPengepul = Number(w.skor_pengepul_base || 30);
        if (cntPts > 0) {
            skorPengepul = Math.min(100, Number((50 + cntPts * 12 + Math.min(capPts / 20, 20)).toFixed(2)));
        }

        const skorTotal = Number((wb * skorBahan + wj * skorJalan + wp * skorPengepul).toFixed(2));
        let kelas = 'Kurang Potensial (Penyangga)';
        if (skorTotal >= 65) kelas = 'Sangat Strategis (Prioritas 1)';
        else if (skorTotal >= 45) kelas = 'Strategis (Prioritas 2)';
        else if (skorTotal >= 30) kelas = 'Cukup Potensial (Sedang)';

        const p2019 = Number(rec['2019']) || 0;
        const trenPct = p2019 > 0 ? Number((((prodVal - p2019) / p2019) * 100).toFixed(2)) : 0;

        return {
            kode_kab: w.kode_kab,
            nama: w.nama_kab,
            geometry: JSON.parse(w.geometry_json),
            produksi_ton: prodVal,
            skor_bahan: skorBahan,
            skor_jalan: skorJalan,
            skor_pengepul: skorPengepul,
            skor_total: skorTotal,
            kelas_kesesuaian: kelas,
            jml_pengepul: cntPts,
            kapasitas_pengepul: capPts,
            tren_pct: trenPct,
            all_periods: rec
        };
    });

    hasilKab.sort((a, b) => b.skor_total - a.skor_total);
    return { activeYear, periods, simulated, hasilKab };
}

async function computeCandidateFactorySites(tahun, weights = { bahan: 50, jalan: 30, pengepul: 20 }) {
    const [{ activeYear, hasilKab }, sitesRes] = await Promise.all([
        computeDynamicKabScoring(tahun, weights),
        pool.query('SELECT * FROM rekomendasi_pabrik ORDER BY kode ASC')
    ]);

    const kabMap = {};
    hasilKab.forEach(k => { kabMap[normalizeName(k.nama)] = k; });

    const totalW = (Number(weights.bahan) + Number(weights.jalan) + Number(weights.pengepul)) || 100;
    const wb = Number(weights.bahan) / totalW;
    const wj = Number(weights.jalan) / totalW;
    const wp = Number(weights.pengepul) / totalW;

    const evaluated = sitesRes.rows.map(s => {
        const kabInfo = kabMap[normalizeName(s.kabupaten)] || {
            produksi_ton: 0, skor_bahan: 40, skor_pengepul: 50, jml_pengepul: 0
        };
        const skorBahan = kabInfo.skor_bahan;
        const skorJalan = Number(s.skor_jalan_lokal) || 85;
        const skorPengepul = kabInfo.skor_pengepul;
        const skorTotal = Number((wb * skorBahan + wj * skorJalan + wp * skorPengepul).toFixed(2));
        return {
            kode: s.kode,
            nama_lokasi: s.nama_lokasi,
            kabupaten: s.kabupaten,
            rekomendasi_skala: s.rekomendasi_skala,
            skor_jalan_lokal: skorJalan,
            lon: Number(s.longitude),
            lat: Number(s.latitude),
            alasan_dasar: s.alasan_dasar,
            produksi_kab_ton: kabInfo.produksi_ton,
            jml_pengepul_kab: kabInfo.jml_pengepul,
            skor_bahan: skorBahan,
            skor_jalan: skorJalan,
            skor_pengepul: skorPengepul,
            skor_total: skorTotal,
            alasan: `${s.alasan_dasar} (Produksi ${s.kabupaten} ${activeYear}: ${kabInfo.produksi_ton.toLocaleString('id-ID')} Ton, ${kabInfo.jml_pengepul} titik pengepul).`
        };
    });

    evaluated.sort((a, b) => b.skor_total - a.skor_total);

    // Tambah kandidat dinamis otomatis jika ada kabupaten Top 5 (misal Metro/Mesuji di tahun baru)
    // yang belum memiliki titik di rekomendasi_pabrik (tanpa perlu tambah form baru).
    const existingKabs = new Set(evaluated.map(e => normalizeName(e.kabupaten)));
    for (const kab of hasilKab.slice(0, 5)) {
        if (!existingKabs.has(normalizeName(kab.nama))) {
            const [cLon, cLat] = getGeometryCentroid(kab.geometry);
            const shortCode = String(kab.nama || 'KAB')
                .replace(/[^A-Za-z]/g, '')
                .slice(0, 3)
                .toUpperCase();
            evaluated.push({
                kode: `DIN-${shortCode}`,
                nama_lokasi: `Kandidat Dinamis Sentra ${kab.nama}`,
                kabupaten: kab.nama,
                rekomendasi_skala: kab.skor_total >= 65
                    ? 'Pabrik Induk Dinamis (Skala Menengah-Besar)'
                    : 'Unit Pengolahan Dinamis (Skala Regional)',
                skor_jalan_lokal: kab.skor_jalan,
                lon: cLon,
                lat: cLat,
                alasan_dasar: `Kandidat otomatis karena ${kab.nama} masuk zona prioritas atas (${kab.kelas_kesesuaian}) pada periode ${activeYear}.`,
                produksi_kab_ton: kab.produksi_ton,
                jml_pengepul_kab: kab.jml_pengepul,
                skor_bahan: kab.skor_bahan,
                skor_jalan: kab.skor_jalan,
                skor_pengepul: kab.skor_pengepul,
                skor_total: kab.skor_total,
                alasan: `Kandidat dinamis otomatis untuk ${kab.nama} (${activeYear}: ${kab.produksi_ton.toLocaleString('id-ID')} Ton, skor wilayah ${kab.skor_total}/100, ${kab.jml_pengepul} titik pengepul).`
            });
            existingKabs.add(normalizeName(kab.nama));
        }
    }

    evaluated.sort((a, b) => b.skor_total - a.skor_total);
    const top5 = evaluated.slice(0, 5);
    top5.forEach((item, idx) => { item.rank = idx + 1; });
    return { activeYear, evaluated: top5 };
}

// ==============================================================================
// REST API ENDPOINTS (TERHUBUNG LANGSUNG KE POSTGRESQL)
// ==============================================================================

app.get('/api/kabupaten', async (req, res) => {
    try {
        const tahun = req.query.tahun || '2023';
        const weights = {
            bahan: parseWeightParam(req.query.w_bahan, 50),
            jalan: parseWeightParam(req.query.w_jalan, 30),
            pengepul: parseWeightParam(req.query.w_pengepul, 20)
        };
        const { activeYear, periods, simulated, hasilKab } = await computeDynamicKabScoring(tahun, weights);
        const features = hasilKab.map(item => {
            const props = {
                KODE_KAB: item.kode_kab,
                NAMA_KAB: item.nama,
                prod_aktif: item.produksi_ton,
                tahun_aktif: activeYear,
                skor_bahan: item.skor_bahan,
                skor_jalan: item.skor_jalan,
                skor_pengepul: item.skor_pengepul,
                skor_total: item.skor_total,
                kelas_kesesuaian: item.kelas_kesesuaian,
                jml_pengepul: item.jml_pengepul,
                tren_5th_pct: item.tren_pct
            };
            Object.entries(item.all_periods).forEach(([yr, val]) => {
                props[`prod_${yr}`] = val;
            });
            return { type: 'Feature', geometry: item.geometry, properties: props };
        });

        res.json({
            type: 'FeatureCollection',
            database_engine: DB_ENGINE_LABEL,
            active_year: activeYear,
            available_periods: periods,
            simulated_periods: simulated,
            features
        });
    } catch (err) {
        res.status(500).json({ error: formatDbError(err) });
    }
});

app.get('/api/kecamatan', (req, res) => {
    const data = readJSON(path.join(DB_DIR, 'kecamatan_rbi_lampung_selatan.geojson'));
    if (!data) return res.status(404).json({ error: 'Data kecamatan tidak ditemukan' });
    res.json(data);
});

app.get('/api/kebun', (req, res) => {
    const data = readJSON(path.join(DB_DIR, 'sebaran_kebun_web.geojson'));
    if (!data) return res.status(404).json({ error: 'Data kebun tidak ditemukan' });
    res.json(data);
});

app.get('/api/jalan', (req, res) => {
    const data = readJSON(path.join(DB_DIR, 'jaringan_jalan_transportasi_sabut.geojson'));
    if (!data) return res.status(404).json({ error: 'Data jalan tidak ditemukan' });
    res.json(data);
});

app.get('/api/pengepul', async (req, res) => {
    try {
        res.json(await getAllPointsGeoJSON());
    } catch (err) {
        res.status(500).json({ error: formatDbError(err) });
    }
});

app.post('/api/pengepul', async (req, res) => {
    try {
        const {
            nama_fasilitas, jenis, desa, kecamatan, kabupaten,
            kapasitas_ton_bulan, produk_dihasilkan, status_operasional,
            kontak, lat, lon
        } = req.body;

        if (!nama_fasilitas || lat === undefined || lon === undefined || lat === '' || lon === '') {
            return res.status(400).json({ success: false, message: 'Nama fasilitas dan koordinat lat/lon wajib diisi!' });
        }

        const existingRes = await pool.query('SELECT id_pengepul FROM fasilitas_pengepul');
        const maxNum = existingRes.rows.reduce((mx, row) => {
            const m = String(row.id_pengepul || '').match(/(\d+)/);
            return m ? Math.max(mx, parseInt(m[1], 10)) : mx;
        }, 0);
        const newId = `PENG-${String(maxNum + 1).padStart(3, '0')}`;
        const now = new Date().toISOString();

        await pool.query(
            `INSERT INTO fasilitas_pengepul
             (id_pengepul, nama_fasilitas, jenis, desa, kecamatan, kabupaten, kapasitas_ton_bulan, produk_dihasilkan, status_operasional, kontak, longitude, latitude, is_simulated, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13)`,
            [
                newId,
                String(nama_fasilitas).trim(),
                jenis || 'UMKM Olahan Sabut',
                desa || '-',
                kecamatan || '-',
                kabupaten || 'Lampung Selatan',
                parseFloat(kapasitas_ton_bulan) || 50,
                produk_dihasilkan || 'Sabut & Cocopeat',
                status_operasional || 'Aktif (Input WebGIS)',
                kontak || 'Input Form WebGIS',
                parseFloat(lon),
                parseFloat(lat),
                now
            ]
        );

        await syncPengepulFilesFromPostgres();
        res.json({
            success: true,
            message: `Titik ${nama_fasilitas} (${newId}) tersimpan ke PostgreSQL!`
        });
    } catch (err) {
        res.status(500).json({ success: false, message: formatDbError(err) });
    }
});

app.delete('/api/pengepul/:id', async (req, res) => {
    try {
        const resDel = await pool.query('DELETE FROM fasilitas_pengepul WHERE id_pengepul = $1', [req.params.id]);
        if (resDel.rowCount === 0) {
            return res.status(404).json({ success: false, message: 'ID titik tidak ditemukan di PostgreSQL' });
        }
        await syncPengepulFilesFromPostgres();
        res.json({ success: true, message: `Titik ${req.params.id} berhasil dihapus dari PostgreSQL.` });
    } catch (err) {
        res.status(500).json({ success: false, message: formatDbError(err) });
    }
});

app.get('/api/produksi', async (req, res) => {
    try {
        const [{ periods, simulated }, prodRes] = await Promise.all([
            getPeriodsMeta(),
            pool.query('SELECT tahun, nama_kab, produksi_ton FROM produksi_tahunan')
        ]);
        const records = {};
        const totalsByYear = {};
        prodRes.rows.forEach(r => {
            if (!records[r.nama_kab]) records[r.nama_kab] = {};
            records[r.nama_kab][r.tahun] = Number(r.produksi_ton);
            totalsByYear[r.tahun] = (totalsByYear[r.tahun] || 0) + Number(r.produksi_ton || 0);
        });
        res.json({ periods, simulated_periods: simulated, totals_by_year: totalsByYear, records });
    } catch (err) {
        res.status(500).json({ error: formatDbError(err) });
    }
});

app.post('/api/produksi', async (req, res) => {
    try {
        const { tahun, kabupaten, produksi_ton } = req.body;
        const yr = String(tahun || '').trim();
        if (!/^\d{4}$/.test(yr)) {
            return res.status(400).json({ success: false, message: 'Tahun periode harus berupa 4 digit angka (misal: 2024).' });
        }
        const val = Number(produksi_ton);
        if (Number.isNaN(val) || val < 0) {
            return res.status(400).json({ success: false, message: 'Produksi harus berupa angka valid >= 0.' });
        }
        if (!kabupaten) {
            return res.status(400).json({ success: false, message: 'Kabupaten / Kota wajib dipilih.' });
        }

        const { periods } = await getPeriodsMeta();
        const isNewPeriod = !periods.includes(yr);
        const now = new Date().toISOString();
        const isSim = parseInt(yr, 10) > 2023 ? 1 : 0;

        await pool.query(
            `INSERT INTO produksi_tahunan (tahun, nama_kab, produksi_ton, is_simulated, updated_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (tahun, nama_kab) DO UPDATE SET
               produksi_ton = EXCLUDED.produksi_ton,
               is_simulated = EXCLUDED.is_simulated,
               updated_at = EXCLUDED.updated_at`,
            [yr, kabupaten, val, isSim, now]
        );

        const updatedMeta = await getPeriodsMeta();
        res.json({
            success: true,
            is_new_period: isNewPeriod,
            active_year: yr,
            periods: updatedMeta.periods,
            simulated_periods: updatedMeta.simulated,
            message: isNewPeriod
                ? `Tahun ${yr} ditambahkan (${kabupaten}: ${val.toLocaleString('id-ID')} Ton) ke PostgreSQL!`
                : `Data Tahun ${yr} (${kabupaten}: ${val.toLocaleString('id-ID')} Ton) diperbarui di PostgreSQL!`
        });
    } catch (err) {
        res.status(500).json({ success: false, message: formatDbError(err) });
    }
});

app.post('/api/produksi/import-csv', async (req, res) => {
    try {
        const { records } = req.body || {};
        if (!Array.isArray(records) || records.length === 0) {
            return res.status(400).json({ success: false, message: 'Data CSV kosong atau format tidak dikenali.' });
        }

        const wilRes = await pool.query('SELECT nama_kab FROM wilayah_kabupaten');
        const kabByNorm = {};
        wilRes.rows.forEach(r => {
            const norm = normalizeName(r.nama_kab);
            kabByNorm[norm] = r.nama_kab;
            kabByNorm[norm.replace(/^kota\s+/, '')] = r.nama_kab;
        });
        kabByNorm['krui'] = kabByNorm['pesisir barat'] || 'Pesisir Barat';
        kabByNorm['tubaba'] = kabByNorm['tulang bawang barat'] || 'Tulang Bawang Barat';

        const now = new Date().toISOString();
        let savedCount = 0;
        let lastYear = null;

        for (const item of records) {
            const yr = String(item.tahun || '').replace(/^\uFEFF/, '').trim();
            let rawNum = String(item.produksi_ton ?? '').trim().replace(/\s+/g, '');
            if (/^\d{1,3}(?:,\d{3})+$/.test(rawNum)) rawNum = rawNum.replace(/,/g, '');
            else if (/^\d{1,3}(?:\.\d{3})+$/.test(rawNum)) rawNum = rawNum.replace(/\./g, '');
            else rawNum = rawNum.replace(',', '.');
            const val = rawNum === '' ? NaN : Number(rawNum);
            const cleanKab = normalizeName(item.nama_kab).replace(/^\uFEFF/, '');
            const rawKab = cleanKab.replace(/^(kabupaten|kab\.?|kota)\s+/, '');
            const matchedKab = kabByNorm[cleanKab] || kabByNorm[rawKab];
            if (!/^\d{4}$/.test(yr) || Number.isNaN(val) || val < 0 || !matchedKab) continue;

            const isSim = parseInt(yr, 10) > 2023 ? 1 : 0;
            await pool.query(
                `INSERT INTO produksi_tahunan (tahun, nama_kab, produksi_ton, is_simulated, updated_at)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (tahun, nama_kab) DO UPDATE SET
                   produksi_ton = EXCLUDED.produksi_ton,
                   is_simulated = EXCLUDED.is_simulated,
                   updated_at = EXCLUDED.updated_at`,
                [yr, matchedKab, val, isSim, now]
            );
            savedCount += 1;
            lastYear = yr;
        }

        if (savedCount === 0) {
            const sample = records[0] || {};
            return res.status(400).json({
                success: false,
                message: `Tidak ada baris CSV yang cocok dengan nama kabupaten Lampung & format tahun. (Contoh terbaca: tahun="${sample.tahun}", kab="${sample.nama_kab}", ton="${sample.produksi_ton}")`
            });
        }

        const updatedMeta = await getPeriodsMeta();
        res.json({
            success: true,
            saved_count: savedCount,
            active_year: lastYear || '2023',
            periods: updatedMeta.periods,
            simulated_periods: updatedMeta.simulated,
            message: `${savedCount} baris data CSV BPS berhasil diimpor ke PostgreSQL!`
        });
    } catch (err) {
        res.status(500).json({ success: false, message: formatDbError(err) });
    }
});

app.delete('/api/produksi/:tahun', async (req, res) => {
    try {
        const yr = String(req.params.tahun || '').trim();
        if (!/^\d{4}$/.test(yr)) {
            return res.status(400).json({ success: false, message: 'Format tahun tidak valid.' });
        }
        if (parseInt(yr, 10) <= 2023) {
            return res.status(400).json({
                success: false,
                message: `Data dasar BPS ${yr} (2019–2023) tidak dihapus; gunakan tombol Simpan untuk mengoreksi angkanya.`
            });
        }
        const delRes = await pool.query('DELETE FROM produksi_tahunan WHERE tahun = $1', [yr]);
        if (delRes.rowCount === 0) {
            return res.status(404).json({ success: false, message: `Data tahun ${yr} tidak ditemukan di database.` });
        }
        const { periods, simulated } = await getPeriodsMeta();
        const fallbackYear = periods[periods.length - 1] || '2023';
        // Sinkronkan rekomendasi_pabrik jika tahun_analisis terakhir memakai tahun yang baru dihapus
        const rekCheck = await pool.query('SELECT COUNT(*)::int AS cnt FROM rekomendasi_pabrik WHERE tahun_analisis = $1', [yr]);
        if (rekCheck.rows[0].cnt > 0) {
            const { evaluated } = await computeCandidateFactorySites(fallbackYear, { bahan: 50, jalan: 30, pengepul: 20 });
            const now = new Date().toISOString();
            for (const c of evaluated) {
                await pool.query(
                    'UPDATE rekomendasi_pabrik SET rank_terakhir = $1, skor_total = $2, tahun_analisis = $3, updated_at = $4 WHERE kode = $5',
                    [c.rank, c.skor_total, fallbackYear, now, c.kode]
                );
            }
        }
        res.json({
            success: true,
            periods,
            simulated_periods: simulated,
            message: `Hanya data tahun ${yr} berhasil dihapus; tahun lain tetap aman di PostgreSQL!`
        });
    } catch (err) {
        res.status(500).json({ success: false, message: formatDbError(err) });
    }
});

app.post('/api/produksi/reset', async (req, res) => {
    try {
        await pool.query('DELETE FROM produksi_tahunan WHERE tahun ~ \'^[0-9]+$\' AND CAST(tahun AS INTEGER) > 2023');
        const { periods, simulated } = await getPeriodsMeta();
        res.json({
            success: true,
            periods,
            simulated_periods: simulated,
            message: 'Periode simulasi (>2023) di PostgreSQL telah di-reset ke data dasar BPS 2019–2023.'
        });
    } catch (err) {
        res.status(500).json({ success: false, message: formatDbError(err) });
    }
});

app.get('/api/stats', async (req, res) => {
    try {
        const tahun = req.query.tahun || '2023';
        const [{ activeYear, periods, simulated, hasilKab }, ptRes, trendRes] = await Promise.all([
            computeDynamicKabScoring(tahun),
            pool.query('SELECT COUNT(*)::int AS cnt FROM fasilitas_pengepul'),
            pool.query(`
                SELECT tahun, MAX(is_simulated)::int AS sim, SUM(produksi_ton) AS total_kopra
                FROM produksi_tahunan
                GROUP BY tahun
                ORDER BY tahun ASC
            `)
        ]);

        const ptCount = ptRes.rows[0].cnt;
        const sortedByProd = [...hasilKab].sort((a, b) => b.produksi_ton - a.produksi_ton);
        const totalProduksiTon = sortedByProd.reduce((s, k) => s + k.produksi_ton, 0);
        const top5 = sortedByProd.slice(0, 5).map(k => ({
            nama: k.nama,
            produksi_ton: k.produksi_ton,
            potensi_sabut_ton: Math.round(k.produksi_ton * 1.5),
            skor_total: k.skor_total
        }));

        const trend = trendRes.rows.map(r => ({
            tahun: r.tahun,
            is_simulated: Number(r.sim) === 1,
            total_kopra_ton: Math.round(Number(r.total_kopra)),
            total_sabut_ton: Math.round(Number(r.total_kopra) * 1.5)
        }));

        const estSabut = Math.round(totalProduksiTon * 1.5);
        res.json({
            database_engine: DB_ENGINE_LABEL,
            active_year: activeYear,
            available_periods: periods,
            simulated_periods: simulated,
            total_kabupaten: hasilKab.length,
            total_produksi_kelapa_ton: Math.round(totalProduksiTon),
            kabupaten_tertinggi: top5[0] || { nama: '-', produksi_ton: 0 },
            top5_kabupaten: top5,
            top_rekomendasi: hasilKab[0] ? { nama: hasilKab[0].nama, skor: hasilKab[0].skor_total } : { nama: '-', skor: 0 },
            trend,
            total_titik_fasilitas: ptCount,
            estimasi_sabut_limbah_ton: estSabut,
            estimasi_cocopeat_ton: Math.round(estSabut * 0.6),
            estimasi_coco_fiber_ton: Math.round(estSabut * 0.35)
        });
    } catch (err) {
        res.status(500).json({ error: formatDbError(err) });
    }
});

app.get('/api/rekomendasi', async (req, res) => {
    try {
        const tahun = req.query.tahun || '2023';
        const weights = {
            bahan: parseWeightParam(req.query.w_bahan, 50),
            jalan: parseWeightParam(req.query.w_jalan, 30),
            pengepul: parseWeightParam(req.query.w_pengepul, 20)
        };
        const [{ activeYear, hasilKab }, { evaluated }] = await Promise.all([
            computeDynamicKabScoring(tahun, weights),
            computeCandidateFactorySites(tahun, weights)
        ]);

        res.json({
            active_year: activeYear,
            weights,
            ranking_kabupaten: hasilKab.map((k, idx) => ({
                rank: idx + 1,
                nama: k.nama,
                produksi_ton: k.produksi_ton,
                skor_bahan: k.skor_bahan,
                skor_jalan: k.skor_jalan,
                skor_pengepul: k.skor_pengepul,
                skor_total: k.skor_total,
                kelas_kesesuaian: k.kelas_kesesuaian,
                jml_pengepul: k.jml_pengepul
            })),
            kandidat_pabrik: evaluated
        });
    } catch (err) {
        res.status(500).json({ error: formatDbError(err) });
    }
});

app.post('/api/rekomendasi/simpan', async (req, res) => {
    try {
        const { tahun, w_bahan, w_jalan, w_pengepul } = req.body || {};
        const weights = {
            bahan: parseWeightParam(w_bahan, 50),
            jalan: parseWeightParam(w_jalan, 30),
            pengepul: parseWeightParam(w_pengepul, 20)
        };
        const { activeYear, evaluated } = await computeCandidateFactorySites(tahun || '2023', weights);
        const now = new Date().toISOString();

        for (const c of evaluated) {
            await pool.query(
                `UPDATE rekomendasi_pabrik
                 SET rank_terakhir = $1, skor_total = $2, tahun_analisis = $3, updated_at = $4
                 WHERE kode = $5`,
                [c.rank, c.skor_total, activeYear, now, c.kode]
            );
        }

        if (evaluated.length > 0) {
            await pool.query(
                `INSERT INTO riwayat_dss (tahun_analisis, w_bahan, w_jalan, w_pengepul, top_1_lokasi, top_1_skor, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [activeYear, weights.bahan, weights.jalan, weights.pengepul, evaluated[0].nama_lokasi, evaluated[0].skor_total, now]
            );
        }

        const geojson = {
            type: 'FeatureCollection',
            name: 'rekomendasi_lokasi_pabrik',
            crs: { type: 'name', properties: { name: 'urn:ogc:crs:OGC:1.3:CRS84' } },
            updated_at: now,
            tahun_analisis: activeYear,
            bobot_kriteria: weights,
            features: evaluated.map(c => ({
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [c.lon, c.lat] },
                properties: {
                    rank: c.rank,
                    kode: c.kode,
                    nama_lokasi: c.nama_lokasi,
                    kabupaten: c.kabupaten,
                    skor_total: c.skor_total,
                    skor_bahan: c.skor_bahan,
                    skor_jalan: c.skor_jalan,
                    skor_pengepul: c.skor_pengepul,
                    rekomendasi_skala: c.rekomendasi_skala,
                    alasan: c.alasan,
                    status_data: 'SIMULASI (Tersimpan di PostgreSQL)'
                }
            }))
        };
        writeJSONSafe(REKOMENDASI_GEOJSON, geojson);

        res.json({
            success: true,
            message: `Hasil rekomendasi pabrik (Periode ${activeYear}) tersimpan ke PostgreSQL!`,
            saved_at: now,
            geojson
        });
    } catch (err) {
        res.status(500).json({ success: false, message: formatDbError(err) });
    }
});

// Endpoint Inspeksi Isi Tabel PostgreSQL Langsung (Untuk Demo / Pengujian)
app.get('/api/database/tables', async (req, res) => {
    try {
        const [produksiRes, fasilitasRes, rekomendasiRes, riwayatRes] = await Promise.all([
            pool.query('SELECT tahun, nama_kab, produksi_ton, is_simulated, updated_at FROM produksi_tahunan ORDER BY tahun DESC, produksi_ton DESC LIMIT 250'),
            pool.query('SELECT id_pengepul, nama_fasilitas, kabupaten, kecamatan, kapasitas_ton_bulan, latitude, longitude, is_simulated FROM fasilitas_pengepul ORDER BY id_pengepul ASC'),
            pool.query('SELECT rank_terakhir, kode, nama_lokasi, kabupaten, skor_total, tahun_analisis, updated_at FROM rekomendasi_pabrik ORDER BY rank_terakhir ASC'),
            pool.query('SELECT * FROM riwayat_dss ORDER BY id DESC LIMIT 10')
        ]);

        res.json({
            db_engine: DB_ENGINE_LABEL,
            tables: {
                produksi_tahunan: produksiRes.rows,
                fasilitas_pengepul: fasilitasRes.rows,
                rekomendasi_pabrik: rekomendasiRes.rows,
                riwayat_dss: riwayatRes.rows
            }
        });
    } catch (err) {
        res.status(500).json({ error: formatDbError(err) });
    }
});

app.get('/api/download/geojson', async (req, res) => {
    try {
        const geo = await getAllPointsGeoJSON();
        res.setHeader('Content-Type', 'application/geo+json; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="titik_pengepul_sabut_kelapa.geojson"');
        res.send(JSON.stringify(geo, null, 2));
    } catch (err) {
        res.status(500).json({ error: formatDbError(err) });
    }
});

app.get('/api/download/rekomendasi', async (req, res) => {
    try {
        const { rows } = await pool.query('SELECT * FROM rekomendasi_pabrik ORDER BY rank_terakhir ASC');
        const geo = {
            type: 'FeatureCollection',
            name: 'rekomendasi_lokasi_pabrik',
            crs: { type: 'name', properties: { name: 'urn:ogc:crs:OGC:1.3:CRS84' } },
            features: rows.map(r => ({
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [Number(r.longitude), Number(r.latitude)] },
                properties: {
                    rank: r.rank_terakhir,
                    kode: r.kode,
                    nama_lokasi: r.nama_lokasi,
                    kabupaten: r.kabupaten,
                    skor_total: Number(r.skor_total),
                    rekomendasi_skala: r.rekomendasi_skala,
                    tahun_analisis: r.tahun_analisis,
                    alasan: r.alasan_dasar,
                    status_data: 'SIMULASI (PostgreSQL)'
                }
            }))
        };
        res.setHeader('Content-Type', 'application/geo+json; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="rekomendasi_lokasi_pabrik.geojson"');
        res.send(JSON.stringify(geo, null, 2));
    } catch (err) {
       res.status(500).json({ error: formatDbError(err) });
    }
});

if (require.main === module) {
    ensureDatabaseReady()
        .then(() => {
            app.listen(PORT, () => {
                console.log('=================================================================');
                console.log(`WebGIS Dinamis + PostgreSQL aktif di: http://localhost:${PORT}`);
                console.log(`Database Engine: ${DB_ENGINE_LABEL}`);
                console.log('=================================================================');
            });
        })
        .catch(err => {
            console.error('[ERROR DATABASE]', formatDbError(err));
            process.exit(1);
        });
}

module.exports = app;