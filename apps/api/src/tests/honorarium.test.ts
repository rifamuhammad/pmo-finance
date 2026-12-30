import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { Prisma } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';
import { deleteStoredFiles } from '../shared/file-upload.js';
import { unitFunds } from '../modules/costrequest/flow.js';
import { hitungBaris, hitungHonorarium } from '../modules/honorarium/hitung.js';

/**
 * Honorarium bulanan (alur rapat 22 Des 2026): HRD menyiapkan rekap absen dan bukti izin/sakit tanpa melihat nominal,
 * Bendahara memilih pos dan mengusulkan gaji, Manager Keuangan memverifikasi dan mengesahkan, GM PMO memberi ACC atau
 * meminta koreksi ke Bendahara, Bendahara membayar, lalu Pajak. Tidak ada rekonsiliasi terpisah.
 * Data dibuat sementara oleh tes lalu dihapus lagi. Angka hanya untuk tes.
 */
describe('Honorarium', () => {
  const tag = `H${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Hnr!${tag}`;
  const fiscalYear = 2084; // tahun khusus tes honorarium
  const payYear = 2003; // tanggal bayar harus sudah lewat dan punya periode akuntansi terbuka
  const expenseCoa = `T5H${tag}`.slice(0, 20);
  const bankCoa = `TBH${tag}`.slice(0, 20);
  const utangCoa = ['210201010100', '210101010200'];
  const roles = {
    // HRD murni: hanya izin pengajuan, jadi tidak melihat nominal gaji.
    hrd: { code: `TEST_HNR_HRD_${tag}`, perms: ['costrequest:view', 'costrequest:create', 'costrequest:submit'] },
    // HRD yang juga memegang izin Bendahara: dipakai untuk tes pemisahan tugas.
    hrdGanda: { code: `TEST_HNR_HRD2_${tag}`, perms: ['costrequest:view', 'costrequest:create', 'costrequest:submit', 'procurement:finalize'] },
    staffLain: { code: `TEST_HNR_STAFF_${tag}`, perms: ['costrequest:view', 'costrequest:create'] },
    nobody: { code: `TEST_HNR_NONE_${tag}`, perms: ['dashboard:view'] },
  };
  const email = (k: string) => `hnr.${k.toLowerCase()}.${tag.toLowerCase()}@test.local`;
  const token: Record<string, string> = {};
  const userIds: string[] = [];
  const createdCoa: string[] = [];
  const periodIds: string[] = [];
  const employeeIds: string[] = [];
  const hIds: string[] = [];
  const pos: Record<string, string> = {};
  const bank: Record<string, string> = {};
  let pusatId = '';
  let otherUnitId = '';
  let budgetId = '';
  let bgId = '';
  let hId = '';
  let settingBefore: Prisma.HonorariumSettingGetPayload<object> | null = null;

  const as = (k: string) => ({ Authorization: `Bearer ${token[k]}` });
  const url = (p = '') => `/api/v1/honorarium${p}`;
  const names = { a: `Anggito ${tag}`, s: `Syah ${tag}`, f: `Fauzi ${tag}` };
  const pdf = (isi = 'bukti') => `data:application/pdf;base64,${Buffer.from(`%PDF-1.4\n% ${isi}\n%%EOF`).toString('base64')}`;

  const days = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
  const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const isWeekend = (date: string) => [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());

  /** Tarikan mesin absen seperti file contoh: satu baris per orang per hari. */
  async function absenFile(rows: { nama: string; hadir: (date: string, idx: number) => 'H' | 'IZIN' | 'ALPA'; from?: number }[], y = fiscalYear, m = 11) {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1');
    ws.addRow(['Nama', 'Tanggal', 'Hari', 'Jadwal', 'Jenis Hari', 'Scan Masuk', 'Scan Keluar', 'Jam Kerja', 'Telat (mnt)', 'Kurang Jam (mnt)', 'Lebih Jam (mnt)', 'Tidak Masuk', 'Tidak Sesuai Jadwal', 'Scan Tidak Lengkap', 'Keterangan']);
    for (const r of rows) {
      let workIdx = 0;
      for (let d = r.from ?? 1; d <= days(y, m); d++) {
        const date = iso(y, m, d);
        const tgl = new Date(`${date}T00:00:00Z`);
        if (isWeekend(date)) {
          ws.addRow([r.nama, tgl, 'Libur', 'OFF', 'OFF', null, null, null, 0, 0, 0, 0, 0, 0, 'Libur sesuai jadwal']);
          continue;
        }
        const st = r.hadir(date, workIdx++);
        if (st === 'H') ws.addRow([r.nama, tgl, 'Kerja', 'OH (08:00-17:00)', 'Kerja', '07:50', '17:10', '9:20', 0, 0, 0, 0, 0, 0, d === r.from ? 'Hari pertama masuk' : null]);
        else if (st === 'IZIN') ws.addRow([r.nama, tgl, 'Kerja', 'IZIN', 'IZIN', null, null, null, 0, 0, 0, 1, 0, 0, 'IZIN']);
        else ws.addRow([r.nama, tgl, 'Kerja', 'OH (08:00-17:00)', 'Kerja', null, null, null, 0, 0, 0, 1, 0, 0, null]);
      }
    }
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    return { fileName: `absen-${tag}.xlsx`, contentBase64: buf.toString('base64') };
  }

  // Hari kerja November tahun tes, supaya Anggito hadir tepat 19 hari.
  const workdays = () => Array.from({ length: days(fiscalYear, 11) }, (_, i) => iso(fiscalYear, 11, i + 1)).filter((d) => !isWeekend(d)).length;
  const normalFile = () =>
    absenFile([
      { nama: names.a, hadir: (_d, i) => (i < workdays() - 19 ? 'IZIN' : 'H') },
      { nama: names.s.toUpperCase(), hadir: () => 'H' },
      { nama: names.f, hadir: () => 'H', from: 16 },
    ]);
  const pembebanan = () => [
    { unitId: pusatId, kelompok: 'KARYAWAN', honorLineId: pos.karyawan, bpjsLineId: pos.bpjs },
    { unitId: pusatId, kelompok: 'GM_MANAGER', honorLineId: pos.gm, bpjsLineId: pos.bpjs },
  ];
  const status = async (id = hId) => (await prisma.honorarium.findUniqueOrThrow({ where: { id } })).status;
  const MONEY_FIELDS = ['gaji', 'potongan', 'bruto', 'pph21', 'bpjsKaryawan', 'bpjsPmo', 'bersih'];
  const TOTAL_FIELDS = ['totalGaji', 'totalBruto', 'totalPph21', 'totalBpjsKaryawan', 'totalBpjsPmo', 'totalBersih'];
  /** Respons untuk HRD tidak boleh memuat nominal sama sekali. */
  const expectTanpaNominal = (d: Record<string, unknown> & { lines?: Record<string, unknown>[] }) => {
    for (const k of TOTAL_FIELDS) expect(d).not.toHaveProperty(k);
    for (const l of d.lines ?? []) for (const k of MONEY_FIELDS) expect(l).not.toHaveProperty(k);
    expect(JSON.stringify(d)).not.toContain('pembebanan');
  };

  beforeAll(async () => {
    const pusat = await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'KSU' } });
    pusatId = pusat.id;
    otherUnitId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-ITS' } })).id;
    const cc = await prisma.costCenter.findFirstOrThrow({ where: { businessUnitId: pusatId } });

    for (const r of Object.values(roles)) {
      await prisma.role.create({ data: { code: r.code, name: r.code, description: 'Role sementara tes honorarium', permissions: r.perms } });
    }
    const people: [string, string, string | null][] = [
      ['hrd', roles.hrd.code, pusatId],
      ['hrdGanda', roles.hrdGanda.code, pusatId],
      ['staffLain', roles.staffLain.code, otherUnitId],
      ['stafKsu', 'STAFF_UNIT', pusatId],
      ['stafIts', 'STAFF_UNIT', otherUnitId],
      ['managerIts', 'UNIT_MANAGER', otherUnitId],
      ['purchasing', 'PROCUREMENT', null],
      ['nobody', roles.nobody.code, null],
      ['fm', 'FINANCE_MANAGER', null],
      ['gm', 'GM_PMO', null],
      ['bendahara', 'BENDAHARA', null],
      ['pajak', 'TAX_OFFICER', null],
      ['auditor', 'AUDITOR', null],
    ];
    for (const [k, role, unit] of people) {
      const u = await prisma.user.create({
        data: { email: email(k), fullName: `Tes ${k} HNR`, passwordHash: hashPassword(password), roleCode: role, businessUnitId: unit, isDemoData: false },
      });
      userIds.push(u.id);
      const res = await request(app).post('/api/v1/auth/login').send({ email: email(k), password });
      expect(res.status).toBe(200);
      token[k] = res.body.data.token;
    }

    for (const [code, name, type, normalBalance] of [
      [expenseCoa, 'Beban honorarium tes', 'EXPENSE', 'DEBIT'],
      [bankCoa, 'Bank tes honorarium', 'ASSET', 'DEBIT'],
      [utangCoa[0], 'Utang PPh 21', 'LIABILITY', 'CREDIT'],
      [utangCoa[1], 'Utang Titipan BPJS', 'LIABILITY', 'CREDIT'],
    ]) {
      if (!(await prisma.chartOfAccount.findUnique({ where: { code } }))) {
        await prisma.chartOfAccount.create({ data: { code, name, type, normalBalance } });
        createdCoa.push(code);
      }
    }

    // Parameter dikembalikan ke bawaan selama tes, lalu dipulihkan.
    settingBefore = await prisma.honorariumSetting.findUnique({ where: { id: 'default' } });
    const defaults = { minHadir: 20, pembagiHari: 30, pajakPersen: '5', bpjsKesPmo: '4', bpjsKesKaryawan: '1', jhtPmo: '3.7', jhtKaryawan: '2', jpPmo: '2', jpKaryawan: '1', jkkJkmPmo: '0.54', batasUpahKes: '12000000', batasUpahJp: '11086300', upahMinKes: '5556970' };
    await prisma.honorariumSetting.upsert({ where: { id: 'default' }, update: defaults, create: { id: 'default', ...defaults } });

    const draukPeriod = await prisma.fiscalPeriod.create({
      data: { code: `FY-${fiscalYear}`, name: `Tahun Buku ${fiscalYear} (tes honorarium)`, startDate: new Date(`${fiscalYear}-01-01T00:00:00.000Z`), endDate: new Date(`${fiscalYear}-12-31T00:00:00.000Z`), status: 'CLOSED', isClosed: true },
    });
    const payPeriod = await prisma.fiscalPeriod.create({
      // Dibuat tertutup dan hanya dibuka selama langkah bayar, supaya jurnal tes lain yang berjalan paralel tidak masuk ke sini.
      data: { code: `THN-${tag}`, name: 'Periode bayar tes honorarium', startDate: new Date(`${payYear}-01-01T00:00:00.000Z`), endDate: new Date(`${payYear}-12-31T00:00:00.000Z`), status: 'CLOSED', isClosed: true },
    });
    periodIds.push(draukPeriod.id, payPeriod.id);

    const fund = await prisma.fundSource.upsert({ where: { code: 'FS-BLOCK-GRANT' }, update: {}, create: { code: 'FS-BLOCK-GRANT', name: 'Dana Block Grant UT', type: 'BLOCK_GRANT' } });
    const line = (description: string, amount: string) => ({ costCenterId: cc.id, accountCode: expenseCoa, category: 'OPEX', description, allocatedAmount: new Prisma.Decimal(amount) });
    const b = await prisma.budget.create({
      data: {
        docNumber: `DRAUK-${fiscalYear}-${tag}`,
        title: 'DRAUK tes honorarium',
        businessUnitId: pusatId,
        fiscalPeriodId: draukPeriod.id,
        fundSourceId: fund.id,
        isDrauk: true,
        status: 'APPROVED',
        totalAllocated: new Prisma.Decimal('130000000'),
        createdById: 'test',
        createdByName: 'Tes',
        isDemoData: false,
        lines: {
          create: [
            line('Honorarium General & Manager PMO', '50000000'),
            line('Honorarium Karyawan PMO', '50000000'),
            line('Honorarium BPJS Karyawan semua level', '30000000'),
            line('Honorarium tes pagu kecil', '1000'),
            // Bukan pos gaji bulanan: tidak boleh muncul di pilihan pos dan ditolak kalau dikirim.
            line('Honorarium Narasumber Kegiatan Tes', '1000000'),
            line('Jasa Sewa Sistem dan Biaya Jasa Perizinan BPJS Tes', '1000000'),
          ],
        },
      },
      include: { lines: true },
    });
    budgetId = b.id;
    pos.gm = b.lines.find((l) => l.description.includes('General'))!.id;
    pos.karyawan = b.lines.find((l) => l.description.includes('Karyawan PMO'))!.id;
    pos.bpjs = b.lines.find((l) => l.description.includes('BPJS Karyawan'))!.id;
    pos.narasumber = b.lines.find((l) => l.description.includes('Narasumber'))!.id;
    pos.sewaBpjs = b.lines.find((l) => l.description.includes('Jasa Sewa'))!.id;
    pos.kecil = b.lines.find((l) => l.description.includes('pagu kecil'))!.id;

    const mkBank = (k: string) =>
      prisma.bankAccount.create({ data: { domain: 'PENGELUARAN', code: `TSH-${tag}-${k}`, bankName: `Bank Tes ${k}`, accountNumberMasked: '000-****-0000', accountHolder: 'PMO Tes', businessUnitId: pusatId, glAccountCode: bankCoa } });
    bank.A = (await mkBank('A')).id;
    bank.B = (await mkBank('B')).id;
    bgId = (
      await prisma.blockGrant.create({
        data: { code: `BG-${tag}-HNR`, fiscalYear, stage: 'Triwulan 1', receivedDate: new Date(`${fiscalYear}-01-10T00:00:00.000Z`), amount: new Prisma.Decimal('100000000'), bankAccountId: bank.A, status: 'DISETUJUI', createdById: 'test', createdByName: 'Tes' },
      })
    ).id;
    await prisma.budgetAllocation.create({
      data: { blockGrantId: bgId, budgetId, amount: new Prisma.Decimal('100000000'), proposedAmount: new Prisma.Decimal('100000000'), unitStatus: 'DITERIMA', createdById: 'test', createdByName: 'Tes' },
    });

    // Syah dan Fauzi dibuat langsung. Anggito dibuat lewat Master Karyawan di tes.
    const emp = (fullName: string, gaji: string, honorGroup: string, joinDate: string, ikutBpjs: boolean) =>
      prisma.employee.create({
        data: { nip: `NIP-${tag}-${fullName.slice(0, 3)}`, nik: '', fullName, businessUnitId: pusatId, department: 'Keuangan', position: 'Staf', joinDate: new Date(`${joinDate}T00:00:00Z`), baseSalary: new Prisma.Decimal(gaji), honorGroup, ikutBpjs },
      });
    employeeIds.push((await emp(names.s, '9000000', 'GM_MANAGER', '2080-01-01', true)).id);
    employeeIds.push((await emp(names.f, '6000000', 'KARYAWAN', iso(fiscalYear, 11, 16), false)).id);
  });

  afterAll(async () => {
    await prisma.fiscalPeriod.updateMany({ where: { id: { in: periodIds } }, data: { status: 'CLOSED', isClosed: true } });
    const hs = await prisma.honorarium.findMany({ where: { periodYear: fiscalYear }, select: { id: true } });
    const ids = [...new Set([...hIds, ...hs.map((h) => h.id)])];
    // Bukti izin/sakit yang diunggah user tes: catatan dan filenya.
    const bukti = await prisma.fileAttachment.findMany({ where: { module: 'HONORARIUM', uploadedById: { in: userIds } }, select: { id: true, storageKey: true } });
    await prisma.fileAttachment.deleteMany({ where: { id: { in: bukti.map((b) => b.id) } } });
    deleteStoredFiles('attachments', bukti.map((b) => b.storageKey));
    await prisma.journalEntry.deleteMany({ where: { sourceId: { in: ids } } });
    await prisma.notification.deleteMany({ where: { entityType: 'Honorarium', entityId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: [...ids, ...employeeIds] } }, { entityType: 'HonorariumSetting', actorName: { contains: 'HNR' } }] } });
    await prisma.honorarium.deleteMany({ where: { id: { in: ids } } });
    await prisma.employee.deleteMany({ where: { id: { in: employeeIds } } });
    await prisma.budgetAllocation.deleteMany({ where: { blockGrantId: bgId } });
    await prisma.blockGrant.deleteMany({ where: { id: bgId } });
    await prisma.bankAccount.deleteMany({ where: { id: { in: Object.values(bank) } } });
    await prisma.budget.deleteMany({ where: { id: budgetId } });
    await prisma.fiscalPeriod.deleteMany({ where: { id: { in: periodIds } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: `${tag.toLowerCase()}@test.local` } } });
    await prisma.role.deleteMany({ where: { code: { in: Object.values(roles).map((r) => r.code) } } });
    if (settingBefore) {
      const { id: _id, updatedAt: _u, ...rest } = settingBefore;
      await prisma.honorariumSetting.update({ where: { id: 'default' }, data: rest });
    } else await prisma.honorariumSetting.deleteMany({ where: { id: 'default' } });
    await prisma.chartOfAccount.deleteMany({ where: { code: { in: createdCoa } } });
    await prisma.$disconnect();
  });

  // -------------------------------------------------------------
  it('menolak tanpa login (401) dan tanpa izin (403)', async () => {
    expect((await request(app).get(url())).status).toBe(401);
    expect((await request(app).get(url()).set(as('nobody'))).status).toBe(403);
    expect((await request(app).get(url('/karyawan')).set(as('nobody'))).status).toBe(403);
    expect((await request(app).get(url()).set(as('auditor'))).status).toBe(200);
  });

  it('membatasi seluruh jalur honorarium dan menu sesuai penugasan KSU', async () => {
    for (const actor of ['stafIts', 'managerIts', 'purchasing']) {
      const me = await request(app).get('/api/v1/auth/me').set(as(actor));
      expect(me.body.data.user.honorariumAccess).toEqual({ view: false, employees: false, manage: false });
      const launcher = await request(app).get('/api/v1/master/app-launcher').set(as(actor));
      expect(launcher.body.data.modules.some((m: { id: string }) => m.id === 'honorarium')).toBe(false);
      for (const path of ['', '/karyawan', '/parameter', '/opsi']) {
        expect((await request(app).get(url(path)).set(as(actor))).status).toBe(403);
      }
      for (const path of ['/pratinjau', '/karyawan/nama-absen']) {
        expect((await request(app).post(url(path)).set(as(actor)).send({})).status).toBe(403);
      }
    }
    for (const [actor, employees, manage] of [['stafKsu', true, false], ['bendahara', true, false], ['fm', true, true], ['gm', false, false], ['auditor', false, false]] as const) {
      const me = await request(app).get('/api/v1/auth/me').set(as(actor));
      expect(me.body.data.user.honorariumAccess).toEqual({ view: true, employees, manage });
      expect((await request(app).get(url('/karyawan')).set(as(actor))).status).toBe(employees ? 200 : 403);
    }
    const list = await request(app).get(url()).set(as('stafKsu'));
    expect(list.body.meta).toMatchObject({ canCreate: true, lihatNominal: false });
  });

  it('Master Karyawan hanya diubah Manager Keuangan, HRD tidak melihat gaji', async () => {
    const body = { nip: `NIP-${tag}-ANG`, fullName: names.a, businessUnitId: pusatId, position: 'Staf IT', joinDate: '2080-01-01', gaji: '6000000', honorGroup: 'KARYAWAN', ikutBpjs: true, noKontrak: 'SK/PMO/TES/001', kontrakMulai: '2080-01-01', kontrakAkhir: '2099-12-31' };
    expect((await request(app).post(url('/karyawan')).set(as('hrd')).send(body)).status).toBe(403);
    expect((await request(app).post(url('/karyawan')).set(as('gm')).send(body)).status).toBe(403);
    expect((await request(app).post(url('/karyawan')).set(as('fm')).send({ ...body, gaji: '-1' })).status).toBe(400);
    expect((await request(app).post(url('/karyawan')).set(as('fm')).send({ ...body, isAdmin: true })).status).toBe(400);
    expect((await request(app).post(url('/karyawan')).set(as('fm')).send({ ...body, exitDate: '2079-01-01' })).status).toBe(400);
    // Nomor kontrak wajib bersama tanggalnya. Nama di absen tidak diisi lewat form Master.
    expect((await request(app).post(url('/karyawan')).set(as('fm')).send({ ...body, kontrakAkhir: null })).status).toBe(400);
    expect((await request(app).post(url('/karyawan')).set(as('fm')).send({ ...body, absenName: 'Anggito' })).status).toBe(400);
    const res = await request(app).post(url('/karyawan')).set(as('fm')).send(body);
    expect(res.status).toBe(201);
    employeeIds.push(res.body.data.id);
    expect(res.body.data).toMatchObject({ noKontrak: 'SK/PMO/TES/001', kontrakAkhir: '2099-12-31' });
    expect((await request(app).post(url('/karyawan')).set(as('fm')).send(body)).status).toBe(409);
    // Staf unit bisnis tidak membuka master KSU.
    const list = await request(app).get(url('/karyawan')).set(as('staffLain'));
    expect(list.status).toBe(403);
    for (const actor of ['stafIts', 'stafKsu']) {
      const search = await request(app).get('/api/v1/master/omnisearch').query({ q: names.a, scope: 'HRIS' }).set(as(actor));
      expect(search.status).toBe(200);
      expect(search.body.data).toHaveLength(actor === 'stafKsu' ? 1 : 0);
      if (actor === 'stafKsu') {
        expect(search.body.data[0].route).toContain('/pengeluaran/master/karyawan?q=');
        expect(search.body.data[0].subtitle).not.toContain('NIK');
      }
    }
    // HRD melihat data kepegawaian tanpa gaji; Manager Keuangan melihat gajinya.
    const hrd = await request(app).get(url('/karyawan')).set(as('hrd'));
    const ang = hrd.body.data.rows.find((e: { id: string }) => e.id === res.body.data.id);
    expect(hrd.body.data.lihatGaji).toBe(false);
    expect(ang).toMatchObject({ fullName: names.a, gaji: null, baseSalary: null, position: 'Staf IT' });
    const fm = await request(app).get(url('/karyawan')).set(as('fm'));
    expect(fm.body.data.lihatGaji).toBe(true);
    expect(fm.body.data.rows.find((e: { id: string }) => e.id === res.body.data.id).gaji).toBe(6000000);
  });

  it('parameter hanya diubah Manager Keuangan', async () => {
    const res = await request(app).get(url('/parameter')).set(as('hrd'));
    expect(res.status).toBe(200);
    expect(res.body.data.minHadir).toBe(20);
    expect((await request(app).put(url('/parameter')).set(as('hrd')).send(res.body.data)).status).toBe(403);
    const { updatedAt: _u, updatedByName: _n, canManage: _c, ...p } = res.body.data;
    expect((await request(app).put(url('/parameter')).set(as('fm')).send({ ...p, pajakPersen: '-5' })).status).toBe(400);
    expect(p.upahMinKes).toBe('5556970.00');
    expect((await request(app).put(url('/parameter')).set(as('fm')).send({ ...p, upahMinKes: '13000000.00' })).status).toBe(400);
    expect((await request(app).put(url('/parameter')).set(as('fm')).send(p)).status).toBe(200);
  });

  it('pratinjau HRD hanya rekap absen, tanpa nominal dan pos', async () => {
    const res = await request(app).post(url('/pratinjau')).set(as('hrd')).send({ periodYear: fiscalYear, periodMonth: 11, files: [await normalFile()] });
    expect(res.status).toBe(200);
    expect(res.body.data.errors).toEqual([]);
    const line = (n: string) => res.body.data.lines.find((l: { nama: string }) => l.nama === n);
    expect(line(names.a)).toMatchObject({ aturan: 'NORMAL', hadir: 19, potonganHari: 1, noKontrak: 'SK/PMO/TES/001' });
    expect(line(names.s)).toMatchObject({ potonganHari: 0 });
    // Masuk 16 November: 15 hari aktif.
    expect(line(names.f)).toMatchObject({ aturan: 'PRORATA', hariAktif: 15 });
    expectTanpaNominal(res.body.data);
    expect(res.body.data).not.toHaveProperty('totals');
    expect(res.body.data).not.toHaveProperty('combos');
    expect(res.body.data).not.toHaveProperty('pos');
    expect(res.body.data.parameter).toEqual({ minHadir: 20, pembagiHari: 30 });
    expect(res.body.data.warnings.join(' ')).toContain('belum punya nomor kontrak');
    // Pos dan pagu hanya untuk bagian keuangan.
    expect((await request(app).get(url(`/opsi?tahun=${fiscalYear}`)).set(as('hrd'))).status).toBe(403);
    expect((await request(app).get(url(`/opsi?tahun=${fiscalYear}`)).set(as('bendahara'))).status).toBe(200);
  });

  it('nama absen yang belum cocok dipasangkan HRD lewat popup, file bukan Excel ditolak', async () => {
    // Mesin absen menulis urutan nama terbalik: disarankan ke Fauzi karena semua katanya sama.
    const alias = `${tag} Fauzi`;
    const bad = await absenFile([{ nama: alias, hadir: () => 'H', from: 16 }]);
    const res = await request(app).post(url('/pratinjau')).set(as('hrd')).send({ periodYear: fiscalYear, periodMonth: 11, files: [bad] });
    expect(res.status).toBe(200);
    expect(res.body.data.errors.join(' ')).toContain('belum cocok dengan Master Karyawan');
    const fauziId = employeeIds[1];
    expect(res.body.data.unmatched).toEqual([{ nama: alias, saranEmployeeId: fauziId }]);
    expect(res.body.data.employeeOptions.some((e: { id: string; gaji?: number }) => e.id === fauziId && e.gaji === undefined)).toBe(true);
    const pair = (k: string, pairs: object[]) => request(app).post(url('/karyawan/nama-absen')).set(as(k)).send({ pairs });
    expect((await pair('nobody', [{ employeeId: fauziId, absenName: alias }])).status).toBe(403);
    expect((await pair('hrd', [{ employeeId: fauziId, absenName: names.s }])).status).toBe(409);
    expect((await pair('hrd', [{ employeeId: fauziId, absenName: alias, gaji: '1' }])).status).toBe(400);
    expect((await pair('hrd', [{ employeeId: fauziId, absenName: alias }])).status).toBe(200);
    const again = await request(app).post(url('/pratinjau')).set(as('hrd')).send({ periodYear: fiscalYear, periodMonth: 11, files: [bad] });
    expect(again.body.data.errors).toEqual([]);
    expect(again.body.data.lines[0]).toMatchObject({ nama: names.f, aturan: 'PRORATA' });
    const notXlsx = { fileName: 'x.xlsx', contentBase64: Buffer.from('bukan excel').toString('base64') };
    const res2 = await request(app).post(url('/pratinjau')).set(as('hrd')).send({ periodYear: fiscalYear, periodMonth: 11, files: [notXlsx] });
    expect(res2.body.data.errors.join(' ')).toContain('bukan file Excel');
    expect((await request(app).post(url('/pratinjau')).set(as('nobody')).send({ periodYear: fiscalYear, periodMonth: 11, files: [bad] })).status).toBe(403);
  });

  it('HRD membuat rekap absen tanpa pos dan tanpa nominal, satu rekap per bulan', async () => {
    const file = await normalFile();
    // Pos dipilih Bendahara, jadi HRD tidak bisa mengirim pembebanan.
    expect((await request(app).post(url()).set(as('hrd')).send({ periodYear: fiscalYear, periodMonth: 11, files: [file], pembebanan: pembebanan() })).status).toBe(400);
    expect((await request(app).post(url()).set(as('hrd')).send({ periodYear: fiscalYear, periodMonth: 11, files: [file], status: 'SELESAI' })).status).toBe(400);
    const res = await request(app).post(url()).set(as('hrd')).send({ periodYear: fiscalYear, periodMonth: 11, files: [file] });
    expect(res.status).toBe(201);
    hId = res.body.data.id;
    hIds.push(hId);
    expect(res.body.data).toMatchObject({ docNumber: `HNR-${fiscalYear}-11`, status: 'DRAFT', lihatNominal: false });
    expectTanpaNominal(res.body.data);
    expect(res.body.data.absenFiles).toHaveLength(1);
    expect((await request(app).post(url()).set(as('hrd')).send({ periodYear: fiscalYear, periodMonth: 11, files: [file] })).status).toBe(409);
    const absen = await request(app).get(url(`/${hId}/absen/${res.body.data.absenFiles[0].id}`)).set(as('fm'));
    expect(absen.status).toBe(200);
    expect(absen.body.data.rows.length).toBeGreaterThan(60);
    // Daftar untuk HRD juga tanpa nominal.
    const list = await request(app).get(url()).set(as('hrd'));
    expect(list.body.meta.lihatNominal).toBe(false);
    expectTanpaNominal(list.body.data.find((h: { id: string }) => h.id === hId));
  });

  it('bagian keuangan melihat potongan, PPh 21, BPJS, dan pro-rata', async () => {
    const d = await request(app).get(url(`/${hId}`)).set(as('fm'));
    expect(d.status).toBe(200);
    expect(d.body.data).toMatchObject({ lihatNominal: true, totalBruto: 17800000, totalPph21: 890000, totalBpjsKaryawan: 600000, totalBpjsPmo: 1536000, totalBersih: 16310000 });
    const line = (n: string) => d.body.data.lines.find((l: { nama: string }) => l.nama === n);
    // Gaji 6 jt, hadir 19: potongan 1 hari = 200.000, pajak 5% = 290.000, BPJS karyawan 4% = 240.000.
    expect(line(names.a)).toMatchObject({ aturan: 'NORMAL', hadir: 19, potonganHari: 1, potongan: 200000, bruto: 5800000, pph21: 290000, bpjsKaryawan: 240000, bersih: 5270000, bpjsPmo: 614400 });
    // BPJS dipisah: Kesehatan 1% dan 4%, Ketenagakerjaan 3% dan 6,24% dari gaji.
    expect(line(names.a)).toMatchObject({ bpjsKesKaryawan: 60000, bpjsTkKaryawan: 180000, bpjsKesPmo: 240000, bpjsTkPmo: 374400 });
    expect(line(names.s)).toMatchObject({ potongan: 0, bruto: 9000000, pph21: 450000, bpjsKaryawan: 360000, bersih: 8190000, bpjsPmo: 921600 });
    // Masuk 16 November: 15 hari aktif dari 30, tanpa BPJS.
    expect(line(names.f)).toMatchObject({ aturan: 'PRORATA', hariAktif: 15, bruto: 3000000, pph21: 150000, bpjsKaryawan: 0, bpjsPmo: 0, bersih: 2850000 });
    // Pos belum dipilih selama di HRD.
    expect(d.body.data.posBeban).toEqual([]);
    expect(d.body.data.lines.every((l: { honorLineId: string | null }) => l.honorLineId === null)).toBe(true);
  });

  it('unit lain tidak bisa membuka, tahap yang salah ditolak', async () => {
    expect((await request(app).get(url(`/${hId}`)).set(as('staffLain'))).status).toBe(403);
    const list = await request(app).get(url()).set(as('staffLain'));
    expect(list.status).toBe(403);
    expect((await request(app).post(url(`/${hId}/verifikasi`)).set(as('fm')).send({ keputusan: 'SETUJUI' })).status).toBe(409);
    expect((await request(app).post(url(`/${hId}/usulkan`)).set(as('bendahara')).send({ pembebanan: pembebanan() })).status).toBe(409);
    expect((await request(app).post(url(`/${hId}/ajukan`)).set(as('staffLain')).send({})).status).toBe(403);
    // Honor seluruh pegawai PMO dianggarkan di DRAUK KSU, jadi staf unit lain tidak bisa membuat rekap honorarium.
    const lain = await request(app).post(url()).set(as('staffLain')).send({ periodYear: fiscalYear, periodMonth: 12, files: [await normalFile()] });
    expect(lain.status).toBe(403);
    expect(lain.body.error.code).toBe('FORBIDDEN_UNIT');
  });

  it('HRD mengunggah bukti izin/sakit, dibuka HRD dan keuangan, terkunci setelah dikirim', async () => {
    const anggito = employeeIds[2];
    const upload = (k: string, body: object) => request(app).post(url(`/${hId}/bukti`)).set(as(k)).send(body);
    expect((await upload('hrd', { employeeId: anggito, jenis: 'IZIN', dataUrl: `data:application/pdf;base64,${Buffer.from('bukan pdf').toString('base64')}` })).status).toBe(400);
    expect((await upload('hrd', { employeeId: anggito, jenis: 'CUTI', dataUrl: pdf() })).status).toBe(400);
    expect((await upload('hrd', { employeeId: '00000000-0000-4000-8000-000000000000', jenis: 'IZIN', dataUrl: pdf() })).status).toBe(400);
    expect((await upload('staffLain', { employeeId: anggito, jenis: 'IZIN', dataUrl: pdf() })).status).toBe(403);
    expect((await upload('bendahara', { employeeId: anggito, jenis: 'IZIN', dataUrl: pdf() })).status).toBe(403);
    const res = await upload('hrd', { employeeId: anggito, jenis: 'IZIN', fileName: 'surat izin anggito.pdf', dataUrl: pdf('izin') });
    expect(res.status).toBe(201);
    expect(res.body.data.bukti).toHaveLength(1);
    const b = res.body.data.bukti[0];
    expect(b).toMatchObject({ employeeId: anggito, nama: names.a, jenis: 'IZIN', fileName: 'surat izin anggito.pdf', mimeType: 'application/pdf' });
    expect(await prisma.auditLog.count({ where: { entityId: hId, action: 'HONORARIUM_BUKTI_UPLOADED' } })).toBe(1);
    const open = (k: string, id = b.id) => request(app).get(url(`/${hId}/bukti/${id}`)).set(as(k));
    const own = await open('hrd');
    expect(own.status).toBe(200);
    expect(own.headers['content-type']).toContain('application/pdf');
    expect(own.headers['x-content-type-options']).toBe('nosniff');
    expect((await open('fm')).status).toBe(200);
    expect((await open('staffLain')).status).toBe(403);
    expect((await open('hrd', '00000000-0000-4000-8000-000000000000')).status).toBe(404);
    // Hapus lalu unggah lagi: tercatat di riwayat dan audit.
    expect((await request(app).delete(url(`/${hId}/bukti/${b.id}`)).set(as('staffLain'))).status).toBe(403);
    const del = await request(app).delete(url(`/${hId}/bukti/${b.id}`)).set(as('hrd'));
    expect(del.status).toBe(200);
    expect(del.body.data.bukti).toHaveLength(0);
    expect(await prisma.fileAttachment.count({ where: { id: b.id } })).toBe(0);
    expect(del.body.data.logs.map((l: { aksi: string }) => l.aksi)).toEqual(expect.arrayContaining(['BUKTI_DIUNGGAH', 'BUKTI_DIHAPUS']));
    expect((await upload('hrd', { employeeId: anggito, jenis: 'SAKIT', dataUrl: pdf('sakit') })).status).toBe(201);
  });

  it('HRD mengirim rekap ke Bendahara, Bendahara bisa mengembalikan ke HRD', async () => {
    expect((await request(app).post(url(`/${hId}/ajukan`)).set(as('hrd')).send({})).status).toBe(200);
    expect(await status()).toBe('MENUNGGU_USULAN');
    expect(await prisma.notification.count({ where: { entityId: hId, roleCode: 'BENDAHARA', title: 'Rekap absen honorarium siap diusulkan' } })).toBe(1);
    // Setelah dikirim, bukti tidak bisa diubah lagi.
    expect((await request(app).post(url(`/${hId}/bukti`)).set(as('hrd')).send({ employeeId: employeeIds[2], jenis: 'IZIN', dataUrl: pdf() })).status).toBe(409);
    // Bendahara mendapat bahan usulan: pilihan pos gaji bulanan saja, dengan saran.
    const d = await request(app).get(url(`/${hId}`)).set(as('bendahara'));
    expect(d.body.data.actions.canUsulan).toBe(true);
    expect(d.body.data.usulan.combos).toHaveLength(2);
    expect(d.body.data.usulan.kurang).toHaveLength(2);
    const posIds = d.body.data.usulan.pos.map((p: { id: string }) => p.id);
    expect(posIds).toEqual(expect.arrayContaining([pos.gm, pos.karyawan, pos.bpjs, pos.kecil]));
    expect(posIds).not.toContain(pos.narasumber);
    expect(posIds).not.toContain(pos.sewaBpjs);
    // HRD tidak bisa mengusulkan, Bendahara wajib menulis alasan saat mengembalikan.
    expect((await request(app).put(url(`/${hId}/usulan`)).set(as('hrd')).send({ pembebanan: pembebanan() })).status).toBe(403);
    expect((await request(app).post(url(`/${hId}/kembalikan`)).set(as('bendahara')).send({ catatan: 'ok' })).status).toBe(400);
    const back = await request(app).post(url(`/${hId}/kembalikan`)).set(as('bendahara')).send({ catatan: 'Absen Syah tanggal 3 belum ada' });
    expect(back.status).toBe(200);
    expect(await status()).toBe('DIREVISI');
    const hrd = await request(app).get(url(`/${hId}`)).set(as('hrd'));
    expect(hrd.body.data).toMatchObject({ status: 'DIREVISI', revisiNote: 'Absen Syah tanggal 3 belum ada' });
    expect(hrd.body.data.actions).toMatchObject({ canEdit: true, canAjukan: true, canBukti: true });
    expect((await request(app).put(url(`/${hId}`)).set(as('hrd')).send({})).status).toBe(200);
    expect((await request(app).post(url(`/${hId}/ajukan`)).set(as('hrd')).send({})).status).toBe(200);
    expect(await status()).toBe('MENUNGGU_USULAN');
  });

  it('Bendahara memilih pos (dicek ketat) lalu mengusulkan ke Manager Keuangan', async () => {
    // Pos bukan gaji bulanan, atau pos BPJS dipakai untuk honor, ditolak meski dikirim langsung ke API.
    const salahPos = await request(app)
      .put(url(`/${hId}/usulan`))
      .set(as('bendahara'))
      .send({
        pembebanan: [
          { unitId: pusatId, kelompok: 'KARYAWAN', honorLineId: pos.narasumber, bpjsLineId: pos.sewaBpjs },
          { unitId: pusatId, kelompok: 'GM_MANAGER', honorLineId: pos.bpjs, bpjsLineId: pos.bpjs },
        ],
      });
    expect([salahPos.status, salahPos.body.error?.code]).toEqual([400, 'HONORARIUM_INVALID']);
    expect(salahPos.body.error.message).toContain('Honorarium Narasumber Kegiatan Tes bukan pos honorarium pegawai.');
    expect(salahPos.body.error.message).toContain('Jasa Sewa Sistem dan Biaya Jasa Perizinan BPJS Tes bukan pos iuran BPJS.');
    expect(salahPos.body.error.message).toContain('Honorarium BPJS Karyawan semua level bukan pos honorarium pegawai.');
    // Pilihan boleh disimpan sebagian, tapi usulan butuh semua pos.
    const sebagian = await request(app).put(url(`/${hId}/usulan`)).set(as('bendahara')).send({ pembebanan: [pembebanan()[0]] });
    expect(sebagian.status).toBe(200);
    expect(sebagian.body.data.usulan.kurang.join(' ')).toContain('General Manager dan Manager');
    expect(sebagian.body.data.usulan.combos.find((c: { kelompok: string }) => c.kelompok === 'KARYAWAN').pilihan).toEqual({ honorLineId: pos.karyawan, bpjsLineId: pos.bpjs });
    const kurang = await request(app).post(url(`/${hId}/usulkan`)).set(as('bendahara')).send({ pembebanan: [pembebanan()[0]] });
    expect([kurang.status, kurang.body.error?.code]).toEqual([400, 'HONORARIUM_INVALID']);
    expect((await request(app).post(url(`/${hId}/usulkan`)).set(as('hrd')).send({ pembebanan: pembebanan() })).status).toBe(403);
    expect((await request(app).post(url(`/${hId}/usulkan`)).set(as('bendahara')).send({ pembebanan: pembebanan(), totalBersih: '1' })).status).toBe(400);
    const res = await request(app).post(url(`/${hId}/usulkan`)).set(as('bendahara')).send({ pembebanan: pembebanan() });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'DIAJUKAN', usulanByName: 'Tes bendahara HNR', totalBersih: 16310000 });
    expect(res.body.data.posBeban.map((p: { lineId: string }) => p.lineId).sort()).toEqual([pos.gm, pos.karyawan, pos.bpjs].sort());
    expect(await prisma.notification.count({ where: { entityId: hId, roleCode: 'FINANCE_MANAGER', title: 'Usulan gaji perlu diverifikasi' } })).toBe(1);
  });

  it('Manager Keuangan mengembalikan ke Bendahara, Bendahara mengusulkan ulang', async () => {
    expect((await request(app).post(url(`/${hId}/verifikasi`)).set(as('gm')).send({ keputusan: 'REVISI', catatan: 'Cek lagi absennya' })).status).toBe(403);
    expect((await request(app).post(url(`/${hId}/verifikasi`)).set(as('fm')).send({ keputusan: 'TOLAK', catatan: 'Tidak bisa' })).status).toBe(400);
    expect((await request(app).post(url(`/${hId}/verifikasi`)).set(as('fm')).send({ keputusan: 'REVISI' })).status).toBe(400);
    expect((await request(app).post(url(`/${hId}/verifikasi`)).set(as('fm')).send({ keputusan: 'REVISI', catatan: 'Pos BPJS Syah dicek lagi' })).status).toBe(200);
    expect(await status()).toBe('PERLU_KOREKSI');
    expect(await prisma.notification.count({ where: { entityId: hId, roleCode: 'BENDAHARA', title: 'Usulan gaji perlu dikoreksi' } })).toBe(1);
    // Catatan antarbagian keuangan tidak ditampilkan ke HRD.
    const hrd = await request(app).get(url(`/${hId}`)).set(as('hrd'));
    expect(hrd.body.data.revisiNote).toBeNull();
    expect(hrd.body.data.logs.find((l: { aksi: string }) => l.aksi === 'KOREKSI_MK').catatan).toBeNull();
    const res = await request(app).post(url(`/${hId}/usulkan`)).set(as('bendahara')).send({ pembebanan: pembebanan() });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('DIAJUKAN');
    expect(res.body.data.logs.slice(-1)[0].label).toBe('Mengusulkan ulang setelah koreksi');
  });

  it('Manager Keuangan memverifikasi dan mengesahkan sekaligus, PPh 21 disesuaikan, dana dipesan', async () => {
    const before = await unitFunds(prisma, budgetId);
    const d = await request(app).get(url(`/${hId}`)).set(as('fm'));
    const fauzi = d.body.data.lines.find((l: { nama: string }) => l.nama === names.f);
    expect((await request(app).post(url(`/${hId}/verifikasi`)).set(as('fm')).send({ keputusan: 'SETUJUI', pph21: [{ lineId: fauzi.id, pph21: '-1' }] })).status).toBe(400);
    const res = await request(app).post(url(`/${hId}/verifikasi`)).set(as('fm')).send({ keputusan: 'SETUJUI', nomor: 'PNG/HNR/TES/01', pph21: [{ lineId: fauzi.id, pph21: '100000' }] });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'MENUNGGU_GM', totalPph21: 840000, totalBersih: 16360000, pengesahanNo: 'PNG/HNR/TES/01', pengesahanByName: 'Tes fm HNR', mkApprovedByName: 'Tes fm HNR' });
    const after = await unitFunds(prisma, budgetId);
    expect(after.reserved - before.reserved).toBe(19336000n * 100n); // bruto 17,8 jt + BPJS PMO 1,536 jt, dalam sen
  });

  it('GM PMO meminta koreksi ke Bendahara (pesanan dana dilepas), lalu ACC setelah diusulkan ulang', async () => {
    const reserved = (await unitFunds(prisma, budgetId)).reserved;
    expect((await request(app).post(url(`/${hId}/sahkan`)).set(as('fm')).send({ keputusan: 'SAHKAN' })).status).toBe(403);
    expect((await request(app).post(url(`/${hId}/sahkan`)).set(as('gm')).send({ keputusan: 'KEMBALIKAN', catatan: 'Coba kembalikan' })).status).toBe(400);
    expect((await request(app).post(url(`/${hId}/sahkan`)).set(as('gm')).send({ keputusan: 'KOREKSI' })).status).toBe(400);
    const koreksi = await request(app).post(url(`/${hId}/sahkan`)).set(as('gm')).send({ keputusan: 'KOREKSI', catatan: 'Gaji Syah bulan ini belum sesuai kontrak baru' });
    expect(koreksi.status).toBe(200);
    // Pengesahan lama gugur begitu GM meminta koreksi.
    expect(koreksi.body.data).toMatchObject({ status: 'PERLU_KOREKSI', pengesahanNo: null, mkApprovedByName: null, revisiNote: 'Gaji Syah bulan ini belum sesuai kontrak baru' });
    expect(reserved - (await unitFunds(prisma, budgetId)).reserved).toBe(19336000n * 100n);
    expect(await prisma.notification.count({ where: { entityId: hId, roleCode: 'BENDAHARA', title: 'GM PMO meminta koreksi honorarium' } })).toBe(1);
    // Usulan ulang tanpa hitung ulang: PPh 21 hasil penyesuaian tetap, pengesahan lama tidak berlaku lagi.
    const ulang = await request(app).post(url(`/${hId}/usulkan`)).set(as('bendahara')).send({ pembebanan: pembebanan() });
    expect(ulang.body.data).toMatchObject({ status: 'DIAJUKAN', totalPph21: 840000, pengesahanNo: null, mkApprovedByName: null });
    const sah = await request(app).post(url(`/${hId}/verifikasi`)).set(as('fm')).send({ keputusan: 'SETUJUI' });
    expect(sah.body.data).toMatchObject({ status: 'MENUNGGU_GM', pengesahanNo: `PNG-HNR-${fiscalYear}-11`, totalBersih: 16360000 });
    expect((await request(app).post(url(`/${hId}/sahkan`)).set(as('gm')).send({ keputusan: 'SAHKAN' })).status).toBe(200);
    expect(await status()).toBe('MENUNGGU_PEMBAYARAN');
    const b = await prisma.budget.findUniqueOrThrow({ where: { id: budgetId } });
    expect(Number(b.totalCommitted)).toBe(19336000);
    expect((await unitFunds(prisma, budgetId)).reserved).toBe(0n);
    expect(await prisma.notification.count({ where: { entityId: hId, roleCode: 'BENDAHARA', title: 'Honorarium siap dibayar', isRead: false } })).toBe(1);
  });

  it('Bendahara mencatat pembayaran lalu langsung ke Pajak: nominal, rekening, jurnal seimbang', async () => {
    const body = { bankAccountId: bank.A, paidAt: `${payYear}-03-15`, paymentRef: 'BKK-HNR-01', amount: '16360000' };
    expect((await request(app).post(url(`/${hId}/bayar`)).set(as('hrd')).send(body)).status).toBe(403);
    expect((await request(app).post(url(`/${hId}/bayar`)).set(as('bendahara')).send({ ...body, amount: '16310000' })).status).toBe(409);
    expect((await request(app).post(url(`/${hId}/bayar`)).set(as('bendahara')).send({ ...body, bankAccountId: bank.B })).status).toBe(400);
    expect((await request(app).post(url(`/${hId}/bayar`)).set(as('bendahara')).send({ ...body, paidAt: '2999-01-01' })).status).toBe(400);
    await prisma.fiscalPeriod.update({ where: { id: periodIds[1] }, data: { status: 'OPEN', isClosed: false } });
    const res = await request(app).post(url(`/${hId}/bayar`)).set(as('bendahara')).send(body);
    await prisma.fiscalPeriod.update({ where: { id: periodIds[1] }, data: { status: 'CLOSED', isClosed: true } });
    expect(res.status).toBe(200);
    // Tidak ada rekonsiliasi terpisah (rapat 22 Des 2026).
    expect(res.body.data.status).toBe('MENUNGGU_PAJAK');
    expect(await prisma.notification.count({ where: { entityId: hId, roleCode: 'TAX_OFFICER', title: 'PPh 21 honorarium perlu disetor' } })).toBe(1);
    const j = await prisma.journalEntry.findFirstOrThrow({ where: { sourceId: hId }, include: { lines: true } });
    const debit = j.lines.reduce((s, l) => s + Number(l.debit), 0);
    const credit = j.lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(debit).toBe(credit);
    expect(debit).toBe(19336000);
    expect(Number(j.lines.find((l) => l.accountCode === utangCoa[0])!.credit)).toBe(840000);
    expect(Number(j.lines.find((l) => l.accountCode === utangCoa[1])!.credit)).toBe(2136000);
    const b = await prisma.budget.findUniqueOrThrow({ where: { id: budgetId } });
    expect(Number(b.totalCommitted)).toBe(0);
    expect(Number(b.totalActual)).toBe(19336000);
  });

  it('tim Pajak mencatat bukti setor dan bukti potong PPh 21', async () => {
    const body = { tanggalSetor: `${payYear}-04-10`, ntpn: 'ABCD1234EFGH5678', nomorBuktiPotong: 'BP-21-001' };
    expect((await request(app).post(url(`/${hId}/pajak`)).set(as('fm')).send(body)).status).toBe(403);
    expect((await request(app).post(url(`/${hId}/pajak`)).set(as('auditor')).send(body)).status).toBe(403);
    expect((await request(app).post(url(`/${hId}/pajak`)).set(as('pajak')).send({ ...body, ntpn: '123' })).status).toBe(400);
    const res = await request(app).post(url(`/${hId}/pajak`)).set(as('pajak')).send(body);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'SELESAI', pajakNtpn: 'ABCD1234EFGH5678' });
    expect(res.body.data.logs.map((l: { aksi: string }) => l.aksi)).toContain('PAJAK');
    expect(await prisma.auditLog.count({ where: { entityId: hId, action: 'HONORARIUM_PAJAK' } })).toBe(1);
    expect((await request(app).post(url(`/${hId}/pajak`)).set(as('pajak')).send(body)).status).toBe(409);
  });

  it('sampai selesai pun HRD hanya melihat absen, status, dan riwayat tanpa nominal', async () => {
    const res = await request(app).get(url(`/${hId}`)).set(as('hrd'));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'SELESAI', lihatNominal: false, paidAt: `${payYear}-03-15`, jurnal: [], posBeban: [], payment: null });
    expectTanpaNominal(res.body.data);
    expect(res.body.data).not.toHaveProperty('pajakNtpn');
    const bayar = res.body.data.logs.find((l: { aksi: string }) => l.aksi === 'DIBAYAR');
    expect(bayar.detail).toBeNull();
    expect(res.body.data.logs.find((l: { aksi: string }) => l.aksi === 'KOREKSI_GM').catatan).toBeNull();
    expect(res.body.data.bukti).toHaveLength(1);
  });

  it('draf bisa dihapus bersama buktinya; pembuat yang juga Bendahara tidak bisa mengusulkan sendiri; pagu kecil ditolak', async () => {
    const file = await absenFile([{ nama: names.a, hadir: () => 'H' }, { nama: names.s, hadir: () => 'H' }, { nama: names.f, hadir: () => 'H' }], fiscalYear, 12);
    const draf = await request(app).post(url()).set(as('hrdGanda')).send({ periodYear: fiscalYear, periodMonth: 12, files: [file] });
    expect(draf.status).toBe(201);
    hIds.push(draf.body.data.id);
    const up = await request(app).post(url(`/${draf.body.data.id}/bukti`)).set(as('hrdGanda')).send({ employeeId: employeeIds[0], jenis: 'SAKIT', dataUrl: pdf() });
    expect(up.status).toBe(201);
    const buktiId = up.body.data.bukti[0].id;
    expect((await request(app).delete(url(`/${draf.body.data.id}`)).set(as('staffLain'))).status).toBe(403);
    expect((await request(app).delete(url(`/${draf.body.data.id}`)).set(as('hrdGanda'))).status).toBe(200);
    expect(await prisma.fileAttachment.count({ where: { id: buktiId } })).toBe(0);

    const res = await request(app).post(url()).set(as('hrdGanda')).send({ periodYear: fiscalYear, periodMonth: 12, files: [file] });
    expect(res.status).toBe(201);
    const id = res.body.data.id as string;
    hIds.push(id);
    expect((await request(app).post(url(`/${id}/ajukan`)).set(as('hrdGanda')).send({})).status).toBe(200);
    const kecil = [
      { unitId: pusatId, kelompok: 'KARYAWAN', honorLineId: pos.kecil, bpjsLineId: pos.bpjs },
      { unitId: pusatId, kelompok: 'GM_MANAGER', honorLineId: pos.gm, bpjsLineId: pos.bpjs },
    ];
    // Pembuat rekap memegang izin Bendahara: tetap tidak boleh mengusulkan rekapnya sendiri.
    expect((await request(app).put(url(`/${id}/usulan`)).set(as('hrdGanda')).send({ pembebanan: kecil })).status).toBe(403);
    expect((await request(app).post(url(`/${id}/usulkan`)).set(as('hrdGanda')).send({ pembebanan: kecil })).status).toBe(403);
    const simpan = await request(app).put(url(`/${id}/usulan`)).set(as('bendahara')).send({ pembebanan: kecil });
    expect(simpan.status).toBe(200);
    expect(simpan.body.data.problems.join(' ')).toContain('pagu kecil');
    const usul = await request(app).post(url(`/${id}/usulkan`)).set(as('bendahara')).send({ pembebanan: kecil });
    expect([usul.status, usul.body.error?.code]).toEqual([409, 'HONORARIUM_EXCEEDS_FUNDS']);
    expect(await status(id)).toBe('MENUNGGU_USULAN');
    // Setelah dikirim ke Bendahara, rekap tidak bisa dihapus.
    expect((await request(app).delete(url(`/${id}`)).set(as('hrdGanda'))).status).toBe(409);
  });

  it('BPJS Kesehatan dan JP memakai batas upah (angka dari Komponen Perhitungan BPJS PMO UTama 2026)', () => {
    const param = { minHadir: 20, pembagiHari: 30, pajakPersen: '5.00', bpjsKesPmo: '4.00', bpjsKesKaryawan: '1.00', jhtPmo: '3.70', jhtKaryawan: '2.00', jpPmo: '2.00', jpKaryawan: '1.00', jkkJkmPmo: '0.54', batasUpahKes: '12000000.00', batasUpahJp: '11086300.00' };
    const gm = { id: 'x', fullName: 'Contoh GM', absenName: null, businessUnitId: null, unitLabel: '-', jabatan: 'General Manager', kelompok: 'GM_MANAGER', gaji: '50000000.00', joinDate: '2000-01-01', exitDate: null, ikutBpjs: true, noKontrak: 'K-1', kontrakAkhir: null };
    const rekap = { hariKerja: 21, hadir: 21, izin: 0, sakit: 0, cuti: 0, alpa: 0, scanTidakLengkap: 0, telatMenit: 0, hariPertama: null };
    const l = hitungBaris(gm, rekap, param, 2026, 11);
    // Kes dari 12 juta. TK perusahaan = JHT 1.850.000 + JKK/JKM 270.000 + JP dari 11.086.300 = 221.726.
    expect(Number(l.bpjsKesPmo)).toBe(480000);
    expect(Number(l.bpjsKesKaryawan)).toBe(120000);
    expect(Number(l.bpjsPmo) - Number(l.bpjsKesPmo)).toBe(2341726);
    expect(Number(l.bpjsKaryawan) - Number(l.bpjsKesKaryawan)).toBe(1110863);
    expect(Number(l.bpjsPmo)).toBe(2821726);
    expect(Number(l.bpjsKaryawan)).toBe(1230863);
    // Gaji di bawah batas tidak berubah; pengajuan lama tanpa batas tetap dihitung dari gaji penuh.
    const kecil = hitungBaris({ ...gm, gaji: '6000000.00' }, rekap, param, 2026, 11);
    expect(Number(kecil.bpjsPmo)).toBe(614400);
    const { batasUpahKes: _k, batasUpahJp: _j, ...tanpaBatas } = param;
    expect(Number(hitungBaris(gm, rekap, tanpaBatas, 2026, 11).bpjsKesPmo)).toBe(2000000);
  });

  it('BPJS Kesehatan gaji di bawah UMK dihitung dari UMK Tangsel (Simulasi Hitungan BPJS Kesehatan, HRD Des 2026)', () => {
    const param = { minHadir: 20, pembagiHari: 30, pajakPersen: '5.00', bpjsKesPmo: '4.00', bpjsKesKaryawan: '1.00', jhtPmo: '3.70', jhtKaryawan: '2.00', jpPmo: '2.00', jpKaryawan: '1.00', jkkJkmPmo: '0.54', batasUpahKes: '12000000.00', batasUpahJp: '11086300.00', upahMinKes: '5556970.00' };
    const staf = { id: 'y', fullName: 'Contoh Staf', absenName: null, businessUnitId: null, unitLabel: '-', jabatan: 'Staf', kelompok: 'KARYAWAN', gaji: '5300000.00', joinDate: '2000-01-01', exitDate: null, ikutBpjs: true, noKontrak: 'K-2', kontrakAkhir: null };
    const rekap = { hariKerja: 21, hadir: 21, izin: 0, sakit: 0, cuti: 0, alpa: 0, scanTidakLengkap: 0, telatMenit: 0, hariPertama: null };
    const l = hitungBaris(staf, rekap, param, 2026, 12);
    // Kes dari 5.556.970: PMO 4% = 222.278,8 dan karyawan 1% = 55.569,7, dibulatkan ke rupiah.
    expect(Number(l.bpjsKesPmo)).toBe(222279);
    expect(Number(l.bpjsKesKaryawan)).toBe(55570);
    // JHT dan JP tetap dari gaji 5,3 juta: 2% + 1% = 159.000. PPh 5% = 265.000.
    expect(Number(l.bpjsKaryawan)).toBe(55570 + 159000);
    expect(Number(l.bersih)).toBe(5300000 - 265000 - 55570 - 159000);
    // Gaji di atas batas atas tetap dari 12 juta; tidak ikut BPJS tetap 0; pengajuan lama tanpa UMK dari gaji.
    expect(Number(hitungBaris({ ...staf, gaji: '15000000.00' }, rekap, param, 2026, 12).bpjsKesPmo)).toBe(480000);
    expect(Number(hitungBaris({ ...staf, ikutBpjs: false }, rekap, param, 2026, 12).bpjsKesKaryawan)).toBe(0);
    const { upahMinKes: _u, ...tanpaUmk } = param;
    expect(Number(hitungBaris(staf, rekap, tanpaUmk, 2026, 12).bpjsKesPmo)).toBe(212000);
  });

  it('saran pasangan nama absen tidak menebak dari satu kata yang sama', () => {
    const param = { minHadir: 20, pembagiHari: 30, pajakPersen: '5.00', bpjsKesPmo: '4.00', bpjsKesKaryawan: '1.00', jhtPmo: '3.70', jhtKaryawan: '2.00', jpPmo: '2.00', jpKaryawan: '1.00', jkkJkmPmo: '0.54' };
    const emp = (id: string, fullName: string) => ({ id, fullName, absenName: null, businessUnitId: null, unitLabel: '-', jabatan: '-', kelompok: 'KARYAWAN', gaji: '5000000.00', joinDate: '2000-01-01', exitDate: null, ikutBpjs: true, noKontrak: 'K', kontrakAkhir: null });
    const employees = [emp('nadia', 'Nadia Putri Amanda, S.Par.'), emp('arya', 'Arya Dimas Prasetya, S.Kom.'), emp('fauzi', 'Fauzi Ihsan Anshori')];
    const row = (nama: string) => ({ nama, tanggal: '2026-11-02', hari: 'Senin', jadwal: '', jenisHari: 'Kerja', scanMasuk: '07:30', scanKeluar: '17:00', jamKerja: '', telat: 0, kurangJam: 0, lebihJam: 0, tidakMasuk: 0, tidakSesuaiJadwal: 0, scanTidakLengkap: 0, keterangan: '' });
    const r = hitungHonorarium({ year: 2026, month: 11, employees, rows: ['Putri Tria Rahmah', 'Dimas Saputra', 'Fauzi Ihsan A.'].map(row), param });
    expect(r.unmatched).toEqual([
      { nama: 'Putri Tria Rahmah', saranEmployeeId: null },
      { nama: 'Dimas Saputra', saranEmployeeId: null },
      { nama: 'Fauzi Ihsan A.', saranEmployeeId: 'fauzi' },
    ]);
    // Dua karyawan memakai nama yang sama: hanya error kalau nama itu ada di file absen.
    const dobel = [...employees, { ...emp('lain', 'Orang Lain'), absenName: 'Nadia Putri Amanda' }];
    expect(hitungHonorarium({ year: 2026, month: 11, employees: dobel, rows: [row('Fauzi Ihsan Anshori')], param }).errors).toEqual([]);
    expect(hitungHonorarium({ year: 2026, month: 11, employees: dobel, rows: [row('Nadia Putri Amanda')], param }).errors[0]).toContain('dipakai dua karyawan');
  });
});
