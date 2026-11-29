# Email migration: Loops → Cloudflare Email Service

Handoff notes. Everything you need to pick this up cold.

> **Superseded on current provider (2026-11-29).** This Worker has since moved off Loops to
> **Resend** (`worker/email.js`), with all three templates already rendered in code as
> inline-styled HTML plus a plain-text fallback (`sendWelcomeEmail`, `sendResetEmail`,
> `sendContactNotification`), all `LOOPS_*` env vars retired in favor of `RESEND_API_KEY` and
> optional `EMAIL_FROM`, and `worker/routes/contact.js` guarding solely on `env.CONTACT_EMAIL`.
> The Loops-specific assumptions below (status note, template-porting step, and Loops secret
> cleanup) no longer apply; treat `worker/email.js`, `worker/auth.js`, and
> `worker/routes/contact.js` as the authoritative source for the current setup. The Cloudflare
> Email Service entitlement evidence and Workers binding notes below still apply if a migration
> from Resend to Cloudflare Email Service is later revisited.

## Status: BLOCKED on Workers Paid (checked 2026-07-28)

**Email Sending requires the Workers Paid plan ($5/mo). This account is on the free plan, so no
code in this document can be exercised yet.** Migration deliberately paused — nothing has been
changed in `worker/`. Loops remains live and untouched.

Evidence, so the next session doesn't re-derive it:

- `npx wrangler email sending list` → `Unauthorized [code: 2036]`. So does
  `npx wrangler email sending dns get arithmeticracer.com`. 2036 is *authenticated but not
  entitled* — the zone resolves fine, the email endpoints refuse.
- Not a stale token scope: `wrangler whoami` shows `email_sending (write)`, and a second,
  independent credential (the Cloudflare MCP token) hits the same 2036 on
  `/accounts/{id}/email/sending/zones`.
- `/user/subscriptions` and `/accounts/{id}/subscriptions` return exactly one subscription — a
  **free zone plan on `albertxu.com`**. There is no Workers Paid entry on the account.
- Docs confirm the rule: *"Sending to arbitrary recipients requires the Workers Paid plan. Sending
  to verified destination addresses in your account is free on all plans."*

**To unblock:** enable Workers Paid in the dashboard, then re-run
`npx wrangler email sending list`. If it returns a (possibly empty) list instead of 2036, the
entitlement is live and the plan below is good to execute as written.

### What the free plan *would* allow

Only sends to addresses already verified as Email Routing destinations. That covers exactly one of
the three paths:

| Path | Recipient | Free plan? |
|---|---|---|
| Welcome | arbitrary new user | ❌ needs Paid |
| Password reset | arbitrary user | ❌ needs Paid |
| Contact notification | `CONTACT_EMAIL` (own address) | ✅ verifiable destination |

Migrating contact alone was considered and rejected: it leaves auth mail on Loops, so the project
runs **two** email providers instead of one — the opposite of this migration's stated goal.

## Why

Transactional email is scattered across projects — this Worker is on Loops, albertxu.com is on
Resend. The trigger was Resend's free tier allowing only **one domain**, which doesn't work across
`arithmeticracer.com`, `albertxu.com`, and `arithmeticroyale.com`. Rather than pay $20/mo for
Resend Pro or run a service per project, consolidate on one provider.

**Cloudflare Email Service won over AWS SES** on:

- **No credentials in the Worker.** It's a binding (`env.EMAIL.send`), not an API key + fetch.
- **Bounce handling is automatic** — suppression list, soft-bounce retries, ISP feedback loops.
  On SES you build an SNS pipeline yourself or your sender reputation quietly rots.
- **DNS is already on Cloudflare**, so domain onboarding auto-writes SPF + DKIM.
- **No 24-hour wait.** SES requires a production-access review; until it clears you're capped at
  200/day to verified addresses only.
