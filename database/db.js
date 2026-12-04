const fs = require('fs');
const path = require('path');
const { Pool, Client } = require('pg');

const DB_DIR = __dirname;
const SCHEMA_FILE = path.join(DB_DIR, 'schema_postgres.sql');

const HAS_DATABASE_URL = Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim());
const LOCAL_CONFIG = {
    host: process.env.PGHOST || '127.0.0.1',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD !== undefined ? process.env.PGPASSWORD : '',
    database: process.env.PGDATABASE || 'sabut_kelapa'
};

function isRemoteUrl(urlStr) {
    return !/localhost|127\.0\.0\.1/i.test(urlStr);
}

function buildPoolConfig() {
    if (HAS_DATABASE_URL) {
        const url = process.env.DATABASE_URL.trim();
        const needsSsl = isRemoteUrl(url) && !/sslmode=disable/i.test(url);
        return {
            connectionString: url,
            ssl: needsSsl ? { rejectUnauthorized: false } : false,
            max: 5,
            idleTimeoutMillis: 15000,
            connectionTimeoutMillis: 10000
        };
    }
    return {
        ...LOCAL_CONFIG,
        max: 10,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 5000
    };
}

const pool = new Pool(buildPoolConfig());

const DB_ENGINE_LABEL = HAS_DATABASE_URL
    ? 'PostgreSQL Cloud (DATABASE_URL / Vercel)'
    : `PostgreSQL Laragon (${LOCAL_CONFIG.host}:${LOCAL_CONFIG.port}/${LOCAL_CONFIG.database})`;

