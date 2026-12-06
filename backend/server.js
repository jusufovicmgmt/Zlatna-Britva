const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
require('dotenv').config();

const db = require('./db');
const emailService = require('./services/emailService');
const { authenticateToken, requireAdminRole, logAudit } = require('./middleware/auth');

const app = express();
const PORT = process.env.PORT || 4000;

// Sigurnosna zaglavlja
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: false
}));

// CORS konfiguracija za javnu stranicu i admin poddomen
const allowedOrigins = [
  process.env.PUBLIC_SITE_URL,
  process.env.ADMIN_PORTAL_URL,
  'http://localhost:3000',
  'http://localhost:4000',
  'http://127.0.0.1:4000'
].filter(Boolean);

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(null, true); // U produkciji po želji ograničiti striktno na allowedOrigins
  },
  credentials: true
}));

app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

// Zaštita od brute-force napada na login i spam rezervacije
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Previše neuspješnih pokušaja prijave. Pokušajte ponovo za 15 minuta.' }
});

const bookingLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 15,
  message: { error: 'Previše zahtjeva sa vaše IP adrese. Pokušajte ponovo za nekoliko minuta.' }
});

// ============================================================================
// POMOĆNE FUNKCIJE ZA GENERISANJE TERMINA I AUTOMATSKI ISTEK REZERVACIJA
// ============================================================================

async function expireStalePendingBookings() {
  try {
    await db.query(`
      UPDATE bookings
      SET status = 'otkazana',
          cancelled_at = NOW(),
          notes = COALESCE(notes || ' | ', '') || 'Automatski otkazano zbog isteka roka potvrde'
      WHERE status = 'na_cekanju'
        AND expires_at IS NOT NULL
        AND expires_at < NOW()
    `);
  } catch (err) {
    console.error('Greška pri čišćenju isteklih rezervacija:', err.message);
  }
}

// Pokreće provjeru isteklih zahtjeva svake 2 minute
setInterval(expireStalePendingBookings, 2 * 60 * 1000);

function generateTimeSlots(startTimeStr, endTimeStr, durationMinutes) {
  const [sh, sm] = String(startTimeStr).slice(0, 5).split(':').map(Number);
  const [eh, em] = String(endTimeStr).slice(0, 5).split(':').map(Number);
  const startTotal = sh * 60 + sm;
  const endTotal = eh * 60 + em;

  const slots = [];
  for (let mins = startTotal; mins + durationMinutes <= endTotal; mins += durationMinutes) {
    const h = String(Math.floor(mins / 60)).padStart(2, '0');
    const m = String(mins % 60).padStart(2, '0');
    slots.push(`${h}:${m}`);
  }
  return slots;
}

function getTodaySarajevoIso() {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Sarajevo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  return formatter.format(new Date());
}

function getCurrentTimeSarajevo() {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Sarajevo',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  return formatter.format(new Date());
}

