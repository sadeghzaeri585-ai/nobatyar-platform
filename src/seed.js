import { pathToFileURL } from 'node:url';
import { openDb } from './db.js';
import { createUser } from './auth.js';
export function seedSalon(db) {
  const b = db.prepare("INSERT INTO businesses(slug,name,timezone,whatsapp) VALUES('leila','سالن لیلا','Asia/Tehran','+989121234567')").run().lastInsertRowid;
  const svc = (n, d, p) => db.prepare('INSERT INTO services(business_id,name,duration_min,price) VALUES(?,?,?,?)').run(b, n, d, p).lastInsertRowid;
  const cut = svc('کوتاهی مو', 45, 650000), mani = svc('مانیکور', 60, 820000), color = svc('رنگ مو', 120, 2040000);
  const staff = n => db.prepare('INSERT INTO staff(business_id,name) VALUES(?,?)').run(b, n).lastInsertRowid;
  const lila = staff('لیلا'), sara = staff('سارا');
  for (const [s, ids] of [[lila, [cut, color]], [sara, [mani, cut]]]) for (const id of ids) db.prepare('INSERT INTO staff_services VALUES(?,?)').run(s, id);
  for (const s of [lila, sara]) for (const wd of [0, 1, 2, 3, 4, 6]) // Sat-Thu (Friday off); 0=Sun .. 6=Sat
    db.prepare('INSERT INTO working_hours VALUES(?,?,?,?)').run(s, wd, 9 * 60, 18 * 60);
  return b;
}
export function seedOwner(db, businessId, phone, password) { return createUser(db, { businessId, phone, name: 'لیلا', password }); }
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db = openDb(process.env.DB_PATH || './nobatyar.db');
  const id = seedSalon(db);
  const pw = process.env.OWNER_PASSWORD;
  if (pw) { seedOwner(db, id, process.env.OWNER_PHONE || '09121234567', pw); console.log('Owner created for phone', process.env.OWNER_PHONE || '09121234567'); }
  console.log('Seeded demo salon: slug=leila');
}
