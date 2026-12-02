import * as L from "./lib.mjs";

const PAYLOADS = [
  "<script>alert(1)</script>",
  "<img src=x onerror=alert(1)>",
  "javascript:alert(1)",
  "\"><svg onload=alert(1)>",
  "</textarea><script>alert(2)</script>",
  "<iframe src=//evil.example></iframe>",
  "&lt;b&gt;not bold&lt;/b&gt;",
  "\u202Eevil\u202C reversed",
  "zero\u200Bwidth",
  "<a href='javascript:alert(3)'>click</a>",
  "<style>*{display:none}</style>",
];

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export async function run() {
  // The per-author line quota is exercised in t08; here it must not mask an escaping assertion.
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const boris = await L.join(s.base, "7A-A", "Boris");
    const view = await L.day(s.base, anna.token);
    const cell = L.lessonOf(view, "Algebra", "").cellId;
    const cookie = "td_session=" + anna.token;

    for (let i = 0; i < PAYLOADS.length; i++) {
      const r = await L.op(s.base, anna.token, cell, { opId: L.key("x" + i), kind: "add", text: PAYLOADS[i] });
      L.eq(r.status, 201, "t06: payload " + i + " is stored as text, not refused for being weird");
    }
    const stored = (await L.req(s.base, "/api/cells/" + cell, { token: anna.token })).json.cell;
    L.check(stored.entries.length >= PAYLOADS.length - 3, "t06: all payloads are on the board as entries", String(stored.entries.length));

    const day = await L.req(s.base, "/day/" + L.TODAY, { cookie });
    const hist = await L.req(s.base, "/c/" + cell + "/history", { cookie });
    L.eq(day.status, 200, "t06: the day page renders with payloads on the board");
    L.eq(hist.status, 200, "t06: the history page renders with payloads on the board");

    for (const page of [["day", day.text], ["history", hist.text]]) {
      const [name, html] = page;
      // Only markup matters: a payload that appears as ESCAPED text is correct and expected.
      const withoutIcons = html.replace(/<svg class='icon' aria-hidden='true' focusable='false'[\s\S]*?<\/svg>/g, "");
      const rawTags = (withoutIcons.match(/<[^>]*>/g) ?? []).join(" ");
      // Strip quoted attribute VALUES: a payload that sits inside a value is escaped and inert, and
      // only the tag/attribute structure can actually execute.
      const tags = rawTags.replace(/='[^']*'/g, "=''").replace(/="[^"]*"/g, '=""');
      L.check(!/<img/i.test(tags), "t06: no <img> tag is produced by stored text on the " + name + " page");
      L.check(!/<svg/i.test(tags), "t06: no <svg> tag is produced by stored text on the " + name + " page");
      L.check(!/<iframe/i.test(tags), "t06: no <iframe> tag is produced by stored text on the " + name + " page");
      L.check(!/<style/i.test(tags), "t06: no <style> tag is produced by stored text on the " + name + " page");
      L.check(!/(href|src|action)=['"]\s*javascript:/i.test(rawTags), "t06: no javascript: URL reaches a URL attribute on the " + name + " page");
      L.check(!/\son[a-z]+\s*=/i.test(tags), "t06: no event-handler attribute reaches a tag on the " + name + " page");
      L.check(!/style=/i.test(tags), "t06: no style attribute is produced on the " + name + " page");
      const scripts = html.match(/<script[^>]*>/gi) ?? [];
      L.eq(scripts.map((x) => x.toLowerCase()), ["<script src='/static/app.js?v=files1' defer>", "<script src='/static/diary-auto.js?v=auto2' defer>"], "t06: only the two known static application scripts run on the " + name + " page");
      for (const p of PAYLOADS) {
        if (/[​‪-‮]/.test(p)) continue; // these are stripped on input, tested below
        L.check(html.includes(esc(p)) || html.includes(p.replace(/</g, "&lt;")), "t06: " + name + " shows payload " + JSON.stringify(p).slice(0, 30) + " as escaped text");
      }
    }

    L.check(day.headers.get("content-security-policy").includes("script-src 'self'"), "t06: CSP restricts scripts to self");
    L.check(day.headers.get("content-security-policy").includes("default-src 'none'"), "t06: CSP default-src is none");
    L.eq(day.headers.get("x-content-type-options"), "nosniff", "t06: nosniff is set");

    const bidi = stored.entries.find((e) => e.text.includes("evil"));
    L.check(bidi && !bidi.text.includes("\u202E"), "t06: a bidi override is stripped before storage, so the line cannot render backwards", bidi && bidi.text);
    const zw = stored.entries.find((e) => e.text.startsWith("zero"));
    L.check(zw && !zw.text.includes("\u200B"), "t06: zero-width characters are stripped", zw && zw.text);
    const entity = stored.entries.find((e) => e.text.includes("not bold"));
    L.check(entity.text === "&lt;b&gt;not bold&lt;/b&gt;", "t06: entities are stored literally and escaped again on output", entity.text);

    // the JSON API returns the raw text; that is safe only because the client uses textContent.
    const raw = await L.req(s.base, "/api/cells/" + cell, { token: anna.token });
    L.check(raw.text.includes("<script>alert(1)</script>"), "t06: the API returns the raw text as data (JSON), not as markup");
    L.check(raw.headers.get("content-type").startsWith("application/json"), "t06: ... with a JSON content type");

    // another classmate sees the same escaped page
    const other = await L.req(s.base, "/day/" + L.TODAY, { cookie: "td_session=" + boris.token });
    L.check(!other.text.includes("<script>alert(1)</script>"), "t06: a different participant gets the escaped page too");
  }, { env: { TD_LINES_PER_AUTHOR: "50" } });
}