async function computeMonthAvailability(year, month) {
  await expireStalePendingBookings();

  const settingsRes = await db.query('SELECT * FROM salon_settings WHERE id = 1');
  const settings = settingsRes.rows[0];

  const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const endDate = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

  const [specialRes, blockedRes, bookingsRes] = await Promise.all([
    db.query('SELECT * FROM special_days WHERE special_date BETWEEN $1 AND $2', [startDate, endDate]),
    db.query('SELECT block_date::text, block_time::text FROM blocked_slots WHERE block_date BETWEEN $1 AND $2', [startDate, endDate]),
    db.query(
      `SELECT booking_date::text, booking_time::text, status
       FROM bookings
       WHERE booking_date BETWEEN $1 AND $2
         AND status IN ('na_cekanju', 'potvrdjena')`,
      [startDate, endDate]
    )
  ]);

  const specialMap = {};
  specialRes.rows.forEach((r) => {
    const d = typeof r.special_date === 'string' ? r.special_date.slice(0, 10) : r.special_date.toISOString().slice(0, 10);
    specialMap[d] = r;
  });

  const blockedSet = new Set(
    blockedRes.rows.map((r) => `${r.block_date.slice(0, 10)}_${r.block_time.slice(0, 5)}`)
  );

  const bookedMap = {};
  bookingsRes.rows.forEach((r) => {
    const key = `${r.booking_date.slice(0, 10)}_${r.booking_time.slice(0, 5)}`;
    bookedMap[key] = r.status;
  });

  const todayIso = getTodaySarajevoIso();
  const nowTime = getCurrentTimeSarajevo();
  const days = {};

  for (let day = 1; day <= lastDay; day++) {
    const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

    if (iso < todayIso) {
      days[iso] = { dayStatus: 'nedostupan', slots: {} };
      continue;
    }

    const special = specialMap[iso];
    const dateObj = new Date(`${iso}T12:00:00Z`);
    const dayOfWeek = dateObj.getUTCDay();

    if (special && special.is_closed) {
      days[iso] = { dayStatus: 'nedostupan', reason: special.reason || 'Neradni dan', slots: {} };
      continue;
    }

    if (!special && !settings.working_days.includes(dayOfWeek)) {
      days[iso] = { dayStatus: 'nedostupan', reason: 'Neradni dan', slots: {} };
      continue;
    }

    const workStart = special && special.custom_start ? special.custom_start : settings.work_start;
    const workEnd = special && special.custom_end ? special.custom_end : settings.work_end;
    const generatedSlots = generateTimeSlots(workStart, workEnd, settings.slot_duration_minutes);

    const slots = {};
    let freeCount = 0;

    generatedSlots.forEach((timeStr) => {
      const key = `${iso}_${timeStr}`;

      // Ako je današnji dan, termini koji su već prošli su nedostupni
      if (iso === todayIso && timeStr <= nowTime) {
        slots[timeStr] = 'nedostupan';
        return;
      }

      if (blockedSet.has(key)) {
        slots[timeStr] = 'rezervisan';
        return;
      }

      if (bookedMap[key]) {
        slots[timeStr] = 'rezervisan';
        return;
      }

      slots[timeStr] = 'slobodan';
      freeCount++;
    });

    if (generatedSlots.length === 0 || (iso === todayIso && freeCount === 0 && Object.values(slots).every((s) => s === 'nedostupan'))) {
      days[iso] = { dayStatus: 'nedostupan', slots };
    } else {
      days[iso] = {
        dayStatus: freeCount > 0 ? 'slobodan' : 'popunjen',
        slots
      };
    }
  }

  return { settings, days };
}

// ============================================================================
// 1. JAVNI API ENDPOINTI (ZA JAVNU WEB STRANICU ZLATNA BRITVA)
// ============================================================================

// Dohvat stvarne dostupnosti za cijeli mjesec
app.get('/api/public/availability', async (req, res) => {
  try {
    const now = new Date();
    const year = parseInt(req.query.year, 10) || now.getFullYear();
    const month = parseInt(req.query.month, 10) || now.getMonth() + 1;

    if (month < 1 || month > 12 || year < 2024 || year > 2035) {
      return res.status(400).json({ error: 'Neispravan mjesec ili godina.' });
    }

    const data = await computeMonthAvailability(year, month);
    res.json({
      todayIso: getTodaySarajevoIso(),
      slotDurationMinutes: data.settings.slot_duration_minutes,
      days: data.days
    });
  } catch (err) {
    console.error('Greška pri dohvatu dostupnosti:', err);
    res.status(500).json({ error: 'Greška na serveru prilikom učitavanja termina.' });
  }
});

