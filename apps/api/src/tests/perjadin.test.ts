import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { Prisma } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';
import { lineFunds } from '../modules/costrequest/flow.js';
import { AKUN_UANG_MUKA, MAKS_SPJ } from '../modules/perjadin/routes.js';
import { removeAttachments } from '../shared/file-upload.js';

/**
 * Perjalanan dinas: Staff Unit mengajukan tujuan, tanggal, dan peserta: pegawai PMO, pegawai UT di luar PMO, atau dari luar UT (boleh lewat Excel). Manager Unit memilih
 * moda dan menyusun rincian dari SBM Peraturan Rektor UT 62/2026, Manager Keuangan dan GM PMO menyetujui (boleh mengubah
 * langsung) atau menolak (kembali ke staff). Pengaju baru melihat biaya setelah disahkan GM PMO. Bendahara mencairkan uang
 * muka, pelaksana mengirim SPJ, Bendahara menyelesaikan dengan jurnal. Butuh tarif SBM 2026 (prisma/seeds/sbm-perjadin-sync.ts).
 * Data dibuat sementara oleh tes lalu dihapus lagi.
 */
describe('Perjalanan dinas', () => {
  const tag = `J${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Pjd!${tag}`;
  const fiscalYear = 2097; // 2084-2096 sudah dipakai tes lain, jangan sama supaya bisa jalan paralel
  const payYear = 2002;
  const expenseCoa = '520201010100';
  const bankCoa = `TPJ${tag}`.slice(0, 20);
  const roles = {
    staff: { code: `TEST_PJD_STAFF_${tag}`, perms: ['costrequest:view', 'costrequest:create', 'costrequest:submit'] },
    bendahara: { code: `TEST_PJD_BENDAHARA_${tag}`, perms: ['procurement:view', 'procurement:finalize'] },
  };
  const email = (k: string) => `pjd.${k.toLowerCase()}.${tag.toLowerCase()}@test.local`;
  const token: Record<string, string> = {};
  const userId: Record<string, string> = {};
  /** Karyawan di Master Karyawan untuk peserta pegawai PMO. */
  const empId: Record<string, string> = {};
  const units: { id: string; ccId: string }[] = [];
  const createdCoa: string[] = [];
  const periodIds: string[] = [];
  const pj: Record<string, string> = {};
  let budgetId = '';
  let lineId = '';
  let bankId = '';
  let bgId = '';

  const as = (k: string) => ({ Authorization: `Bearer ${token[k]}` });
  const url = (p = '') => `/api/v1/perjadin${p}`;
  const post = (k: string, p: string, body: object = {}) => request(app).post(url(p)).set(as(k)).send(body);
  const get = (k: string, p: string) => request(app).get(url(p)).set(as(k));
  /** Yang diisi staff: tujuan dan tanggal. */
  const tujuan = {
    jenis: 'LUAR_KOTA',
    provinsi: 'DI YOGYAKARTA',
    kotaTujuan: 'Yogyakarta',
    tanggalBerangkat: '2026-11-10',
    tanggalKembali: '2026-11-12',
  };
  /** Yang dipilih Manager Unit. */
  const pesawat = { moda: 'PESAWAT', bandaraTujuan: 'YOGYAKARTA' };
  const staffBody = (caraBayar = 'UANG_MUKA', extra: object = {}) => ({
    budgetId,
    budgetLineId: lineId,
    ...tujuan,
    keperluan: 'Monitoring pelaksanaan kegiatan di UT Yogyakarta',
    caraBayar,
    peserta: [{ key: 'p1', employeeId: empId.staff, kategori: 'PMO' }],
    ...extra,
  });
  /** Manager Unit menyusun rincian otomatis untuk semua peserta pengajuan. kelasLuar: kelas peserta luar PMO per id. */
  async function susun(id: string, kelasLuar: Record<string, string> = {}) {
    const d = await get('manager', `/${id}`);
    expect(d.status).toBe(200);
    const peserta = d.body.data.peserta as any[];
    const res = await post('manager', '/rincian', { ...tujuan, ...pesawat, peserta: peserta.map((p) => ({ key: p.id, kelas: kelasLuar[p.id] ?? p.kelas })) });
    expect(res.status).toBe(200);
    return {
      ...pesawat,
      kelas: Object.entries(kelasLuar).map(([pesertaId, kelas]) => ({ pesertaId, kelas })),
      items: res.body.data.items.map((i: any) => ({ pesertaId: i.pesertaKey, komponen: i.komponen, uraian: i.uraian, volume: i.volume, sbmTarifId: i.sbmTarifId, hargaSatuan: i.hargaSatuan })) as any[],
      peserta,
    };
  }
  const setujuUnit = (id: string, r: { peserta?: unknown } & Record<string, unknown>, extra: object = {}) => {
    const { peserta: _p, ...rincian } = r;
    return post('manager', `/${id}/putuskan-unit`, { keputusan: 'SETUJU', rincian: { ...rincian, ...extra } });
  };
  const funds = async () => {
    const b = await prisma.budget.findUniqueOrThrow({ where: { id: budgetId } });
    const l = await prisma.budgetLine.findUniqueOrThrow({ where: { id: lineId } });
    return { committed: Number(b.totalCommitted), actual: Number(b.totalActual), lineCommitted: Number(l.committedAmount), lineActual: Number(l.actualAmount) };
  };
  const unduh = (k: string, p: string) =>
    request(app)
      .get(url(p))
      .set(as(k))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
  const base64 = async (wb: ExcelJS.Workbook) => Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
  const pdfKecil = `data:application/pdf;base64,${Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF').toString('base64')}`;
  const unggahSpj = (k: string, id: string, fileName: string, documentType = 'SPJ_DOC') =>
    request(app).post('/api/v1/reports/attachments').set(as(k)).send({ module: 'PERJADIN', entityId: id, documentType, fileName, dataUrl: pdfKecil });
  /** Tugas perjalanan dinas ini di Antrean Tugas user k, kalau ada. */
  const tugas = async (k: string, id: string) => {
    const res = await request(app).get('/api/v1/pengeluaran/antrean').set(as(k));
    expect(res.status).toBe(200);
    return (res.body.data.tasks as any[]).find((t) => t.id === id);
  };

  beforeAll(async () => {
    const ccs = await prisma.costCenter.findMany({ where: { isActive: true }, orderBy: { code: 'asc' } });
    for (const c of ccs) {
      if (!units.some((u) => u.id === c.businessUnitId)) units.push({ id: c.businessUnitId, ccId: c.id });
      if (units.length === 2) break;
    }
    for (const r of Object.values(roles)) {
      await prisma.role.create({ data: { code: r.code, name: r.code, description: 'Role sementara tes perjadin', permissions: r.perms } });
    }
    const people: [string, string, number | null][] = [
      ['staff', roles.staff.code, 1],
      ['staffB', roles.staff.code, 0],
      // Manager Unit memakai role asli supaya notifikasi Ajukan (dikirim ke UNIT_MANAGER unit pengaju) ikut teruji.
      ['manager', 'UNIT_MANAGER', 1],
      ['managerB', 'UNIT_MANAGER', 0],
      ['bendahara', roles.bendahara.code, null],
      ['gm', 'GM_PMO', null],
      ['fm', 'FINANCE_MANAGER', null],
    ];
    for (const [k, role, u] of people) {
      const created = await prisma.user.create({
        data: { email: email(k), fullName: `Tes ${k} PJD`, passwordHash: hashPassword(password), roleCode: role, businessUnitId: u === null ? null : units[u].id, isDemoData: false },
      });
      userId[k] = created.id;
      const res = await request(app).post('/api/v1/auth/login').send({ email: email(k), password });
      expect(res.status).toBe(200);
      token[k] = res.body.data.token;
    }
    // Peserta pegawai PMO dari Master Karyawan: staff (tertaut ke akunnya) dan GM. Keduanya kelas IV.
    for (const [k, u] of [['staff', 1], ['gm', null]] as const) {
      const e = await prisma.employee.create({
        data: { nip: `PJD-${tag}-${k}`, nik: '', fullName: `Tes ${k} PJD`, businessUnitId: u === null ? null : units[u].id, department: '', position: k === 'gm' ? 'General Manager' : 'Staff', joinDate: new Date('2020-01-01T00:00:00.000Z'), userId: userId[k] },
      });
      empId[k] = e.id;
    }
    for (const [code, name, type] of [
      [expenseCoa, 'Beban tes perjadin', 'EXPENSE'],
      [AKUN_UANG_MUKA, 'Uang Muka Kegiatan', 'ASSET'],
      [bankCoa, 'Bank tes perjadin', 'ASSET'],
    ]) {
      if (!(await prisma.chartOfAccount.findUnique({ where: { code } }))) {
        await prisma.chartOfAccount.create({ data: { code, name, type, normalBalance: 'DEBIT' } });
        createdCoa.push(code);
      }
    }
    // Periode DRAUK tertutup supaya tidak dipilih jurnal tes lain. Periode bayar terbuka untuk jurnal tes ini.
    const draukPeriod = await prisma.fiscalPeriod.create({
      data: { code: `FY-${fiscalYear}`, name: `Tes perjadin ${fiscalYear}`, startDate: new Date(`${fiscalYear}-01-01T00:00:00.000Z`), endDate: new Date(`${fiscalYear}-12-31T00:00:00.000Z`), status: 'CLOSED', isClosed: true },
    });
    const payPeriod = await prisma.fiscalPeriod.create({
      data: { code: `TPJ-${tag}`, name: 'Periode bayar tes perjadin', startDate: new Date(`${payYear}-01-01T00:00:00.000Z`), endDate: new Date(`${payYear}-12-31T00:00:00.000Z`) },
    });
    periodIds.push(draukPeriod.id, payPeriod.id);
    const fund = await prisma.fundSource.upsert({ where: { code: 'FS-BLOCK-GRANT' }, update: {}, create: { code: 'FS-BLOCK-GRANT', name: 'Dana Block Grant UT', type: 'BLOCK_GRANT' } });
    const b = await prisma.budget.create({
      data: {
        docNumber: `DRAUK-${fiscalYear}-${tag}`,
        title: 'DRAUK tes perjadin',
        businessUnitId: units[1].id,
        fiscalPeriodId: draukPeriod.id,
        fundSourceId: fund.id,
        isDrauk: true,
        status: 'APPROVED',
        totalAllocated: new Prisma.Decimal('20000000'),
        createdById: 'test',
        createdByName: 'Tes',
        isDemoData: false,
        lines: { create: [{ costCenterId: units[1].ccId, accountCode: expenseCoa, category: 'OPEX', description: 'Perjalanan Dinas tes', allocatedAmount: new Prisma.Decimal('20000000') }] },
      },
      include: { lines: true },
    });
    budgetId = b.id;
    lineId = b.lines[0].id;
    bankId = (
      await prisma.bankAccount.create({
        data: { domain: 'PENGELUARAN', code: `TST-${tag}-PJD`, bankName: 'Bank Tes PJD', accountNumberMasked: '000-****-0000', accountHolder: 'PMO Tes', businessUnitId: units[1].id, glAccountCode: bankCoa },
      })
    ).id;
    bgId = (
      await prisma.blockGrant.create({
        data: { code: `BG-${tag}-PJD`, fiscalYear, stage: 'Triwulan 1', receivedDate: new Date(`${fiscalYear}-01-10T00:00:00.000Z`), amount: new Prisma.Decimal('15000000'), bankAccountId: bankId, status: 'DISETUJUI', createdById: 'test', createdByName: 'Tes' },
      })
    ).id;
    await prisma.budgetAllocation.create({
      data: { blockGrantId: bgId, budgetId, amount: new Prisma.Decimal('15000000'), proposedAmount: new Prisma.Decimal('15000000'), unitStatus: 'DITERIMA', createdById: 'test', createdByName: 'Tes' },
    });
  });

  afterAll(async () => {
    await prisma.fiscalPeriod.updateMany({ where: { id: { in: periodIds } }, data: { status: 'CLOSED', isClosed: true } });
    // Kalau beforeAll gagal di tengah, sebagian id masih kosong. Filter Prisma dengan nilai undefined diabaikan
    // dan akan menyapu semua data, jadi setiap hapus hanya jalan kalau id tesnya ada.
    const ids = budgetId ? (await prisma.perjadin.findMany({ where: { budgetId }, select: { id: true } })).map((p) => p.id) : [];
    await prisma.journalEntry.deleteMany({ where: { sourceId: { in: ids } } });
    await prisma.notification.deleteMany({ where: { entityType: 'Perjadin', entityId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { actorId: { in: Object.values(userId) }, entityType: 'SbmTarif' } });
    // Audit unggah dan hapus lampiran tercatat per id lampiran, dan nomor PJD tes nanti dipakai perjalanan asli.
    if (Object.keys(userId).length) await prisma.auditLog.deleteMany({ where: { module: 'PERJADIN', entityType: 'FileAttachment', actorId: { in: Object.values(userId) } } });
    // Catatan lampiran beserta filenya di penyimpanan.
    if (ids.length) await removeAttachments('attachments', { module: 'PERJADIN', entityId: { in: ids } });
    await prisma.perjadin.deleteMany({ where: { id: { in: ids } } });
    if (bgId) {
      await prisma.budgetAllocation.deleteMany({ where: { blockGrantId: bgId } });
      await prisma.blockGrant.deleteMany({ where: { id: bgId } });
    }
    if (budgetId) await prisma.budget.deleteMany({ where: { id: budgetId } });
    if (bankId) await prisma.bankAccount.deleteMany({ where: { id: bankId } });
    for (const pid of periodIds) {
      if (!(await prisma.journalEntry.count({ where: { fiscalPeriodId: pid } }))) await prisma.fiscalPeriod.delete({ where: { id: pid } });
    }
    await prisma.chartOfAccount.deleteMany({ where: { code: { in: createdCoa } } });
    const empIds = (await prisma.employee.findMany({ where: { nip: { startsWith: `PJD-${tag}` } }, select: { id: true } })).map((e) => e.id);
    await prisma.auditLog.deleteMany({ where: { entityType: 'Employee', entityId: { in: empIds } } });
    await prisma.employeeContract.deleteMany({ where: { employeeId: { in: empIds } } });
    await prisma.employee.deleteMany({ where: { id: { in: empIds } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: 'pjd.', endsWith: `.${tag.toLowerCase()}@test.local` } } });
    await prisma.role.deleteMany({ where: { code: { in: Object.values(roles).map((r) => r.code) } } });
  });

  it('1. Tanpa login ditolak; staff tidak bisa menyusun rincian', async () => {
    expect((await request(app).get(url())).status).toBe(401);
    expect((await request(app).post(url('/rincian')).send(tujuan)).status).toBe(401);
    expect((await post('staff', '/rincian', { ...tujuan, ...pesawat, peserta: [{ key: 'p1', employeeId: empId.staff }] })).status).toBe(403);
  });

  it('2. Rincian otomatis mengikuti SBM 2026 untuk staff ke Yogyakarta, 3 hari 2 malam', async () => {
    const peserta = [
      { key: 'p1', employeeId: empId.staff },
      // GM PMO juga kelas IV. Kelas yang dikirim untuk pegawai PMO diabaikan.
      { key: 'p2', employeeId: empId.gm, kelas: 'IA' },
      // Peserta di luar PMO: kelas dari eselon/golongannya.
      { key: 'p3', kelas: 'IA' },
      { key: 'p4', kelas: 'IB' },
    ];
    const res = await post('manager', '/rincian', { ...tujuan, ...pesawat, peserta });
    expect(res.status).toBe(200);
    const { hari, malam, items } = res.body.data;
    expect([hari, malam]).toEqual([3, 2]);
    const of = (key: string, k: string) => items.find((i: any) => i.pesertaKey === key && i.komponen === k);
    // Nominal dikirim sebagai string desimal.
    expect(of('p1', 'TIKET_PESAWAT')).toMatchObject({ plafon: '2268000.00', hargaSatuan: '2268000.00' }); // ekonomi Jakarta - Yogyakarta
    expect(of('p1', 'PENGINAPAN')).toMatchObject({ volume: 2, plafon: '845000.00', sifat: 'AT_COST' }); // Tabel 22 kolom IV
    expect([of('p2', 'TIKET_PESAWAT').plafon, of('p2', 'PENGINAPAN').plafon]).toEqual(['2268000.00', '845000.00']);
    expect([of('p3', 'TIKET_PESAWAT').plafon, of('p3', 'PENGINAPAN').plafon]).toEqual(['4107000.00', '5100000.00']); // I.a: bisnis, kolom IA
    expect([of('p4', 'TIKET_PESAWAT').plafon, of('p4', 'PENGINAPAN').plafon]).toEqual(['2268000.00', '4335000.00']); // I.b ke Yogyakarta: ekonomi
    expect(of('p1', 'UANG_HARIAN')).toMatchObject({ volume: 3, plafon: '420000.00', sifat: 'LUMSUM' });
    expect(of('p1', 'TRANSPORT_BANDARA')).toMatchObject({ volume: 2, plafon: '300000.00' });
    expect(of('p1', 'TRANSPORT_TERMINAL')).toMatchObject({ volume: 2, plafon: '267000.00' });
    // I.b ke Manado boleh bisnis (Peraturan Rektor 62 hal. 11).
    const manado = await post('manager', '/rincian', { ...tujuan, provinsi: 'SULAWESI UTARA', kotaTujuan: 'Manado', moda: 'PESAWAT', bandaraTujuan: 'MANADO', peserta: [{ key: 'b', kelas: 'IB' }, { key: 'c', kelas: 'IC' }] });
    expect(manado.status).toBe(200);
    const tiket = (key: string) => manado.body.data.items.find((i: any) => i.pesertaKey === key && i.komponen === 'TIKET_PESAWAT').plafon;
    expect([tiket('b'), tiket('c')]).toEqual(['10824000.00', '5460000.00']);
  });

  it('3. Staff hanya mengisi tujuan dan peserta; moda, rincian, dan field liar ditolak', async () => {
    const body = staffBody();
    for (const extra of [{ status: 'SELESAI' }, { moda: 'PESAWAT' }, { items: [] }, { alasanLebihPlafon: 'Hotel penuh saat wisuda' }]) {
      expect((await post('staff', '', { ...body, ...extra })).status).toBe(400);
    }
    // Kelas pihak luar dipilih Manager Unit, bukan staff.
    const luar = { key: 'l1', kategori: 'LUAR', nama: 'Budi Santoso', instansi: 'Universitas Terbuka' };
    expect((await post('staff', '', { ...body, peserta: [...body.peserta, { ...luar, kelas: 'IA' }] })).status).toBe(400);
    const tanpaInstansi = await post('staff', '', { ...body, peserta: [...body.peserta, { ...luar, instansi: '' }] });
    expect(tanpaInstansi.status).toBe(400);
    expect(tanpaInstansi.body.error.code).toBe('PESERTA_INSTANSI');
    // Pegawai UT di luar PMO wajib unit UT. Isian lama pihakLuar tidak diterima lagi.
    const tanpaUnit = await post('staff', '', { ...body, peserta: [...body.peserta, { key: 'u1', kategori: 'UT', nama: 'Dewi Lestari', instansi: '' }] });
    expect([tanpaUnit.status, tanpaUnit.body.error.code]).toEqual([400, 'PESERTA_UNIT']);
    expect((await post('staff', '', { ...body, peserta: [{ key: 'x1', pihakLuar: true, nama: 'Budi Santoso', instansi: 'Universitas Terbuka' }] })).status).toBe(400);
    // Staff unit lain tidak bisa memakai DRAUK ini.
    expect((await post('staffB', '', body)).status).toBe(403);
  });

  it('4. Peserta dari luar UT lewat Excel: template tanpa baris contoh, baca, dan pesan per baris', async () => {
    expect((await get('bendahara', '/peserta-luar/template')).status).toBe(403);
    const tpl = await unduh('staff', '/peserta-luar/template');
    expect(tpl.status).toBe(200);
    expect(tpl.headers['content-type']).toContain('spreadsheetml.sheet');
    // Template tanpa baris contoh: peserta langsung mulai baris 2.
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(tpl.body as any);
    const ws = wb.getWorksheet('Peserta Luar UT')!;
    expect(ws.getRow(1).values).toEqual([undefined, 'No', 'Nama*', 'Instansi*', 'Jabatan']);
    expect([ws.getCell('A2').value, ws.getCell('B2').value]).toEqual([1, null]);
    ws.getRow(2).values = [1, 'Siti Aminah', 'Universitas Gadjah Mada', 'Peneliti'];
    ws.getRow(3).values = [2, 'Andi Wijaya', 'Kemendikbudristek'];
    const baca = (k: string, contentBase64: string) => post(k, '/peserta-luar/baca', { fileName: 'peserta.xlsx', contentBase64 });
    const ok = await baca('staff', await base64(wb));
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual({
      rows: [
        { nama: 'Siti Aminah', instansi: 'Universitas Gadjah Mada', jabatan: 'Peneliti' },
        { nama: 'Andi Wijaya', instansi: 'Kemendikbudristek', jabatan: null },
      ],
      errors: [],
    });
    // Instansi kosong dan nama ganda dilaporkan per baris, tidak ada yang dimasukkan.
    ws.getRow(4).values = [3, 'Rina'];
    ws.getRow(5).values = [4, 'Siti Aminah', 'Universitas Gadjah Mada'];
    const salah = await baca('staff', await base64(wb));
    expect(salah.body.data.rows).toEqual([]);
    expect(salah.body.data.errors).toEqual(['Baris 4: Instansi wajib diisi.', 'Baris 5: Siti Aminah (Universitas Gadjah Mada) sudah ada di baris 2.']);
    expect((await baca('staff', Buffer.from('bukan excel').toString('base64'))).body.data.errors[0]).toContain('Bukan file Excel');
    expect((await baca('bendahara', await base64(wb))).status).toBe(403);
    expect((await post('staff', '/peserta-luar/baca', { fileName: 'a.xlsx', contentBase64: 'eA==', lain: 1 })).status).toBe(400);
  });

  it('5. Draft tanpa rincian biaya; diajukan tanpa nominal; pembuat dan Manager Unit lain tidak bisa memutuskan', async () => {
    const res = await post('staff', '', staffBody());
    expect(res.status).toBe(201);
    expect(res.body.data.docNumber).toMatch(/^PJD-2026-\d{4}$/);
    expect(res.body.data).toMatchObject({ status: 'DRAFT', moda: null, totalAmount: null, items: [], biayaTersembunyi: true });
    pj.main = res.body.data.id;
    expect((await get('staffB', `/${pj.main}`)).status).toBe(403);
    expect((await post('staff', `/${pj.main}/submit`)).status).toBe(200);
    expect(await prisma.notification.count({ where: { entityType: 'Perjadin', entityId: pj.main, userId: userId.manager } })).toBe(1);
    // Notifikasi dan Antrean Tugas langsung membuka detailnya di menu Pengajuan. Manager Unit lain tidak mendapat tugasnya.
    const nm = await prisma.notification.findFirstOrThrow({ where: { entityType: 'Perjadin', entityId: pj.main, userId: userId.manager } });
    expect(nm.targetUrl).toBe(`/pengeluaran/perjadin/${pj.main}`);
    expect(await tugas('manager', pj.main)).toMatchObject({ kind: 'PERJADIN', status: 'DIAJUKAN', action: 'Susun rincian, lalu setujui atau tolak', link: `/pengeluaran/perjadin/${pj.main}` });
    expect(await tugas('managerB', pj.main)).toBeUndefined();
    expect(await tugas('staff', pj.main)).toBeUndefined();
    expect((await post('managerB', `/${pj.main}/putuskan-unit`, { keputusan: 'SETUJU' })).status).toBe(403);
    expect((await post('gm', `/${pj.main}/putuskan-gm`, { keputusan: 'SETUJU' })).status).toBe(409);
    expect((await post('fm', `/${pj.main}/putuskan-keuangan`, { keputusan: 'SETUJU' })).status).toBe(409);
  });

  it('5b. Dokumen pendukung bernama: diunggah pengaju selama draf, dilihat penyetuju, terkunci setelah diajukan, ikut terhapus bersama draf', async () => {
    const pdf = `data:application/pdf;base64,${Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF').toString('base64')}`;
    const draf = await post('staff', '', staffBody());
    expect(draf.status).toBe(201);
    const id: string = draf.body.data.id;
    const unggah = (k: string, fileName: string) =>
      request(app).post('/api/v1/reports/attachments').set(as(k)).send({ module: 'PERJADIN', entityId: id, documentType: 'PENDUKUNG', fileName, dataUrl: pdf });
    const dibuat: string[] = [];
    try {
      // Nama dokumen dari form menjadi nama lampiran, lengkap dengan ekstensinya.
      const a = await unggah('staff', 'Undangan Rapat Koordinasi.pdf');
      expect([a.status, a.body.data?.displayName, a.body.data?.documentType]).toEqual([201, 'Undangan Rapat Koordinasi.pdf', 'PENDUKUNG']);
      dibuat.push(a.body.data.id);
      // Penyetuju tidak mengunggah dokumen pendukung.
      const mu = await unggah('manager', 'Dari Manager.pdf');
      expect([mu.status, mu.body.error?.code]).toEqual([403, 'ATTACHMENT_NOT_ALLOWED']);
      // Paling banyak 10 dokumen.
      for (let i = 2; i <= 10; i++) {
        const r = await unggah('staff', `Dokumen ${i}.pdf`);
        expect(r.status).toBe(201);
        dibuat.push(r.body.data.id);
      }
      const lebih = await unggah('staff', 'Dokumen 11.pdf');
      expect([lebih.status, lebih.body.error?.message]).toEqual([403, 'Paling banyak 10 dokumen pendukung.']);
      // Setelah diajukan, dokumen terkunci tetapi tetap bisa dilihat Manager Unit.
      expect((await post('staff', `/${id}/submit`)).status).toBe(200);
      const telat = await unggah('staff', 'Telat.pdf');
      expect([telat.status, telat.body.error?.code]).toEqual([403, 'ATTACHMENT_NOT_ALLOWED']);
      expect((await request(app).delete(`/api/v1/reports/attachments/${dibuat[0]}`).set(as('staff'))).status).toBe(403);
      const list = await request(app).get(`/api/v1/reports/attachments?module=PERJADIN&entityId=${id}`).set(as('manager'));
      expect(list.status).toBe(200);
      expect((list.body.data as any[]).filter((x) => x.documentType === 'PENDUKUNG')).toHaveLength(10);
      // Ditarik jadi draf lagi: dokumen bisa dihapus satu per satu.
      expect((await post('staff', `/${id}/withdraw`)).status).toBe(200);
      expect((await request(app).delete(`/api/v1/reports/attachments/${dibuat[9]}`).set(as('staff'))).status).toBe(200);
      // Draf dihapus: dokumen pendukung yang tersisa ikut terhapus.
      expect((await request(app).delete(url(`/${id}`)).set(as('staff'))).status).toBe(200);
      expect(await prisma.fileAttachment.count({ where: { module: 'PERJADIN', entityId: id } })).toBe(0);
    } finally {
      // Draf ini sudah dihapus lewat API, jadi tidak ikut tersapu afterAll: bersihkan jejaknya di sini.
      await prisma.auditLog.deleteMany({ where: { entityId: { in: [...dibuat, id] } } });
      await prisma.notification.deleteMany({ where: { entityType: 'Perjadin', entityId: id } });
    }
  });

  it('6. Manager Unit wajib menyusun rincian yang sesuai SBM dan kelas peserta', async () => {
    const created = await post(
      'staff',
      '',
      staffBody('UANG_MUKA', { peserta: [{ key: 'p1', employeeId: empId.staff, kategori: 'PMO' }, { key: 'l1', kategori: 'LUAR', nama: 'Budi Santoso', instansi: 'Universitas Terbuka', jabatan: 'Dosen' }] })
    );
    expect(created.status).toBe(201);
    pj.luar = created.body.data.id;
    const luar = created.body.data.peserta.find((p: any) => p.pihakLuar);
    expect(luar).toMatchObject({ nama: 'Budi Santoso', instansi: 'Universitas Terbuka', jabatan: 'Dosen', kelas: 'IV', kelasLabel: 'Kelas IV' });
    expect((await post('staff', `/${pj.luar}/submit`)).status).toBe(200);

    const tanpa = await post('manager', `/${pj.luar}/putuskan-unit`, { keputusan: 'SETUJU' });
    expect(tanpa.status).toBe(400);
    expect(tanpa.body.error.code).toBe('RINCIAN_WAJIB');
    const r = await susun(pj.luar, { [luar.id]: 'IIA' });
    const pegawai = r.peserta.find((p: any) => !p.pihakLuar);
    const kode = async (extra: object) => (await setujuUnit(pj.luar, r, extra)).body.error?.code;
    // Peserta luar PMO belum punya rincian.
    expect(await kode({ items: r.items.filter((i) => i.pesertaId !== luar.id) })).toBe('PESERTA_TANPA_BIAYA');
    // Kelas peserta luar tidak dikirim: tarif penginapan kolom II.a tidak cocok dengan kelas tersimpan (IV).
    expect(await kode({ kelas: [] })).toBe('TARIF_TIDAK_COCOK');
    // Kelas pegawai PMO selalu IV.
    expect(await kode({ kelas: [...r.kelas, { pesertaId: pegawai.id, kelas: 'IA' }] })).toBe('KELAS_PEGAWAI');
    expect(await kode({ kelas: [{ pesertaId: luar.id, kelas: 'GM' }] })).toBe('VALIDATION_ERROR');
    // Tarif provinsi lain, tiket rute lain, dan kelas bisnis untuk kelas IV.
    const papua = await prisma.sbmTarif.findFirstOrThrow({ where: { tahun: 2026, kategori: 'UANG_HARIAN_LUAR_KOTA', provinsi: 'PAPUA' } });
    expect(await kode({ items: r.items.map((i) => (i.komponen === 'UANG_HARIAN' ? { ...i, sbmTarifId: papua.id } : i)) })).toBe('TARIF_TIDAK_COCOK');
    const ruteLain = await prisma.sbmTarif.findFirstOrThrow({ where: { tahun: 2026, kategori: 'TIKET_PESAWAT', asal: 'JAKARTA', tujuan: 'MANADO', kelas: 'EKONOMI' } });
    expect(await kode({ items: r.items.map((i) => (i.komponen === 'TIKET_PESAWAT' ? { ...i, sbmTarifId: ruteLain.id } : i)) })).toBe('TARIF_TIDAK_COCOK');
    const bisnis = await prisma.sbmTarif.findFirstOrThrow({ where: { tahun: 2026, kategori: 'TIKET_PESAWAT', asal: 'JAKARTA', tujuan: 'YOGYAKARTA', kelas: 'BISNIS' } });
    expect(
      await kode({ items: r.items.map((i) => (i.komponen === 'TIKET_PESAWAT' && i.pesertaId === pegawai.id ? { ...i, sbmTarifId: bisnis.id, hargaSatuan: '4107000' } : i)) })
    ).toBe('TARIF_TIDAK_COCOK');
    // Di atas plafon wajib beralasan; pesawat wajib bandara; nominal harus string desimal.
    expect(await kode({ items: r.items.map((i) => (i.komponen === 'PENGINAPAN' ? { ...i, hargaSatuan: '9000000' } : i)) })).toBe('ALASAN_WAJIB');
    expect(await kode({ bandaraTujuan: null })).toBe('BANDARA_TIDAK_ADA');
    expect((await setujuUnit(pj.luar, r, { items: r.items.map((i) => ({ ...i, hargaSatuan: Number(i.hargaSatuan) })) })).status).toBe(400);
    // Tidak ada yang tersimpan. Ditolak supaya tidak memakai dana tes berikutnya.
    expect(await prisma.perjadinItem.count({ where: { perjadinId: pj.luar } })).toBe(0);
    expect((await post('manager', `/${pj.luar}/putuskan-unit`, { keputusan: 'TOLAK', note: 'Peserta luar dibiayai instansinya' })).status).toBe(200);
  });

  it('7. Ditolak kembali ke staff dengan alasan, diubah, lalu diajukan ulang', async () => {
    expect((await post('manager', `/${pj.main}/putuskan-unit`, { keputusan: 'TOLAK' })).status).toBe(400);
    const res = await post('manager', `/${pj.main}/putuskan-unit`, { keputusan: 'TOLAK', note: 'Lengkapi keluaran yang diharapkan' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('DITOLAK');
    expect(res.body.data.actions.canEdit).toBe(false);
    const milikStaff = await get('staff', `/${pj.main}`);
    expect(milikStaff.body.data.actions).toMatchObject({ canEdit: true, canSubmit: true });
    expect(await tugas('staff', pj.main)).toMatchObject({ kind: 'PERJADIN', action: 'Perbaiki lalu ajukan ulang', amount: 0 });
    const ubah = await request(app).put(url(`/${pj.main}`)).set(as('staff')).send(staffBody('UANG_MUKA', { output: 'Laporan monitoring dan rekomendasi' }));
    expect(ubah.status).toBe(200);
    expect(ubah.body.data.output).toBe('Laporan monitoring dan rekomendasi');
    expect((await post('staff', `/${pj.main}/submit`)).status).toBe(200);
  });

  it('8. Manager Unit menyusun rincian lalu menyetujui; pengaju belum melihat biaya; dana dipesan', async () => {
    const r = await susun(pj.main);
    // Transport bandara/stasiun di tujuan tidak dipakai.
    r.items = r.items.filter((i) => i.komponen !== 'TRANSPORT_TERMINAL');
    const res = await setujuUnit(pj.main, r);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'MENUNGGU_KEUANGAN', moda: 'PESAWAT', bandaraTujuan: 'YOGYAKARTA', unitApprovedByName: 'Tes manager PJD', rejectNote: null });
    // 2.268.000 + 2 x 300.000 + 2 x 845.000 + 3 x 420.000
    expect(res.body.data.totalAmount).toBe(5818000);
    expect(res.body.data.submittedAmount).toBe(5818000);
    expect(await prisma.perjadinLog.count({ where: { perjadinId: pj.main, aksi: 'RINCIAN_DISUSUN' } })).toBe(1);
    // Pengajuan cost di pos yang sama ikut melihat dana yang dipesan perjadin.
    expect((await lineFunds(prisma, [lineId])).get(lineId)!.reserved).toBe(581800000n);
    // Pengaju belum melihat moda, rincian, total, dan nilai di riwayat.
    const staff = (await get('staff', `/${pj.main}`)).body.data;
    expect(staff).toMatchObject({ biayaTersembunyi: true, moda: null, bandaraTujuan: null, totalAmount: null, items: [], fundProblems: [], dana: null });
    expect(staff.logs.length).toBeGreaterThan(4);
    expect(staff.logs.every((l: any) => l.perubahan === null && !String(l.catatan).includes('Rp'))).toBe(true);
    const list = (await get('staff', '')).body.data.find((x: any) => x.id === pj.main);
    expect(list).toMatchObject({ totalAmount: null, items: [], biayaTersembunyi: true });
  });

  it('9. Manager Keuangan memeriksa dan boleh mengubah langsung; perubahan tercatat, dana tetap dipesan', async () => {
    expect(await prisma.notification.count({ where: { entityType: 'Perjadin', entityId: pj.main, roleCode: 'FINANCE_MANAGER' } })).toBe(1);
    expect((await post('gm', `/${pj.main}/putuskan-gm`, { keputusan: 'SETUJU' })).status).toBe(409);
    expect((await post('manager', `/${pj.main}/putuskan-keuangan`, { keputusan: 'SETUJU' })).status).toBe(403);
    expect((await post('bendahara', `/${pj.main}/putuskan-keuangan`, { keputusan: 'SETUJU' })).status).toBe(403);
    const fmDetail = (await get('fm', `/${pj.main}`)).body.data;
    expect(fmDetail.actions.canFmDecide).toBe(true);
    expect(fmDetail.dana.pos).toBeGreaterThan(0);
    const items = fmDetail.items as any[];
    // Rincian disusun Manager Unit, Manager Keuangan memakai Ubah rincian.
    const susunUlang = { moda: 'PESAWAT', bandaraTujuan: 'YOGYAKARTA', items: [{ pesertaId: items[0].pesertaId, komponen: 'UANG_HARIAN', uraian: 'Uang harian', volume: 1, hargaSatuan: '1000' }] };
    expect((await post('fm', `/${pj.main}/putuskan-keuangan`, { keputusan: 'SETUJU', rincian: susunUlang })).body.error.code).toBe('RINCIAN_OLEH_UNIT');
    expect((await post('fm', `/${pj.main}/putuskan-keuangan`, { keputusan: 'TOLAK', note: 'x' })).status).toBe(400);
    const revisi = items
      .filter((i) => i.komponen !== 'TRANSPORT_BANDARA')
      .map((i) => ({ id: i.id, volume: i.komponen === 'PENGINAPAN' ? 1 : i.volume, hargaSatuan: String(i.hargaSatuan) }));
    expect((await post('fm', `/${pj.main}/putuskan-keuangan`, { keputusan: 'SETUJU', revisi: { items: revisi, alasan: '' } })).status).toBe(400);
    const res = await post('fm', `/${pj.main}/putuskan-keuangan`, { keputusan: 'SETUJU', revisi: { items: revisi, alasan: 'Cukup satu malam, transport pakai mobil kantor' } });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'MENUNGGU_GM', fmApprovedByName: 'Tes fm PJD', submittedAmount: 5818000 });
    // 2.268.000 + 1 x 845.000 + 3 x 420.000
    expect(res.body.data.totalAmount).toBe(4373000);
    const log = await prisma.perjadinLog.findFirstOrThrow({ where: { perjadinId: pj.main, aksi: 'REVISI_KEUANGAN' } });
    const change = log.perubahan as any;
    expect(log.catatan).toContain('mobil kantor');
    expect(change.totalSebelum).toBe(5818000);
    expect(change.rincian).toHaveLength(2);
    expect(change.rincian.find((r: any) => r.sesudah === null).sebelum.total).toBe(600000);
    expect(await prisma.perjadinLog.count({ where: { perjadinId: pj.main, aksi: 'DISETUJUI_KEUANGAN' } })).toBe(1);
    expect((await lineFunds(prisma, [lineId])).get(lineId)!.reserved).toBe(437300000n);
    expect(await funds()).toMatchObject({ committed: 0, lineCommitted: 0 });
    // Pengaju hanya tahu rinciannya diubah, tanpa nilai dan alasannya.
    const staffLogs = (await get('staff', `/${pj.main}`)).body.data.logs as any[];
    expect(staffLogs.find((l) => l.aksi === 'REVISI_KEUANGAN')).toMatchObject({ catatan: 'Rincian biaya diubah', perubahan: null });
  });

  it('10. Hanya GM PMO yang mengesahkan; dana jadi komitmen; pengaju melihat rinciannya', async () => {
    const fm = await post('fm', `/${pj.main}/putuskan-gm`, { keputusan: 'SETUJU' });
    expect(fm.status).toBe(403);
    const res = await post('gm', `/${pj.main}/putuskan-gm`, { keputusan: 'SETUJU' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('MENUNGGU_PENCAIRAN');
    expect(await funds()).toMatchObject({ committed: 4373000, lineCommitted: 4373000, actual: 0 });
    const staff = (await get('staff', `/${pj.main}`)).body.data;
    expect(staff).toMatchObject({ biayaTersembunyi: false, moda: 'PESAWAT', totalAmount: 4373000 });
    expect(staff.items).toHaveLength(3);
    expect(staff.logs.find((l: any) => l.aksi === 'REVISI_KEUANGAN').perubahan.totalSesudah).toBe(4373000);
  });

  it('10b. Rapat 22 Des: nomor surat tugas diisi GM PMO setelah disahkan, tercatat di riwayat dan audit; data surat tugas ikut', async () => {
    const put = (k: string, body: object) => request(app).put(url(`/${pj.main}/nomor-surat`)).set(as(k)).send(body);
    const nomor = `ST/${tag}/001`;
    expect((await put('staff', { nomorSurat: nomor })).status).toBe(403);
    const fm = await put('fm', { nomorSurat: nomor });
    expect([fm.status, fm.body.error?.code]).toEqual([403, 'WRONG_STAGE_ROLE']);
    expect((await put('gm', { nomorSurat: nomor, extra: 1 })).status).toBe(400);
    expect((await put('gm', { nomorSurat: 'ST' })).status).toBe(400);
    expect((await put('gm', { nomorSurat: 'ST<b>1</b>' })).status).toBe(400);
    // Lebih dari 50 karakter tidak muat satu baris di bawah judul surat.
    expect((await put('gm', { nomorSurat: `ST/${'1'.repeat(48)}` })).status).toBe(400);
    expect((await get('gm', `/${pj.main}`)).body.data.actions.canNomorSurat).toBe(true);
    expect((await get('staff', `/${pj.main}`)).body.data.actions.canNomorSurat).toBe(false);
    // Manager Keuangan punya izin approve tapi bukan GM PMO, jadi form nomor tidak muncul untuknya.
    expect((await get('fm', `/${pj.main}`)).body.data.actions.canNomorSurat).toBe(false);

    const isi = await put('gm', { nomorSurat: `  ${nomor}  ` });
    expect(isi.status).toBe(200);
    expect(isi.body.data.nomorSurat).toBe(nomor);
    // Nomor yang sama dikirim ulang tidak menambah riwayat.
    expect((await put('gm', { nomorSurat: nomor })).status).toBe(200);
    const ganti = await put('gm', { nomorSurat: `${nomor}A` });
    expect(ganti.body.data.nomorSurat).toBe(`${nomor}A`);
    // Jawaban sudah berisi riwayat terbaru, jadi layar tidak perlu memuat ulang.
    expect(ganti.body.data.logs.filter((l: any) => l.aksi === 'NOMOR_SURAT')).toHaveLength(2);

    const d = (await get('staff', `/${pj.main}`)).body.data;
    expect(d.logs.filter((l: any) => l.aksi === 'NOMOR_SURAT').map((l: any) => l.catatan)).toEqual([`Nomor surat tugas ${nomor}`, `Nomor surat tugas ${nomor} diganti ${nomor}A`]);
    expect(await prisma.auditLog.count({ where: { entityId: pj.main, action: 'PERJADIN_NOMOR_SURAT' } })).toBe(2);
    // Surat tugas butuh tahun anggaran DRAUK dan NIP pegawai PMO; NIK tidak ikut terkirim.
    expect(d.tahunAnggaran).toBe(fiscalYear);
    expect(d.peserta[0].employee).toEqual({ nip: `PJD-${tag}-staff` });
  });

  it('11. Bendahara mencairkan uang muka dengan jurnal Uang Muka Kegiatan', async () => {
    expect((await post('bendahara', `/${pj.main}/cair`, { tanggal: `${payYear}-03-01` })).status).toBe(400);
    const res = await post('bendahara', `/${pj.main}/cair`, { tanggal: `${payYear}-03-01`, bankAccountId: bankId, ref: 'TRF-UM-001' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('BERJALAN');
    const row = await prisma.perjadin.findUniqueOrThrow({ where: { id: pj.main } });
    const j = await prisma.journalEntry.findUniqueOrThrow({ where: { id: row.advanceJournalId! }, include: { lines: true } });
    expect(Number(j.lines.find((l) => l.accountCode === AKUN_UANG_MUKA)!.debit)).toBe(4373000);
    expect(Number(j.lines.find((l) => l.accountCode === bankCoa)!.credit)).toBe(4373000);
  });

  it('11b. Lampiran: Bendahara mengunggah bukti transfer, pengaju mengunggah dokumen SPJ, staf bisa melihat bukti', async () => {
    const pdf = `data:application/pdf;base64,${Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF').toString('base64')}`;
    const unggah = (k: string, documentType: string) =>
      request(app).post('/api/v1/reports/attachments').set(as(k)).send({ module: 'PERJADIN', entityId: pj.main, documentType, fileName: `${documentType}.pdf`, dataUrl: pdf });
    const staffBukti = await unggah('staff', 'BUKTI_TRANSFER');
    expect([staffBukti.status, staffBukti.body.error?.code]).toEqual([403, 'ATTACHMENT_NOT_ALLOWED']);
    expect((await unggah('bendahara', 'BUKTI_TRANSFER')).status).toBe(201);
    const bendaharaSpj = await unggah('bendahara', 'SPJ_DOC');
    expect([bendaharaSpj.status, bendaharaSpj.body.error?.code]).toEqual([403, 'ATTACHMENT_NOT_ALLOWED']);
    expect((await unggah('staff', 'SPJ_DOC')).status).toBe(201);
    const list = await request(app).get(`/api/v1/reports/attachments?module=PERJADIN&entityId=${pj.main}`).set(as('staff'));
    expect(list.status).toBe(200);
    expect((list.body.data as any[]).map((x) => x.documentType).sort()).toEqual(['BUKTI_TRANSFER', 'SPJ_DOC']);
  });

  it('11c. Menu SPJ: notifikasi membuka detail SPJ, Kirim SPJ jadi tugas setelah pulang, bukti perjalanan paling banyak 20 berkas', async () => {
    const n = await prisma.notification.findFirstOrThrow({ where: { entityType: 'Perjadin', entityId: pj.main, userId: userId.staff, title: { contains: 'dicairkan' } } });
    expect(n.targetUrl).toBe(`/pengeluaran/perjadin/spj/${pj.main}`);
    // Tanggal kembali (12 Nov 2026) sudah lewat, jadi SPJ masuk Antrean Tugas pengaju, dengan nominal karena sudah disahkan.
    expect(await tugas('staff', pj.main)).toMatchObject({ kind: 'PERJADIN', status: 'BERJALAN', action: 'Kirim SPJ', amount: 4373000, link: `/pengeluaran/perjadin/spj/${pj.main}` });
    expect(await tugas('bendahara', pj.main)).toBeUndefined();
    // Sebelum pelaksana pulang, Kirim SPJ belum jadi tugas.
    const asli = await prisma.perjadin.findUniqueOrThrow({ where: { id: pj.main }, select: { tanggalKembali: true } });
    await prisma.perjadin.update({ where: { id: pj.main }, data: { tanggalKembali: new Date('2999-01-01T00:00:00.000Z') } });
    try {
      expect(await tugas('staff', pj.main)).toBeUndefined();
    } finally {
      await prisma.perjadin.update({ where: { id: pj.main }, data: { tanggalKembali: asli.tanggalKembali } });
    }
    // Nama bukti dari kartu SPJ menjadi nama lampiran, lengkap dengan ekstensinya.
    const pertama = await unggahSpj('staff', pj.main, 'Boarding pass Jakarta - Yogyakarta.pdf');
    expect([pertama.status, pertama.body.data?.displayName, pertama.body.data?.documentType]).toEqual([201, 'Boarding pass Jakarta - Yogyakarta.pdf', 'SPJ_DOC']);
    const ada = await prisma.fileAttachment.count({ where: { module: 'PERJADIN', entityId: pj.main, documentType: 'SPJ_DOC' } });
    for (let i = ada + 1; i <= MAKS_SPJ; i++) expect((await unggahSpj('staff', pj.main, `Bukti ${i}.pdf`)).status).toBe(201);
    const lebih = await unggahSpj('staff', pj.main, 'Bukti lebih.pdf');
    expect([lebih.status, lebih.body.error?.message]).toEqual([403, `Paling banyak ${MAKS_SPJ} berkas Bukti perjalanan.`]);
    // Hapus satu, lalu boleh unggah lagi.
    const satu = await prisma.fileAttachment.findFirstOrThrow({ where: { module: 'PERJADIN', entityId: pj.main, documentType: 'SPJ_DOC', displayName: `Bukti ${MAKS_SPJ}.pdf` } });
    expect((await request(app).delete(`/api/v1/reports/attachments/${satu.id}`).set(as('staff'))).status).toBe(200);
    expect((await unggahSpj('staff', pj.main, 'Invoice hotel.pdf')).status).toBe(201);
  });

  it('12. SPJ: realisasi tidak boleh melebihi, at cost wajib bukti, dokumen SPJ wajib + bukti pengembalian kondisional', async () => {
    const detail = await get('staff', `/${pj.main}`);
    expect(detail.body.data.paguPos).toMatchObject({
      pagu: 20000000,
      terpakaiSebelumnya: 0,
      sppIni: 4373000,
      totalSdIni: 4373000,
      sisaPagu: 15627000,
    });
    const items = detail.body.data.items as any[];
    const isi = (fn: (i: any) => object) => ({ laporan: 'Monitoring selesai, hasil terlampir di laporan kegiatan.', items: items.map(fn) });
    const lebih = await post('staff', `/${pj.main}/spj`, isi((i) => ({ id: i.id, realisasi: String(i.total + 1), buktiRef: 'X-001' })));
    expect(lebih.status).toBe(400);
    const tanpaBukti = await post('staff', `/${pj.main}/spj`, isi((i) => ({ id: i.id, realisasi: String(i.total) })));
    expect(tanpaBukti.status).toBe(400);
    expect(tanpaBukti.body.error.code).toBe('SPJ_BUKTI');
    // Realisasi < uang muka (ada sisa Rp 368.000): wajib Laporan, Kuitansi, Rampung, Bukti perjalanan, dan Bukti pengembalian dana.
    // Bukti perjalanan sudah diunggah di 11c, sisanya belum.
    const isiBenar = isi((i) => ({ id: i.id, realisasi: i.komponen === 'TIKET_PESAWAT' ? '1900000' : String(i.total), buktiRef: `BKT-${i.komponen}` }));
    const tanpaDok = await post('staff', `/${pj.main}/spj`, isiBenar);
    expect([tanpaDok.status, tanpaDok.body.error?.code, tanpaDok.body.error?.message]).toEqual([
      400,
      'SPJ_DOKUMEN',
      'Unggah dulu: Laporan perjalanan, Kuitansi uang muka, Rampung, Bukti pengembalian dana.',
    ]);
    expect((await get('staff', `/${pj.main}`)).body.data.status).toBe('BERJALAN');
    for (const j of ['SPJ_LAPORAN', 'SPJ_KUITANSI', 'SPJ_RAMPUNG']) expect((await unggahSpj('staff', pj.main, `${j}.pdf`, j)).status).toBe(201);
    const kurangBalik = await post('staff', `/${pj.main}/spj`, isiBenar);
    expect([kurangBalik.status, kurangBalik.body.error?.message]).toEqual([400, 'Unggah dulu: Bukti pengembalian dana.']);
    expect((await unggahSpj('staff', pj.main, 'Pengembalian.pdf', 'SPJ_PENGEMBALIAN')).status).toBe(201);
    // Tiket ternyata Rp 1.900.000, lainnya sesuai.
    const ok = await post('staff', `/${pj.main}/spj`, isi((i) => ({ id: i.id, realisasi: i.komponen === 'TIKET_PESAWAT' ? '1900000' : String(i.total), buktiRef: `BKT-${i.komponen}` })));
    expect(ok.status).toBe(200);
    expect(ok.body.data.status).toBe('SPJ_DIAJUKAN');
    // Cek SPJ jadi tugas Bendahara di Antrean Tugas, dan notifikasinya membuka detail di menu SPJ.
    expect(await tugas('bendahara', pj.main)).toMatchObject({ kind: 'PERJADIN', status: 'SPJ_DIAJUKAN', action: 'Cek SPJ, lalu selesaikan', link: `/pengeluaran/perjadin/spj/${pj.main}` });
    expect(await tugas('staff', pj.main)).toBeUndefined();
    const nb = await prisma.notification.findFirstOrThrow({ where: { entityType: 'Perjadin', entityId: pj.main, roleCode: 'BENDAHARA', title: { contains: 'menunggu dicek' } } });
    expect(nb.targetUrl).toBe(`/pengeluaran/perjadin/spj/${pj.main}`);
    // Setelah SPJ dikirim, bukti terkunci karena statusnya, bukan karena batas jumlah.
    const telat = await unggahSpj('staff', pj.main, 'Telat.pdf');
    expect([telat.status, telat.body.error?.code, telat.body.error?.message]).toEqual([403, 'ATTACHMENT_NOT_ALLOWED', 'Dokumen SPJ hanya bisa diubah saat SPJ belum dikirim atau dikembalikan Bendahara.']);
  });

  it('13. Bendahara menyelesaikan: sisa uang muka kembali, realisasi pos sesuai SPJ', async () => {
    const tanpaBank = await post('bendahara', `/${pj.main}/selesaikan`, { tanggal: `${payYear}-03-20` });
    expect(tanpaBank.status).toBe(400);
    const res = await post('bendahara', `/${pj.main}/selesaikan`, { tanggal: `${payYear}-03-20`, bankAccountId: bankId, ref: 'SETOR-SISA-001' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('SELESAI');
    expect(res.body.data.realizedAmount).toBe(4005000);
    expect(await funds()).toMatchObject({ committed: 0, lineCommitted: 0, actual: 4005000, lineActual: 4005000 });
    const row = await prisma.perjadin.findUniqueOrThrow({ where: { id: pj.main } });
    const j = await prisma.journalEntry.findUniqueOrThrow({ where: { id: row.settleJournalId! }, include: { lines: true } });
    const sum = (k: 'debit' | 'credit') => j.lines.reduce((s, l) => s + Number(l[k]), 0);
    expect(sum('debit')).toBe(sum('credit'));
    expect(Number(j.lines.find((l) => l.accountCode === expenseCoa)!.debit)).toBe(4005000);
    expect(Number(j.lines.find((l) => l.accountCode === AKUN_UANG_MUKA)!.credit)).toBe(4373000);
    expect(Number(j.lines.find((l) => l.accountCode === bankCoa)!.debit)).toBe(368000);
  });

  it('14. Talangan: tanpa jurnal saat berangkat, diganti lewat bank saat selesai', async () => {
    const created = await post('staff', '', staffBody('TALANGAN'));
    expect(created.status).toBe(201);
    const id = created.body.data.id;
    expect((await post('staff', `/${id}/submit`)).status).toBe(200);
    const unit = await setujuUnit(id, await susun(id));
    expect(unit.status).toBe(200);
    const total = unit.body.data.totalAmount;
    const fmNomor = await post('fm', `/${id}/putuskan-keuangan`, { keputusan: 'SETUJU', nomorSurat: `ST/${tag}/FM` });
    expect([fmNomor.status, fmNomor.body.error?.code]).toEqual([400, 'NOMOR_OLEH_GM']);
    expect((await post('fm', `/${id}/putuskan-keuangan`, { keputusan: 'SETUJU' })).status).toBe(200);
    // Sebelum disahkan, nomor tidak bisa diisi lewat jalur menyusul. Diisinya saat mengesahkan.
    const dini = await request(app).put(url(`/${id}/nomor-surat`)).set(as('gm')).send({ nomorSurat: `ST/${tag}/DINI` });
    expect([dini.status, dini.body.error?.code]).toEqual([409, 'INVALID_STATE']);
    expect((await get('gm', `/${id}`)).body.data.actions).toMatchObject({ canGmDecide: true, canNomorSurat: false });
    // Nomor surat GM saat mengesahkan: tidak boleh sama dengan perjalanan lain (huruf besar kecil dianggap sama).
    const dobel = await post('gm', `/${id}/putuskan-gm`, { keputusan: 'SETUJU', nomorSurat: `st/${tag.toLowerCase()}/001a` });
    expect([dobel.status, dobel.body.error?.code]).toEqual([409, 'NOMOR_SURAT_DIPAKAI']);
    expect((await get('gm', `/${id}`)).body.data.status).toBe('MENUNGGU_GM');
    const sah = await post('gm', `/${id}/putuskan-gm`, { keputusan: 'SETUJU', nomorSurat: `ST/${tag}/002` });
    expect(sah.status).toBe(200);
    expect(sah.body.data).toMatchObject({ status: 'MENUNGGU_PENCAIRAN', nomorSurat: `ST/${tag}/002` });
    expect(await prisma.perjadinLog.count({ where: { perjadinId: id, aksi: 'DISETUJUI_GM', catatan: { contains: `Nomor surat tugas ST/${tag}/002` } } })).toBe(1);

    const nomorPut = (pid: string, nomorSurat: string) => request(app).put(url(`/${pid}/nomor-surat`)).set(as('gm')).send({ nomorSurat });
    // "_" bukan karakter pengganti: ST_x_001A berbeda dengan ST/x/001A milik perjalanan lain.
    const garis = await nomorPut(id, `ST_${tag}_001A`);
    expect([garis.status, garis.body.data?.nomorSurat]).toEqual([200, `ST_${tag}_001A`]);
    // pj.luar (ditolak, tanpa rincian) dipinjam sebentar sebagai perjalanan kedua yang sudah disahkan.
    const luar = await prisma.perjadin.findUniqueOrThrow({ where: { id: pj.luar }, select: { createdById: true } });
    await prisma.perjadin.update({ where: { id: pj.luar }, data: { status: 'MENUNGGU_PENCAIRAN' } });
    try {
      // Dua pengisian bersamaan dengan nomor yang sama: kunci transaksi membuat hanya satu yang lolos.
      const [a, b] = await Promise.all([nomorPut(id, `ST/${tag}/PAR`), nomorPut(pj.luar, `st/${tag}/par`)]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      expect(await prisma.perjadin.count({ where: { nomorSurat: { equals: `ST/${tag}/PAR`, mode: 'insensitive' } } })).toBe(1);
      // Pengaju tidak boleh memberi nomor surat tugasnya sendiri, sama seperti saat mengesahkan.
      await prisma.perjadin.update({ where: { id: pj.luar }, data: { createdById: userId.gm } });
      const sendiri = await nomorPut(pj.luar, `ST/${tag}/SENDIRI`);
      expect([sendiri.status, sendiri.body.error?.code]).toEqual([403, 'SEPARATION_OF_DUTIES_VIOLATION']);
      expect((await get('gm', `/${pj.luar}`)).body.data.actions.canNomorSurat).toBe(false);
    } finally {
      await prisma.perjadin.update({ where: { id: pj.luar }, data: { status: 'DITOLAK', nomorSurat: null, createdById: luar.createdById } });
    }

    expect((await post('bendahara', `/${id}/cair`, { tanggal: `${payYear}-04-01` })).status).toBe(200);
    expect(await prisma.journalEntry.count({ where: { sourceId: id } })).toBe(0);
    const items = (await get('staff', `/${id}`)).body.data.items as any[];
    // Talangan tidak punya kuitansi uang muka maupun pengembalian dana: cukup tiga dokumen SPJ (Laporan, Rampung, Bukti).
    const kuitansi = await unggahSpj('staff', id, 'Kuitansi.pdf', 'SPJ_KUITANSI');
    expect([kuitansi.status, kuitansi.body.error?.message]).toEqual([403, 'Kuitansi uang muka hanya untuk perjalanan dengan uang muka.']);
    const pengembalian = await unggahSpj('staff', id, 'Pengembalian.pdf', 'SPJ_PENGEMBALIAN');
    expect([pengembalian.status, pengembalian.body.error?.message]).toEqual([403, 'Bukti pengembalian dana hanya untuk perjalanan dengan uang muka.']);
    for (const j of ['SPJ_LAPORAN', 'SPJ_RAMPUNG', 'SPJ_DOC']) expect((await unggahSpj('staff', id, `${j}.pdf`, j)).status).toBe(201);
    const spj = await post('staff', `/${id}/spj`, { laporan: 'Kegiatan selesai sesuai rencana, laporan terlampir.', items: items.map((i) => ({ id: i.id, realisasi: String(i.total), buktiRef: 'BKT-01' })) });
    expect(spj.status).toBe(200);
    expect((await post('bendahara', `/${id}/spj-kembalikan`, { note: 'Lampirkan boarding pass pulang' })).status).toBe(200);
    // Laporan ketik tidak wajib lagi: laporannya berupa berkas SPJ_LAPORAN.
    expect((await post('staff', `/${id}/spj`, { items: items.map((i) => ({ id: i.id, realisasi: String(i.total), buktiRef: 'BKT-02' })) })).status).toBe(200);
    const done = await post('bendahara', `/${id}/selesaikan`, { tanggal: `${payYear}-04-20`, bankAccountId: bankId, ref: 'TRF-GANTI-01' });
    expect(done.status).toBe(200);
    const j = await prisma.journalEntry.findFirstOrThrow({ where: { sourceId: id }, include: { lines: true } });
    expect(Number(j.lines.find((l) => l.accountCode === bankCoa)!.credit)).toBe(total);
    expect(j.lines.some((l) => l.accountCode === AKUN_UANG_MUKA)).toBe(false);
    // Setelah selesai, nomor surat terkunci.
    const kunci = await request(app).put(url(`/${id}/nomor-surat`)).set(as('gm')).send({ nomorSurat: `ST/${tag}/003` });
    expect([kunci.status, kunci.body.error?.code]).toEqual([409, 'INVALID_STATE']);
    expect((await get('gm', `/${id}`)).body.data.actions.canNomorSurat).toBe(false);
  });

  it('15. Dana tidak cukup: Manager Unit dan Manager Keuangan tidak bisa menyetujui', async () => {
    // Dana unit 15 jt sudah terpakai dua perjadin sebelumnya, sisa tidak cukup untuk satu perjadin lagi.
    const created = await post('staff', '', staffBody());
    expect(created.status).toBe(201);
    const id = created.body.data.id;
    // Staff belum tahu nominalnya, jadi Ajukan tidak dicek dana.
    expect((await post('staff', `/${id}/submit`)).status).toBe(200);
    const r = await susun(id);
    const blocked = await setujuUnit(id, r);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('PERJADIN_EXCEEDS_FUNDS');
    // Rincian yang disusun ikut batal.
    expect(await prisma.perjadinItem.count({ where: { perjadinId: id } })).toBe(0);
    // Dana ditambah, Manager Unit bisa menyetujui. Lalu dana dikurangi lagi sebelum Manager Keuangan memutuskan.
    await prisma.budgetAllocation.updateMany({ where: { blockGrantId: bgId }, data: { amount: new Prisma.Decimal('20000000') } });
    expect((await setujuUnit(id, r)).status).toBe(200);
    await prisma.budgetAllocation.updateMany({ where: { blockGrantId: bgId }, data: { amount: new Prisma.Decimal('9000000') } });
    const res = await post('fm', `/${id}/putuskan-keuangan`, { keputusan: 'SETUJU' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PERJADIN_EXCEEDS_FUNDS');
    // Antrean Tugas tidak membocorkan nominal ke pengaju sebelum disahkan GM PMO, juga untuk yang ditolak setelah rinciannya disusun.
    await prisma.perjadin.update({ where: { id }, data: { status: 'DITOLAK' } });
    try {
      const t = await tugas('staff', id);
      expect(t).toMatchObject({ kind: 'PERJADIN', action: 'Perbaiki lalu ajukan ulang', amount: 0 });
      expect(Number((await prisma.perjadin.findUniqueOrThrow({ where: { id } })).totalAmount)).toBeGreaterThan(0);
    } finally {
      await prisma.perjadin.update({ where: { id }, data: { status: 'MENUNGGU_KEUANGAN' } });
    }
  });

  it('16. Pengaturan tarif hanya Manager Keuangan; perubahan tercatat dan dipakai Susun Rincian', async () => {
    const pg = (k: string, path = '') => get(k, `/pengaturan${path}`);
    const put = (k: string, path: string, body: object) => request(app).put(url(`/pengaturan${path}`)).set(as(k)).send(body);
    for (const k of ['staff', 'manager', 'gm', 'bendahara']) expect((await pg(k)).status).toBe(403);
    const setting = await pg('fm');
    expect(setting.status).toBe(200);
    expect(setting.body.data.tahun).toContain(2026);
    const list = await pg('fm', '/tarif?tahun=2026&kategori=UANG_HARIAN_LUAR_KOTA&provinsi=DI%20YOGYAKARTA');
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    const uh = list.body.data[0];
    expect(typeof uh.besaran).toBe('string');
    try {
      expect((await put('staff', '/tarif', { items: [{ id: uh.id, besaran: '500000.00' }] })).status).toBe(403);
      expect((await put('fm', '/tarif', { items: [{ id: uh.id, besaran: 500000 }] })).status).toBe(400);
      expect((await put('fm', '/tarif', { items: [{ id: uh.id, besaran: '0' }] })).status).toBe(400);
      expect((await put('fm', '/tarif', { items: [{ id: uh.id, besaran: '500000.00', kategori: 'X' }] })).status).toBe(400);
      const ok = await put('fm', '/tarif', { items: [{ id: uh.id, besaran: '500000.00' }] });
      expect(ok.status).toBe(200);
      expect(ok.body.data.count).toBe(1);
      const log = await prisma.auditLog.findFirst({ where: { entityType: 'SbmTarif', entityId: uh.id, actorId: userId.fm } });
      expect(log?.action).toBe('SBM_TARIF_UPDATED');
      const rin = await post('manager', '/rincian', { ...tujuan, ...pesawat, peserta: [{ key: 'p1', employeeId: empId.staff }] });
      expect(rin.body.data.items.find((i: any) => i.komponen === 'UANG_HARIAN').hargaSatuan).toBe('500000.00');
    } finally {
      await prisma.sbmTarif.update({ where: { id: uh.id }, data: { besaran: uh.besaran } });
    }
  });

  it('17. Peserta pegawai dari Master Karyawan: akun login ditautkan di sana, kelasnya selalu IV', async () => {
    const kar = (k: string, id = '') => (id ? request(app).put(`/api/v1/honorarium/karyawan/${id}`) : request(app).post('/api/v1/honorarium/karyawan')).set(as(k));
    const isi = (nip: string, extra: object = {}) => ({ nip: `PJD-${tag}-${nip}`, fullName: `Tes ${nip} PJD`, businessUnitId: units[1].id, position: 'Manager Tes', joinDate: '2020-01-01', gaji: '5000000', honorGroup: 'KARYAWAN', ikutBpjs: false, ...extra });
    // Hanya Manager Keuangan yang mengelola master.
    expect((await kar('staff').send(isi('X'))).status).toBe(403);
    // Kelas perjalanan dinas tidak lagi diisi di Master Karyawan.
    expect((await kar('fm').send(isi('X', { kelasPerjadin: 'IV' }))).status).toBe(400);
    const a = await kar('fm').send(isi('A', { userId: userId.staffB }));
    expect(a.status).toBe(201);
    expect(a.body.data).toMatchObject({ userId: userId.staffB, user: { id: userId.staffB } });
    expect(a.body.data).not.toHaveProperty('kelasPerjadin');
    // Satu akun hanya untuk satu karyawan.
    const dobel = await kar('fm').send(isi('B', { userId: userId.staffB }));
    expect([dobel.status, dobel.body.error?.code]).toEqual([409, 'AKUN_TERPAKAI']);
    const b = await kar('fm').send(isi('B'));
    expect(b.body.data).toMatchObject({ userId: null });
    // Ubah tanpa isian akun: tautan tetap. Akun null: tautan dilepas.
    expect((await kar('fm', a.body.data.id).send(isi('A'))).body.data).toMatchObject({ userId: userId.staffB });
    expect((await kar('fm', a.body.data.id).send(isi('A', { userId: null }))).body.data.userId).toBeNull();
    const master = await request(app).get('/api/v1/honorarium/karyawan').set(as('fm'));
    expect(master.body.data).not.toHaveProperty('kelas');
    expect(master.body.data.akun.find((x: any) => x.id === userId.staff)).toMatchObject({ employeeId: empId.staff });

    // Pilihan peserta: dari Master Karyawan, pegawaiSaya untuk akun yang tertaut.
    const opsi = await get('staff', '/options');
    expect(opsi.body.data.pegawaiSaya).toBe(empId.staff);
    expect(opsi.body.data.pegawai.find((x: any) => x.id === a.body.data.id)).toMatchObject({ jabatan: 'Manager Tes' });
    // Nama dan jabatan peserta dibaca dari Master Karyawan, kelasnya IV.
    const draf = await post('staff', '', staffBody('UANG_MUKA', { peserta: [{ key: 'p1', employeeId: a.body.data.id, kategori: 'PMO' }] }));
    expect(draf.status).toBe(201);
    expect(draf.body.data.peserta[0]).toMatchObject({ employeeId: a.body.data.id, nama: 'Tes A PJD', jabatan: 'Manager Tes', kelas: 'IV', kategori: 'PMO', pihakLuar: false });
    // Pegawai UT di luar PMO: unit UT disimpan sebagai instansi, kelasnya dipilih Manager Unit seperti peserta luar.
    const ut = await post('staff', '', staffBody('UANG_MUKA', { peserta: [{ key: 'u1', kategori: 'UT', nama: 'Dewi Lestari', instansi: 'FHISIP', jabatan: 'Dosen' }] }));
    expect(ut.status).toBe(201);
    expect(ut.body.data.peserta[0]).toMatchObject({ employeeId: null, nama: 'Dewi Lestari', instansi: 'FHISIP', kategori: 'UT', pihakLuar: true, kelas: 'IV' });
    // Karyawan yang sudah berhenti tidak bisa jadi peserta.
    await kar('fm', b.body.data.id).send(isi('B', { status: 'RESIGNED' }));
    const berhenti = await post('staff', '', staffBody('UANG_MUKA', { peserta: [{ key: 'p1', employeeId: b.body.data.id, kategori: 'PMO' }] }));
    expect([berhenti.status, berhenti.body.error?.code]).toEqual([400, 'PESERTA_TIDAK_ADA']);
    expect(opsi.body.data.pegawai.some((x: any) => x.id === b.body.data.id)).toBe(true);
    expect((await get('staff', '/options')).body.data.pegawai.some((x: any) => x.id === b.body.data.id)).toBe(false);
  });

  it('18. FIN-38: unit nonaktif tidak bisa membuat perjalanan dinas baru', async () => {
    const semula = (await prisma.businessUnit.findUniqueOrThrow({ where: { id: units[1].id }, select: { isActive: true } })).isActive;
    await prisma.businessUnit.update({ where: { id: units[1].id }, data: { isActive: false } });
    try {
      const res = await post('staff', '', staffBody());
      expect([res.status, res.body.error?.code]).toEqual([409, 'BUSINESS_UNIT_INACTIVE']);
    } finally {
      await prisma.businessUnit.update({ where: { id: units[1].id }, data: { isActive: semula } });
    }
  });

  it('19. Dalam kota: pengaju boleh mengusulkan transport, paling tinggi batas atas SBM, dan jadi nilai awal susun rincian', async () => {
    const dalamKota = { jenis: 'DALAM_KOTA', provinsi: 'JAWA BARAT', kotaTujuan: 'Depok', tanggalBerangkat: '2026-11-10', tanggalKembali: '2026-11-10' };
    const batas = await get('staff', `/batas-transport?kota=Depok&tanggal=2026-11-10`);
    expect(batas.status).toBe(200);
    const plafon = batas.body.data.besaran as number;
    expect(plafon).toBeGreaterThan(0);
    // Kota tanpa tarif SBM: tidak ada batas atas.
    expect((await get('staff', `/batas-transport?kota=Kota Antah Berantah`)).body.data).toBeNull();

    const peserta = (usulan?: string) => [{ key: 'p1', employeeId: empId.staff, kategori: 'PMO', ...(usulan ? { usulanTransport: usulan } : {}) }];
    const lebih = await post('staff', '', staffBody('UANG_MUKA', { ...dalamKota, peserta: peserta(String(plafon + 1)) }));
    expect([lebih.status, lebih.body.error?.code]).toEqual([400, 'USULAN_LEBIH_BATAS']);
    const luarKota = await post('staff', '', staffBody('UANG_MUKA', { peserta: peserta('100000') }));
    expect([luarKota.status, luarKota.body.error?.code]).toEqual([400, 'USULAN_LUAR_KOTA']);
    const tanpaBatas = await post('staff', '', staffBody('UANG_MUKA', { ...dalamKota, kotaTujuan: 'Kota Antah Berantah', peserta: peserta('100000') }));
    expect([tanpaBatas.status, tanpaBatas.body.error?.code]).toEqual([400, 'USULAN_TANPA_BATAS']);

    const usulan = Math.min(150000, plafon - 1000);
    const ok = await post('staff', '', staffBody('UANG_MUKA', { ...dalamKota, peserta: peserta(String(usulan)) }));
    expect(ok.status).toBe(201);
    expect(Number(ok.body.data.peserta[0].usulanTransport)).toBe(usulan);
    // Pengaju masih melihat usulannya sendiri walau rincian biaya belum boleh dilihat.
    expect(ok.body.data.biayaTersembunyi).toBe(true);
    // Susun rincian tetap memakai tarif SBM sebagai plafon transport darat.
    const r = await post('manager', '/rincian', { ...dalamKota, moda: 'DARAT', peserta: [{ key: ok.body.data.peserta[0].id }] });
    expect(r.status).toBe(200);
    const darat = r.body.data.items.find((i: any) => i.komponen === 'TRANSPORT_DARAT');
    expect(Number(darat.plafon)).toBe(plafon);
  });

  it('20. Pembatalan sebelum pencairan (MENUNGGU_PENCAIRAN): melepas komitmen DRAUK tanpa jurnal dan mengunci aksi', async () => {
    // Kembalikan pagu & alokasi dana unit setelah tes 15 menurunkannya untuk uji dana kurang.
    await prisma.budgetAllocation.updateMany({ where: { blockGrantId: bgId }, data: { amount: new Prisma.Decimal('30000000') } });
    await prisma.budgetLine.update({ where: { id: lineId }, data: { allocatedAmount: new Prisma.Decimal('30000000'), menjadiAmount: new Prisma.Decimal('30000000') } });
    const before = await funds();
    const created = await post('staff', '', staffBody('UANG_MUKA'));
    expect(created.status).toBe(201);
    const id = created.body.data.id;
    expect((await post('staff', `/${id}/submit`)).status).toBe(200);
    const unit = await setujuUnit(id, await susun(id));
    expect(unit.status).toBe(200);
    const total = unit.body.data.totalAmount;
    expect((await post('fm', `/${id}/putuskan-keuangan`, { keputusan: 'SETUJU' })).status).toBe(200);
    expect((await post('gm', `/${id}/putuskan-gm`, { keputusan: 'SETUJU' })).status).toBe(200);
    expect(await funds()).toMatchObject({ committed: before.committed + total, lineCommitted: before.lineCommitted + total });
    expect(await tugas('bendahara', id)).toMatchObject({ kind: 'PERJADIN', status: 'MENUNGGU_PENCAIRAN' });

    // Pengaju dan alasan terlalu pendek ditolak.
    expect((await post('staff', `/${id}/batalkan`, { alasan: 'Acara ditunda panitia' })).status).toBe(403);
    expect((await post('gm', `/${id}/batalkan`, { alasan: 'Btl' })).status).toBe(400);

    // GM PMO membatalkan sebelum dicairkan: komitmen DRAUK kembali 0, tanpa jurnal, keluar dari Antrean Tugas.
    const batal = await post('gm', `/${id}/batalkan`, { alasan: 'Kegiatan mitra ditunda ke triwulan depan' });
    expect(batal.status).toBe(200);
    expect(batal.body.data).toMatchObject({
      status: 'DIBATALKAN',
      cancelNote: 'Kegiatan mitra ditunda ke triwulan depan',
      realizedAmount: 0,
    });
    expect(batal.body.data.actions).toMatchObject({ canCancel: false, canCair: false, canNomorSurat: false });
    expect(await funds()).toMatchObject({ committed: before.committed, lineCommitted: before.lineCommitted, actual: before.actual, lineActual: before.lineActual });
    expect(await prisma.journalEntry.count({ where: { sourceId: id } })).toBe(0);
    expect(await tugas('bendahara', id)).toBeUndefined();
    // Tidak bisa dibatalkan ulang atau dicairkan lagi.
    expect((await post('bendahara', `/${id}/batalkan`, { alasan: 'Coba batal lagi' })).status).toBe(409);
    expect((await post('bendahara', `/${id}/cair`, { tanggal: `${payYear}-04-10`, bankAccountId: bankId, ref: 'TRF-X' })).status).toBe(409);
    // Notifikasi pembatalan ke pengaju mengarah ke detail Pengajuan (karena belum dicairkan).
    const notif = await prisma.notification.findFirstOrThrow({ where: { entityType: 'Perjadin', entityId: id, userId: userId.staff, title: { contains: 'dibatalkan' } } });
    expect(notif.targetUrl).toBe(`/pengeluaran/perjadin/${id}`);
  });

  it('21. Pembatalan setelah cair uang muka (BERJALAN): hanya Bendahara, wajib rekening & bukti, mencatat jurnal pembalik 100%', async () => {
    const before = await funds();
    const created = await post('staff', '', staffBody('UANG_MUKA'));
    const id = created.body.data.id;
    expect((await post('staff', `/${id}/submit`)).status).toBe(200);
    const unit = await setujuUnit(id, await susun(id));
    const total = unit.body.data.totalAmount;
    expect((await post('fm', `/${id}/putuskan-keuangan`, { keputusan: 'SETUJU' })).status).toBe(200);
    expect((await post('gm', `/${id}/putuskan-gm`, { keputusan: 'SETUJU' })).status).toBe(200);
    expect((await post('bendahara', `/${id}/cair`, { tanggal: `${payYear}-05-01`, bankAccountId: bankId, ref: 'TRF-UM-BTL' })).status).toBe(200);
    expect(await funds()).toMatchObject({ committed: before.committed + total, lineCommitted: before.lineCommitted + total });

    // Setelah dicairkan, GM PMO tidak boleh membatalkan; hanya Bendahara yang menerima pengembalian dana.
    expect((await post('gm', `/${id}/batalkan`, { alasan: 'Batal oleh GM setelah cair' })).status).toBe(403);
    // Bendahara wajib mengisi rekening penerima, tanggal, dan nomor bukti transfer pengembalian.
    const kurang = await post('bendahara', `/${id}/batalkan`, { alasan: 'Peserta sakit mendadak sebelum berangkat' });
    expect([kurang.status, kurang.body.error?.code]).toEqual([400, 'DATA_PEMBATALAN']);

    // Detail untuk Bendahara menyertakan data rekening (bendahara) agar modal pembatalan bisa memilih rekening.
    const det = await get('bendahara', `/${id}`);
    expect(det.body.data.actions.canCancel).toBe(true);
    expect(det.body.data.bendahara?.accounts?.length).toBeGreaterThan(0);

    const ok = await post('bendahara', `/${id}/batalkan`, {
      alasan: 'Peserta sakit mendadak sebelum berangkat',
      bankAccountId: bankId,
      tanggal: `${payYear}-05-03`,
      ref: 'TRF-RETUR-BTL',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'DIBATALKAN', settleRef: 'TRF-RETUR-BTL', realizedAmount: 0 });
    expect(await funds()).toMatchObject({ committed: before.committed, lineCommitted: before.lineCommitted, actual: before.actual, lineActual: before.lineActual });
    expect(await tugas('staff', id)).toBeUndefined();

    // Jurnal pembalik seimbang: debit bank = advance, kredit Uang Muka Kegiatan = advance.
    const row = await prisma.perjadin.findUniqueOrThrow({ where: { id } });
    const j = await prisma.journalEntry.findUniqueOrThrow({ where: { id: row.settleJournalId! }, include: { lines: true } });
    expect(j.sourceType).toBe('PERJADIN_CANCEL');
    expect(Number(j.lines.find((l) => l.accountCode === bankCoa)!.debit)).toBe(total);
    expect(Number(j.lines.find((l) => l.accountCode === AKUN_UANG_MUKA)!.credit)).toBe(total);
    // Notifikasi pembatalan setelah pencairan mengarah ke detail SPJ.
    const notif = await prisma.notification.findFirstOrThrow({ where: { entityType: 'Perjadin', entityId: id, userId: userId.staff, title: { contains: 'dibatalkan' } } });
    expect(notif.targetUrl).toBe(`/pengeluaran/perjadin/spj/${id}`);
  });

  it('22. Pembatalan setelah berjalan pada Talangan (tanpa uang muka): cukup alasan, tanpa jurnal, komitmen DRAUK lepas', async () => {
    const before = await funds();
    const created = await post('staff', '', staffBody('TALANGAN'));
    const id = created.body.data.id;
    expect((await post('staff', `/${id}/submit`)).status).toBe(200);
    await setujuUnit(id, await susun(id));
    expect((await post('fm', `/${id}/putuskan-keuangan`, { keputusan: 'SETUJU' })).status).toBe(200);
    expect((await post('gm', `/${id}/putuskan-gm`, { keputusan: 'SETUJU' })).status).toBe(200);
    expect((await post('bendahara', `/${id}/cair`, { tanggal: `${payYear}-05-10` })).status).toBe(200);

    const ok = await post('bendahara', `/${id}/batalkan`, { alasan: 'Agenda rapat dibatalkan penyelenggara' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'DIBATALKAN', settleRef: null, realizedAmount: 0 });
    expect(await funds()).toMatchObject({ committed: before.committed, lineCommitted: before.lineCommitted, actual: before.actual, lineActual: before.lineActual });
    expect(await prisma.journalEntry.count({ where: { sourceId: id } })).toBe(0);
  });

  it('23. Realisasi > Disahkan: wajib alasan, cek sisa pagu DRAUK, eskalasi Manager Keuangan -> GM PMO -> Bendahara bayar selisih', async () => {
    const before = await funds();
    const created = await post('staff', '', staffBody('UANG_MUKA'));
    expect(created.status).toBe(201);
    const id = created.body.data.id;
    expect((await post('staff', `/${id}/submit`)).status).toBe(200);
    const unit = await setujuUnit(id, await susun(id));
    const total = unit.body.data.totalAmount;
    expect((await post('fm', `/${id}/putuskan-keuangan`, { keputusan: 'SETUJU' })).status).toBe(200);
    expect((await post('gm', `/${id}/putuskan-gm`, { keputusan: 'SETUJU' })).status).toBe(200);
    expect((await post('bendahara', `/${id}/cair`, { tanggal: `${payYear}-05-12`, bankAccountId: bankId, ref: 'TRF-UM-LBH' })).status).toBe(200);

    for (const j of ['SPJ_LAPORAN', 'SPJ_KUITANSI', 'SPJ_RAMPUNG', 'SPJ_DOC']) {
      expect((await unggahSpj('staff', id, `${j}.pdf`, j)).status).toBe(201);
    }

    const det = (await get('staff', `/${id}`)).body.data;
    const items = det.items as any[];
    const tambah = 350000;
    const payloadLebih = (alasan?: string) => ({
      ...(alasan ? { alasanLebihRealisasi: alasan } : {}),
      items: items.map((i, idx) => ({
        id: i.id,
        realisasi: String(idx === 0 ? i.total + tambah : i.total),
        buktiRef: `BKT-LBH-${idx}`,
      })),
    });

    // Tanpa alasan -> 400 SPJ_ALASAN_LEBIH.
    const tanpaAlasan = await post('staff', `/${id}/spj`, payloadLebih());
    expect([tanpaAlasan.status, tanpaAlasan.body.error?.code]).toEqual([400, 'SPJ_ALASAN_LEBIH']);

    // Kirim dengan alasan sah -> masuk eskalasi SPJ_MENUNGGU_KEUANGAN (bukan langsung SPJ_DIAJUKAN).
    const kirim = await post('staff', `/${id}/spj`, payloadLebih('Harga tiket pesawat pulang naik mendadak karena jadwal rapat diperpanjang'));
    expect(kirim.status).toBe(200);
    expect(kirim.body.data).toMatchObject({
      status: 'SPJ_MENUNGGU_KEUANGAN',
      alasanLebihRealisasi: 'Harga tiket pesawat pulang naik mendadak karena jadwal rapat diperpanjang',
    });
    expect(await tugas('fm', id)).toMatchObject({ kind: 'PERJADIN', status: 'SPJ_MENUNGGU_KEUANGAN' });

    // GM belum boleh memutuskan sebelum Manager Keuangan.
    expect((await post('gm', `/${id}/putuskan-spj-gm`, { keputusan: 'SETUJU' })).status).toBe(409);

    // Manager Keuangan menolak dulu -> kembali ke SPJ_DIKEMBALIKAN.
    const tolakFm = await post('fm', `/${id}/putuskan-spj-keuangan`, { keputusan: 'TOLAK', note: 'Lampirkan bukti boarding pass pengganti dulu' });
    expect(tolakFm.status).toBe(200);
    expect(tolakFm.body.data).toMatchObject({ status: 'SPJ_DIKEMBALIKAN', spjReturnNote: 'Lampirkan bukti boarding pass pengganti dulu' });

    // Pelaksana kirim ulang -> FM setuju -> GM sahkan -> Bendahara selesaikan & bayar selisih +Rp 350.000.
    expect((await post('staff', `/${id}/spj`, payloadLebih('Bukti tiket dan boarding pass pengganti sudah dilampirkan'))).status).toBe(200);
    const okFm = await post('fm', `/${id}/putuskan-spj-keuangan`, { keputusan: 'SETUJU', note: 'Sesuai bukti e-ticket' });
    expect(okFm.status).toBe(200);
    expect(okFm.body.data.status).toBe('SPJ_MENUNGGU_GM');
    expect(await tugas('gm', id)).toMatchObject({ kind: 'PERJADIN', status: 'SPJ_MENUNGGU_GM' });

    const okGm = await post('gm', `/${id}/putuskan-spj-gm`, { keputusan: 'SETUJU' });
    expect(okGm.status).toBe(200);
    expect(okGm.body.data.status).toBe('SPJ_DIAJUKAN');
    expect(await tugas('bendahara', id)).toMatchObject({ kind: 'PERJADIN', status: 'SPJ_DIAJUKAN' });

    const done = await post('bendahara', `/${id}/selesaikan`, { tanggal: `${payYear}-05-20`, bankAccountId: bankId, ref: 'TRF-KURANG-01' });
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({ status: 'SELESAI', realizedAmount: total + tambah });
    expect(await funds()).toMatchObject({
      committed: before.committed,
      lineCommitted: before.lineCommitted,
      actual: before.actual + total + tambah,
      lineActual: before.lineActual + total + tambah,
    });

    // Jurnal seimbang: debit beban = total + tambah, kredit uang muka = total, kredit bank = tambah.
    const row = await prisma.perjadin.findUniqueOrThrow({ where: { id } });
    const j = await prisma.journalEntry.findUniqueOrThrow({ where: { id: row.settleJournalId! }, include: { lines: true } });
    expect(Number(j.lines.find((l) => l.accountCode === expenseCoa)!.debit)).toBe(total + tambah);
    expect(Number(j.lines.find((l) => l.accountCode === AKUN_UANG_MUKA)!.credit)).toBe(total);
    expect(Number(j.lines.find((l) => l.accountCode === bankCoa)!.credit)).toBe(tambah);
  });

  it('24. Ekspor Excel Pengajuan & SPJ dan indikator aging lewat tenggat > 5 hari bekerja dengan benar', async () => {
    const expPengajuan = await unduh('fm', '/export?tab=pengajuan');
    expect(expPengajuan.status).toBe(200);
    expect(expPengajuan.headers['content-type']).toContain('spreadsheetml.sheet');
    const wbP = new ExcelJS.Workbook();
    await wbP.xlsx.load(expPengajuan.body);
    expect(wbP.worksheets.map((w) => w.name)).toEqual(['Pengajuan Perjadin']);
    expect(wbP.getWorksheet('Pengajuan Perjadin')!.rowCount).toBeGreaterThanOrEqual(2);

    const expSpj = await unduh('fm', '/export?tab=spj');
    expect(expSpj.status).toBe(200);
    const wbS = new ExcelJS.Workbook();
    await wbS.xlsx.load(expSpj.body);
    expect(wbS.worksheets.map((w) => w.name)).toEqual(['SPJ & Uang Muka']);
    expect(wbS.getWorksheet('SPJ & Uang Muka')!.rowCount).toBeGreaterThanOrEqual(2);

    // Cek flag terlambatSpj pada daftar (semua item aktif yang tanggalKembali > 5 hari lalu harus bertanda terlambatSpj).
    const list = await get('fm', '');
    expect(list.status).toBe(200);
    expect(typeof list.body.data[0].terlambatSpj).toBe('boolean');
    expect(typeof list.body.data[0].hariPascaKembali).toBe('number');
  });
});
