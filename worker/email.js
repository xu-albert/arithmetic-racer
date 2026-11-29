// Resend transactional email wrapper for the arithmetic-racer Worker.
//
// Three flavors of mail funnel through this module:
//   - sendWelcomeEmail        — fired on email/password signup (passive verification)
//   - sendResetEmail          — fired by better-auth's `sendResetPassword` callback
//   - sendContactNotification — best-effort admin alert on POST /api/contact
//
// Emails are rendered as clean, lightweight inline-styled HTML with a matching
// plain-text fallback — zero external dependencies, plain `fetch` to Resend's
// REST API.
//
// In environments without a `RESEND_API_KEY` (CI, fresh local dev) the wrapper
// no-ops with a warning log so signup and contact flows don't fail.
//
// Environment variables:
//   RESEND_API_KEY — Resend API key (optional in dev/CI)
//   EMAIL_FROM     — optional sender override (defaults to DEFAULT_EMAIL_FROM)

import { logError, logWarn, KINDS } from "./logger.js";

const RESEND_URL = "https://api.resend.com/emails";
const SITE_URL = "https://arithmeticracer.com";

export const DEFAULT_EMAIL_FROM = "Arithmetic Racer <noreply@arithmeticracer.com>";

/**
 * Reduce an address to `***@domain` for logging.
 *
 * Observability runs at head_sampling_rate 1, so anything logged here is
 * retained wholesale. The domain is enough to tell "all Gmail deliveries are
 * failing" from "one address is bad" without putting user addresses in logs.
 */
function redactEmail(address) {
  if (typeof address !== "string") return null;
  const at = address.lastIndexOf("@");
  return at === -1 ? "***" : `***@${address.slice(at + 1)}`;
}

/**
 * Escape HTML special characters so dynamic values are safe in text nodes and
 * double-quoted attributes.
 */
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Validate that a URL is an explicit http(s) URL without control characters.
 * Returns the normalized href string or null if invalid.
 */
