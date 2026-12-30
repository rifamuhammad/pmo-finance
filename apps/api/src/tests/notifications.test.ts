import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { getUserNotifications, pushNotification } from '../shared/notifications.js';

describe('Notification Inbox Hygiene (Collapse, Workspace Inference & Anti-Stacking)', () => {
  const tag = `NT${Date.now().toString(36).toUpperCase()}`;
  let adminToken = '';
  let bendaharaToken = '';
  let adminUser: { id: string; roleCode: string };
  let bendaharaUser: { id: string; roleCode: string };
  const createdEntityIds: string[] = [];

  beforeAll(async () => {
    const login = async (email: string) => {
      const res = await request(app).post('/api/v1/auth/login').send({ email, password: 'DemoErp!2026' });
      expect(res.status).toBe(200);
      return res.body.data.token as string;
    };
    adminToken = await login('admin@pmoutama.demo.id');
    bendaharaToken = await login('bendahara@pmoutama.demo.id');
    adminUser = await prisma.user.findUniqueOrThrow({ where: { email: 'admin@pmoutama.demo.id' }, select: { id: true, roleCode: true } });
    bendaharaUser = await prisma.user.findUniqueOrThrow({ where: { email: 'bendahara@pmoutama.demo.id' }, select: { id: true, roleCode: true } });
  });

  afterAll(async () => {
    if (createdEntityIds.length > 0) {
      await prisma.notification.deleteMany({ where: { entityId: { in: createdEntityIds } } });
    }
  });

  it('collapses multiple resolved stages of the same CostRequest into max 1 row and tags workspace PENGELUARAN', async () => {
    const crId = `00000000-0000-4000-8000-${Date.now().toString().slice(-12).padStart(12, '0')}`;
    createdEntityIds.push(crId);

    const t0 = new Date(Date.now() - 15_000);
    const t1 = new Date(Date.now() - 10_000);
    const t2 = new Date(Date.now() - 5_000);

    await prisma.notification.createMany({
      data: [
        {
          roleCode: 'FINANCE_MANAGER',
          title: `Pengadaan PGJ-${tag} menunggu persetujuan Manager Keuangan`,
          message: 'BU-MICE · Perbaikan AC · Rp 14.500.000',
          category: 'APPROVAL_REQUIRED',
          severity: 'INFO',
          targetUrl: '/pengeluaran/pengajuan',
          entityType: 'CostRequest',
          entityId: crId,
          isRead: true,
          createdAt: t0,
        },
        {
          roleCode: 'GM_PMO',
          title: `Pengadaan PGJ-${tag} menunggu pengesahan`,
          message: 'BU-MICE · Perbaikan AC · Rp 14.500.000',
          category: 'APPROVAL_REQUIRED',
          severity: 'INFO',
          targetUrl: '/pengeluaran/pengajuan',
          entityType: 'CostRequest',
          entityId: crId,
          isRead: true,
          createdAt: t1,
        },
        {
          roleCode: 'BENDAHARA',
          title: `Pengadaan PGJ-${tag} siap dibayar dan dicatat`,
          message: 'BU-MICE · Perbaikan AC · Rp 14.500.000',
          category: 'APPROVAL_REQUIRED',
          severity: 'INFO',
          targetUrl: '/pengeluaran/pengajuan',
          entityType: 'CostRequest',
          entityId: crId,
          isRead: true,
          createdAt: t2,
        },
      ],
    });

    const res = await request(app).get('/api/v1/reports/notifications').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    const matches = (res.body.data as any[]).filter((n) => n.entityId === crId);
    expect(matches.length).toBe(1);
    expect(matches[0].workspace).toBe('PENGELUARAN');
    expect(matches[0].badgeLabel).toBe('Selesai');
    expect(matches[0].needsAction).toBe(false);
  });

  it('infers AKUNTANSI workspace for /laporan and LpjPackageVersion notifications', async () => {
    const lpjId = `00000000-0000-4000-8001-${Date.now().toString().slice(-12).padStart(12, '0')}`;
    createdEntityIds.push(lpjId);

    await pushNotification(prisma, {
      userId: adminUser.id,
      title: `LPJ Desember 2026 (${tag})`,
      message: 'Versi final v1 telah disahkan.',
      category: 'SYSTEM_INFO',
      severity: 'INFO',
      targetUrl: '/laporan/lpj',
      entityType: 'LpjPackageVersion',
      entityId: lpjId,
    });

    const result = await getUserNotifications(prisma, { userId: adminUser.id, roleCode: adminUser.roleCode }, 50);
    const item = result.items.find((n) => n.entityId === lpjId);
    expect(item).toBeTruthy();
    expect(item?.workspace).toBe('AKUNTANSI');
  });

  it('drops older resolved stage rows when an active unread stage exists for the same entity', async () => {
    const hnrId = `00000000-0000-4000-8002-${Date.now().toString().slice(-12).padStart(12, '0')}`;
    createdEntityIds.push(hnrId);

    await prisma.notification.create({
      data: {
        roleCode: 'FINANCE_MANAGER',
        title: `Usulan gaji ${tag} perlu diverifikasi`,
        message: 'HNR-2027-01',
        category: 'APPROVAL_REQUIRED',
        severity: 'INFO',
        targetUrl: `/pengeluaran/honorarium?buka=${hnrId}`,
        entityType: 'Honorarium',
        entityId: hnrId,
        isRead: true,
        createdAt: new Date(Date.now() - 8_000),
      },
    });
    await prisma.notification.create({
      data: {
        roleCode: 'BENDAHARA',
        title: `Honorarium ${tag} siap dibayar`,
        message: 'HNR-2027-01',
        category: 'PROCUREMENT_READY',
        severity: 'INFO',
        targetUrl: `/pengeluaran/honorarium?buka=${hnrId}`,
        entityType: 'Honorarium',
        entityId: hnrId,
        isRead: false,
        createdAt: new Date(),
      },
    });

    const res = await request(app).get('/api/v1/reports/notifications').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    const matches = (res.body.data as any[]).filter((n) => n.entityId === hnrId);
    expect(matches.length).toBe(1);
    expect(matches[0].needsAction).toBe(true);
    expect(matches[0].workspace).toBe('PENGELUARAN');

    const bRes = await request(app).get('/api/v1/reports/notifications').set('Authorization', `Bearer ${bendaharaToken}`);
    const bMatches = (bRes.body.data as any[]).filter((n) => n.entityId === hnrId);
    expect(bMatches.length).toBe(1);
    expect(bMatches[0].isRead).toBe(false);
    expect(bendaharaUser.id).toBeTruthy();
  });
});
