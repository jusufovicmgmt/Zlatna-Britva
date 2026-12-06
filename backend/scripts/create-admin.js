const readline = require('readline');
const bcrypt = require('bcryptjs');
const db = require('../db');

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});

const question = (q) => new Promise((resolve) => rl.question(q, resolve));

async function createInitialAdmin() {
  try {
    console.log('\n=== ZLATNA BRITVA - SIGURNO KREIRANJE ADMINISTRATORA ===\n');
    const fullName = await question('Ime i prezime administratora: ');
    const email = await question('Email adresa za prijavu: ');
    const password = await question('Lozinka (minimum 8 karaktera): ');

    if (!fullName.trim() || !email.trim() || password.length < 8) {
      console.error('Greška: Sva polja su obavezna, a lozinka mora imati najmanje 8 karaktera.');
      process.exit(1);
    }

    const hash = await bcrypt.hash(password, 12);
    const result = await db.query(
      `INSERT INTO staff_users (full_name, email, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'admin', TRUE)
       ON CONFLICT (email) DO UPDATE
       SET full_name = EXCLUDED.full_name,
           password_hash = EXCLUDED.password_hash,
           role = 'admin',
           is_active = TRUE
       RETURNING id, full_name, email, role`,
      [fullName.trim(), email.trim().toLowerCase(), hash]
    );

    console.log('\nUspješno kreiran/ažuriran administratorski račun:');
    console.log(result.rows[0]);
    process.exit(0);
  } catch (err) {
    console.error('Greška pri kreiranju administratora:', err);
    process.exit(1);
  } finally {
    rl.close();
  }
}

createInitialAdmin();
