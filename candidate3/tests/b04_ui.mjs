import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import path from "node:path";
import * as L from "./lib.mjs";

// Behavioral acceptance for the redesigned web diary, using disposable synthetic classes.
export async function run() {
  const s = await L.start({ env: { TD_JOIN_LIMIT: "500" } });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
  });
  const page = await context.newPage(),
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const shotDir = path.join(L.ROOT, "var/evidence/desktop");
  mkdirSync(shotDir, { recursive: true });
  const day = async () =>
    (await L.req(s.base, "/api/day/" + L.TODAY, { token: person.token })).json;
  let person;
  try {
    person = await L.join(s.base, "7A-A", "Мира");
    await context.addCookies([
      { name: "td_session", value: person.token, url: s.base },
    ]);
    const original = (await day()).lessons,
      first = original[0],
      second = original[1];
    await L.op(s.base, person.token, first.cellId, {
      opId: L.key("ui_seed"),
      kind: "add",
      text: "§ 12, упражнения 3 и 4. Повторить правила.",
    });
    await L.op(s.base, person.token, second.cellId, {
      opId: L.key("ui_seed2"),
      kind: "add",
      text: "Прочитать рассказ. Подготовить короткий пересказ.",
    });
    await page.goto(s.base + "/day/" + L.TODAY);
    await page.evaluate(() => document.fonts.ready);
    L.eq(
      await page.locator("html").getAttribute("lang"),
      "ru",
      "b04: interface language is Russian",
    );
    L.eq(
      await page.locator(".week-day").count(),
      7,
      "b04: calendar contains the full week",
    );
    L.eq(
      await page.locator(".week-day[aria-current=date]").count(),
      1,
      "b04: one selected date",
    );
    L.eq(
      await page.locator(".day-aside").count(),
      0,
      "b04: no technical summary sidebar",
    );
    L.check(
      await page
        .locator(".homework-preview")
        .first()
        .innerText()
        .then((t) => t.includes("упражнения")),
      "b04: homework is visible without opening a menu",
    );
    L.eq(
      await page
        .locator(
          ".official-inline:visible,.checkin:visible,.line-actions:visible",
        )
        .count(),
      0,
      "b04: source and destructive controls stay out of the reading view",
    );
    L.check(
      await page.evaluate(() => document.fonts.check("15px Onest")),
      "b04: Cyrillic font loads locally",
    );
    for (const width of [360, 1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      L.check(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1,
        ),
        "b04: no horizontal page overflow at " + width,
      );
      const metrics = await page.evaluate(() => ({
        unlabeled: [
          ...document.querySelectorAll(
            "input:not([type=hidden]),textarea,select",
          ),
        ].filter(
          (e) =>
            !e.getAttribute("aria-label") &&
            !e.closest("label") &&
            !(e.id && document.querySelector('label[for="' + e.id + '"]')),
        ).length,
        heads: document.querySelectorAll("h1").length,
      }));
      L.eq(metrics.unlabeled, 0, "b04: all fields labeled at " + width);
      L.eq(metrics.heads, 1, "b04: one page heading at " + width);
      await page.screenshot({
        path: path.join(shotDir, "diary-" + width + ".png"),
        fullPage: true,
      });
    }
    for (const width of [360, 1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      const firstRow = page.locator("section.lesson").first();
      for (const kind of ["more", "evidence"]) {
        await firstRow.locator("details." + kind + ">summary").click();
        const geometry = await firstRow.evaluate((section, kind) => {
          const pane = section.querySelector("details." + kind + " .pane"),
            rect = pane.getBoundingClientRect(),
            row = section.getBoundingClientRect(),
            next = section.nextElementSibling?.getBoundingClientRect();
          return {
            width: rect.width, height:rect.height,
            rowWidth: row.width,
            right: rect.right,
            rowRight: row.right,
            nextTop: next?.top,
            bottom: rect.bottom,
            overflow: document.documentElement.scrollWidth - innerWidth,
          };
        }, kind);
        L.check(
          Math.abs(geometry.width-geometry.rowWidth)<=1,
          "b04: expanded " + kind + " panel has usable width at " + width,
        );
        L.check(
          geometry.right <= geometry.rowRight + 1 && geometry.overflow <= 1,
          "b04: expanded " + kind + " panel stays inside the page at " + width,
        );
        L.check(
          geometry.nextTop >= geometry.bottom,
          "b04: expanded " +
            kind +
            " panel never overlaps the next lesson at " +
            width,
        );
        const pane=firstRow.locator('details.'+kind+' .pane');
        if(kind==='more'){
          L.eq(await pane.locator('textarea').count(),1,'b04: homework uses exactly one text field at '+width);
          L.eq(await pane.locator('h3,.editor-heading,.additional-homework,.editor-status-options').count(),0,'b04: homework has no repeated headings or extra-task UI at '+width);
          if(width>=1024)L.check(geometry.height<=180,'b04: desktop homework editor is compact at '+width);
        }else{
          L.eq(await pane.locator('button,form,.lesson-actions,.cancel-lesson,.lesson-tools').count(),0,'b04: information is read-only, with no timetable controls at '+width);
          L.check(!(await pane.textContent()).includes('§ 12'),'b04: information does not repeat homework at '+width);
          if(width>=1024)L.check(geometry.height<=180,'b04: desktop information is compact at '+width);
        }
        if (width === 1440) {
          await page.screenshot({
            path: path.join(shotDir, kind + "-panel.png"),
            fullPage: true,
          });
        }
        await firstRow.locator("details." + kind + ">summary").click();
      }
    }
    const row = () => page.locator("#c_" + first.cellId);
    await row().locator("details.more>summary").click();
    L.check(
      await row().locator("textarea[name=text]").isVisible(),
      "b04: existing homework is directly editable",
    );
    L.check(
      await row()
        .locator("textarea[name=text]")
        .evaluate((e) => document.activeElement === e),
      "b04: opening editor places focus in the homework",
    );
    const peer = await L.join(s.base, "7A-A", "Одноклассник");
    await L.op(s.base, peer.token, first.cellId, {
      opId: L.key("ui_peer"),
      kind: "add",
      text: "Взять линейку",
    });
    await row().locator("textarea[name=text]").fill("§ 13, упражнения 5 и 6.");
    await row().locator("button[type=submit]").first().click();
    await page.waitForFunction(
      (id) =>
        document
          .querySelector("#c_" + id + " .homework-preview")
          .textContent.includes("§ 13"),
      first.cellId,
    );
    let updated = (await day()).lessons.find((l) => l.cellId === first.cellId);
    L.eq(
      updated.cell.entries.map((e) => e.text).sort(),
      ["§ 13, упражнения 5 и 6.", "Взять линейку"].sort(),
      "b04: editing replaces captured text and preserves a concurrent contribution",
    );
    L.eq(
      await row().locator("details.more").getAttribute("open"),
      null,
      "b04: successful save returns to the reading view",
    );
    await row().locator("details.more>summary").click();
    await row().locator("textarea").first().press("Escape");
    L.check(
      await row()
        .locator("details.more>summary")
        .evaluate((e) => document.activeElement === e),
      "b04: Escape restores focus to the trigger",
    );
    await row().locator("details.evidence>summary").click();
    L.check(
      await row().locator(".lesson-facts").first().isVisible(),
      "b04: authors and history remain available",
    );
    L.check(
      await row().locator("a.hist").isVisible(),
      "b04: lesson history remains reachable",
    );
    await row().locator("details.evidence>summary").click();
    // Offline edit is durable, then retries the same operations when connectivity returns.
    await row().locator("details.more>summary").click();
    await row().locator("textarea[name=text]").fill((await row().locator("textarea[name=text]").inputValue())+'\nПодготовить тетрадь');
    await context.setOffline(true);
    await row().locator("form.add button[type=submit]").click();
    await page.waitForFunction(() =>
      document
        .querySelector("#flash")
        .textContent.includes("на этом устройстве"),
    );
    L.check(
      await page.evaluate(
        () =>
          JSON.parse(
            localStorage.getItem(
              "td3.homeworkQueue." + document.body.dataset.viewer,
            ),
          ).length === 1,
      ),
      "b04: offline homework is queued durably",
    );
    await context.setOffline(false);
    await page.reload();
    await page.waitForFunction(
      (id) =>
        document
          .querySelector("#c_" + id + " .homework-preview")
          .textContent.includes("Подготовить тетрадь"),
      first.cellId,
    );
    L.eq(
      await page.evaluate(
        () =>
          JSON.parse(
            localStorage.getItem(
              "td3.homeworkQueue." + document.body.dataset.viewer,
            ),
          ).length,
      ),
      0,
      "b04: queue is cleared only after a successful retry",
    );
    // Draft cancel has no side effects.
    await page.locator("[data-edit-timetable]").click();
    await page.locator(".edit-row .subject-field").first().fill("Не сохранять");
    await page.getByRole("button", { name: "Отмена", exact: true }).click();
    L.eq(
      (await day()).lessons[0].subject,
      original[0].subject,
      "b04: cancel discards timetable edits",
    );
    await page.locator("[data-edit-timetable]").click();
    await page
      .locator(".edit-row")
      .first()
      .getByRole("button", { name: "Опустить " + first.subject, exact: true })
      .click();
    L.eq(
      await page.locator(".edit-row .subject-field").nth(1).inputValue(),
      first.subject,
      "b04: arrow button reorders lessons",
    );
    await page.locator(".edit-row .drag-handle").nth(1).press("ArrowUp");
    L.eq(
      await page.locator(".edit-row .subject-field").first().inputValue(),
      first.subject,
      "b04: drag handle supports keyboard reorder",
    );
    await page
      .locator(".edit-row .drag-handle")
      .first()
      .dragTo(page.locator(".edit-row").nth(1));
    L.eq(
      await page.locator(".edit-row .subject-field").nth(1).inputValue(),
      first.subject,
      "b04: dragging reorders lessons",
    );
    await page
      .locator(".edit-row .subject-field")
      .nth(1)
      .fill("Алгебра · практика");
    await page.locator(".edit-row .delete-lesson").last().click();
    L.eq(
      await page.locator(".edit-row.deleted").count(),
      1,
      "b04: deleted lesson can be restored in draft",
    );
    await page.getByRole("button", { name: "Вернуть", exact: true }).click();
    L.eq(
      await page.locator(".edit-row.deleted").count(),
      0,
      "b04: restore reverses draft deletion",
    );
    await page.locator(".edit-row .delete-lesson").last().click();
    await page.locator(".add-lesson").click();
    await page.locator(".edit-row .subject-field").last().fill("Консультация");
    await page.screenshot({
      path: path.join(shotDir, "timetable-editor.png"),
      fullPage: true,
    });
    await page.locator("[data-save-timetable]").click();
    await page.waitForFunction(
      () => document.querySelector("#timetable-editor")?.hidden,
    );
    const changed = await day(),
      moved = changed.lessons.find((l) => l.cellId === first.cellId);
    L.eq(moved.subject, "Алгебра · практика", "b04: rename is saved");
    L.eq(moved.slot, 2, "b04: reordered slot is saved");
    L.eq(
      moved.startTime,
      second.startTime,
      "b04: reordered lesson uses the destination time",
    );
    L.check(
      moved.cell.entries.some((e) => e.text === "Взять линейку"),
      "b04: homework follows the same lesson identity",
    );
    L.check(
      changed.lessons.some((l) => l.subject === "Консультация"),
      "b04: new lesson is saved",
    );
    L.check(
      !changed.lessons.some((l) => l.cellId === original.at(-1).cellId),
      "b04: saved removal disappears from the schedule",
    );
    L.eq(await page.getByRole("link", { name: "Обычная неделя", exact: true }).count(),
      0, "b04: the diary no longer links to the deprecated weekly view");
    await page.goto(s.base + "/day/2026-03-08");
    L.check(
      await page.locator(".empty-day").isVisible(),
      "b04: no-lesson day has a clear empty state",
    );
    await page.goto(s.base + "/day/" + L.TODAY);
    const before = (await day()).lessons.find((l) => l.cellId === first.cellId)
      .cell.entries;
    let result = await L.req(s.base, "/api/ops/atomic", {
      method: "POST",
      token: person.token,
      body: {
        ops: [
          {
            cellId: first.cellId,
            opId: L.key("ui_rb1"),
            kind: "remove",
            text: before[0].text,
            targets: before[0].addSeqs,
          },
          {
            cellId: first.cellId,
            opId: L.key("ui_rb2"),
            kind: "add",
            text: "",
          },
        ],
      },
    });
    L.eq(result.status, 400, "b04: invalid replacement is refused");
    L.eq(
      (await day()).lessons
        .find((l) => l.cellId === first.cellId)
        .cell.entries.map((e) => e.text),
      before.map((e) => e.text),
      "b04: failed replacement rolls back the removal",
    );
    const oldSubject = (await day()).lessons[0].subject;
    result = await L.req(s.base, "/api/timetable/batch", {
      method: "POST",
      token: person.token,
      body: {
        ops: [
          {
            kind: "amend",
            opId: L.key("ui_trb1"),
            lineageId: second.lessonId,
            subject: "Rollback",
          },
          {
            kind: "claim",
            opId: L.key("ui_trb2"),
            date: L.TODAY,
            slot: 99,
            startTime: "99:99",
            subject: "Bad",
          },
        ],
      },
    });
    L.eq(result.status, 400, "b04: invalid timetable batch is refused");
    L.eq(
      (await day()).lessons[0].subject,
      oldSubject,
      "b04: failed timetable batch rolls back earlier amendments",
    );
    L.eq(
      (
        await L.req(s.base, "/api/ops/atomic", {
          method: "POST",
          body: { ops: [] },
        })
      ).status,
      401,
      "b04: batch endpoint requires authentication",
    );
    // A saved draft cannot overwrite a correction that arrived while it was open.
    await page.locator("[data-edit-timetable]").click();
    const editing = (await day()).lessons[0];
    await L.req(s.base, "/api/timetable", {
      method: "POST",
      token: peer.token,
      body: {
        kind: "amend",
        opId: L.key("ui_concurrent"),
        lineageId: editing.lessonId,
        subject: "Уточнение одноклассника",
      },
    });
    await page
      .locator(".edit-row .subject-field")
      .first()
      .fill("Старый черновик");
    await page.locator("[data-save-timetable]").click();
    await page.waitForFunction(() =>
      document
        .querySelector("#flash")
        .textContent.includes("пока вы его редактировали"),
    );
    L.check(
      await page.locator("#timetable-editor").isVisible(),
      "b04: stale timetable draft remains available after refusal",
    );
    L.eq(
      (await day()).lessons.find((l) => l.lessonId === editing.lessonId)
        .subject,
      "Уточнение одноклассника",
      "b04: stale draft cannot overwrite a concurrent correction",
    );
    await page.getByRole("button", { name: "Отмена", exact: true }).click();
    const replayLesson = (await day()).lessons[0];
    const replayOp = {
      kind: "amend",
      opId: L.key("ui_batch_replay"),
      cellId: replayLesson.cellId,
      lineageId: replayLesson.lessonId,
      subject: "Проверка повтора",
      expectedHeads: replayLesson.occurrence.versions
        .filter((v) => v.head && v.live)
        .map((v) => v.seq),
    };
    result = await L.req(s.base, "/api/timetable/batch", {
      method: "POST",
      token: person.token,
      body: { ops: [replayOp] },
    });
    L.eq(result.status, 200, "b04: draft with current version is accepted");
    result = await L.req(s.base, "/api/timetable/batch", {
      method: "POST",
      token: person.token,
      body: { ops: [replayOp] },
    });
    L.check(
      result.status === 200 && result.json.results[0].replayed,
      "b04: retry after a lost response remains idempotent",
    );
    await page.reload();
    await page.locator("[data-edit-timetable]").click();
    await page.locator('[data-save-recurring]').waitFor({state:'visible'});
    L.check(
      await page
        .getByRole("button", {
          name: "Сохранить на каждый понедельник",
          exact: true,
        })
        .isVisible(),
      "b04: recurring save sits beside the day save",
    );
    await page
      .locator(".edit-row .subject-field")
      .first()
      .fill("Еженедельная история");
    await page.screenshot({path:path.join(shotDir,'recurring-editor.png'),fullPage:true});
    await page.locator("[data-save-recurring]").click();
    await page.waitForFunction(
      () => document.querySelector("#timetable-editor")?.hidden,
    );
    L.eq(
      (await day()).lessons[0].subject,
      "Еженедельная история",
      "b04: recurring save updates the selected day",
    );
    const nextMonday = (
      await L.req(s.base, "/api/day/2026-03-09", { token: person.token })
    ).json;
    L.eq(
      nextMonday.lessons[0].subject,
      "Еженедельная история",
      "b04: recurring save updates the next matching weekday",
    );
    const canonical = await L.req(s.base, "/timetable", {
      cookie: "td_session=" + person.token,
    });
    L.check(
      canonical.text.includes("Еженедельная история"),
      "b04: recurring save updates the schedule settings",
    );
    L.eq(await page.getByRole("link", { name: "Обычная неделя", exact: true }).count(),
      0, "b04: the retired weekly page is not linked from the diary");
    const currentDefault=(await day());
    const stable=currentDefault.lessons[0];
    const refused=await L.req(s.base,'/api/timetable/batch',{method:'POST',token:person.token,body:{ops:[{kind:'amend',opId:L.key('rollback_day_default'),lineageId:stable.lessonId,subject:'Не сохранять'}],recurring:{opId:L.key('rollback_bad_default'),date:L.TODAY,expectedVersion:currentDefault.defaultVersion,slots:[{slot:1,startTime:'08:00',subject:'English',group:'B'}]}}});
    L.eq(refused.status,403,'b04: unauthorized recurring edit is refused');
    L.eq((await day()).lessons[0].subject,stable.subject,'b04: failed recurring save rolls back the day edit too');
    await page.goto(s.base+'/day/'+L.TODAY);
    await row().locator('details.more>summary').click();
    const documentText='Первая часть\nВторая часть\nТретья часть';
    await row().locator('textarea[name=text]').fill(documentText);
    await row().locator('.homework-form button[type=submit]').click();
    await page.waitForFunction(([id,text])=>document.querySelector('#c_'+id+' .homework-text').textContent===text,[first.cellId,documentText]);
    await row().locator('details.more>summary').click();
    L.eq(await row().locator('textarea').count(),1,'b04: multiple stored records reopen in one field');
    L.eq(await row().locator('textarea').inputValue(),documentText,'b04: one field contains the complete homework');
    const reversed='Третья часть\nВторая часть\nПервая часть';
    await row().locator('textarea').fill(reversed);await row().locator('.homework-form button[type=submit]').click();
    await page.waitForFunction(([id,text])=>document.querySelector('#c_'+id+' .homework-text').textContent===text,[first.cellId,reversed]);
    L.check(true,'b04: rearranging paragraphs in the single field preserves their order');
    await row().locator('details.more>summary').click();await row().locator('textarea').fill('Не сохранять этот черновик');
    await row().locator('[data-close-pane]').click();await row().locator('details.more>summary').click();
    L.eq(await row().locator('textarea').inputValue(),reversed,'b04: Cancel discards the one-field draft');
    await row().locator('[data-close-pane]').click();
    // Existing absence assertion remains a compact, separate action under Save/Cancel.
    const emptyLesson=(await day()).lessons.find(l=>!l.cell.entries.length);
    L.check(!!emptyLesson,'b04: synthetic day has an empty homework slot');
    const emptyRow=page.locator('#c_'+emptyLesson.cellId);
    await emptyRow.locator('details.more>summary').click();
    const noneButton=emptyRow.getByRole('button',{name:'Ничего не задано',exact:true});
    const noneRect=await noneButton.boundingBox(),saveRect=await emptyRow.locator('.homework-form button[type=submit]').boundingBox();
    L.check(noneRect.y>=saveRect.y+saveRect.height,'b04: no-homework action is below Save/Cancel');
    await noneButton.click();
    await page.waitForFunction(id=>document.querySelector('#c_'+id+' .homework-preview').textContent.includes('Без домашнего задания'),emptyLesson.cellId);
    L.eq((await day()).lessons.find(l=>l.cellId===emptyLesson.cellId).cell.state,'none','b04: no-homework button records the existing absence assertion');
    L.eq(errors, [], "b04: no browser script errors");
  } finally {
    await browser.close();
    s.kill();
    await s.waitExit();
  }
}