- **Cost.** 3,000 emails/month included on Workers Paid. SES would be ~$0.25/mo — the price gap is
  irrelevant at this volume, so it wasn't the deciding factor.
  **Correction (2026-07-28):** this bullet quietly assumed the account was already on Workers Paid.
  It isn't. The real marginal cost of choosing Cloudflare is **$5/mo**, versus ~$0.25/mo for SES
  and $0 for staying on Loops. That doesn't overturn the decision — the other four reasons
  (no credentials, automatic bounce handling, DNS already here, no review wait) stand on their own,
  and $5/mo buys Workers Paid generally, not just email. But the cost comparison as originally
  written was wrong and shouldn't be cited as-is.

Known tradeoff: Email Service has been in **public beta since April 2026**. That risk is bounded —
email is confined to `worker/email.js`, which has already survived Resend → Brevo → Loops without
`auth.js` noticing.

## Current state

Superseded (2026-11-29): the Loops wrapper (`sendTransactional`, `LOOPS_API_KEY`, and
`LOOPS_TEMPLATE_*`) has been replaced by Resend with in-code HTML/text templates. See the
authoritative files directly for the current send paths, env vars, and DI seam:

- `worker/email.js` (`worker/email.test.js`) — Resend wrapper, default sender, and templates (`sendEmail`, `sendWelcomeEmail`, `sendResetEmail`, `sendContactNotification`)
- `worker/auth.js` (`worker/auth.test.js`) — `RESEND_API_KEY` / `EMAIL_FROM` env list and welcome/reset callers
- `worker/routes/contact.js` (`worker/routes/contact.test.js`) — `CONTACT_EMAIL`-gated notification and `deps.sendMail` seam

## Target state

```jsonc
// wrangler.jsonc — top level AND the named preview env
{ "send_email": [{ "name": "EMAIL" }] }
```

```js
await env.EMAIL.send({
  to,
  from: { email: "noreply@arithmeticracer.com", name: "Arithmetic Racer" },
  subject,
  html,
  text,
});
```

No API key, no `authorization` header, no `transactionalId`.

## Steps

0. **Enable Workers Paid.** New blocking prerequisite — see Status above. Everything below fails
   with 2036 until this is done.
1. ~~**`wrangler login`**~~ — **done.** Already authenticated as `albertwxu@gmail.com`, account
   `5e7b2cb30cead8c65603f3c9a048b862`, with `email_sending (write)` in scope. Nothing to do here.
2. **Onboard the domain:** `npx wrangler email sending enable arithmeticracer.com`.
   Auto-writes SPF + DKIM into the Cloudflare zone. Confirm with
   `npx wrangler email sending dns get arithmeticracer.com`. Propagation is 5–15 min.
   Local wrangler is 4.88.0 and warns these are open-beta commands; 4.114.0 is available if they
   misbehave.
3. **Add the binding** to `wrangler.jsonc` — see the preview-env gotcha below.
4. **Port the three templates into code.** They currently live in the Loops dashboard. Either
   export the HTML from Loops first or write fresh ones. See "Templates move into code" below.
5. **Rewrite `worker/email.js`.** Keep `sendWelcomeEmail(env, {to})` and
   `sendResetEmail(env, {to, resetUrl})` signatures byte-identical so `auth.js` doesn't change.
   Keep the no-op-when-unconfigured behaviour, but key it on the **binding** being absent rather
   than `LOOPS_API_KEY`.
6. **Update `contact.js`** to the new `sendTransactional` shape, preserving the `deps.sendMail`
   seam. Drop the `env.LOOPS_TEMPLATE_CONTACT &&` guard — it becomes `env.CONTACT_EMAIL &&` alone.
7. **Rewrite both test files.** See the testing gotcha — this is the bulk of the work.
8. **Delete the Loops secrets** once deployed and verified.

## Gotchas

**Named envs don't inherit bindings.** See "`wrangler.jsonc` bindings never reach `env.preview`"
in `AGENTS.md`. `send_email` is a binding, so add it to *both* the top level and the `preview`
env, or preview deploys silently lose email.