// Kreiranje nove rezervacije sa transakcijskom zaštitom od duplih rezervacija
app.post('/api/public/bookings', bookingLimiter, async (req, res) => {
  const { fullName, phone, email, date, time } = req.body;

  if (!fullName || String(fullName).trim().length < 3) {
    return res.status(400).json({ error: 'Unesite ispravno ime i prezime.' });
  }
  const cleanPhone = String(phone || '').trim();
  if (!/^[+]?[\d\s\-()]{7,25}$/.test(cleanPhone)) {
    return res.status(400).json({ error: 'Unesite ispravan broj telefona.' });
  }
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Odaberite ispravan datum.' });
  }
  if (!time || !/^\d{2}:\d{2}$/.test(time)) {
    return res.status(400).json({ error: 'Odaberite ispravno vrijeme termina.' });
  }

  const client = await db.getClient();
  try {
    await client.query('BEGIN');

    // Zaključaj transakciju za ovaj datum/vrijeme (PostgreSQL advisory lock)
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${date}_${time}`]);

    // Očisti istekle zahtjeve
    await client.query(`
      UPDATE bookings
      SET status = 'otkazana', cancelled_at = NOW()
      WHERE status = 'na_cekanju' AND expires_at IS NOT NULL AND expires_at < NOW()
    `);

    const settingsRes = await client.query('SELECT * FROM salon_settings WHERE id = 1');
    const settings = settingsRes.rows[0];

    const todayIso = getTodaySarajevoIso();
    const nowTime = getCurrentTimeSarajevo();
    if (date < todayIso || (date === todayIso && time <= nowTime)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Odabrani termin je u prošlosti i nije dostupan.' });
    }

    // Provjeri neradne dane i posebno radno vrijeme
    const specialRes = await client.query('SELECT * FROM special_days WHERE special_date = $1', [date]);
    const special = specialRes.rows[0];
    const dayOfWeek = new Date(`${date}T12:00:00Z`).getUTCDay();

    if ((special && special.is_closed) || (!special && !settings.working_days.includes(dayOfWeek))) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Salon ne radi odabranog dana.' });
    }

    const workStart = special && special.custom_start ? special.custom_start : settings.work_start;
    const workEnd = special && special.custom_end ? special.custom_end : settings.work_end;
    const validSlots = generateTimeSlots(workStart, workEnd, settings.slot_duration_minutes);
    if (!validSlots.includes(time)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Odabrani termin nije u okviru radnog vremena.' });
    }

    // Provjeri pojedinačno blokiran termin
    const blockedRes = await client.query(
      'SELECT 1 FROM blocked_slots WHERE block_date = $1 AND block_time = $2',
      [date, `${time}:00`]
    );
    if (blockedRes.rowCount > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Odabrani termin je blokiran.' });
    }

    // Provjeri da li već postoji rezervacija (na čekanju ili potvrđena)
    const existingRes = await client.query(
      `SELECT id FROM bookings
       WHERE booking_date = $1 AND booking_time = $2 AND status IN ('na_cekanju', 'potvrdjena')`,
      [date, `${time}:00`]
    );
    if (existingRes.rowCount > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Odabrani termin je upravo zauzet. Molimo odaberite drugi termin.' });
    }

    // Izračunaj vrijeme isteka privremene rezervacije dok admin ne potvrdi
    const expMins = Number(settings.pending_expiration_minutes || 0);
    const expiresAt = expMins > 0 ? new Date(Date.now() + expMins * 60 * 1000) : null;

    const insertRes = await client.query(
      `INSERT INTO bookings (client_name, client_phone, client_email, booking_date, booking_time, status, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'na_cekanju', $6)
       RETURNING id, client_name, client_phone, client_email, booking_date::text, booking_time::text, status, created_at`,
      [
        String(fullName).trim(),
        cleanPhone,
        email ? String(email).trim() : null,
        date,
        `${time}:00`,
        expiresAt
      ]
    );

    await client.query('COMMIT');
    const savedBooking = insertRes.rows[0];

    // Asinhrono pošalji email obavijest na jusufovicmgmt@gmail.com
    emailService
      .sendNewBookingAdminNotification(savedBooking, settings.notification_email)
      .catch((e) => console.error('Email slanje neuspješno:', e));

    res.status(201).json({
      message: 'Vaš zahtjev za rezervaciju je uspješno primljen i čeka potvrdu salona.',
      booking: savedBooking
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Termin je u međuvremenu zauzet. Odaberite drugo vrijeme.' });
    }
    console.error('Greška pri kreiranju rezervacije:', err);
    res.status(500).json({ error: 'Greška na serveru prilikom čuvanja rezervacije.' });
  } finally {
    client.release();
  }
});

// ============================================================================
// 2. AUTENTIFIKACIJA ADMINISTRATORA I RADNIKA
// ============================================================================

app.post('/api/auth/login', loginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Unesite email adresu i lozinku.' });
    }

    const userRes = await db.query(
      'SELECT * FROM staff_users WHERE LOWER(email) = LOWER($1) AND is_active = TRUE',
      [String(email).trim()]
    );

    const user = userRes.rows[0];
    if (!user) {
      return res.status(401).json({ error: 'Neispravna email adresa ili lozinka.' });
    }

    const passwordMatch = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatch) {
      return res.status(401).json({ error: 'Neispravna email adresa ili lozinka.' });
    }

    await db.query('UPDATE staff_users SET last_login_at = NOW() WHERE id = $1', [user.id]);

    const tokenPayload = {
      id: user.id,
      email: user.email,
      fullName: user.full_name,
      role: user.role
    };

    const token = jwt.sign(tokenPayload, process.env.JWT_SECRET, {
      expiresIn: process.env.JWT_EXPIRES_IN || '12h'
    });

    res.cookie('zb_admin_token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 12 * 60 * 60 * 1000
    });

    await logAudit(user.id, 'LOGIN', user.id, { email: user.email });

    res.json({
      token,
      user: tokenPayload
    });
  } catch (err) {
    console.error('Login greška:', err);
    res.status(500).json({ error: 'Greška prilikom prijave na sistem.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('zb_admin_token');
  res.json({ message: 'Uspješno ste se odjavili.' });
});

app.get('/api/auth/me', authenticateToken, async (req, res) => {
  try {
    const userRes = await db.query(
      'SELECT id, full_name, email, role, is_active FROM staff_users WHERE id = $1',
      [req.user.id]
    );
    if (!userRes.rows[0] || !userRes.rows[0].is_active) {
      return res.status(401).json({ error: 'Korisnički račun nije aktivan.' });
    }
    res.json({ user: userRes.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Greška pri provjeri sesije.' });
  }
});

app.post('/api/auth/change-password', authenticateToken, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword || newPassword.length < 8) {
      return res.status(400).json({ error: 'Nova lozinka mora imati najmanje 8 karaktera.' });
    }

    const userRes = await db.query('SELECT * FROM staff_users WHERE id = $1', [req.user.id]);
    const user = userRes.rows[0];

    const match = await bcrypt.compare(currentPassword, user.password_hash);
    if (!match) {
      return res.status(401).json({ error: 'Trenutna lozinka nije tačna.' });
    }

    const newHash = await bcrypt.hash(newPassword, 12);
    await db.query('UPDATE staff_users SET password_hash = $1 WHERE id = $2', [newHash, user.id]);
    await logAudit(user.id, 'CHANGE_PASSWORD', user.id);

    res.json({ message: 'Lozinka je uspješno promijenjena.' });
  } catch (err) {
    res.status(500).json({ error: 'Greška prilikom promjene lozinke.' });
  }
});

// ============================================================================
// 3. ADMINISTRATORSKI API (ZAŠTIĆENO TOKENOM)
// ============================================================================

// Dashboard statistika
app.get('/api/admin/dashboard', authenticateToken, async (req, res) => {
  try {
    await expireStalePendingBookings();
    const todayIso = getTodaySarajevoIso();
    const nowTime = getCurrentTimeSarajevo();

    const [statsRes, todayRes, upcomingRes] = await Promise.all([
      db.query(`
        SELECT
          COUNT(*) FILTER (WHERE booking_date = $1::date) AS today_total,
          COUNT(*) FILTER (WHERE status = 'na_cekanju') AS pending_total,
          COUNT(*) FILTER (WHERE status = 'potvrdjena') AS confirmed_total,
          COUNT(*) FILTER (WHERE status = 'otkazana') AS cancelled_total,
          COUNT(*) AS all_time_total,
          COUNT(*) FILTER (WHERE booking_date >= date_trunc('week', $1::date) AND booking_date < date_trunc('week', $1::date) + interval '7 days' AND status != 'otkazana') AS week_total,
          COUNT(*) FILTER (WHERE date_trunc('month', booking_date) = date_trunc('month', $1::date) AND status != 'otkazana') AS month_total
        FROM bookings
      `, [todayIso]),

      db.query(`
        SELECT id, client_name, client_phone, client_email, booking_date::text, booking_time::text, status, notes, created_at
        FROM bookings
        WHERE booking_date = $1::date
        ORDER BY booking_time ASC
      `, [todayIso]),

      db.query(`
        SELECT id, client_name, client_phone, client_email, booking_date::text, booking_time::text, status, notes, created_at
        FROM bookings
        WHERE status IN ('na_cekanju', 'potvrdjena')
          AND (booking_date > $1::date OR (booking_date = $1::date AND booking_time >= $2::time))
        ORDER BY booking_date ASC, booking_time ASC
        LIMIT 10
      `, [todayIso, `${nowTime}:00`])
    ]);

    res.json({
      todayIso,
      stats: statsRes.rows[0],
      todayBookings: todayRes.rows,
      upcomingBookings: upcomingRes.rows
    });
  } catch (err) {
    console.error('Dashboard greška:', err);
    res.status(500).json({ error: 'Greška pri učitavanju kontrolne table.' });
  }
});

// Pregled svih rezervacija sa pretragom i filterima
app.get('/api/admin/bookings', authenticateToken, async (req, res) => {
  try {
    await expireStalePendingBookings();
    const { search, status, date, month } = req.query;

    const conditions = [];
    const params = [];

    if (search && search.trim()) {
      params.push(`%${search.trim()}%`);
      conditions.push(`(client_name ILIKE $${params.length} OR client_phone ILIKE $${params.length})`);
    }
    if (status && ['na_cekanju', 'potvrdjena', 'otkazana'].includes(status)) {
      params.push(status);
      conditions.push(`status = $${params.length}`);
    }
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      params.push(date);
      conditions.push(`booking_date = $${params.length}::date`);
    }
    if (month && /^\d{4}-\d{2}$/.test(month)) {
      params.push(`${month}-01`);
      conditions.push(`date_trunc('month', booking_date) = date_trunc('month', $${params.length}::date)`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const query = `
      SELECT b.id, b.client_name, b.client_phone, b.client_email,
             b.booking_date::text, b.booking_time::text, b.status, b.notes,
             b.expires_at, b.created_at, b.updated_at,
             s.full_name AS confirmed_by_name
      FROM bookings b
      LEFT JOIN staff_users s ON b.confirmed_by = s.id
      ${whereClause}
      ORDER BY b.booking_date DESC, b.booking_time ASC
      LIMIT 300
    `;

    const result = await db.query(query, params);
    res.json({ bookings: result.rows });
  } catch (err) {
    console.error('Greška pri dohvatu rezervacija:', err);
    res.status(500).json({ error: 'Greška pri učitavanju rezervacija.' });
  }
});

// Ručno dodavanje rezervacije iz admin portala
app.post('/api/admin/bookings', authenticateToken, async (req, res) => {
  const { clientName, clientPhone, clientEmail, bookingDate, bookingTime, status, notes } = req.body;
  if (!clientName || !clientPhone || !bookingDate || !bookingTime) {
    return res.status(400).json({ error: 'Ime, telefon, datum i vrijeme su obavezni.' });
  }

  try {
    const finalStatus = status === 'na_cekanju' ? 'na_cekanju' : 'potvrdjena';
    const result = await db.query(
      `INSERT INTO bookings (client_name, client_phone, client_email, booking_date, booking_time, status, notes, confirmed_by, confirmed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, client_name, client_phone, client_email, booking_date::text, booking_time::text, status, notes, created_at`,
      [
        clientName.trim(),
        clientPhone.trim(),
        clientEmail ? clientEmail.trim() : null,
        bookingDate,
        `${bookingTime.slice(0, 5)}:00`,
        finalStatus,
        notes || 'Ručni unos iz admin portala',
        finalStatus === 'potvrdjena' ? req.user.id : null,
        finalStatus === 'potvrdjena' ? new Date() : null
      ]
    );

    const created = result.rows[0];
    await logAudit(req.user.id, 'MANUAL_BOOKING_CREATE', created.id, created);

    if (finalStatus === 'potvrdjena' && created.client_email) {
      emailService.sendClientBookingConfirmation(created).catch(() => {});
    }

    res.status(201).json({ booking: created });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Već postoji aktivna rezervacija u tom terminu.' });
    }
    res.status(500).json({ error: 'Greška pri ručnom dodavanju rezervacije.' });
  }
});

// Potvrda, otkazivanje ili izmjena termina rezervacije
app.patch('/api/admin/bookings/:id', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const { status, bookingDate, bookingTime, notes } = req.body;

  try {
    const currentRes = await db.query(
      'SELECT *, booking_date::text AS date_str, booking_time::text AS time_str FROM bookings WHERE id = $1',
      [id]
    );
    const existing = currentRes.rows[0];
    if (!existing) {
      return res.status(404).json({ error: 'Rezervacija nije pronađena.' });
    }

    const nextDate = bookingDate || existing.date_str.slice(0, 10);
    const nextTime = bookingTime ? `${bookingTime.slice(0, 5)}:00` : existing.time_str;
    const nextStatus = status || existing.status;
    const nextNotes = notes !== undefined ? notes : existing.notes;

    const isTimeChanged = nextDate !== existing.date_str.slice(0, 10) || nextTime.slice(0, 5) !== existing.time_str.slice(0, 5);
    const isStatusChanged = nextStatus !== existing.status;

    const updateRes = await db.query(
      `UPDATE bookings
SET booking_date = $1,
    booking_time = $2,
    status = $3::booking_status,
    notes = $4,
    expires_at = CASE WHEN $3::booking_status = 'potvrdjena'::booking_status THEN NULL ELSE expires_at END,
    confirmed_by = CASE WHEN $3::booking_status = 'potvrdjena'::booking_status THEN $5 ELSE confirmed_by END,
    confirmed_at = CASE WHEN $3::booking_status = 'potvrdjena'::booking_status AND status != 'potvrdjena'::booking_status THEN NOW() ELSE confirmed_at END,
    cancelled_at = CASE WHEN $3::booking_status = 'otkazana'::booking_status AND status != 'otkazana'::booking_status THEN NOW() ELSE cancelled_at END
       WHERE id = $6
       RETURNING id, client_name, client_phone, client_email, booking_date::text, booking_time::text, status, notes, created_at`,
      [nextDate, nextTime, nextStatus, nextNotes, req.user.id, id]
    );

    const updated = updateRes.rows[0];
    await logAudit(req.user.id, 'BOOKING_UPDATE', id, { status: nextStatus, date: nextDate, time: nextTime });

    const settingsRes = await db.query('SELECT notification_email FROM salon_settings WHERE id = 1');
    const adminEmail = settingsRes.rows[0]?.notification_email;

    if (isStatusChanged && nextStatus === 'potvrdjena') {
      emailService.sendBookingStatusAdminNotification(updated, 'potvrdjena', adminEmail).catch(() => {});
      emailService.sendClientBookingConfirmation(updated).catch(() => {});
    } else if (isStatusChanged && nextStatus === 'otkazana') {
      emailService.sendBookingStatusAdminNotification(updated, 'otkazana', adminEmail).catch(() => {});
    } else if (isTimeChanged) {
      emailService.sendBookingStatusAdminNotification(updated, 'promijenjena', adminEmail).catch(() => {});
    }

    res.json({ booking: updated });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Odabrani novi termin je već zauzet.' });
    }
    console.error('Greška pri ažuriranju rezervacije:', err);
    res.status(500).json({ error: 'Greška pri ažuriranju rezervacije.' });
  }
});

// Trajno brisanje rezervacije
app.delete('/api/admin/bookings/:id', authenticateToken, async (req, res) => {
  try {
    const delRes = await db.query('DELETE FROM bookings WHERE id = $1 RETURNING id, client_name', [req.params.id]);
    if (delRes.rowCount === 0) {
      return res.status(404).json({ error: 'Rezervacija nije pronađena.' });
    }
    await logAudit(req.user.id, 'BOOKING_DELETE', req.params.id, delRes.rows[0]);
    res.json({ message: 'Rezervacija je trajno obrisana.' });
  } catch (err) {
    res.status(500).json({ error: 'Greška pri brisanju rezervacije.' });
  }
});

// ============================================================================
// 4. PODEŠAVANJA RADNOG VREMENA, NERADNIH DANA I BLOKADA TERMINA
// ============================================================================

app.get('/api/admin/schedule-settings', authenticateToken, async (req, res) => {
  try {
    const [settingsRes, specialRes, blockedRes] = await Promise.all([
      db.query('SELECT * FROM salon_settings WHERE id = 1'),
      db.query('SELECT id, special_date::text, is_closed, custom_start::text, custom_end::text, reason FROM special_days ORDER BY special_date ASC'),
      db.query('SELECT id, block_date::text, block_time::text, reason FROM blocked_slots WHERE block_date >= CURRENT_DATE ORDER BY block_date ASC, block_time ASC')
    ]);

    res.json({
      settings: settingsRes.rows[0],
      specialDays: specialRes.rows,
      blockedSlots: blockedRes.rows
    });
  } catch (err) {
    res.status(500).json({ error: 'Greška pri učitavanju postavki radnog vremena.' });
  }
});

app.put('/api/admin/schedule-settings', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const { workingDays, workStart, workEnd, slotDurationMinutes, pendingExpirationMinutes, notificationEmail } = req.body;

    const result = await db.query(
      `UPDATE salon_settings
       SET working_days = $1,
           work_start = $2,
           work_end = $3,
           slot_duration_minutes = $4,
           pending_expiration_minutes = $5,
           notification_email = $6,
           updated_at = NOW()
       WHERE id = 1
       RETURNING *`,
      [
        workingDays,
        workStart,
        workEnd,
        Number(slotDurationMinutes),
        Number(pendingExpirationMinutes),
        notificationEmail || 'jusufovicmgmt@gmail.com'
      ]
    );

    await logAudit(req.user.id, 'UPDATE_SALON_SETTINGS', null, result.rows[0]);
    res.json({ settings: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Greška pri čuvanju radnog vremena.' });
  }
});

// Dodavanje neradnog dana / godišnjeg odmora / prilagođenog radnog vremena
app.post('/api/admin/special-days', authenticateToken, async (req, res) => {
  try {
    const { specialDate, isClosed, customStart, customEnd, reason } = req.body;
    if (!specialDate) return res.status(400).json({ error: 'Datum je obavezan.' });

    const result = await db.query(
      `INSERT INTO special_days (special_date, is_closed, custom_start, custom_end, reason, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (special_date) DO UPDATE
       SET is_closed = EXCLUDED.is_closed,
           custom_start = EXCLUDED.custom_start,
           custom_end = EXCLUDED.custom_end,
           reason = EXCLUDED.reason
       RETURNING id, special_date::text, is_closed, custom_start::text, custom_end::text, reason`,
      [specialDate, isClosed !== false, customStart || null, customEnd || null, reason || 'Neradni dan / Odmor', req.user.id]
    );

    res.status(201).json({ specialDay: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Greška pri čuvanju posebnog dana.' });
  }
});

app.delete('/api/admin/special-days/:id', authenticateToken, async (req, res) => {
  try {
    await db.query('DELETE FROM special_days WHERE id = $1', [req.params.id]);
    res.json({ message: 'Posebni dan je uklonjen.' });
  } catch (err) {
    res.status(500).json({ error: 'Greška pri uklanjanju posebnog dana.' });
  }
});

// Pojedinačno blokiranje termina
app.post('/api/admin/blocked-slots', authenticateToken, async (req, res) => {
  try {
    const { blockDate, blockTime, reason } = req.body;
    if (!blockDate || !blockTime) return res.status(400).json({ error: 'Datum i vrijeme su obavezni.' });

    const result = await db.query(
      `INSERT INTO blocked_slots (block_date, block_time, reason, created_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (block_date, block_time) DO NOTHING
       RETURNING id, block_date::text, block_time::text, reason`,
      [blockDate, `${blockTime.slice(0, 5)}:00`, reason || 'Blokiran termin', req.user.id]
    );

    res.status(201).json({ blockedSlot: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Greška pri blokiranju termina.' });
  }
});

app.delete('/api/admin/blocked-slots/:id', authenticateToken, async (req, res) => {
  try {
    await db.query('DELETE FROM blocked_slots WHERE id = $1', [req.params.id]);
    res.json({ message: 'Blokada termina je uklonjena.' });
  } catch (err) {
    res.status(500).json({ error: 'Greška pri uklanjanju blokade.' });
  }
});

// ============================================================================
// 5. UPRAVLJANJE RADNICIMA (SAMO GLAVNI ADMINISTRATOR)
// ============================================================================

app.get('/api/admin/staff', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const result = await db.query(
      'SELECT id, full_name, email, role, is_active, last_login_at, created_at FROM staff_users ORDER BY created_at ASC'
    );
    res.json({ staff: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Greška pri učitavanju zaposlenih.' });
  }
});

app.post('/api/admin/staff', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const { fullName, email, password, role } = req.body;
    if (!fullName || !email || !password || password.length < 8) {
      return res.status(400).json({ error: 'Ime, email i lozinka (min. 8 karaktera) su obavezni.' });
    }

    const hash = await bcrypt.hash(password, 12);
    const validRole = role === 'admin' ? 'admin' : 'radnik';

    const result = await db.query(
      `INSERT INTO staff_users (full_name, email, password_hash, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, full_name, email, role, is_active, created_at`,
      [fullName.trim(), email.trim().toLowerCase(), hash, validRole]
    );

    await logAudit(req.user.id, 'CREATE_STAFF', result.rows[0].id, { email });
    res.status(201).json({ user: result.rows[0] });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Korisnik sa tom email adresom već postoji.' });
    }
    res.status(500).json({ error: 'Greška pri kreiranju korisničkog računa.' });
  }
});

app.patch('/api/admin/staff/:id/toggle', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    if (req.params.id === req.user.id) {
      return res.status(400).json({ error: 'Ne možete deaktivirati vlastiti račun.' });
    }
    const result = await db.query(
      'UPDATE staff_users SET is_active = NOT is_active WHERE id = $1 RETURNING id, is_active',
      [req.params.id]
    );
    res.json({ user: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Greška pri izmjeni statusa radnika.' });
  }
});

// ============================================================================
// 6. SERVIRANJE JAVNOG SAJTA I ADMIN PORTALA (PODRŠKA ZA PODDOMEN I LOKALNI RAD)
// ============================================================================

const publicDir = path.join(__dirname, '..', 'public');
const adminDir = path.join(__dirname, '..', 'admin');

// Automatsko preusmjeravanje ako zahtjev dolazi sa admin.zlatnabritva.com
app.use((req, res, next) => {
  const host = req.headers.host || '';
  if (host.startsWith('admin.')) {
    return express.static(adminDir)(req, res, next);
  }
  next();
});

app.use('/admin', express.static(adminDir));
app.use(express.static(publicDir));

app.listen(PORT, () => {
  console.log(`=========================================================`);
  console.log(` ZLATNA BRITVA SERVER POKRENUT NA PORTU ${PORT}`);
  console.log(` Javna stranica: http://localhost:${PORT}`);
  console.log(` Admin portal:   http://localhost:${PORT}/admin`);
  console.log(`=========================================================`);
});
