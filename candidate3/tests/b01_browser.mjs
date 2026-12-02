import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import * as L from "./lib.mjs";

const require = createRequire(import.meta.url);
const PW = process.env.TD_PLAYWRIGHT ?? "/mnt/HDD500/telos/realtime-experiments/node_modules/playwright-core";
const CHROME = process.env.TD_CHROME ?? "/home/m13rix/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome";
const SHOTS = path.join(L.ROOT, "var", "evidence");

export async function run() {
  if (!existsSync(CHROME) || !existsSync(PW)) {
    L.check(false, "b01: Chromium/playwright-core not found, so browser acceptance is NOT proven", CHROME);
    return;
  }
  mkdirSync(SHOTS, { recursive: true });
  const { chromium } = require(PW);
  const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  const s = await L.start({ env: { TD_JOIN_LIMIT: "200" } });
  try {
    const errors = [];
    const dialogs = [];
    const mk = async (opts = {}) => {
      const ctx = await browser.newContext({ viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, ...opts });
      const page = await ctx.newPage();
      page.on("pageerror", (e) => errors.push(String(e)));
      page.on("console", (m) => { if (m.type() === "error" && !/ERR_INTERNET_DISCONNECTED|ERR_NETWORK/.test(m.text())) errors.push(m.text()); });
      page.on("dialog", async (d) => { dialogs.push(d.message()); await d.dismiss(); });
      return { ctx, page };
    };
    const openAdd = async (loc) => {
      const more = loc.locator("details.more");
      if ((await more.getAttribute("open")) === null) await more.locator(":scope > summary").click();
    };
    const join = async (page, code, name) => {
      await page.goto(s.base + "/join-code");
      await page.fill("#code", code);
      await page.fill("#name", name);
      await page.click("button[type=submit]");
      await page.waitForURL(/\/day\//);
    };

    /* A. phone layout */
    const A = await mk();
    await join(A.page, "7A-A", "Anna");
    const m = await A.page.evaluate(() => {
      const wide = document.documentElement.scrollWidth - window.innerWidth;
      const small = [...document.querySelectorAll("button, a[href]")].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.left >= 0 && r.height < 44;
      }).map((el) => (el.textContent || "").trim().slice(0, 20) + ":" + Math.round(el.getBoundingClientRect().height));
      const ta = document.querySelector("textarea");
      return { wide, small, ta: ta ? getComputedStyle(ta).fontSize : null, lessons: document.querySelectorAll("section.lesson").length };
    });
    L.check(m.wide <= 1, "b01: no horizontal scrolling at 360 px", "overflow=" + m.wide);
    L.eq(m.small, [], "b01: every control is at least 44 px tall");
    L.check(parseFloat(m.ta) >= 16, "b01: the textarea is at least 16 px (no iOS zoom jump)", m.ta);
    L.check(m.lessons >= 5, "b01: the timetable is on the page", String(m.lessons));
    await A.page.screenshot({ path: path.join(SHOTS, "phone-day.png"), fullPage: true });

    /* B. add a line without a page reload; a second device adds a complementary line */
    const first = A.page.locator("section.lesson").first();
    const cellId = await first.getAttribute("data-cell");
    await openAdd(first);
    await first.locator("textarea[name=text]").fill("p.42 ex.3");
    await first.locator("form.add button[type=submit]").click();
    await A.page.waitForFunction((id) => {
      const el = document.getElementById("c_" + id);
      return el && el.textContent.includes("p.42 ex.3");
    }, cellId);
    L.check(true, "b01: an added line appears without a full page reload");

    const B = await mk();
    await join(B.page, "7A-A", "Boris");
    const bFirst = B.page.locator("section.lesson").first();
    await openAdd(bFirst);
    await bFirst.locator("textarea[name=text]").fill((await bFirst.locator("textarea[name=text]").inputValue())+"\nbring a ruler");
    await bFirst.locator("form.add button[type=submit]").click();
    await B.page.waitForFunction((id) => {
      const el = document.getElementById("c_" + id);
      return el && el.textContent.includes("bring a ruler");
    }, cellId);
    await A.page.reload();
    const both = (await A.page.locator("#c_" + cellId + " .entry-text").first().textContent()).split("\n");
    L.eq(both.sort(), ["bring a ruler", "p.42 ex.3"], "b01: two devices' complementary lines are both on the board");
    L.check((await A.page.locator("#c_" + cellId + " .lesson-facts").first().textContent()).includes("Anna"), "b01: the line shows its author");
    await A.page.screenshot({ path: path.join(SHOTS, "phone-two-lines.png"), fullPage: true });

    /* C. edit one document; earlier text remains recoverable from history. */
    await openAdd(A.page.locator('#c_'+cellId));
    await A.page.locator('#c_'+cellId+' textarea[name=text]').fill('bring a ruler');
    await A.page.locator('#c_'+cellId+' form.add button[type=submit]').click();
    await A.page.waitForFunction(id=>document.querySelector('#c_'+id+' .homework-text').textContent==='bring a ruler',cellId);
    L.check(true,'b01: one-field editing can remove part of an assignment');
    await A.page.locator('#c_'+cellId+' details.evidence>summary').click();
    await A.page.locator('#c_'+cellId+' a.hist').click();
    await A.page.waitForURL(/\/history/);
    L.check((await A.page.locator('main').textContent()).includes('p.42 ex.3'),'b01: previous homework remains in history');
    const undo=A.page.locator('li[data-kind=remove] form button').first();
    await Promise.all([A.page.waitForResponse(r=>r.url().endsWith('/retract')&&r.request().method()==='POST'),undo.click()]);
    await A.page.goto(s.base+'/day/'+L.TODAY);
    L.check((await A.page.locator('#c_'+cellId+' .homework-text').textContent()).includes('p.42 ex.3'),'b01: history undo restores the previous homework');

    /* D. stored text never executes */
    await A.page.evaluate(() => { window.__pwned = 0; });
    const f2 = A.page.locator("#c_" + cellId);
    await openAdd(f2);
    await f2.locator("textarea[name=text]").fill("<img src=x onerror=\"window.__pwned=1\">");
    await f2.locator("form.add button[type=submit]").click();
    await A.page.waitForFunction((id) => document.getElementById("c_" + id).textContent.includes("<img"), cellId);
    await A.page.waitForTimeout(300);
    L.eq(await A.page.evaluate(() => window.__pwned), 0, "b01: a stored <img onerror> payload does not execute");
    L.eq(dialogs, [], "b01: no dialog was opened by stored text");
    L.check((await A.page.locator("#c_" + cellId + " .entry-text").allTextContents()).some((t) => t.startsWith("<img")), "b01: the payload is shown literally as text");

    /* E. a dead connection keeps the sentence on the device */
    await A.ctx.setOffline(true);
    const f3 = A.page.locator("#c_" + cellId);
    await openAdd(f3);
    await f3.locator("textarea[name=text]").fill("typed while offline");
    await f3.locator("form.add button[type=submit]").click();
    await A.page.waitForFunction(() => /сохранено на этом устройстве/i.test(document.body.textContent), null, { timeout: 5000 });
    const queued = await A.page.evaluate(() => localStorage.getItem("td3.homeworkQueue."+document.body.dataset.viewer));
    L.check(!!queued && queued.includes("typed while offline"), "b01: an offline write is queued in localStorage");
    // There is no service worker, so an offline reload cannot re-render the page. What must survive
    // is the sentence: it is in localStorage, and the next load (after the network is back) flushes it.
    await A.ctx.setOffline(false);
    await A.page.reload();
    await A.page.waitForFunction((id) => document.getElementById("c_" + id).textContent.includes("typed while offline"), cellId, { timeout: 10000 });
    L.check(true, "b01: a sentence typed with no connection survives a reload and lands when the network is back");
    const left = await A.page.evaluate(() => localStorage.getItem("td3.homeworkQueue."+document.body.dataset.viewer));
    L.check(left === "[]" || left === null, "b01: ... and the outbox is emptied once it has landed", String(left));

    /* F. no JavaScript at all */
    const C = await mk({ javaScriptEnabled: false });
    await join(C.page, "7A-A", "NoJS");
    const cFirst = C.page.locator("section.lesson").first();
    await openAdd(cFirst);
    await cFirst.locator("textarea[name=text]").fill("works without javascript");
    await cFirst.locator("form.add button[type=submit]").click();
    await C.page.waitForLoadState("load");
    L.check((await C.page.locator("#c_" + cellId + " .entry-text").allTextContents()).some(t=>t.includes("works without javascript")), "b01: joining and writing works with JavaScript disabled");

    L.eq(errors, [], "b01: no uncaught page errors or console errors");
  } finally {
    await browser.close();
    s.kill();
    await s.waitExit();
  }
}
