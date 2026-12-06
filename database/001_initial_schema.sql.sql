-- ============================================================================
-- ZLATNA BRITVA - KOMPLETNA STRUKTURA BAZE PODATAKA I SIGURNOSNE POLITIKE
-- Kompatibilno sa PostgreSQL 15+ i Supabase
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. TIPOVI PODATAKA (ENUM)
DO $$ BEGIN
    CREATE TYPE user_role AS ENUM ('admin', 'radnik');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE booking_status AS ENUM ('na_cekanju', 'potvrdjena', 'otkazana');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

-- 2. TABELA ZAPOSLENIH / ADMINISTRATORA
-- Javna registracija je onemogućena; računi se kreiraju isključivo kroz backend skriptu.
CREATE TABLE IF NOT EXISTS staff_users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name VARCHAR(120) NOT NULL,
    email VARCHAR(180) UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role user_role NOT NULL DEFAULT 'radnik',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    last_login_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. GLOBALNA PODEŠAVANJA RADNOG VREMENA SALONA
CREATE TABLE IF NOT EXISTS salon_settings (
    id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    working_days INT[] NOT NULL DEFAULT ARRAY[2, 3, 4, 5, 6, 0], -- 0=Ned, 1=Pon, 2=Uto, 3=Sri, 4=Čet, 5=Pet, 6=Sub (Ponedjeljak neradni)
    work_start TIME NOT NULL DEFAULT '10:00',
    work_end TIME NOT NULL DEFAULT '18:00',
    slot_duration_minutes INT NOT NULL DEFAULT 30 CHECK (slot_duration_minutes IN (15, 20, 30, 45, 60)),
    pending_expiration_minutes INT NOT NULL DEFAULT 120 CHECK (pending_expiration_minutes >= 0),
    notification_email VARCHAR(180) NOT NULL DEFAULT 'jusufovicmgmt@gmail.com',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO salon_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- 4. POSEBNI NERADNI DANI / GODIŠNJI ODMORI / PROMJENE RADNOG VREMENA ZA POJEDINI DATUM
CREATE TABLE IF NOT EXISTS special_days (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    special_date DATE UNIQUE NOT NULL,
    is_closed BOOLEAN NOT NULL DEFAULT TRUE,
    custom_start TIME,
    custom_end TIME,
    reason VARCHAR(200),
    created_by UUID REFERENCES staff_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. POJEDINAČNO BLOKIRANI TERMINI (NPR. PAUZA, PRIVATNE OBAVEZE)
CREATE TABLE IF NOT EXISTS blocked_slots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    block_date DATE NOT NULL,
    block_time TIME NOT NULL,
    reason VARCHAR(200),
    created_by UUID REFERENCES staff_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (block_date, block_time)
);

-- 6. REZERVACIJE KLIJENATA
CREATE TABLE IF NOT EXISTS bookings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    client_name VARCHAR(150) NOT NULL,
    client_phone VARCHAR(40) NOT NULL,
    client_email VARCHAR(180), -- Opciono ako klijent unese email za potvrdu
    booking_date DATE NOT NULL,
    booking_time TIME NOT NULL,
    status booking_status NOT NULL DEFAULT 'na_cekanju',
    notes TEXT,
    expires_at TIMESTAMPTZ, -- Automatski istek za zahtjeve 'na_cekanju'
    confirmed_by UUID REFERENCES staff_users(id) ON DELETE SET NULL,
    confirmed_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- KRITIČNO OGRANIČENJE PROTIV DUPLIH REZERVACIJA NA NIVOU BAZE PODATAKA:
-- Samo jedna aktivna rezervacija ('na_cekanju' ili 'potvrdjena') može postojati za isti datum i vrijeme.
-- Kada se rezervacija otkaže ('otkazana'), termin se automatski oslobađa za nove klijente!
CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_booking_slot
ON bookings (booking_date, booking_time)
WHERE status IN ('na_cekanju', 'potvrdjena');

CREATE INDEX IF NOT EXISTS idx_bookings_date ON bookings (booking_date);
CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings (status);
CREATE INDEX IF NOT EXISTS idx_bookings_phone ON bookings (client_phone);

-- 7. REVIZIJSKI LOG (AUDIT LOG) ZA SIGURNOST I PRAĆENJE PROMJENA
CREATE TABLE IF NOT EXISTS audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_id UUID REFERENCES staff_users(id) ON DELETE SET NULL,
    action VARCHAR(100) NOT NULL,
    target_id UUID,
    details JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. AUTOMATSKO AŽURIRANJE updated_at KOLONE
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_staff_updated_at ON staff_users;
CREATE TRIGGER trg_staff_updated_at BEFORE UPDATE ON staff_users
FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS trg_bookings_updated_at ON bookings;
CREATE TRIGGER trg_bookings_updated_at BEFORE UPDATE ON bookings
FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- 9. ROW LEVEL SECURITY (RLS) ZA SUPABASE ZAŠTITU
ALTER TABLE staff_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE salon_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE special_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE blocked_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE bookings ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;