function validateHttpUrl(value) {
  if (typeof value !== "string" || !value || /[\x00-\x1f\x7f]/.test(value)) {
    return null;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Resolve the `from` header from `env.EMAIL_FROM`, falling back to
 * `DEFAULT_EMAIL_FROM` when unset or blank.
 */
function resolveFrom(env) {
  if (typeof env?.EMAIL_FROM === "string" && env.EMAIL_FROM.trim().length > 0) {
    return env.EMAIL_FROM.trim();
  }
  return DEFAULT_EMAIL_FROM;
}

/**
 * Shared table-based email layout matching Arithmetic Racer's navy (#1e3a5f)
 * and green (#5cb85c) palette with inline CSS safe across Gmail, Apple Mail,
 * Outlook, and dark-mode clients.
 */
function renderLayout({ title, heading, bodyHtml, footerText }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light dark" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f7fb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#2c4761;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f7fb;padding:28px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background-color:#ffffff;border:1px solid #e1e8f1;border-radius:10px;overflow:hidden;">
          <tr>
            <td style="background-color:#1e3a5f;padding:20px 28px;">
              <span style="font-size:18px;font-weight:700;letter-spacing:0.2px;color:#ffffff;">Arithmetic Racer</span>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 28px 24px 28px;">
              <h1 style="margin:0 0 14px 0;font-size:21px;line-height:1.3;font-weight:700;color:#1e3a5f;">${escapeHtml(heading)}</h1>
              ${bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px;border-top:1px solid #e1e8f1;background-color:#f9fbfd;font-size:12px;line-height:1.5;color:#6b829c;">
              ${escapeHtml(footerText)}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function renderButton(href, label) {
  const escapedHref = escapeHtml(href);
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0;">
                <tr>
                  <td align="center" bgcolor="#5cb85c" style="border-radius:6px;background-color:#5cb85c;">
                    <a href="${escapedHref}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:12px 24px;font-size:15px;font-weight:700;line-height:1.2;color:#ffffff;text-decoration:none;border-radius:6px;">${escapeHtml(label)}</a>
                  </td>
                </tr>
              </table>`;
}

/**
 * Core helper. Sends one transactional email via Resend.
 * No-ops if `RESEND_API_KEY` is unset.
 *
 * @param {{ RESEND_API_KEY?: string, EMAIL_FROM?: string }} env
 * @param {{ to: string, subject: string, html: string, text: string }} input
 */
export async function sendEmail(env, { to, subject, html, text }) {
  if (!env?.RESEND_API_KEY) {
    logWarn(KINDS.EMAIL_SEND_FAILED, "no RESEND_API_KEY configured", {
      to: redactEmail(to),
      outcome: "skipped",
    });
    return { skipped: true };
  }

  const from = resolveFrom(env);
  const res = await fetch(RESEND_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env.RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from,
      to,
      subject,
      html,
      text,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    logError(KINDS.EMAIL_SEND_FAILED, `resend responded ${res.status}`, {
      status: res.status,
      body: body.slice(0, 500),
      to: redactEmail(to),
    });
    return { ok: false, status: res.status };
  }

  return { ok: true };
}

/**
 * Welcome email sent on email/password signup.
 *
 * @param {object} env
 * @param {{ to: string }} input
 */
export async function sendWelcomeEmail(env, { to }) {
  const subject = "Welcome to Arithmetic Racer";
  const escapedSite = escapeHtml(SITE_URL);
  const html = renderLayout({
    title: subject,
    heading: "Welcome to Arithmetic Racer",
    bodyHtml: `<p style="margin:0 0 14px 0;font-size:15px;line-height:1.6;color:#2c4761;">Your account is all set. Jump into a solo practice run, challenge friends in a private room, or queue for Quick Match to track your speed and climb the leaderboards.</p>
              ${renderButton(SITE_URL, "Start Racing")}
              <p style="margin:0;font-size:13px;line-height:1.5;color:#6b829c;">Or open <a href="${escapedSite}" style="color:#1e3a5f;text-decoration:underline;">${escapedSite}</a> in your browser.</p>`,
    footerText: "Arithmetic Racer · arithmeticracer.com",
  });
  const text = [
    "Welcome to Arithmetic Racer!",
    "",
    "Your account is all set. Jump into a solo practice run, challenge friends in a private room, or queue for Quick Match to track your speed and climb the leaderboards.",
    "",
    `Start racing: ${SITE_URL}`,
    "",
    "-- Arithmetic Racer",
  ].join("\n");

  return sendEmail(env, { to, subject, html, text });
}

/**
 * Password-reset email. better-auth supplies the full callback URL with a
 * one-time token.
 *
 * @param {object} env
 * @param {{ to: string, resetUrl: string }} input
 */
export async function sendResetEmail(env, { to, resetUrl }) {
  const safeUrl = validateHttpUrl(resetUrl);
  if (!safeUrl) {
    logError(KINDS.EMAIL_SEND_FAILED, "invalid resetUrl; refusing to send", {
      to: redactEmail(to),
    });
    return { ok: false, status: 0, reason: "invalid_reset_url" };
  }

  const subject = "Reset your Arithmetic Racer password";
  const escapedUrl = escapeHtml(safeUrl);
  const html = renderLayout({
    title: subject,
    heading: "Reset your password",
    bodyHtml: `<p style="margin:0 0 14px 0;font-size:15px;line-height:1.6;color:#2c4761;">We received a request to reset the password for your Arithmetic Racer account. Click the button below to choose a new password.</p>
              ${renderButton(safeUrl, "Reset Password")}
              <p style="margin:0 0 8px 0;font-size:13px;line-height:1.5;color:#6b829c;">If the button doesn't work, copy and paste this link into your browser:</p>
              <p style="margin:0 0 16px 0;font-size:13px;line-height:1.5;word-break:break-all;"><a href="${escapedUrl}" style="color:#1e3a5f;text-decoration:underline;">${escapedUrl}</a></p>
              <p style="margin:0;font-size:13px;line-height:1.5;color:#6b829c;">If you didn't request a password reset, you can safely ignore this email.</p>`,
    footerText: "Arithmetic Racer · arithmeticracer.com",
  });
  const text = [
    "Reset your Arithmetic Racer password",
    "",
    "We received a request to reset the password for your Arithmetic Racer account. Open the link below to choose a new password:",
    "",
    safeUrl,
    "",
    "If you didn't request a password reset, you can safely ignore this email.",
    "",
    "-- Arithmetic Racer",
  ].join("\n");

  return sendEmail(env, { to, subject, html, text });
}

/**
 * Concise admin alert when a new contact submission arrives.
 * Deliberately excludes the message body and submitter email for privacy.
 *
 * @param {object} env
 * @param {{ to: string, kind: string, hasEmail: boolean | string }} input
 */
export async function sendContactNotification(env, { to, kind, hasEmail }) {
  const rawKind = typeof kind === "string" && kind.trim() ? kind.trim() : "general";
  const safeKind = rawKind.replace(/[\r\n]+/g, " ");
  const hasEmailLabel = hasEmail === true || hasEmail === "yes" ? "Yes" : "No";
  const subject = `New Arithmetic Racer contact (${safeKind})`;

  const html = renderLayout({
    title: subject,
    heading: "New contact submission",
    bodyHtml: `<p style="margin:0 0 16px 0;font-size:15px;line-height:1.6;color:#2c4761;">A new submission arrived via the Arithmetic Racer contact form.</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px 0;border:1px solid #e1e8f1;border-radius:6px;background-color:#f9fbfd;">
                <tr>
                  <td style="padding:10px 14px;font-size:14px;font-weight:700;color:#1e3a5f;border-bottom:1px solid #e1e8f1;width:160px;">Kind</td>
                  <td style="padding:10px 14px;font-size:14px;color:#2c4761;border-bottom:1px solid #e1e8f1;">${escapeHtml(safeKind)}</td>
                </tr>
                <tr>
                  <td style="padding:10px 14px;font-size:14px;font-weight:700;color:#1e3a5f;width:160px;">Reply email provided</td>
                  <td style="padding:10px 14px;font-size:14px;color:#2c4761;">${hasEmailLabel}</td>
                </tr>
              </table>
              <p style="margin:0;font-size:13px;line-height:1.5;color:#6b829c;">For privacy, the message body and submitter email are excluded from this alert. Review the submission in the admin dashboard.</p>`,
    footerText: "Arithmetic Racer · Admin notification",
  });
  const text = [
    "New Arithmetic Racer contact submission",
    "",
    `Kind: ${safeKind}`,
    `Reply email provided: ${hasEmailLabel}`,
    "",
    "For privacy, the message body and submitter email are excluded from this alert. Review the submission in the admin dashboard.",
  ].join("\n");

  return sendEmail(env, { to, subject, html, text });
}