**Templates move into code.** This is a real change in kind, not just a refactor. Loops is
template-first: the HTML lives in the dashboard, so copy edits are a dashboard change. On
Cloudflare the HTML lives in the Worker, so **copy edits become deploys**. The upside is that
email copy finally gets version-controlled and reviewed. Decide deliberately — probably a
`worker/email-templates.js` exporting functions that return `{subject, html, text}`.

**Always send both `html` and `text`.** Some clients only render plain text, and HTML-only sends
score worse with spam filters.

**Tests need reshaping, not patching.** Every current test asserts on `globalThis.fetch` — the URL,
the `authorization` header, the JSON body. A binding send never touches `fetch`, so those
assertions become meaningless. Replace with a fake binding:

```js
const EMAIL = { send: vi.fn(async () => ({ delivered: ["u@e.com"] })) };
await sendWelcomeEmail({ EMAIL }, { to: "u@e.com" });
expect(EMAIL.send).toHaveBeenCalledWith(expect.objectContaining({ to: "u@e.com" }));
```

Keep the no-op tests — just pass `{}` (no binding) instead of `{}` (no key). The intent survives;
only the mechanism changes.

**Local dev sends real email.** `{ "send_email": [{ "name": "EMAIL", "remote": true }] }` makes
`wrangler dev` deliver for real. Use addresses you control, and take `remote` back out before
deploying.

**Marketing is not permitted.** Cloudflare's FAQ: *"Email Service is intended only for
transactional emails. We plan to support marketing emails and bulk sender tooling in the future."*
The docs don't define "transactional," so the working line is:

- ✅ Welcome, password reset, contact notification — clearly fine.
- ✅ A **personalized** stats email ("your week: 47 races, 89% accuracy") — generated from that
  user's own activity, different for every recipient. Lifecycle mail, fine.
- ❌ A tournament promo, or a digest of site-wide top scores — same content to everyone, sent to
  drive engagement. That's marketing.

The risk isn't a rejected send, it's that **limits scale on account standing**. A promo blast that
draws spam complaints throttles the whole account — including password resets. If you want
tournament announcements, use a separate tool on a **subdomain**, so its complaint rate can't reach
the auth emails. Add `List-Unsubscribe` to anything recurring regardless.

**Other limits:** 50 recipients per email, 5 MiB total message size, 30 domains per zone. None
bite here. New accounts start on a conservative daily quota that scales with reputation.

## Verify

1. `npm test` — both suites, back to back (what each covers is in [`testing.md`](./testing.md)).
   The email and contact suites must pass rewritten, not skipped.
2. `npx wrangler email sending dns get arithmeticracer.com` — SPF + DKIM present.
3. Local: `npm run dev` with `"remote": true`, then sign up with a real address you control.
   Confirm the welcome email lands **in the inbox, not spam**.
4. Trigger a password reset; confirm `resetUrl` renders as a working link.
5. Submit the contact form; confirm the notification reaches `CONTACT_EMAIL` and that the message
   body is still excluded (`contact.js:252-253` — it's intentional, keep it that way).
6. Deploy, repeat 3–5 against production.
7. Check `emailSendingAdaptiveGroups` in the Cloudflare dashboard for delivery status. Watch that
   `spamScore` stays well under `spamThreshold` on the first real sends.

## Open decisions

- **Reuse the Loops HTML or rewrite?** Rewriting is likely faster than exporting, and the current
  templates are plain (welcome has no variables at all).
- ~~**Sender address.**~~ **Decided 2026-07-28:** all three emails send from
  `noreply@arithmeticracer.com` with **no reply-to**, including contact notifications. A
  reply-to pointing at the form submitter was considered and declined — it matches current Loops
  behaviour exactly, and the notification carries no body anyway, so replying from the inbox was
  never going to be the workflow. Deletion requests still get handled through admin.
- **Do `albertxu.com` at the same time?** It's a single `fetch` in
  `src/app/api/contact/route.ts` there. Doing both together means onboarding two domains in one
  sitting. Note the REST API uses `address` (not `email`) and `reply_to` (not `replyTo`) — it
  differs from the Workers binding shape used here.
