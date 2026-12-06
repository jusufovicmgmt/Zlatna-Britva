const fs = require('fs');
const path = require('path');
const db = require('../db');

async function runMigrations() {
  try {
    const sqlPath = path.join(__dirname, '..', '..', 'database', '001_initial_schema.sql');
    const sql = fs.readFileSync(sqlPath, 'utf8');
    console.log('Pokretanje migracije baze podataka Zlatna Britva...');
    await db.query(sql);
    console.log('Migracija uspješno završena! Sve tabele i ograničenja su kreirani.');
    process.exit(0);
  } catch (err) {
    console.error('Greška prilikom migracije:', err);
    process.exit(1);
  }
}

runMigrations();
