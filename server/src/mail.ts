import { createTransport } from "nodemailer";

/** Dashboard address for links in emails and logs. */
export const webLink = (path: string) => `${(process.env.XGMEM_WEB_URL ?? "http://localhost:3001").replace(/\/$/, "")}${path}`;

// e.g. smtps://user:pass@smtp.example.com:465 or smtp://user:pass@smtp.example.com:587 (STARTTLS).
const transport = process.env.XGMEM_SMTP_URL ? createTransport(process.env.XGMEM_SMTP_URL) : null;

/** Sends a plain-text email. Without XGMEM_SMTP_URL (local use) the message goes to the server log instead. */
export async function sendMail(to: string, subject: string, text: string) {
  if (!transport) return console.log(`\n[mail] no XGMEM_SMTP_URL set, so not sent. To: ${to}\nSubject: ${subject}\n\n${text}\n`);
  await transport.sendMail({ from: process.env.XGMEM_MAIL_FROM || "xgmem <no-reply@localhost>", to, subject, text });
}
