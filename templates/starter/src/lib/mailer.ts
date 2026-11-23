/**
 * SMTP mailer helper powered by worker-mailer.
 *
 * Connects to an SMTP server using credentials from env bindings
 * and sends an email in a single call.
 *
 * Required env bindings:
 *   - `SMTP_USERNAME` — SMTP login username
 *   - `SMTP_PASSWORD` — SMTP login password
 *   - `SMTP_HOST`     — SMTP server hostname
 *   - `SMTP_PORT`     — SMTP server port
 *
 * Usage:
 *   import sendMail from "../lib/mailer";
 *   await sendMail(env, {
 *     mailOptions: { from: "no-reply@example.com", to: "user@example.com", subject: "Hello", text: "Hi!" },
 *     mailerOptions: { secure: true },
 *   });
 */
import { WorkerMailer, EmailOptions, WorkerMailerOptions } from "worker-mailer"


const sendMail = async (env: CloudflareBindings, options: {mailerOptions?: WorkerMailerOptions, mailOptions: EmailOptions}) => {
    // SMTP_* are optional settings (set in the dashboard), not bindings wrangler generates types for
    const smtp = env as unknown as Record<string, string | undefined>
    if (!smtp.SMTP_HOST) throw new Error("sendMail needs SMTP_HOST, SMTP_PORT, SMTP_USERNAME and SMTP_PASSWORD")
    const mailer = await WorkerMailer.connect({
        credentials: {
            username: smtp.SMTP_USERNAME ?? '',
            password: smtp.SMTP_PASSWORD ?? '',
        },
        authType: options?.mailerOptions?.authType || 'plain',
        startTls: options?.mailerOptions?.startTls || false,
        host: smtp.SMTP_HOST,
        port: Number(smtp.SMTP_PORT || 587),
        secure: options?.mailerOptions?.secure || false,
        logLevel: 4
    })

    await mailer.send(options.mailOptions)
}

export default sendMail;