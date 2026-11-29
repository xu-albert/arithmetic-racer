// Unit tests for worker/email.js — Resend transactional email wrapper.
// Runs under vitest-pool-workers (cloudflare workerd runtime).

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  DEFAULT_EMAIL_FROM,
  sendContactNotification,
  sendEmail,
  sendResetEmail,
  sendWelcomeEmail,
} from "./email.js";

describe("sendEmail — no API key", () => {
  let warnSpy;
  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warnSpy.mockRestore();
    vi.restoreAllMocks();
  });

  test("no-ops when RESEND_API_KEY is missing — fetch is not called and recipient is redacted", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await sendEmail(
      {},
      { to: "alice@example.com", subject: "Hi", html: "<p>Hi</p>", text: "Hi" },
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: true });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(warnSpy.mock.calls[0][0]);
    expect(logged.kind).toBe("email_send_failed");
    expect(logged.err.message).toBe("no RESEND_API_KEY configured");
    expect(logged.context).toEqual({ to: "***@example.com", outcome: "skipped" });
    expect(warnSpy.mock.calls[0][0]).not.toContain("alice@example.com");
  });

  test("welcome email no-ops without API key", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await sendWelcomeEmail({}, { to: "user@example.com" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: true });
  });

  test("reset email no-ops without API key for a valid resetUrl", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await sendResetEmail(
      {},
      { to: "user@example.com", resetUrl: "https://arithmeticracer.com/reset?token=abc" },
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: true });
  });

  test("contact notification no-ops without API key", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await sendContactNotification(
      {},
      { to: "owner@example.test", kind: "bug", hasEmail: true },
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: true });
  });
});

