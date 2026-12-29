import './shared/load-env.js';
import { app } from './app.js';
import { prisma } from './shared/prisma.js';
import { syncCoreRoles } from './modules/master/syncRoles.js';
import { productionSecretProblems } from './shared/guards.js';

// FIN-43: jangan jalan di production dengan kunci contoh atau kosong.
const secretProblems = productionSecretProblems();
if (secretProblems.length) {
  console.error(`[PMO UTama ERP API] Server tidak dijalankan:\n- ${secretProblems.join('\n- ')}`);
  process.exit(1);
}

const PORT = Number(process.env.PORT || 4000);

app.listen(PORT, async () => {
  console.log(`[PMO UTama ERP API] Server berjalan pada http://localhost:${PORT}/api/v1`);
  await syncCoreRoles(prisma);
});
