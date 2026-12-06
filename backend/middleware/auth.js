const jwt = require('jsonwebtoken');
const db = require('../db');

function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const cookieToken = req.cookies ? req.cookies.zb_admin_token : null;
  const token = bearerToken || cookieToken;

  if (!token) {
    return res.status(401).json({ error: 'Pristup odbijen. Potrebna je prijava.' });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(403).json({ error: 'Sesija je istekla ili token nije ispravan.' });
  }
}

function requireAdminRole(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Ova akcija je dozvoljena isključivo glavnom administratoru.' });
  }
  next();
}

async function logAudit(actorId, action, targetId, details = {}) {
  try {
    await db.query(
      'INSERT INTO audit_logs (actor_id, action, target_id, details) VALUES ($1, $2, $3, $4)',
      [actorId || null, action, targetId || null, JSON.stringify(details)]
    );
  } catch (e) {
    console.error('Audit log greška:', e.message);
  }
}

module.exports = {
  authenticateToken,
  requireAdminRole,
  logAudit
};
