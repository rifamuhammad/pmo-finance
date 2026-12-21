import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { guessSpendType } from '../modules/costrequest/pajak.js';
import { Prisma } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * FIN-26 Pengadaan.
 * Purchasing mencatat penawaran minimal 3 vendor dari master vendor, memilih vendor, dan mengisi harga final.
 * Lalu Cost Control, Manager Keuangan, dan GM PMO berurutan. Disahkan GM: dana menjadi komitmen DRAUK.
 * Data dibuat sementara oleh tes lalu dihapus lagi. Angka hanya untuk tes.
 */
describe('FIN-26 Pengadaan', () => {
  const tag = `Q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Fin26!${tag}`;
  const fiscalYear = 2095; // 2090-2094 dipakai tes FIN-22 sampai FIN-28
  const roles = {
    staff: { code: `TEST_PGD_STAFF_${tag}`, perms: ['costrequest:view', 'costrequest:create', 'costrequest:submit'] },
    manager: { code: `TEST_PGD_MANAGER_${tag}`, perms: ['costrequest:view', 'costrequest:approve'] },
    purchasing: { code: `TEST_PGD_PURCHASING_${tag}`, perms: ['procurement:view', 'procurement:create', 'procurement:submit'] },
    cc: { code: `TEST_PGD_CC_${tag}`, perms: ['procurement:view', 'procurement:control'] },
    // Staff yang juga memegang izin Purchasing, untuk menguji pemisahan tugas.
    staffPur: {
      code: `TEST_PGD_STAFFPUR_${tag}`,
      perms: ['costrequest:view', 'costrequest:create', 'costrequest:submit', 'procurement:view', 'procurement:create', 'procurement:submit'],
    },
  };
  const email = (k: string) => `fin26.${k.toLowerCase()}.${tag.toLowerCase()}@test.local`;
  const token: Record<string, string> = {};
  const units: { id: string; ccId: string }[] = [];
  const vendor: Record<string, string> = {};
  const line: Record<string, string> = {};
  const cr: Record<string, string> = {};
  let budgetId = '';
  let periodId = '';
  let bankAccountId = '';
  let bgId = '';

  const as = (k: string) => ({ Authorization: `Bearer ${token[k]}` });
  const base = (id: string) => `/api/v1/cost-requests/${id}`;
  const api = {
    detail: (k: string, id = cr.main) => request(app).get(`${base(id)}/pengadaan`).set(as(k)),
    save: (k: string, body: object, id = cr.main) => request(app).put(`${base(id)}/pengadaan`).set(as(k)).send(body),
    submit: (k: string, id = cr.main) => request(app).post(`${base(id)}/pengadaan/submit`).set(as(k)).send({}),
    act: (k: string, action: string, body: object = {}, id = cr.main) => request(app).post(`${base(id)}/${action}`).set(as(k)).send(body),
  };
  const status = async (id = cr.main) => (await prisma.costRequest.findUniqueOrThrow({ where: { id } })).status;
  let itemIds: { a: string; b: string } = { a: '', b: '' };
  /** Body simpan pengadaan. Harga final item A (2 unit) dan item B (1 unit). */
  const body = (quotes: [string, string][], selected: string | null, priceA: string, priceB: string, selectionReason?: string) => ({
    quotations: quotes.map(([v, total], idx) => ({ vendorId: vendor[v], totalAmount: total, quotationNumber: `PNW-${idx + 1}`, deliveryDays: 7 })),
    selectedVendorId: selected ? vendor[selected] : null,
    ...(selectionReason ? { selectionReason } : {}),
    items: [
      { id: itemIds.a, unitPrice: priceA },
      { id: itemIds.b, unitPrice: priceB },
    ],
    // Pajak dikoreksi manual supaya angka tes tetap tanpa pajak. Mode otomatis diuji di 5c.
    taxManual: true, taxManualReason: 'Tes: vendor tanpa PPh sesuai dokumen.', 
    tax: { ppnIncluded: false, pphType: 'NONE', pphRate: '0' },
  });

  beforeAll(async () => {
    const ccs = await prisma.costCenter.findMany({ where: { isActive: true }, orderBy: { code: 'asc' } });
    for (const c of ccs) {
      if (!units.some((u) => u.id === c.businessUnitId)) units.push({ id: c.businessUnitId, ccId: c.id });
      if (units.length === 2) break;
    }
    for (const r of Object.values(roles)) {
      await prisma.role.create({ data: { code: r.code, name: r.code, description: 'Role sementara tes FIN-26', permissions: r.perms } });
    }
    // Manager Keuangan dan GM PMO memakai role asli, karena tahapnya dibatasi role.
    const people: [string, string, number | null][] = [
      ['staff', roles.staff.code, 0],
      ['manager', roles.manager.code, 0],
      ['managerB', roles.manager.code, 1],
      ['purchasing', roles.purchasing.code, null],
      ['cc', roles.cc.code, null],
      ['staffPur', roles.staffPur.code, 0],
      ['fm', 'FINANCE_MANAGER', null],
      ['gm', 'GM_PMO', null],
      ['admin', 'SUPER_ADMIN', null],
    ];
    for (const [k, role, u] of people) {
      await prisma.user.create({
        data: {
          email: email(k),
          fullName: `Tes ${k} FIN-26`,
          passwordHash: hashPassword(password),
          roleCode: role,
          businessUnitId: u === null ? null : units[u].id,
          isDemoData: false,
        },
      });
      const res = await request(app).post('/api/v1/auth/login').send({ email: email(k), password });
      expect(res.status).toBe(200);
      token[k] = res.body.data.token;
    }

    // Kode diawali ZZ supaya urut paling akhir. erp.test.ts mengambil vendor aktif pertama (urut kode),
    // jadi vendor sementara ini tidak boleh terambil tes lain yang berjalan paralel.
    const mkVendor = (k: string, extra: Partial<Prisma.VendorCreateInput> = {}) =>
      prisma.vendor.create({
        data: {
          code: `ZZ-T26-${tag}-${k}`,
          name: `Vendor ${k} ${tag}`,
          legalName: `PT Vendor ${k} ${tag}`,
          taxIdNpwp: `NPWP-${tag}-${k}`,
          category: 'Tes',
          contactName: 'Kontak Tes',
          email: `vendor.${k.toLowerCase()}.${tag.toLowerCase()}@test.local`,
          phone: '0210000000',
          address: 'Alamat tes FIN-26',
          bankName: 'Bank Tes',
          bankAccountNo: '1234567890',
          bankAccountHolder: 'PT Vendor Tes',
          isDemoData: false,
          ...extra,
        },
      });
    for (const k of ['V1', 'V2', 'V3', 'V4']) vendor[k] = (await mkVendor(k)).id;
    vendor.OFF = (await mkVendor('OFF', { status: 'INACTIVE' })).id;
    vendor.COI = (await mkVendor('COI', { hasConflictOfInterest: true, conflictNote: 'Keluarga pejabat pengadaan' })).id;

    // Periode dibuat tertutup. Kalau OPEN, accounting-engine bisa memilihnya sebagai periode cadangan
    // (startDate paling akhir), lalu jurnal erp.test.ts yang berjalan paralel masuk ke sini dan periode tidak bisa dihapus.
    // Alur pengajuan tidak memeriksa status periode, jadi tes ini tidak terpengaruh.
    periodId = (
      await prisma.fiscalPeriod.create({
        data: {
          code: `FY-${fiscalYear}`,
          name: `Tahun Buku ${fiscalYear} (tes FIN-26)`,
          startDate: new Date(`${fiscalYear}-01-01T00:00:00.000Z`),
          endDate: new Date(`${fiscalYear}-12-31T00:00:00.000Z`),
          status: 'CLOSED',
          isClosed: true,
        },
      })
    ).id;
    const fund = await prisma.fundSource.upsert({
      where: { code: 'FS-BLOCK-GRANT' },
      update: {},
      create: { code: 'FS-BLOCK-GRANT', name: 'Dana Block Grant UT', type: 'BLOCK_GRANT' },
    });
    const b = await prisma.budget.create({
      data: {
        docNumber: `DRAUK-${fiscalYear}-${tag}`,
        title: 'DRAUK tes FIN-26',
        businessUnitId: units[0].id,
        fiscalPeriodId: periodId,
        fundSourceId: fund.id,
        isDrauk: true,
        status: 'APPROVED',
        totalAllocated: new Prisma.Decimal('1200000'),
        createdById: 'test',
        createdByName: 'Tes FIN-26',
        isDemoData: false,
        lines: {
          create: [
            { costCenterId: units[0].ccId, accountCode: '520201010100', category: 'OPEX', description: 'Pos L1', allocatedAmount: new Prisma.Decimal('1000000') },
            { costCenterId: units[0].ccId, accountCode: '520201010100', category: 'OPEX', description: 'Pos L2', allocatedAmount: new Prisma.Decimal('200000') },
          ],
        },
      },
      include: { lines: true },
    });
    budgetId = b.id;
    line.L1 = b.lines.find((l) => l.description === 'Pos L1')!.id;
    line.L2 = b.lines.find((l) => l.description === 'Pos L2')!.id;

    bankAccountId = (
      await prisma.bankAccount.create({
        data: { domain: 'PENGELUARAN', code: `TST-${tag}-PGD`, bankName: 'Bank Tes FIN-26', accountNumberMasked: '000-****-0000', accountHolder: 'PMO Tes FIN-26', businessUnitId: units[0].id },
      })
    ).id;
    bgId = (
      await prisma.blockGrant.create({
        data: {
          code: `BG-${tag}-PGD`,
          fiscalYear,
          stage: 'Triwulan 1',
          receivedDate: new Date(`${fiscalYear}-01-10T00:00:00.000Z`),
          amount: new Prisma.Decimal('800000'),
          bankAccountId,
          status: 'DISETUJUI',
          createdById: 'test',
          createdByName: 'Tes FIN-26',
        },
      })
    ).id;
    // Unit A sudah menerima Rp 800.000 (FIN-24).
    await prisma.budgetAllocation.create({
      data: { blockGrantId: bgId, budgetId, amount: new Prisma.Decimal('800000'), proposedAmount: new Prisma.Decimal('800000'), unitStatus: 'DITERIMA', createdById: 'test', createdByName: 'Tes' },
    });

    // Pengajuan Rp 400.000 yang sudah disetujui Manager Unit, jadi sekarang di Purchasing.
    const created = await request(app)
      .post('/api/v1/cost-requests')
      .set(as('staff'))
      .send({
        neededDate: '2026-12-31', budgetId,
        title: 'Pengadaan laptop operasional',
        items: [
          { budgetLineId: line.L1, name: 'Laptop', costType: 'VARIABLE', quantity: 2, unit: 'UNIT', unitPrice: 150000 },
          { budgetLineId: line.L1, name: 'Tas laptop', costType: 'VARIABLE', quantity: 1, unit: 'PCS', unitPrice: 100000 },
        ],
      });
    expect(created.status).toBe(201);
    cr.main = created.body.data.id;
    itemIds = {
      a: created.body.data.items.find((i: any) => i.name === 'Laptop').id,
      b: created.body.data.items.find((i: any) => i.name === 'Tas laptop').id,
    };
    expect((await request(app).post(`${base(cr.main)}/submit`).set(as('staff'))).status).toBe(200);
    expect((await request(app).post(`${base(cr.main)}/approve`).set(as('manager'))).status).toBe(200);
  });

  afterAll(async () => {
    const crs = await prisma.costRequest.findMany({ where: { budgetId }, select: { id: true } });
    const ids = crs.map((c) => c.id);
    await prisma.notification.deleteMany({ where: { entityType: 'CostRequest', entityId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: [...ids, ...Object.values(vendor)] } } });
    await prisma.costRequest.deleteMany({ where: { id: { in: ids } } });
    // Pengaman: penawaran PR lama yang sempat memakai vendor tes ini ikut dibersihkan sebelum vendornya dihapus.
    await prisma.vendorQuotation.deleteMany({ where: { vendorId: { in: Object.values(vendor) } } });
    await prisma.vendor.deleteMany({ where: { id: { in: Object.values(vendor) } } });
    await prisma.budgetAllocation.deleteMany({ where: { blockGrantId: bgId } });
    await prisma.blockGrant.deleteMany({ where: { id: bgId } });
    await prisma.budget.deleteMany({ where: { id: budgetId } });
    await prisma.bankAccount.deleteMany({ where: { id: bankAccountId } });
    await prisma.fiscalPeriod.deleteMany({ where: { id: periodId } });
    await prisma.user.deleteMany({ where: { email: { startsWith: 'fin26.', endsWith: `.${tag.toLowerCase()}@test.local` } } });
    await prisma.role.deleteMany({ where: { code: { in: Object.values(roles).map((r) => r.code) } } });
  });

  it('1. Tanpa login ditolak (401)', async () => {
    expect((await request(app).get(`${base(cr.main)}/pengadaan`)).status).toBe(401);
    expect((await request(app).put(`${base(cr.main)}/pengadaan`).send({})).status).toBe(401);
    expect((await request(app).post(`${base(cr.main)}/pengadaan/submit`).send({})).status).toBe(401);
  });

  it('2. Role tanpa izin Purchasing tidak bisa mengisi atau meneruskan pengadaan (403)', async () => {
    const valid = body([['V1', '400000']], 'V1', '150000', '100000');
    expect((await api.save('staff', valid)).status).toBe(403);
    expect((await api.save('cc', valid)).status).toBe(403);
    expect((await api.submit('staff')).status).toBe(403);
    expect((await api.act('purchasing', 'cc-accept')).status).toBe(403);
  });

  it('3. Manager unit lain tidak bisa membuka data pengadaan, Manager unit sendiri bisa tanpa tombol aksi', async () => {
    expect((await api.detail('managerB')).status).toBe(403);
    const own = await api.detail('manager');
    expect(own.status).toBe(200);
    expect(Object.values(own.body.data.actions).every((v) => v === false)).toBe(true);
    const pur = await api.detail('purchasing');
    expect(pur.body.data.actions.canEditProcurement).toBe(true);
    expect(pur.body.data.minVendors).toBe(3);
  });

  it('4. Input tidak valid ditolak', async () => {
    const dup = await api.save('purchasing', body([['V1', '400000'], ['V1', '410000']], 'V1', '150000', '100000'));
    expect(dup.status).toBe(400);
    const off = await api.save('purchasing', body([['V1', '400000'], ['OFF', '390000']], 'V1', '150000', '100000'));
    expect(off.body.error.code).toBe('VENDOR_NOT_ACTIVE');
    const notQuoted = await api.save('purchasing', body([['V1', '400000']], 'V2', '150000', '100000'));
    expect(notQuoted.body.error.code).toBe('SELECTED_VENDOR_NOT_QUOTED');
    const coi = await api.save('purchasing', body([['COI', '400000']], 'COI', '150000', '100000'));
    expect(coi.body.error.code).toBe('VENDOR_CONFLICT_OF_INTEREST');
    const missing = await api.save('purchasing', { ...body([['V1', '400000']], 'V1', '150000', '100000'), items: [{ id: itemIds.a, unitPrice: '150000' }] });
    expect(missing.body.error.code).toBe('ITEMS_MISMATCH');
    const extra = await api.save('purchasing', { ...body([['V1', '400000']], 'V1', '150000', '100000'), status: 'MENUNGGU_GM' });
    expect(extra.status).toBe(400);
    const decimals = await api.save('purchasing', body([['V1', '400000.123']], 'V1', '150000', '100000'));
    expect(decimals.status).toBe(400);
    expect(await status()).toBe('DISETUJUI_UNIT');
  });

  it('5. Harga final yang melebihi dana unit ditolak, data tidak berubah', async () => {
    // 2 x 400.000 + 100.000 = 900.000, dana unit hanya 800.000.
    const res = await api.save('purchasing', body([['V1', '900000']], 'V1', '400000', '100000'));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('COST_REQUEST_EXCEEDS_FUNDS');
    const row = await prisma.costRequest.findUniqueOrThrow({ where: { id: cr.main } });
    expect(Number(row.totalAmount)).toBe(400000);
    expect(await prisma.costRequestQuotation.count({ where: { costRequestId: cr.main } })).toBe(0);
  });

  it('5b. FIN-49: jenis belanja tidak dipilih, sistem menebak dan pajak tetap langsung terhitung', async () => {
    const { tax: _tax, taxManual: _m, taxManualReason: _r, ...noTax } = body([['V1', '400000'], ['V2', '420000'], ['V3', '450000']], 'V1', '150000', '100000');
    await prisma.costRequest.update({ where: { id: cr.main }, data: { pphType: null, spendType: null } });
    const saved = await api.save('purchasing', noTax);
    expect(saved.status).toBe(200);
    expect(saved.body.data.tax).toMatchObject({ filled: true, manual: false });
    expect(['BARANG', 'JASA', 'JASA_PERORANGAN', 'SEWA_KONSTRUKSI']).toContain(saved.body.data.tax.spendType);
    expect(saved.body.data.problems.join(' ')).not.toContain('Pajak');

    expect(guessSpendType([{ from: 'item', text: 'Laptop kantor' }]).type).toBe('BARANG');
    expect(guessSpendType([{ from: 'item', text: 'Jasa instalasi jaringan' }])).toMatchObject({ type: 'JASA', from: 'item', word: 'jasa' });
    expect(guessSpendType([{ from: 'item', text: 'Kursi' }, { from: 'vendor', text: 'Sewa Gedung & Ruang' }])).toMatchObject({ type: 'SEWA_KONSTRUKSI', from: 'vendor' });
    const bad = await api.save('purchasing', { ...noTax, tax: { ppnIncluded: false, pphType: 'PPH23', pphRate: '0' } });
    expect(bad.status).toBe(400);
  });

  it('5c. Pajak otomatis dari jenis belanja dan status PKP vendor, koreksi manual wajib beralasan', async () => {
    const { tax: _tax, taxManual: _m, taxManualReason: _r, ...noTax } = body([['V1', '400000'], ['V2', '420000'], ['V3', '450000']], 'V1', '150000', '100000');
    const auto = await api.save('purchasing', { ...noTax, spendType: 'JASA' });
    expect(auto.status).toBe(200);
    expect(auto.body.data.tax).toMatchObject({ filled: true, manual: false, spendType: 'JASA', ppnIncluded: true, pphType: 'PPH23', pphRate: 2 });
    // Isian pajak dari klien diabaikan selama mode otomatis.
    const ignored = await api.save('purchasing', { ...noTax, spendType: 'JASA', tax: { ppnIncluded: false, pphType: 'NONE', pphRate: '0' } });
    expect(ignored.body.data.tax.pphType).toBe('PPH23');
    const noReason = await api.save('purchasing', { ...noTax, spendType: 'JASA', taxManual: true, tax: { ppnIncluded: false, pphType: 'NONE', pphRate: '0' } });
    expect(noReason.status).toBe(200);
    expect(noReason.body.data.tax.manual).toBe(true);
    expect(noReason.body.data.tax.auto).toMatchObject({ pphType: 'PPH23' });
    expect(noReason.body.data.problems.join(' ')).toContain('alasan');
  });

  it('5d. Dasar harga dan PPh ditanggung PMO: beban ke pagu naik, penawaran tetap dibandingkan dengan harga vendor', async () => {
    const { tax: _tax, taxManual: _m, taxManualReason: _r, ...noTax } = body([['V1', '400000'], ['V2', '420000'], ['V3', '450000']], 'V1', '150000', '100000');
    const res = await api.save('purchasing', { ...noTax, taxManual: false, spendType: 'JASA', priceBasis: 'EXCL_PPN', pphBorne: true });
    expect(res.status).toBe(200);
    const t = res.body.data.tax;
    // Harga 400.000 belum termasuk PPN: PPN 44.000, tagihan 444.000. PPh 23 2% gross-up = 400.000 x 2 / 98 = 8.163,27.
    expect(t).toMatchObject({ basis: 'EXCL_PPN', pphBorne: true, price: 400000, ppn: 44000, total: 444000, pph: 8163.27, beban: 452163.27, net: 444000 });
    const row = await prisma.costRequest.findUniqueOrThrow({ where: { id: cr.main }, include: { items: true } });
    expect(Number(row.priceAmount)).toBe(400000);
    expect(Number(row.totalAmount)).toBe(452163.27);
    // Beban dibagi ke item sebanding harganya, jumlahnya sama dengan beban.
    expect(row.items.reduce((s, i) => s + Math.round(Number(i.totalAmount) * 100), 0)).toBe(45216327);
    expect(row.items.reduce((s, i) => s + Math.round(Number(i.priceAmount) * 100), 0)).toBe(40000000);
    expect(res.body.data.problems.join(' ')).not.toContain('melebihi penawaran');

    // Kembali ke default: harga termasuk PPN, PPh dipotong. Beban kembali sama dengan harga.
    const back = await api.save('purchasing', { ...noTax, taxManual: false, spendType: 'JASA', priceBasis: null, pphBorne: false });
    expect(back.body.data.tax).toMatchObject({ basis: 'INCL_PPN', pphBorne: false, beban: 400000 });
  });

  it('5e. Harga final boleh lebih rendah dari penawaran (hasil negosiasi), tidak boleh lebih tinggi', async () => {
    const strip = (b: Record<string, unknown>) => {
      const { tax: _t, taxManual: _m, taxManualReason: _r, ...rest } = b;
      return { ...rest, taxManual: false, spendType: 'JASA', priceBasis: null, pphBorne: false };
    };
    const quotes: [string, string][] = [['V1', '400000'], ['V2', '420000'], ['V3', '450000']];
    const lower = await api.save('purchasing', strip(body(quotes, 'V1', '140000', '100000')));
    expect(lower.status).toBe(200);
    expect(lower.body.data.problems.join(' ')).not.toContain('melebihi penawaran');
    const higher = await api.save('purchasing', strip(body(quotes, 'V1', '150000', '100001')));
    expect(higher.status).toBe(200);
    expect(higher.body.data.problems.join(' ')).toContain('melebihi penawaran');
    expect((await api.submit('purchasing')).status).toBe(400);
    // Kembali ke harga yang sama dengan penawaran untuk tes berikutnya.
    const same = await api.save('purchasing', strip(body(quotes, 'V1', '150000', '100000')));
    expect(same.body.data.problems.join(' ')).not.toContain('melebihi penawaran');
  });

  it('6. Kurang dari 3 vendor belum bisa diteruskan ke Cost Control', async () => {
    const saved = await api.save('purchasing', body([['V1', '400000'], ['V2', '420000']], 'V1', '150000', '100000'));
    expect(saved.status).toBe(200);
    expect(saved.body.data.problems.join(' ')).toContain('minimal 3 vendor');
    const res = await api.submit('purchasing');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('PROCUREMENT_INCOMPLETE');
    expect(await status()).toBe('DISETUJUI_UNIT');
  });

  it('7. Total harga final tidak boleh melebihi penawaran vendor terpilih', async () => {
    const saved = await api.save('purchasing', body([['V1', '450000'], ['V2', '420000'], ['V3', '470000']], 'V2', '160000', '130000'));
    expect(saved.status).toBe(200);
    expect(saved.body.data.problems.join(' ')).toContain('melebihi penawaran');
    expect((await api.submit('purchasing')).status).toBe(400);
  });

  it('8. Memilih vendor yang bukan termurah wajib dengan alasan', async () => {
    await api.save('purchasing', body([['V1', '450000'], ['V2', '420000'], ['V3', '470000']], 'V1', '160000', '130000'));
    const res = await api.submit('purchasing');
    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain('termurah');
  });

  it('9. Data lengkap: diteruskan ke Cost Control dengan harga final, estimasi Staff tetap tersimpan', async () => {
    const saved = await api.save('purchasing', {
      ...body([['V1', '450000'], ['V2', '420000'], ['V3', '470000']], 'V1', '160000', '130000', 'Garansi 3 tahun dan pengiriman lebih cepat'),
      paymentTermDays: 30,
    });
    expect(saved.body.data.problems).toEqual([]);
    expect(saved.body.data.paymentTermDays).toBe(30);
    expect(saved.body.data.quotations.find((q: any) => q.vendorId === vendor.V2).isLowest).toBe(true);
    const res = await api.submit('purchasing');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('MENUNGGU_CC');
    expect(res.body.data.totalAmount).toBe(450000);
    expect(res.body.data.estimatedAmount).toBe(400000);
    expect(await prisma.notification.count({ where: { entityId: cr.main, roleCode: 'COST_CONTROL' } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { entityId: cr.main, action: 'COST_REQUEST_PROCUREMENT_SAVED' } })).toBeGreaterThan(0);
  });

  it('10. Setelah diteruskan, data pengadaan terkunci', async () => {
    const res = await api.save('purchasing', body([['V1', '450000'], ['V2', '420000'], ['V3', '470000']], 'V2', '160000', '100000'));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
  });

  it('11. Cost Control mengembalikan ke Purchasing dengan catatan, lalu menerima', async () => {
    expect((await api.act('cc', 'cc-return', { note: '' })).status).toBe(400);
    const ret = await api.act('cc', 'cc-return', { note: 'Lampirkan penawaran resmi V1' });
    expect(ret.status).toBe(200);
    expect(ret.body.data.status).toBe('DISETUJUI_UNIT');
    expect(ret.body.data.returnedTo).toBe('PURCHASING');
    expect(await prisma.notification.count({ where: { entityId: cr.main, roleCode: 'PROCUREMENT', category: 'REVISION_REQUIRED' } })).toBe(1);
    // Penawaran tidak hilang saat dikembalikan.
    expect((await api.detail('purchasing')).body.data.quotations).toHaveLength(3);
    expect((await api.submit('purchasing')).status).toBe(200);
    const acc = await api.act('cc', 'cc-accept');
    expect(acc.body.data.status).toBe('MENUNGGU_KEUANGAN');
    expect(await prisma.notification.count({ where: { entityId: cr.main, roleCode: 'FINANCE_MANAGER' } })).toBe(1);
  });

  it('12. Urutan berlapis: GM tidak bisa mendahului Manager Keuangan, Manager Keuangan tidak bisa mengesahkan bagian GM', async () => {
    const gmFirst = await api.act('gm', 'finance-approve');
    expect(gmFirst.status).toBe(403);
    expect(gmFirst.body.error.code).toBe('WRONG_STAGE_ROLE');
    expect((await api.act('gm', 'gm-ratify')).status).toBe(409);
    expect((await api.act('cc', 'finance-approve')).status).toBe(403);
    expect((await api.act('fm', 'finance-return', {})).status).toBe(400);

    const fm = await api.act('fm', 'finance-approve');
    expect(fm.status).toBe(200);
    expect(fm.body.data.status).toBe('MENUNGGU_GM');
    const fmAgain = await api.act('fm', 'gm-ratify');
    expect(fmAgain.status).toBe(403);
    expect(fmAgain.body.error.code).toBe('WRONG_STAGE_ROLE');
  });

  it('13. GM PMO mengesahkan: harga final menjadi komitmen DRAUK, lanjut ke Bendahara', async () => {
    expect((await api.act('gm', 'gm-reject', { note: '' })).status).toBe(400);
    const res = await api.act('gm', 'gm-ratify');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('MENUNGGU_BENDAHARA');
    // FIN-51: jatuh tempo = tanggal disahkan + termin 30 hari, belum lewat.
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
    expect(res.body.data.dueDate).toBe(new Date(Date.parse(`${today}T00:00:00.000Z`) + 30 * 86_400_000).toISOString().slice(0, 10));
    expect(res.body.data.overdueDays).toBe(-30);
    expect(res.body.data.aging).toBe('BELUM');
    const b = await prisma.budget.findUniqueOrThrow({ where: { id: budgetId } });
    expect(Number(b.totalCommitted)).toBe(450000);
    const l1 = await prisma.budgetLine.findUniqueOrThrow({ where: { id: line.L1 } });
    expect(Number(l1.committedAmount)).toBe(450000);
    const detail = await api.detail('gm');
    expect(detail.body.data.selectedVendor.id).toBe(vendor.V1);
    expect(detail.body.data.actions.canRatify).toBe(false);
  });

  it('14. Pembuat pengajuan tidak bisa memproses pengadaannya sendiri', async () => {
    const created = await request(app)
      .post('/api/v1/cost-requests')
      .set(as('staffPur'))
      .send({ neededDate: '2026-12-31', budgetId, title: 'Kertas untuk unit', items: [{ budgetLineId: line.L2, name: 'Kertas', costType: 'VARIABLE', quantity: 1, unit: 'RIM', unitPrice: 50000 }] });
    expect(created.status).toBe(201);
    cr.own = created.body.data.id;
    await request(app).post(`${base(cr.own)}/submit`).set(as('staffPur'));
    expect((await request(app).post(`${base(cr.own)}/approve`).set(as('manager'))).status).toBe(200);
    const res = await request(app)
      .put(`${base(cr.own)}/pengadaan`)
      .set(as('staffPur'))
      .send({ quotations: [], selectedVendorId: null, items: [{ id: created.body.data.items[0].id, unitPrice: '50000' }] });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
    expect((await api.detail('staffPur', cr.own)).body.data.actions.canEditProcurement).toBe(false);
  });

  it('15. Purchasing bisa mengubah data vendor, perubahan tercatat di audit log', async () => {
    const res = await request(app).patch(`/api/v1/procurement/vendors/${vendor.V4}`).set(as('purchasing')).send({ phone: '0219999999', contactName: 'Budi Tes' });
    expect(res.status).toBe(200);
    expect(res.body.data.phone).toBe('0219999999');
    const log = await prisma.auditLog.findFirst({ where: { entityId: vendor.V4, action: 'VENDOR_UPDATED' } });
    expect(log?.beforeData).toMatchObject({ phone: '0210000000' });

    const dup = await request(app).patch(`/api/v1/procurement/vendors/${vendor.V4}`).set(as('purchasing')).send({ taxIdNpwp: `NPWP-${tag}-V2` });
    expect(dup.status).toBe(409);
    expect((await request(app).patch(`/api/v1/procurement/vendors/${vendor.V4}`).set(as('purchasing')).send({})).status).toBe(400);
    expect((await request(app).patch(`/api/v1/procurement/vendors/${vendor.V4}`).set(as('purchasing')).send({ code: 'X' })).status).toBe(400);
    expect((await request(app).patch(`/api/v1/procurement/vendors/${vendor.V4}`).set(as('staff')).send({ phone: '0211111111' })).status).toBe(403);
  });

  it('16. Super Admin bisa menjalankan tahap Manager Keuangan dan GM PMO, audit mencatat actorRole SUPER_ADMIN', async () => {
    // Pakai pengajuan dari tes 14 (dibuat staffPur, sudah disetujui Manager Unit).
    const id = cr.own;
    const itemId = (await prisma.costRequestItem.findFirstOrThrow({ where: { costRequestId: id } })).id;
    const saved = await api.save(
      'purchasing',
      {
        quotations: [
          { vendorId: vendor.V1, totalAmount: '50000', quotationNumber: 'PNW-1', deliveryDays: 7 },
          { vendorId: vendor.V2, totalAmount: '55000', quotationNumber: 'PNW-2', deliveryDays: 7 },
          { vendorId: vendor.V3, totalAmount: '60000', quotationNumber: 'PNW-3', deliveryDays: 7 },
        ],
        selectedVendorId: vendor.V1,
        items: [{ id: itemId, unitPrice: '50000' }],
        taxManual: true, taxManualReason: 'Tes: vendor tanpa PPh sesuai dokumen.', 
        tax: { ppnIncluded: false, pphType: 'NONE', pphRate: '0' },
      },
      id
    );
    expect(saved.status).toBe(200);
    expect((await api.submit('purchasing', id)).status).toBe(200);
    expect((await api.act('cc', 'cc-accept', {}, id)).status).toBe(200);

    // Role lain tetap dikunci.
    expect((await api.act('gm', 'finance-approve', {}, id)).body.error.code).toBe('WRONG_STAGE_ROLE');

    expect((await api.detail('admin', id)).body.data.actions.canFinanceApprove).toBe(true);
    const fm = await api.act('admin', 'finance-approve', {}, id);
    expect(fm.status).toBe(200);
    expect(fm.body.data.status).toBe('MENUNGGU_GM');
    expect((await api.act('fm', 'gm-ratify', {}, id)).body.error.code).toBe('WRONG_STAGE_ROLE');

    expect((await api.detail('admin', id)).body.data.actions.canRatify).toBe(true);
    const gm = await api.act('admin', 'gm-ratify', {}, id);
    expect(gm.status).toBe(200);
    expect(gm.body.data.status).toBe('MENUNGGU_BENDAHARA');

    const logs = await prisma.auditLog.findMany({
      where: { entityId: id, action: { in: ['COST_REQUEST_FINANCE_APPROVED', 'COST_REQUEST_RATIFIED'] } },
    });
    expect(logs).toHaveLength(2);
    expect(logs.every((l) => l.actorRole === 'SUPER_ADMIN')).toBe(true);
  });
});
