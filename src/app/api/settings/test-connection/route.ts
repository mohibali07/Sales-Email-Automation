import { NextRequest, NextResponse } from "next/server";
import nodemailer from "nodemailer";
import { ImapFlow } from "imapflow";
import { AuthError, requireAuth } from "@/lib/auth";
import { getAppConfig } from "@/lib/config";
import { decryptUserCredentials } from "@/lib/db";

export async function POST(req: NextRequest) {
  try {
    const user = await requireAuth();
    const cfg = getAppConfig();
    const saved = decryptUserCredentials(user, cfg.appSecretKey);
    const body = (await req.json()) as {
      smtp_host?: string;
      smtp_port?: number;
      smtp_use_ssl?: boolean;
      smtp_user?: string;
      smtp_password?: string | null;
      imap_host?: string;
      imap_port?: number;
      imap_user?: string;
      imap_password?: string | null;
    };

    const smtpHost = (body.smtp_host || user.smtp_host).trim();
    const smtpPort = Number(body.smtp_port || user.smtp_port || 465);
    const smtpSsl = body.smtp_use_ssl !== undefined ? Boolean(body.smtp_use_ssl) : Boolean(user.smtp_use_ssl);
    const smtpUser = (body.smtp_user || user.smtp_user || user.sender_email).trim();
    const smtpPass = body.smtp_password ? body.smtp_password : saved.smtpPassword;

    const imapHost = (body.imap_host || user.imap_host).trim();
    const imapPort = Number(body.imap_port || user.imap_port || 993);
    const imapUser = (body.imap_user || user.imap_user || user.sender_email).trim();
    const imapPass = body.imap_password ? body.imap_password : saved.imapPassword;

    let smtpRes = { ok: false, detail: "Not tested" };
    if (!smtpHost || !smtpUser || !smtpPass) {
      smtpRes = { ok: false, detail: "Missing SMTP host, username, or password." };
    } else {
      try {
        const transporter = nodemailer.createTransport({
          host: smtpHost,
          port: smtpPort,
          secure: smtpSsl,
          auth: { user: smtpUser, pass: smtpPass },
          connectionTimeout: 12000,
        });
        await transporter.verify();
        smtpRes = { ok: true, detail: `Connected to ${smtpHost}:${smtpPort} as ${smtpUser}` };
      } catch (err: unknown) {
        smtpRes = { ok: false, detail: err instanceof Error ? err.message : String(err) };
      }
    }

    let imapRes = { ok: false, detail: "Not tested" };
    if (!imapHost || !imapUser || !imapPass) {
      imapRes = { ok: false, detail: "Missing IMAP host, username, or password." };
    } else {
      const client = new ImapFlow({
        host: imapHost,
        port: imapPort,
        secure: imapPort === 993,
        auth: { user: imapUser, pass: imapPass },
        logger: false,
      });
      try {
        await client.connect();
        await client.mailboxOpen("INBOX", { readOnly: true });
        imapRes = { ok: true, detail: `Connected to ${imapHost}:${imapPort} as ${imapUser}` };
      } catch (err: unknown) {
        imapRes = { ok: false, detail: err instanceof Error ? err.message : String(err) };
      } finally {
        await client.logout().catch(() => {});
      }
    }

    return NextResponse.json({ smtp: smtpRes, imap: imapRes });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    return NextResponse.json({ detail: "Test failed" }, { status: 500 });
  }
}