describe("sendEmail — with API key (mocked fetch)", () => {
  let fetchMock;
  beforeEach(() => {
    fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ id: "email_test_123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test("posts to Resend with correct method, URL, headers, default from, and body shape", async () => {
    const res = await sendEmail(
      { RESEND_API_KEY: "re_test_key" },
      {
        to: "user@example.com",
        subject: "Test Subject",
        html: "<p>Hello</p>",
        text: "Hello",
      },
    );
    expect(res).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.method).toBe("POST");
    expect(init.headers["content-type"]).toBe("application/json");
    expect(init.headers.authorization).toBe("Bearer re_test_key");
    const body = JSON.parse(init.body);
    expect(body).toEqual({
      from: DEFAULT_EMAIL_FROM,
      to: "user@example.com",
      subject: "Test Subject",
      html: "<p>Hello</p>",
      text: "Hello",
    });
    expect(body.from).toBe("Arithmetic Racer <noreply@arithmeticracer.com>");
  });

  test("uses EMAIL_FROM override when set and falls back to default when blank", async () => {
    await sendEmail(
      { RESEND_API_KEY: "re_test_key", EMAIL_FROM: "  Custom <mail@example.test>  " },
      { to: "user@example.com", subject: "S", html: "<p>H</p>", text: "H" },
    );
    const firstBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(firstBody.from).toBe("Custom <mail@example.test>");

    await sendEmail(
      { RESEND_API_KEY: "re_test_key", EMAIL_FROM: "   " },
      { to: "user@example.com", subject: "S", html: "<p>H</p>", text: "H" },
    );
    const secondBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(secondBody.from).toBe(DEFAULT_EMAIL_FROM);
  });

  test("sendWelcomeEmail renders styled HTML and plain-text fallback linking to arithmeticracer.com", async () => {
    const res = await sendWelcomeEmail(
      { RESEND_API_KEY: "re_test_key" },
      { to: "newuser@example.com" },
    );
    expect(res).toEqual({ ok: true });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.from).toBe(DEFAULT_EMAIL_FROM);
    expect(body.to).toBe("newuser@example.com");
    expect(body.subject).toMatch(/welcome/i);
    expect(body.html).toContain("#1e3a5f");
    expect(body.html).toContain("#5cb85c");
    expect(body.html).toContain('href="https://arithmeticracer.com"');
    expect(body.text).toContain("https://arithmeticracer.com");
  });

  test("sendResetEmail sends valid https and http URLs with CTA button, fallback link, and plain text", async () => {
    const httpsUrl = "https://arithmeticracer.com/reset-password?token=tok_xyz";
    const res = await sendResetEmail(
      { RESEND_API_KEY: "re_test_key" },
      { to: "player@example.com", resetUrl: httpsUrl },
    );
    expect(res).toEqual({ ok: true });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.to).toBe("player@example.com");
    expect(body.subject).toMatch(/reset/i);
    expect(body.html).toContain(`href="${httpsUrl}"`);
    expect(body.html).toContain("#5cb85c");
    expect(body.text).toContain(httpsUrl);

    const httpRes = await sendResetEmail(
      { RESEND_API_KEY: "re_test_key" },
      { to: "player@example.com", resetUrl: "http://localhost:8787/reset-password?token=local_tok" },
    );
    expect(httpRes).toEqual({ ok: true });
  });

  test("sendResetEmail HTML-escapes dynamic resetUrl characters in href and link text", async () => {
    const resetUrl = "https://arithmeticracer.com/reset/it's?token=a&q=\"<b>x</b>\"";
    const res = await sendResetEmail(
      { RESEND_API_KEY: "re_test_key" },
      { to: "player@example.com", resetUrl },
    );
    expect(res).toEqual({ ok: true });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    const expectedEscaped =
      "https://arithmeticracer.com/reset/it&#39;s?token=a&amp;q=%22%3Cb%3Ex%3C/b%3E%22";
    expect(body.html).not.toContain("<b>x</b>");
    expect(body.html).toContain(`href="${expectedEscaped}"`);
    expect(body.html).toContain(`>${expectedEscaped}</a>`);
    expect(body.text).toContain("https://arithmeticracer.com/reset/it's?token=a&q=");
  });

  test("sendResetEmail refuses invalid or non-HTTP(S) schemes without calling fetch", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const badUrls = [
      "",
      null,
      undefined,
      "not-a-url",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "ftp://example.com/reset",
      "mailto:player@example.com",
      "https://arithmeticracer.com/reset\r\nBcc: evil@example.com",
    ];
    for (const resetUrl of badUrls) {
      const res = await sendResetEmail(
        { RESEND_API_KEY: "re_test_key" },
        { to: "secret-user@example.com", resetUrl },
      );
      expect(res).toEqual({ ok: false, status: 0, reason: "invalid_reset_url" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledTimes(badUrls.length);
    expect(errSpy.mock.calls[0][0]).toContain("***@example.com");
    expect(errSpy.mock.calls[0][0]).not.toContain("secret-user@example.com");
    errSpy.mockRestore();
  });

  test("sendContactNotification sends concise admin alert without leaking body or submitter email", async () => {
    const res = await sendContactNotification(
      { RESEND_API_KEY: "re_test_key" },
      {
        to: "owner@example.test",
        kind: "deletion",
        hasEmail: true,
        // Extra fields must be ignored even if a caller accidentally passes them.
        message: "private message body",
        email: "submitter@example.com",
      },
    );
    expect(res).toEqual({ ok: true });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.to).toBe("owner@example.test");
    expect(body.subject).toBe("New Arithmetic Racer contact (deletion)");
    expect(body.html).toContain("deletion");
    expect(body.html).toContain("Yes");
    expect(body.text).toContain("Kind: deletion");
    expect(body.text).toContain("Reply email provided: Yes");
    expect(JSON.stringify(body)).not.toContain("private message body");
    expect(JSON.stringify(body)).not.toContain("submitter@example.com");
  });

  test("sendContactNotification handles hasEmail=false and HTML-escapes kind", async () => {
    await sendContactNotification(
      { RESEND_API_KEY: "re_test_key" },
      { to: "owner@example.test", kind: '<script>x</script>\r\nInjected', hasEmail: false },
    );
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.subject).not.toMatch(/[\r\n]/);
    expect(body.html).not.toContain("<script>");
    expect(body.html).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(body.text).toContain("Reply email provided: No");
  });

  test("logs redacted recipient (does not throw) when Resend returns a non-2xx", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(
      new Response("server boom", { status: 500 }),
    );
    const res = await sendEmail(
      { RESEND_API_KEY: "re_test_key" },
      { to: "alice@example.com", subject: "Hi", html: "<p>Hi</p>", text: "Hi" },
    );
    expect(res).toEqual({ ok: false, status: 500 });
    expect(errSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(errSpy.mock.calls[0][0]);
    expect(logged.kind).toBe("email_send_failed");
    expect(logged.context.status).toBe(500);
    expect(logged.context.body).toBe("server boom");
    expect(logged.context.to).toBe("***@example.com");
    expect(errSpy.mock.calls[0][0]).not.toContain("alice@example.com");
    errSpy.mockRestore();
  });
});
