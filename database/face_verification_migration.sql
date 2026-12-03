-- ============================================================================
-- MIGRASI DATABASE: FITUR VERIFIKASI WAJAH BIOMETRIK (e-KYC) SIPESUR
-- Jalankan file ini di Supabase SQL Editor jika database sudah ada sebelumnya.
-- ============================================================================

-- 1. Tambah kolom data biometrik wajah & KTP pada tabel warga
ALTER TABLE warga
  ADD COLUMN IF NOT EXISTS foto_ktp TEXT,
  ADD COLUMN IF NOT EXISTS foto_wajah TEXT,
  ADD COLUMN IF NOT EXISTS face_descriptor TEXT,
  ADD COLUMN IF NOT EXISTS face_match_score NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS liveness_passed SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS face_verified SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS face_verified_at TIMESTAMPTZ;

-- 2. Buat tabel riwayat & audit log verifikasi wajah e-KYC
CREATE TABLE IF NOT EXISTS verifikasi_wajah (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  konteks VARCHAR(40) NOT NULL DEFAULT 'registrasi',
  foto_ktp TEXT,
  foto_selfie TEXT,
  face_match_score NUMERIC(5,2),
  liveness_passed SMALLINT NOT NULL DEFAULT 0,
  liveness_method VARCHAR(50) DEFAULT 'blink_ear',
  status VARCHAR(30) NOT NULL DEFAULT 'tercatat',
  catatan TEXT,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_verifikasi_wajah_user ON verifikasi_wajah(user_id);
CREATE INDEX IF NOT EXISTS idx_verifikasi_wajah_status ON verifikasi_wajah(status);
