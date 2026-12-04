-- ==============================================================================
-- SKEMA DATABASE POSTGRESQL: WEBGIS & DSS SABUT KELAPA PROVINSI LAMPUNG
-- Kelompok SI-09 | Prodi S1 Sistem Informasi FMIPA Universitas Lampung
-- Dapat dijalankan/dilihat melalui HeidiSQL (Laragon) atau Neon/Supabase (Vercel)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS wilayah_kabupaten (
  kode_kab TEXT,
  nama_kab TEXT PRIMARY KEY,
  skor_jalan DOUBLE PRECISION DEFAULT 50,
  skor_pengepul_base DOUBLE PRECISION DEFAULT 30,
  geometry_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS produksi_tahunan (
  id SERIAL PRIMARY KEY,
  tahun TEXT NOT NULL,
  nama_kab TEXT NOT NULL,
  produksi_ton DOUBLE PRECISION NOT NULL,
  is_simulated INTEGER DEFAULT 0,
  updated_at TEXT NOT NULL,
  CONSTRAINT uq_produksi_tahun_kab UNIQUE (tahun, nama_kab)
);

CREATE TABLE IF NOT EXISTS fasilitas_pengepul (
  id_pengepul TEXT PRIMARY KEY,
  nama_fasilitas TEXT NOT NULL,
  jenis TEXT,
  desa TEXT,
  kecamatan TEXT,
  kabupaten TEXT,
  kapasitas_ton_bulan DOUBLE PRECISION DEFAULT 0,
  produk_dihasilkan TEXT,
  status_operasional TEXT,
  kontak TEXT,
  longitude DOUBLE PRECISION NOT NULL,
  latitude DOUBLE PRECISION NOT NULL,
  is_simulated INTEGER DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rekomendasi_pabrik (
  kode TEXT PRIMARY KEY,
  rank_terakhir INTEGER,
  nama_lokasi TEXT NOT NULL,
  kabupaten TEXT NOT NULL,
  rekomendasi_skala TEXT,
  skor_jalan_lokal DOUBLE PRECISION,
  longitude DOUBLE PRECISION NOT NULL,
  latitude DOUBLE PRECISION NOT NULL,
  alasan_dasar TEXT,
  skor_total DOUBLE PRECISION,
  tahun_analisis TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS riwayat_dss (
  id SERIAL PRIMARY KEY,
  tahun_analisis TEXT NOT NULL,
  w_bahan DOUBLE PRECISION NOT NULL,
  w_jalan DOUBLE PRECISION NOT NULL,
  w_pengepul DOUBLE PRECISION NOT NULL,
  top_1_lokasi TEXT NOT NULL,
  top_1_skor DOUBLE PRECISION NOT NULL,
  created_at TEXT NOT NULL
);

-- Indeks performa query filter tahun & agregasi kabupaten
CREATE INDEX IF NOT EXISTS idx_produksi_tahun ON produksi_tahunan (tahun);
CREATE INDEX IF NOT EXISTS idx_pengepul_kab ON fasilitas_pengepul (kabupaten);
CREATE INDEX IF NOT EXISTS idx_riwayat_dss_tahun ON riwayat_dss (tahun_analisis);
