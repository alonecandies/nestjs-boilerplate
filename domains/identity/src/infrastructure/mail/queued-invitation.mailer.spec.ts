import { IDENTITY_MAIL_TEMPLATES_DIR } from '@domain/identity-contracts';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MailerModule, MailerService } from '@nestjs-modules/mailer';
import { mailConfig } from '@platform/config';
import { createMailerOptions, type MailJobData, MailService } from '@platform/mailer';
import { describe, expect, it, vi } from 'vitest';
import { INVITATION_MAIL_RETENTION, QueuedInvitationMailer } from './queued-invitation.mailer.js';

describe('QueuedInvitationMailer', () => {
  it('enqueues the tenant-invitation template, one job per invitation, deleted once done', async () => {
    const enqueue = vi.fn().mockResolvedValue({ jobId: 'x' });
    const mailer = new QueuedInvitationMailer({ enqueue } as unknown as MailService);
    const context = {
      tenantName: 'Acme',
      inviterName: 'Ada',
      roles: 'admin',
      token: 't'.repeat(43),
      acceptUrl: 'https://app.example.io/invitations/accept?token=abc',
      expiresAt: '2031-01-08T00:00:00.000Z',
    };

    await mailer.send({ to: 'bob@example.com', invitationId: 'inv-1', context });

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[0]).toEqual({
      to: 'bob@example.com',
      subject: 'Ada invited you to Acme',
      template: 'tenant-invitation',
      context,
      idempotencyKey: 'tenant-invitation-inv-1',
    });
    expect(enqueue.mock.calls[0]?.[1]).toEqual({ removeOnComplete: true, removeOnFail: true });
    expect(enqueue.mock.calls[0]?.[1]).toBe(INVITATION_MAIL_RETENTION);
  });

  it('keeps the raw token out of the subject when names look like placeholders', async () => {
    const cfg = mailConfig.parse({ MAIL_FROM: '"Acme" <no-reply@acme.test>' });
    @Module({
      imports: [
        MailerModule.forRootAsync({
          useFactory: () => ({
            ...createMailerOptions(cfg, [IDENTITY_MAIL_TEMPLATES_DIR]),
            transport: { jsonTransport: true },
          }),
        }),
      ],
    })
    class TestMailModule {}
    const app = await NestFactory.createApplicationContext(TestMailModule, { logger: false });
    try {
      const smtp = app.get(MailerService);
      const send = vi.spyOn(smtp, 'sendMail');
      const enqueue = vi.fn().mockResolvedValue({ jobId: 'x' });
      const token = 's3cret-invitation-token';
      await new QueuedInvitationMailer({ enqueue } as unknown as MailService).send({
        to: 'bob@example.com',
        invitationId: 'inv-1',
        context: {
          tenantName: '{{token}}',
          inviterName: '{{{ acceptUrl }}}',
          roles: 'admin',
          token,
          acceptUrl: `https://app.example.io/invitations/accept?token=${token}`,
          expiresAt: '2031-01-08T00:00:00.000Z',
        },
      });

      // What the worker does with the job data.
      const queue = { on: vi.fn() } as unknown as ConstructorParameters<typeof MailService>[0];
      await new MailService(queue, smtp, cfg).sendNow(enqueue.mock.calls[0]?.[0] as MailJobData);

      const info = (await send.mock.results[0]?.value) as { message: string };
      const sent = JSON.parse(info.message) as { subject: string; html: string };
      expect(sent.subject).toBe('{{{ acceptUrl }}} invited you to {{token}}');
      expect(sent.html).toContain('<title>Join {{token}}</title>');
      expect(sent.html).toContain('{{{ acceptUrl }}} invited you to {{token}}</h1>');
    } finally {
      await app.close();
    }
  });
});
