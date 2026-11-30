// Copy the shared promotion engine into the admin app (C:\Development\Perfume),
// stamped with a hash so both repos can prove the copies are identical.
//   npm run sync-engine            copy it
//   npm run sync-engine -- --check fail if the admin copy differs (CI / tests)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '../shared/promotions/engine.ts');
const adminRepo = process.env.KAUA_ADMIN_REPO || path.resolve(here, '../../Perfume');
const dest = path.join(adminRepo, 'src/app/promotions/engine.ts');

const body = fs.readFileSync(src, 'utf8').replace(/\r\n/g, '\n');
const hash = crypto.createHash('sha256').update(body).digest('hex').slice(0, 16);
const stamped = `// GENERATED COPY — do not edit. Source: kf-publicsite/shared/promotions/engine.ts (npm run sync-engine)\n// engine-hash: ${hash}\n` + body;

if (process.argv.includes('--check')) {
  if (!fs.existsSync(dest)) { console.error('Admin copy missing: ' + dest); process.exit(1); }
  const cur = fs.readFileSync(dest, 'utf8').replace(/\r\n/g, '\n');
  if (cur !== stamped) { console.error('Admin engine copy is out of date. Run: npm run sync-engine'); process.exit(1); }
  console.log('Admin engine copy is identical (' + hash + ').');
} else {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, stamped);
  console.log('Synced engine ' + hash + ' → ' + dest);
}