function readJSON(filePath) {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

async function ensureLocalDatabaseExists() {
    if (HAS_DATABASE_URL || process.env.VERCEL) return;

    const adminClient = new Client({
        host: LOCAL_CONFIG.host,
        port: LOCAL_CONFIG.port,
        user: LOCAL_CONFIG.user,
        password: LOCAL_CONFIG.password,
        database: 'postgres',
        connectionTimeoutMillis: 5000
    });

    try {
        await adminClient.connect();
        const check = await adminClient.query(
            'SELECT 1 FROM pg_database WHERE datname = $1',
            [LOCAL_CONFIG.database]
        );
        if (check.rowCount === 0) {
            const safeDbName = String(LOCAL_CONFIG.database).replace(/[^a-zA-Z0-9_]/g, '');
            await adminClient.query(`CREATE DATABASE "${safeDbName}"`);
            console.log(`[DB] Database PostgreSQL "${safeDbName}" berhasil dibuat otomatis.`);
        }
    } finally {
        await adminClient.end().catch(() => {});
    }
}

async function seedInitialDataIfEmpty() {
    const now = new Date().toISOString();

    // 1. Seed wilayah_kabupaten & produksi_tahunan (2019-2023 BPS)
    const kabCountRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM wilayah_kabupaten');
    if (kabCountRes.rows[0].cnt === 0) {
        const kabGeo = readJSON(path.join(DB_DIR, 'lampung_kabupaten_web.geojson'));
        const dinamis = readJSON(path.join(DB_DIR, 'produksi_dinamis.json'));

        if (kabGeo && kabGeo.features) {
            for (const f of kabGeo.features) {
                const p = f.properties || {};
                const nama = p.NAMA_KAB || p.NAMOBJ;
                await pool.query(
                    `INSERT INTO wilayah_kabupaten (kode_kab, nama_kab, skor_jalan, skor_pengepul_base, geometry_json)
                     VALUES ($1, $2, $3, $4, $5)
                     ON CONFLICT (nama_kab) DO UPDATE SET
                       kode_kab = EXCLUDED.kode_kab,
                       skor_jalan = EXCLUDED.skor_jalan,
                       skor_pengepul_base = EXCLUDED.skor_pengepul_base,
                       geometry_json = EXCLUDED.geometry_json`,
                    [
                        String(p.KODE_KAB || ''),
                        nama,
                        Number(p.skor_jalan || 50),
                        Number(p.skor_pengepul || 30),
                        JSON.stringify(f.geometry)
                    ]
                );

                const baseYears = ['2019', '2020', '2021', '2022', '2023'];
                for (const yr of baseYears) {
                    const recVal = dinamis && dinamis.records && dinamis.records[nama]
                        ? dinamis.records[nama][yr]
                        : p[`prod_${yr}`];
                    await pool.query(
                        `INSERT INTO produksi_tahunan (tahun, nama_kab, produksi_ton, is_simulated, updated_at)
                         VALUES ($1, $2, $3, 0, $4)
                         ON CONFLICT (tahun, nama_kab) DO UPDATE SET
                           produksi_ton = EXCLUDED.produksi_ton,
                           is_simulated = 0,
                           updated_at = EXCLUDED.updated_at`,
                        [yr, nama, Number(recVal) || 0, now]
                    );
                }
            }
        }
    }

    // 2. Seed fasilitas_pengepul (10 titik dasar)
    const ptCountRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM fasilitas_pengepul');
    if (ptCountRes.rows[0].cnt === 0) {
        const ptGeo = readJSON(path.join(DB_DIR, 'titik_pengepul_sabut_kelapa.geojson'));
        if (ptGeo && ptGeo.features) {
            for (const f of ptGeo.features) {
                const p = f.properties || {};
                const coords = (f.geometry && f.geometry.coordinates) || [0, 0];
                const isSim = p.id_pengepul === 'PENG-001' ? 0 : 1;
                await pool.query(
                    `INSERT INTO fasilitas_pengepul
                     (id_pengepul, nama_fasilitas, jenis, desa, kecamatan, kabupaten, kapasitas_ton_bulan, produk_dihasilkan, status_operasional, kontak, longitude, latitude, is_simulated, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
                     ON CONFLICT (id_pengepul) DO NOTHING`,
                    [
                        p.id_pengepul,
                        p.nama_fasilitas,
                        p.jenis || '-',
                        p.desa || '-',
                        p.kecamatan || '-',
                        p.kabupaten || '-',
                        Number(p.kapasitas_ton_bulan) || 0,
                        p.produk_dihasilkan || '-',
                        p.status_operasional || 'Aktif',
                        p.kontak || '-',
                        Number(coords[0]),
                        Number(coords[1]),
                        isSim,
                        now
                    ]
                );
            }
        }
    }

    // 3. Seed rekomendasi_pabrik (Top 5 kandidat DSS)
    const rekCountRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM rekomendasi_pabrik');
    if (rekCountRes.rows[0].cnt === 0) {
        const rekGeo = readJSON(path.join(DB_DIR, 'rekomendasi_lokasi_pabrik.geojson'));
        if (rekGeo && rekGeo.features) {
            for (const f of rekGeo.features) {
                const p = f.properties || {};
                const coords = (f.geometry && f.geometry.coordinates) || [0, 0];
                await pool.query(
                    `INSERT INTO rekomendasi_pabrik
                     (kode, rank_terakhir, nama_lokasi, kabupaten, rekomendasi_skala, skor_jalan_lokal, longitude, latitude, alasan_dasar, skor_total, tahun_analisis, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, '2023', $11)
                     ON CONFLICT (kode) DO NOTHING`,
                    [
                        p.kode,
                        Number(p.rank) || 1,
                        p.nama_lokasi,
                        p.kabupaten,
                        p.rekomendasi_skala || '-',
                        Number(p.skor_jalan) || 85,
                        Number(coords[0]),
                        Number(coords[1]),
                        String(p.alasan || '').split(' (Produksi ')[0],
                        Number(p.skor_total) || 80,
                        now
                    ]
                );
            }
        }
    }

    // 4. Seed 1 log awal riwayat_dss jika belum ada
    const logCountRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM riwayat_dss');
    if (logCountRes.rows[0].cnt === 0) {
        const topSite = await pool.query(
            'SELECT nama_lokasi, skor_total FROM rekomendasi_pabrik ORDER BY rank_terakhir ASC LIMIT 1'
        );
        if (topSite.rows.length > 0) {
            await pool.query(
                `INSERT INTO riwayat_dss (tahun_analisis, w_bahan, w_jalan, w_pengepul, top_1_lokasi, top_1_skor, created_at)
                 VALUES ('2023', 50, 30, 20, $1, $2, $3)`,
                [topSite.rows[0].nama_lokasi, Number(topSite.rows[0].skor_total), now]
            );
        }
    }
}

let readyPromise = null;

async function ensureDatabaseReady() {
    if (!readyPromise) {
        readyPromise = (async () => {
            await ensureLocalDatabaseExists();
            const schemaSql = fs.readFileSync(SCHEMA_FILE, 'utf-8');
            await pool.query(schemaSql);
            await seedInitialDataIfEmpty();
        })().catch(err => {
            readyPromise = null;
            throw err;
        });
    }
    return readyPromise;
}

module.exports = {
    pool,
    ensureDatabaseReady,
    DB_ENGINE_LABEL,
    LOCAL_CONFIG
};
