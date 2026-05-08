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
    const mailer = await WorkerMailer.connect({
        credentials: {
            username: env.SMTP_USERNAME,
            password: env.SMTP_PASSWORD,
        },
        authType: options?.mailerOptions?.authType || 'plain',
        startTls: options?.mailerOptions?.startTls || false,
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure: options?.mailerOptions?.secure || false,
        logLevel: 4
    })

    await mailer.send(options.mailOptions)
}

export default sendMail;