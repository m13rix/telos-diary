/**
 * Progressive enhancement only. Every action already works as a plain form POST; this file removes
 * the round trip and keeps an unsent sentence on the device when the network dies. Stored homework is
 * never written as markup: the server renders the card and the browser swaps the node, so there is
 * exactly one escaper in the product.
 */
(function () {
  var body = document.body;
  var csrf = body.getAttribute("data-csrf") || "";
  var date = body.getAttribute("data-date") || "";
  var OUT = "td3.outbox";
  var DRAFT = "td3.draft.";
  var SAY = {
    "rate-limited": "Слишком много изменений за час. Попробуйте позже.",
    "too-many-lines-for-you":
      "You already have 20 lines on this lesson. Remove one first.",
    "cell-full": "This lesson has reached its limit of 120 lines.",
    "bad-text": "Сначала введите задание.",
    "bad-targets": "Запись изменилась. Обновите страницу и попробуйте снова.",
    csrf: "Сессия истекла. Обновите страницу и войдите снова.",
  };

  function readOut() {
    try {
      return JSON.parse(localStorage.getItem(OUT) || "[]");
    } catch (e) {
      return [];
    }
  }
  function writeOut(v) {
    try {
      localStorage.setItem(OUT, JSON.stringify(v));
    } catch (e) {}
  }

  function flash(text, kind) {
    var region = document.getElementById("flash");
    var el = region
      ? region.querySelector("p.flash")
      : document.querySelector("p.flash");
    if (!el) {
      el = document.createElement("p");
      el.className = "flash";
      if (region) region.appendChild(el);
      else {
        el.setAttribute("role", "status");
        var main = document.getElementById("main");
        if (!main) return;
        main.insertBefore(el, main.firstChild);
      }
    }
    el.textContent = text;
    el.setAttribute("data-kind", kind || "");
    if (region) region.setAttribute("data-kind", kind || "");
    clearTimeout(flash._t);
    flash._t = setTimeout(function () {
      if (!el.parentNode) return;
      if (region) el.parentNode.removeChild(el);
      else el.parentNode.removeChild(el);
    }, 5000);
  }

  function card(cellId) {
    return document.getElementById("c_" + cellId);
  }

  function openKeys(el) {
    if (!el) return [];
    return Array.prototype.map.call(
      el.querySelectorAll("details[open][data-key]"),
      function (d) {
        return d.getAttribute("data-key");
      },
    );
  }
  function restoreOpen(el, keys) {
    if (!el || !keys || !keys.length) return;
    keys.forEach(function (k) {
      var d = el.querySelector(
        'details[data-key="' + String(k).replace(/"/g, "") + '"]',
      );
      if (d) d.open = true;
    });
  }

  function restoreDraft(cellId) {
    var ta = document.querySelector("#c_" + cellId + " textarea[name=text]");
    if (!ta) return;
    try {
      var v = localStorage.getItem(DRAFT + cellId);
      if (v && !ta.value) ta.value = v;
    } catch (e) {}
  }

  /**
   * Keep the keyboard/screen-reader place after the row node is swapped. Without this, every save
   * dropped focus to <body>: the next Tab started again at the top of the page.
   */
  function focusBack(el, kind) {
    if (!el || !kind) return;
    var target;
    if (kind === "add") {
      var more = el.querySelector("details[data-key=more]");
      if (more && !more.open) more.open = true;
      target =
        (more && more.querySelector("textarea[name=text]")) ||
        (more && more.querySelector("summary"));
    } else {
      target = el.querySelector("h2.subject");
    }
    if (target && target.focus) {
      try {
        target.focus();
      } catch (e) {}
    }
  }

  /**
   * The summary is the receipt total. The card endpoint returns one row, so recompute the total from
   * the rendered rows instead of leaving a number on screen that is no longer true.
   */
  function updateSummary(announce) {
    var summary = document.querySelector("[data-summary]");
    var list = document.querySelector("[data-summary-list]");
    if (!summary || !list) return;
    var secs = document.querySelectorAll("section.lesson");
    var c = {
      total: secs.length,
      lines: 0,
      empty: 0,
      none: 0,
      unknown: 0,
      disputed: 0,
      held: 0,
      canceled: 0,
      gaps: [],
    };
    Array.prototype.forEach.call(secs, function (s) {
      if (s.classList.contains("canceled")) {
        c.canceled += 1;
        return;
      }
      var st = s.getAttribute("data-state");
      var lines = Number(s.getAttribute("data-lines") || 0);
      var absent = Number(s.getAttribute("data-absent") || 0);
      if (st === "text") {
        c.lines += lines;
        if (absent) c.disputed += 1;
      } else if (st === "unclaimed") {
        c.empty += 1;
        var h = s.querySelector("h2.subject");
        var t = s.querySelector(".time");
        c.gaps.push({
          subject: h ? h.textContent.trim() : "",
          time: t ? t.textContent.trim() : "",
        });
      } else if (
        st === "none" ||
        st === "unknown" ||
        st === "disputed" ||
        st === "held"
      ) {
        c[st] += 1;
      }
    });
    var rows = [[c.total, c.total === 1 ? "lesson" : "lessons", ""]];
    if (c.lines) rows.push([c.lines, c.lines === 1 ? "line" : "lines", "text"]);
    if (c.empty) rows.push([c.empty, "to add", "empty"]);
    if (c.none) rows.push([c.none, "no homework", "none"]);
    if (c.unknown) rows.push([c.unknown, "unknown", "unknown"]);
    if (c.disputed)
      rows.push([
        c.disputed,
        c.disputed === 1 ? "disagreement" : "disagreements",
        "disputed",
      ]);
    if (c.held) rows.push([c.held, "withheld", "held"]);
    if (c.canceled) rows.push([c.canceled, "canceled", "canceled"]);

    while (list.firstChild) list.removeChild(list.firstChild);
    rows.forEach(function (row) {
      var li = document.createElement("li");
      li.setAttribute("data-kind", row[2]);
      var label = document.createElement("span");
      label.className = "lbl";
      label.textContent = row[1];
      var n = document.createElement("span");
      n.className = "n";
      n.textContent = String(row[0]);
      li.appendChild(label);
      li.appendChild(n);
      list.appendChild(li);
    });

    var active = Math.max(0, c.total - c.canceled);
    var answered = Math.max(0, active - c.empty - c.held);
    var count =
      summary.querySelector("[data-answered]") ||
      summary.querySelector(".summary-count strong");
    if (count) count.textContent = String(answered);
    var totalEl = summary.querySelector("[data-active]");
    if (totalEl) totalEl.textContent = String(active);
    var meter = summary.querySelector("progress.meter");
    if (meter) {
      meter.hidden = active === 0;
      meter.max = Math.max(1, active);
      meter.value = answered;
      meter.setAttribute(
        "aria-label",
        answered + " of " + active + " active lessons have an answer",
      );
    }

    var gapsEl = summary.querySelector(".summary-gaps");
    var subjectCount = {};
    c.gaps.forEach(function (g) {
      if (g.subject)
        subjectCount[g.subject] = (subjectCount[g.subject] || 0) + 1;
    });
    var gapNames = c.gaps
      .filter(function (g) {
        return g.subject;
      })
      .map(function (g) {
        return subjectCount[g.subject] > 1 && g.time
          ? g.subject + " " + g.time
          : g.subject;
      });
    if (gapNames.length && answered > 0) {
      if (!gapsEl) {
        gapsEl = document.createElement("p");
        gapsEl.className = "summary-gaps";
        var announceEl = summary.querySelector("[data-summary-announce]");
        if (announceEl) summary.insertBefore(gapsEl, announceEl);
        else summary.appendChild(gapsEl);
      }
      gapsEl.textContent = "Still waiting: " + gapNames.join(", ") + ".";
    } else if (gapsEl) {
      gapsEl.parentNode.removeChild(gapsEl);
    }

    if (announce) {
      var live = summary.querySelector("[data-summary-announce]");
      if (live) {
        live.textContent =
          "Day updated: " +
          rows
            .map(function (r) {
              return r[0] + " " + r[1];
            })
            .join(", ") +
          (gapNames.length && answered > 0
            ? ". Still waiting: " + gapNames.join(", ") + "."
            : ".");
      }
    }
  }

  function refresh(cellId, kind, announce) {
    if (!cellId || !date) return Promise.resolve(false);
    var old = card(cellId);
    if (old && old.querySelector("[data-pending-attachments]")) return Promise.resolve(false);
    var keys = openKeys(old);
    return fetch("/day/" + date + "?card=" + encodeURIComponent(cellId), {
      headers: { accept: "text/html" },
      credentials: "same-origin",
    })
      .then(function (res) {
        if (!res.ok) return null;
        return res.text();
      })
      .then(function (html) {
        var el = card(cellId);
        if (!html || !el) return false;
        el.outerHTML = html;
        var fresh = card(cellId);
        restoreOpen(fresh, keys);
        restoreDraft(cellId);
        focusBack(fresh, kind);
        updateSummary(announce !== false);
        return true;
      })
      .catch(function () {
        return false;
      });
  }

  function kindOf(form) {
    var a = form.getAttribute("action") || "";
    if (a.slice(-4) === "/add") return "add";
    if (a.slice(-7) === "/remove") return "remove";
    if (a.slice(-7) === "/absent") {
      var k = form.querySelector("[name=kind]");
      return k && k.value === "unknown" ? "unknown" : "none";
    }
    if (a.slice(-8) === "/retract") return "retract";
    return "other";
  }

  function opFrom(form) {
    var sec = form.closest("section.lesson");
    var g = function (n) {
      var el = form.querySelector("[name=" + n + "]");
      return el ? el.value : undefined;
    };
    var kind = kindOf(form);
    var op = {
      cellId: sec ? sec.getAttribute("data-cell") : "",
      opId: g("opId"),
      kind: kind,
    };
    if (kind === "add" || kind === "remove") op.text = g("text");
    if (kind === "retract") op.targetSeq = Number(g("targetSeq"));
    return op;
  }

  function flush() {
    var q = readOut();
    if (!q.length) return Promise.resolve();
    return fetch("/api/ops", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrf,
        accept: "application/json",
      },
      credentials: "same-origin",
      body: JSON.stringify({ ops: q }),
    })
      .then(function (res) {
        if (!res.ok) return null;
        return res.json();
      })
      .then(function (json) {
        if (!json || !json.results) return;
        var keep = [];
        var touched = {};
        json.results.forEach(function (r, i) {
          if (r.ok) touched[q[i].cellId] = true;
          else if (r.status >= 500 || r.status === 429) keep.push(q[i]);
        });
        writeOut(keep);
        var ids = Object.keys(touched);
        Promise.all(
          ids.map(function (id) {
            return refresh(id, null, false);
          }),
        ).then(function () {
          if (ids.length) updateSummary(true);
        });
        if (ids.length) {
          flash(
            "Sent " +
              ids.length +
              " saved change" +
              (ids.length === 1 ? "" : "s") +
              ".",
          );
        }
      })
      .catch(function () {});
  }

  document.addEventListener("submit", function (ev) {
    var form = ev.target;
    if (!form || form.tagName !== "FORM" || !form.hasAttribute("data-ajax"))
      return;
    ev.preventDefault();
    var btn = form.querySelector("button[type=submit]");
    var sec = form.closest("section.lesson");
    var cellId = sec ? sec.getAttribute("data-cell") : "";
    var kind = kindOf(form);
    var op = opFrom(form);
    var data = new URLSearchParams();
    Array.prototype.forEach.call(form.elements, function (el) {
      if (el.name) data.append(el.name, el.value);
    });
    if (btn) btn.disabled = true;
    if (sec) sec.setAttribute("aria-busy", "true");
    fetch(form.getAttribute("action"), {
      method: "POST",
      headers: { accept: "application/json", "x-csrf-token": csrf },
      body: data,
      credentials: "same-origin",
    })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return {};
          })
          .then(function (json) {
            return { res: res, json: json };
          });
      })
      .then(function (r) {
        if (!r.res.ok) {
          var msg =
            SAY[r.json && r.json.error] ||
            (r.res.status === 429
              ? SAY["rate-limited"]
              : "Не удалось сохранить изменение. Проверьте данные.");
          flash(msg, "bad");
          return;
        }
        if (kind === "add" || kind === "remove") {
          try {
            localStorage.removeItem(DRAFT + cellId);
          } catch (e) {}
          var ta = form.querySelector("textarea[name=text]");
          if (ta) ta.value = "";
        }
        return refresh(cellId, kind, true).then(function (ok) {
          if (!ok && kind === "other") {
            location.reload();
            return;
          }
          flash("Сохранено.");
        });
      })
      .catch(function () {
        if (kind === "other") {
          flash(
            "Нет связи. Для изменения урока нужно подключение. Попробуйте ещё раз, когда сеть появится.",
            "queued",
          );
          return;
        }
        var q = readOut();
        q.push(op);
        writeOut(q);
        flash(
          "No connection: saved on this device. It will be sent when you are back online.",
          "queued",
        );
      })
      .then(function () {
        if (btn) btn.disabled = false;
        if (sec) sec.removeAttribute("aria-busy");
      });
  });

  document.addEventListener("input", function (ev) {
    var t = ev.target;
    if (!t || t.tagName !== "TEXTAREA" || t.name !== "text") return;
    var sec = t.closest("section.lesson");
    if (!sec) return;
    var cellId = sec.getAttribute("data-cell");
    try {
      if (t.value) localStorage.setItem(DRAFT + cellId, t.value);
      else localStorage.removeItem(DRAFT + cellId);
    } catch (e) {}
  });

  window.addEventListener("online", function () {
    flush();
  });
  if (readOut().length) flush();
  document.querySelectorAll("section.lesson").forEach(function (s) {
    restoreDraft(s.getAttribute("data-cell"));
  });
})();

/* Desktop diary: editors enhance the existing forms; the operation log remains the source of truth. */
(function () {
  document.documentElement.classList.add("enhanced");
  const date = document.body.dataset.date,
    csrf = document.body.dataset.csrf || "";
  const queueKey =
    "td3.homeworkQueue." + (document.body.dataset.viewer || "guest");
  const uid = () => "ui_" + Array.from(crypto.getRandomValues(new Uint8Array(16)), b=>b.toString(16).padStart(2,"0")).join("");
  const errors = {
    "stale-default":
      "Обычное расписание уже изменил другой участник. Обновите страницу перед сохранением.",
    "bad-default": "Проверьте предметы, время и группы в обычном расписании.",
    "bad-default-date": "Выберите дату в текущем учебном году.",
    "not-your-group":
      "Можно менять только расписание своего класса и подгруппы.",
    "stale-timetable":
      "Расписание изменилось, пока вы его редактировали. Обновите страницу и повторите изменения.",
    "rate-limited": "Слишком много изменений. Попробуйте немного позже.",
    "bad-text": "Введите задание длиной до 400 символов.",
    "not-found": "Урок изменился или больше недоступен. Обновите страницу.",
    "slot-taken":
      "Это место в расписании уже занято. Проверьте время и порядок уроков.",
    "fork-requires-supersedes":
      "Есть разные версии урока. Сначала уточните его в меню сведений.",
    csrf: "Сессия истекла. Обновите страницу.",
    "too-many-lines-for-you": "Достигнут лимит заданий для одного автора.",
    "cell-full": "В этом уроке уже слишком много записей.",
    "attachment-too-large": "Каждый файл должен быть не больше 10 МиБ.",
    "too-large": "Каждый файл должен быть не больше 10 МиБ.",
    "empty-file": "Пустой файл загрузить нельзя. Выберите файл с содержимым.",
    "too-many-attachments": "К одной записи можно прикрепить не больше 10 файлов.",
    "attachment-quota": "Недостаточно места для файлов. Обратитесь к администратору класса.",
  };
  function say(text, bad = false) {
    let box = document.querySelector("#flash");
    if (!box) return;
    while (box.firstChild) box.removeChild(box.firstChild);
    const p = document.createElement("p");
    p.className = "flash";
    p.textContent = text;
    if (bad) p.dataset.kind = "bad";
    box.append(p);
  }
  async function post(url, data) {
    const r = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify(data),
    });
    const j = await r.json();
    if (!r.ok) {
      const e = new Error(
        errors[j.error] ||
          "Не удалось сохранить изменения. Проверьте данные и попробуйте снова.",
      );
      e.status = r.status;
      throw e;
    }
    return j;
  }
  function queue() {
    try {
      return JSON.parse(localStorage.getItem(queueKey) || "[]");
    } catch {
      return [];
    }
  }
  function saveQueue(q) {
    localStorage.setItem(queueKey, JSON.stringify(q));
  }
  async function refresh(id) {
    const r = await fetch("/day/" + date + "?card=" + encodeURIComponent(id), {
      credentials: "same-origin",
    });
    if (!r.ok)
      throw new Error(
        "Изменения сохранены. Обновите страницу, чтобы увидеть их.",
      );
    const html = await r.text();
    const old = document.getElementById("c_" + id);
    if (old && !old.querySelector("[data-pending-attachments]")) {
      old.outerHTML = html;
      document.querySelector("#c_" + id + " details.more>summary")?.focus();
    }
  }
  let flushing = false;
  async function flush() {
    if (flushing) return;
    flushing = true;
    try {
      let q = queue();
      while (q.length) {
        const item = q[0];
        try {
          await post("/api/ops/atomic", { ops: item.ops });
        } catch (e) {
          say(
            e.status
              ? e.message
              : "Нет связи. Задание сохранено на этом устройстве и отправится при подключении.",
            true,
          );
          break;
        }
        q = queue().filter((x) => x.id !== item.id);
        saveQueue(q);
        if (item.date === date) await refresh(item.cellId);
        say("Сохранённые задания отправлены.");
      }
    } catch (e) {
      say(e.message, true);
    } finally {
      flushing = false;
    }
  }
  // Files stay in memory, never in localStorage. Stable upload and operation IDs make retries safe.
  const attachmentDrafts = new WeakMap();
  const safeImage = type => /^image\/(jpeg|png|gif|webp)$/.test(type || '');
  function draft(f) {
    let d=attachmentDrafts.get(f);
    if(!d){
      d={files:[],removed:new Set(),ops:null,signature:'',committed:false,busy:false,uncertain:false,queued:false};
      attachmentDrafts.set(f,d);
    }
    return d;
  }
  function originals(f) {
    return Array.from(f.querySelectorAll('[data-homework-entry]')).map((n,index)=>({
      text:n.dataset.original,targets:n.dataset.targets.split(',').map(Number),
      files:JSON.parse(n.dataset.attachments||'[]'),index
    }));
  }
  function fileDirty(f) {
    const d=attachmentDrafts.get(f);
    return !!(d && !d.queued && (d.files.length || d.removed.size || d.uncertain || d.committed));
  }
  function fileMessage(f,text,bad=true) {
    const node=f.querySelector('.attachment-status');
    if(node){node.textContent=text;node.dataset.kind=bad?'bad':'';}
    say(text,bad);
  }
  function markFiles(f) {
    const dirty=fileDirty(f);
    if(dirty)f.setAttribute('data-pending-attachments','');
    else f.removeAttribute('data-pending-attachments');
    const warning=f.querySelector('.attachment-warning');
    if(warning)warning.hidden=!dirty;
  }
  function drawFiles(f) {
    const d=draft(f),list=f.querySelector('.pending-attachments');
    if(!list)return;
    if(d.files.length)f.querySelector('.attachment-editor').open=true;
    while(list.firstChild)list.removeChild(list.firstChild);
    d.files.forEach(item=>{
      const li=el('li','pending-file'),name=el('span','',item.file.name);
      if(item.preview){const img=el('img');img.src=item.preview;img.alt='';li.append(img);}
      li.append(name,el('small','',Math.ceil(item.file.size/1024)+' КБ'));
      const remove=el('button','text-button','Убрать');
      remove.type='button';remove.dataset.removePending=item.key;
      remove.setAttribute('aria-label','Убрать файл '+item.file.name);
      li.append(remove);list.append(li);
    });
    markFiles(f);
  }
  document.addEventListener('change',event=>{
    const input=event.target;
    if(!input.matches('[data-homework-files]'))return;
    const f=input.closest('form'),d=draft(f);
    if(d.busy||d.uncertain||d.committed){input.value='';return;}
    const files=Array.from(input.files||[]);
    const keptFirst=(originals(f)[0]?.files||[]).filter(a=>!d.removed.has(a.id)).length;
    if(files.some(file=>file.size>10*1024*1024))fileMessage(f,'Каждый файл должен быть не больше 10 МиБ. Выберите файлы ещё раз.');
    else if(d.files.length+files.length+keptFirst>10)fileMessage(f,'К одной записи можно прикрепить не больше 10 файлов. Сначала уберите лишние.');
    else {
      files.forEach(file=>d.files.push({file,key:uid(),id:null,preview:safeImage(file.type)?URL.createObjectURL(file):null}));
      drawFiles(f);fileMessage(f,'Файлы выбраны. Нажмите «Сохранить», пока вкладка открыта.',false);
    }
    input.value=''; // picking the same file again is possible; the File objects are retained above
  });
  document.addEventListener('click',event=>{
    const button=event.target.closest('[data-remove-pending],[data-remove-existing]');
    if(!button)return;
    const f=button.closest('form.homework-form');if(!f)return;
    const d=draft(f);if(d.busy||d.uncertain||d.committed)return;
    if(button.hasAttribute('data-remove-existing')){
      const li=button.closest('[data-file-id]'),id=li.dataset.fileId;
      if(d.removed.has(id))d.removed.delete(id);else d.removed.add(id);
      f.querySelectorAll('[data-file-id]').forEach(node=>{
        if(node.dataset.fileId!==id)return;
        node.classList.toggle('file-removed',d.removed.has(id));
        const b=node.querySelector('[data-remove-existing]');if(b)b.textContent=d.removed.has(id)?'Вернуть':'Убрать';
      });
      markFiles(f);
    }else{
      const item=d.files.find(x=>x.key===button.dataset.removePending);
      if(item?.preview)URL.revokeObjectURL(item.preview);
      d.files=d.files.filter(x=>x!==item);drawFiles(f);
    }
  });
  window.addEventListener('beforeunload',event=>{
    if(document.querySelector('[data-pending-attachments]')){
      event.preventDefault();event.returnValue='';
    }
  });
  function plan(f,cellId,d) {
    const previous=originals(f),chunks=[];
    for(let line of f.elements.text.value.trim().split(/\r?\n/).map(t=>t.replace(/\s+/g,' ').trim()).filter(Boolean)){
      while(line.length>400){let at=line.lastIndexOf(' ',400);if(at<1)at=400;chunks.push(line.slice(0,at));line=line.slice(at).trim();}
      if(line)chunks.push(line);
    }
    let desired=[...new Set(chunks)];
    const retained=old=>old.files.filter(a=>!d.removed.has(a.id)).map(a=>a.id);
    if(!desired.length && (d.files.length || previous.some(old=>retained(old).length)))desired=['Файлы к заданию'];
    if(desired.length>49)throw Object.assign(new Error('Задание слишком длинное. Сократите текст перед сохранением.'),{status:400});
    // Match all unchanged text before pairing edits. Inserting files must not replace other authors.
    const used=new Set(),rows=desired.map(text=>{
      const old=previous.find(p=>p.text===text&&!used.has(p.index));
      if(old)used.add(old.index);
      return {text,old};
    });
    rows.forEach(row=>{
      if(!row.old){row.old=previous.find(p=>!used.has(p.index));if(row.old)used.add(row.old.index);}
      row.attachments=row.old?retained(row.old):[];
    });
    // If text was shortened, carry surviving files to the first remaining entry rather than dropping them.
    const orphanFiles=previous.filter(p=>!used.has(p.index)).flatMap(retained);
    if(rows.length)rows[0].attachments=[...new Set(rows[0].attachments.concat(orphanFiles,d.files.map(x=>x.id||x.key)))];
    // The log orders entries by their live adds. Keep the longest desired prefix that can
    // remain in original order; after the first insertion/move/edit, re-add its suffix in the
    // requested order. Files-only edits do not reorder unrelated entries.
    let lastIndex=-1,rebuild=false;
    const textChanged=f.elements.text.value.trim()!==f.elements.text.dataset.original.trim();
    rows.forEach(row=>{
      if(!textChanged)return;
      const filesChanged=row.old && row.attachments.slice().sort().join(',')!==row.old.files.map(a=>a.id).sort().join(',');
      if(!row.old || row.old.text!==row.text || row.old.index<lastIndex || filesChanged)rebuild=true;
      if(rebuild)row.reinsert=true;
      else lastIndex=row.old.index;
    });
    const ops=[];
    previous.filter(p=>!used.has(p.index)).forEach(p=>ops.push({cellId,opId:uid(),kind:'remove',targets:p.targets}));
    rows.forEach(row=>{
      if(row.attachments.length>10)throw Object.assign(new Error('К одной записи можно прикрепить не больше 10 файлов. Уберите лишние или сохраните текст в нескольких строках.'),{status:400});
      const same=!row.reinsert && row.old && row.text===row.old.text &&
        row.attachments.slice().sort().join(',')===row.old.files.map(a=>a.id).sort().join(',');
      if(same)return;
      if(row.old)ops.push({cellId,opId:uid(),kind:'remove',targets:row.old.targets});
      const op={cellId,opId:uid(),kind:'add',text:row.text};
      if(row.attachments.length)op.attachments=row.attachments;
      ops.push(op);
    });
    return ops;
  }
  async function uploadFiles(f,cellId,d) {
    for(const item of d.files){
      if(item.id)continue;
      fileMessage(f,'Загружаем: '+item.file.name,false);
      const r=await fetch('/api/cells/'+encodeURIComponent(cellId)+'/attachments?name='+encodeURIComponent(item.file.name),{
        method:'POST',credentials:'same-origin',
        headers:{'content-type':item.file.type||'application/octet-stream','x-csrf-token':csrf,'x-upload-id':item.key},
        body:item.file
      });
      const j=await r.json();
      if(!r.ok){const e=new Error(errors[j.error]||'Не удалось загрузить файл. Проверьте размер, лимит файлов и доступ к уроку.');e.status=r.status;throw e;}
      if(!j.attachment?.id)throw new Error('Сервер не подтвердил загрузку файла. Попробуйте ещё раз.');
      item.id=j.attachment.id;
    }
  }
  document.addEventListener(
    "submit",
    async function (ev) {
      const f = ev.target;
      if (!f.matches("form.homework-form")) {
        const pending=f.closest('.lesson')?.querySelector('[data-pending-attachments]');
        if(pending){ev.preventDefault();ev.stopImmediatePropagation();fileMessage(pending,'Сначала сохраните задание с файлами.');}
        return;
      }
      ev.preventDefault();ev.stopImmediatePropagation();
      const d=draft(f);if(d.busy)return;
      if(d.queued){say('Это изменение уже сохранено на устройстве. Подключитесь к сети, чтобы отправить его.',true);flush();return;}
      const section=f.closest('.lesson'),cellId=section.dataset.cell;
      const newBinary=d.files.length>0;
      d.busy=true;section.setAttribute('aria-busy','true');
      const controls=Array.from(f.querySelectorAll('button,input[type=file],textarea'));
      const lock=()=>controls.forEach(b=>b.disabled=true);
      lock();
      let committed=d.committed,atomicStarted=false;
      try{
        if(!committed){
          if(newBinary){plan(f,cellId,d);await uploadFiles(f,cellId,d);}
          const signature=JSON.stringify([f.elements.text.value,Array.from(d.removed).sort(),d.files.map(x=>x.id)]);
          if(!d.ops || d.signature!==signature){d.ops=plan(f,cellId,d);d.signature=signature;}
          if(!d.ops.length){section.querySelector('details.more').open=false;return;}
          atomicStarted=true;
          await post('/api/ops/atomic',{ops:d.ops});
          committed=d.committed=true;d.uncertain=false;
        }
        try{localStorage.removeItem('td3.draft.'+cellId);}catch{}
        // Remove the guard only for our confirmed save; a failed refresh keeps the draft retryable.
        f.removeAttribute('data-pending-attachments');
        await refresh(cellId);
        d.files.forEach(x=>{if(x.preview)URL.revokeObjectURL(x.preview);});
        say('Задание сохранено.');
      }catch(e){
        if(committed){
          markFiles(f);fileMessage(f,'Задание сохранено. Нажмите «Сохранить» ещё раз, чтобы обновить карточку.');
        }else if(newBinary){
          d.uncertain=atomicStarted&&(!e.status||e.status>=500);
          markFiles(f);
          fileMessage(f,e.status?e.message:'Нет связи. Файлы и текст остаются в этой вкладке. Не закрывайте её; повторите «Сохранить».');
        }else if(e.status){say(e.message,true);}
        else{
          try{
            const q=queue();
            if(!q.some(x=>JSON.stringify(x.ops)===JSON.stringify(d.ops)))q.push({id:uid(),cellId,date,ops:d.ops});
            saveQueue(q);d.queued=true;markFiles(f);section.querySelector('details.more').open=false;
            say('Нет связи. Задание сохранено на этом устройстве и отправится при подключении.',true);
          }catch{say('Нет связи. Не закрывайте редактор: сохранить задание на устройстве не удалось.',true);}
        }
      }finally{
        d.busy=false;section.removeAttribute('aria-busy');
        controls.forEach(b=>b.disabled=false);
        if(d.queued)controls.forEach(b=>{if(!b.hasAttribute('data-close-pane'))b.disabled=true;});
        if(d.uncertain||d.committed){
          controls.forEach(b=>{if(b.type!=='submit')b.disabled=true;});
        }
      }
    },true,
  );
  function closePane(details){
    const f=details.querySelector('form.homework-form');
    if(f && fileDirty(f)){fileMessage(f,'Файлы и текст сохранены только в этой вкладке. Сначала сохраните задание или уберите выбранные файлы.');return;}
    details.querySelectorAll('textarea[data-original]').forEach(t=>{t.value=t.dataset.original;try{localStorage.removeItem('td3.draft.'+details.closest('.lesson').dataset.cell);}catch{}});
    details.open=false;details.querySelector('summary').focus();
  }
  document.addEventListener('click',ev=>{const button=ev.target.closest('[data-close-pane]');if(button)closePane(button.closest('details'));});
  document.addEventListener(
    "toggle",
    (ev) => {
      if (
        !ev.target.matches("details.more, details.evidence") ||
        !ev.target.open
      )
        return;
      document
        .querySelectorAll("details.more[open],details.evidence[open]")
        .forEach((d) => {
          if (d !== ev.target) d.open = false;
        });
      if (ev.target.matches("details.more")) {
        const t = ev.target.querySelector("textarea");
        t?.focus();
      }
    },
    true,
  );
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      const d = ev.target.closest("details.more,details.evidence");
      if (d) {
        closePane(d);
      }
    }
  });
  document
    .querySelector("[data-jump-date]")
    ?.addEventListener("change", (ev) => {
      if (/^\d{4}-\d{2}-\d{2}$/.test(ev.target.value))
        location.assign("/day/" + ev.target.value);
    });
  // Existing rows become editable only in an explicit draft mode. Cancel does not write anything.
  const trigger = document.querySelector("[data-edit-timetable]"),
    editor = document.querySelector("#timetable-editor"),
    lessons = document.querySelector("#lessons"),
    labels = document.querySelector(".sheet-labels");
  let defaultOpId = null,
    defaultRevision = null;
  let rows = [],
    active = false,
    saving = false,
    dirty = false,
    dragId = null;
  const svg = {
    grip: '<path d="M9 5h.01M9 12h.01M9 19h.01M15 5h.01M15 12h.01M15 19h.01"/>',
    up: '<path d="m6 12 6-6 6 6M12 6v14"/>',
    down: '<path d="m6 12 6 6 6-6M12 4v14"/>',
    trash: '<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
  };
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function button(label, kind, fn) {
    const b = el(
      "button",
      "icon-button " + (kind === "trash" ? "delete-lesson" : ""),
    );
    b.type = "button";
    b.setAttribute("aria-label", label);
    b.title = label;
    const v = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    v.setAttribute("viewBox", "0 0 24 24");
    v.setAttribute("fill", "none");
    v.setAttribute("stroke", "currentColor");
    v.setAttribute("class", "icon");
    v.setAttribute("aria-hidden", "true");
    v.setAttribute("stroke-linecap", "round");
    v.setAttribute("stroke-linejoin", "round");
    v.innerHTML = svg[kind] || "";
    b.append(v);
    b.addEventListener("click", fn);
    return b;
  }
  function input(row, key, type, label, cls) {
    const l = el("label", "sr-only", label);
    const i = el("input", cls);
    i.type = type;
    i.value = row[key];
    i.setAttribute("aria-label", label);
    i.required = key !== "group";
    if (key === "subject") i.maxLength = 40;
    if (key === "group") {
      i.maxLength = 8;
      i.placeholder = "Группа";
    }
    i.addEventListener("input", () => {
      row[key] = i.value;
      dirty = true;
    });
    if(key==='startTime'){
      const wrapper=el('div','edit-time'),face=el('span','edit-time-face'),value=el('span','edit-time-value',row.startTime);
      face.setAttribute('aria-hidden','true');
      const clock=document.createElementNS('http://www.w3.org/2000/svg','svg');
      clock.setAttribute('viewBox','0 0 24 24');clock.setAttribute('fill','none');clock.setAttribute('stroke','currentColor');clock.setAttribute('stroke-width','1.7');clock.setAttribute('class','icon');
      clock.innerHTML='<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>';
      face.append(value,clock);wrapper.append(i,face);
      i.addEventListener('input',()=>{value.textContent=i.value;});
      i.addEventListener('click',()=>{if(matchMedia('(max-width:700px), (max-width:1000px) and (pointer:coarse)').matches)try{i.showPicker?.();}catch{}});
      return wrapper;
    }
    return i;
  }
  function reorder(from, to) {
    if (from === to || to < 0 || to >= rows.length) return;
    const times = rows.map((r) => r.startTime);
    const [r] = rows.splice(from, 1);
    rows.splice(to, 0, r);
    rows.forEach((r, i) => (r.startTime = times[i]));
    dirty = true;
    draw();
    editor.querySelector('[data-row="' + r.id + '"] .drag-handle')?.focus({preventScroll:matchMedia('(max-width:700px), (max-width:1000px) and (pointer:coarse)').matches});
  }
  function finish() {
    active = false;
    dirty = false;
    editor.hidden = true;
    while (editor.firstChild) editor.removeChild(editor.firstChild);
    lessons.hidden = false;
    if (labels) labels.hidden = false;
    trigger.disabled = false;
    trigger.focus();
  }
  const phoneLayout = matchMedia('(max-width:700px), (max-width:1000px) and (pointer:coarse)');
  document.body.classList.toggle('touch-reorder-ready',typeof PointerEvent!=='undefined');
  let touchDrag = null;
  function endTouchDrag(commitMove = false) {
    const drag = touchDrag; if (!drag) return;
    touchDrag = null; cancelAnimationFrame(drag.frame);
    drag.li.style.removeProperty('transform');drag.li.classList.remove('touch-dragging');
    editor.querySelectorAll('.drop-before,.drop-after').forEach(node=>node.classList.remove('drop-before','drop-after'));
    document.body.classList.remove('touch-reordering');
    try { drag.grip.releasePointerCapture(drag.pointerId); } catch {}
    drag.grip.removeAttribute('aria-pressed');
    if(commitMove && drag.moved && drag.to !== drag.from) {
      const subject = rows[drag.from].subject || 'Урок';
      reorder(drag.from,drag.to);
      const status = editor.querySelector('#edit-status');
      if(status)status.textContent = subject + ': позиция ' + (drag.to + 1) + '. Сохраните расписание, чтобы применить порядок.';
    }
  }
  function touchDragFrame() {
    const drag=touchDrag;if(!drag)return;drag.frame=0;
    const height=window.visualViewport?.height || innerHeight;
    const velocity=drag.y < 180 ? -Math.min(12,(180-drag.y)/5) : drag.y > height-110 ? Math.min(12,(drag.y-height+110)/5) : 0;
    if(velocity)window.scrollBy(0,velocity);
    const target=document.elementFromPoint(drag.x,drag.y)?.closest('.edit-row');
    const index=target?rows.findIndex(row=>row.id===target.dataset.row):-1;
    if(index>=0 && index!==drag.from)drag.to=index;
    editor.querySelectorAll('.drop-before,.drop-after').forEach(node=>node.classList.remove('drop-before','drop-after'));
    if(drag.to!==drag.from)editor.querySelector('[data-row="'+rows[drag.to].id+'"]')?.classList.add(drag.to>drag.from?'drop-after':'drop-before');
    drag.li.style.transform='translateY('+(drag.y-drag.startY+scrollY-drag.startScroll)+'px)';
    if(velocity)drag.frame=requestAnimationFrame(touchDragFrame);
  }
  function enableTouchReorder(grip,li,row,index) {
    grip.addEventListener('pointerdown',event=>{
      if(!phoneLayout.matches || event.pointerType==='mouse' || !event.isPrimary || row.deleted || saving || touchDrag)return;
      event.preventDefault();
      touchDrag={li,grip,from:index,to:index,startY:event.clientY,startScroll:scrollY,x:event.clientX,y:event.clientY,pointerId:event.pointerId,moved:false,frame:0};
      grip.setPointerCapture(event.pointerId);grip.setAttribute('aria-pressed','true');li.classList.add('touch-dragging');
      document.body.classList.add('touch-reordering');
    });
    grip.addEventListener('pointermove',event=>{
      const drag=touchDrag;if(!drag || drag.pointerId!==event.pointerId)return;
      event.preventDefault();drag.x=event.clientX;drag.y=event.clientY;
      if(Math.abs(drag.y-drag.startY)>6)drag.moved=true;
      if(!drag.frame)drag.frame=requestAnimationFrame(touchDragFrame);
    });
    grip.addEventListener('pointerup',event=>{if(touchDrag?.pointerId===event.pointerId){touchDragFrame();endTouchDrag(true);}});
    grip.addEventListener('pointercancel',()=>endTouchDrag(false));
    grip.addEventListener('lostpointercapture',()=>endTouchDrag(false));
  }
  const cancelTouchOnResize=()=>endTouchDrag(false);
  if(phoneLayout.addEventListener)phoneLayout.addEventListener('change',cancelTouchOnResize);else phoneLayout.addListener?.(cancelTouchOnResize);
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&touchDrag){event.preventDefault();endTouchDrag(false);}});
  function draw() {
    endTouchDrag(false);
    while (editor.firstChild) editor.removeChild(editor.firstChild);
    const bar = el("div", "edit-toolbar"),
      notice = el(
        "p",
        "",
        "Редактирование на " +
          new Intl.DateTimeFormat("ru", {
            day: "numeric",
            month: "long",
            timeZone: "UTC",
          }).format(new Date(date + "T12:00Z")) +
          ". Выберите, сохранить только этот день или обычное расписание.",
      );
    const actions = el("div", "edit-actions");
    const cancel = el("button", "ghost", "Отмена");
    cancel.type = "button";
    cancel.disabled = saving;
    cancel.addEventListener("click", finish);
    const save = el("button", "", "Сохранить");
    save.type = "button";
    save.dataset.saveTimetable = "";
    save.disabled = saving;
    save.addEventListener("click", () => commit(false));
    const weekdayLabel = [
      "каждое воскресенье",
      "каждый понедельник",
      "каждый вторник",
      "каждую среду",
      "каждый четверг",
      "каждую пятницу",
      "каждую субботу",
    ][new Date(date + "T12:00Z").getUTCDay()];
    const every = el(
      "button",
      "save-recurring",
      "Сохранить на " + weekdayLabel,
    );
    every.type = "button";
    every.dataset.saveRecurring = "";
    every.disabled = saving;
    every.addEventListener("click", () => commit(true));
    actions.append(cancel, save, every);
    bar.append(notice, actions);
    editor.append(bar);
    editor.append(
      el(
        "p",
        "recurrence-hint",
        "Повторяющееся изменение станет обычным расписанием с этой даты. Каникулы, прошедшие дни и разовые корректировки сохранятся.",
      ),
    );
    const list = el("ol", "edit-rows");
    rows.forEach((r, index) => {
      const li = el("li", "edit-row" + (r.deleted ? " deleted" : ""));
      li.dataset.row = r.id;
      const grip = button(
        "Перетащить " + (r.subject || "урок"),
        "grip",
        () => {},
      );
      grip.classList.add("drag-handle");
      enableTouchReorder(grip,li,r,index);
      grip.draggable = !r.deleted;
      grip.title = "Перетащите или используйте стрелки справа";
      grip.addEventListener("dragstart", (ev) => {
        dragId = r.id;
        ev.dataTransfer.setData("text/plain", r.id);
        ev.dataTransfer.effectAllowed = "move";
        li.classList.add("dragging");
      });
      grip.addEventListener("dragend", () => {
        dragId = null;
        editor
          .querySelectorAll(".dragging,.drop-before")
          .forEach((e) => e.classList.remove("dragging", "drop-before"));
      });
      grip.addEventListener("keydown", (ev) => {
        if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
          ev.preventDefault();
          reorder(index, index + (ev.key === "ArrowUp" ? -1 : 1));
        }
      });
      li.addEventListener("dragover", (ev) => {
        if (dragId && dragId !== r.id) {
          ev.preventDefault();
          li.classList.add("drop-before");
        }
      });
      li.addEventListener("dragleave", () =>
        li.classList.remove("drop-before"),
      );
      li.addEventListener("drop", (ev) => {
        ev.preventDefault();
        const from = rows.findIndex((x) => x.id === dragId);
        if (from >= 0) reorder(from, index);
      });
      li.append(
        grip,
        el("span", "edit-number", String(index + 1)),
        input(
          r,
          "startTime",
          "time",
          "Начало урока " + (index + 1),
          "time-field",
        ),
        input(r, "subject", "text", "Предмет " + (index + 1), "subject-field"),
        input(
          r,
          "group",
          "text",
          "Группа " + (index + 1) + " (необязательно)",
          "group-field",
        ),
      );
      const tools = el("div", "row-tools");
      if (r.deleted) {
        const restore = el("button", "text-button", "Вернуть");
        restore.type = "button";
        restore.addEventListener("click", () => {
          r.deleted = false;
          dirty = true;
          draw();
        });
        tools.append(restore);
      } else {
        const up = button("Поднять " + (r.subject || "урок"), "up", () =>
          reorder(index, index - 1),
        );
        const down = button("Опустить " + (r.subject || "урок"), "down", () =>
          reorder(index, index + 1),
        );
        up.disabled = index === 0;
        down.disabled = index === rows.length - 1;
        tools.append(
          up,
          down,
          button("Убрать " + (r.subject || "урок"), "trash", () => {
            if (r.original) r.deleted = true;
            else rows.splice(index, 1);
            dirty = true;
            draw();
          }),
        );
      }
      li.append(tools);
      list.append(li);
    });
    editor.append(list);
    const add = el("button", "text-button add-lesson", "+ Добавить урок");
    add.type = "button";
    add.disabled = saving;
    add.addEventListener("click", () => {
      const openRows = rows.filter((r) => !r.deleted);
      const last = (openRows.length ? openRows[openRows.length - 1].startTime : "") || "07:05";
      const [h, m] = last.split(":").map(Number);
      const minutes = (h * 60 + m + 55) % (24 * 60);
      rows.push({
        id: uid(),
        subject: "",
        startTime:
          String(Math.floor(minutes / 60)).padStart(2, "0") +
          ":" +
          String(minutes % 60).padStart(2, "0"),
        group: "",
        deleted: false,
        opId: uid(),
      });
      dirty = true;
      draw();
      editor.querySelector(".edit-row:last-child .subject-field")?.focus();
    });
    editor.append(
      add,
      el(
        "p",
        "editor-note",
        "Перетаскивайте уроки за точки слева или меняйте порядок стрелками. Задания останутся у своих предметов. Удалённый урок можно вернуть до сохранения.",
      ),
    );
    const status = el("p", "editor-error");
    status.setAttribute("role", "status");
    status.id = "edit-status";
    editor.append(status);
    if (saving)
      editor
        .querySelectorAll("input,button")
        .forEach((e) => (e.disabled = true));
  }
  async function commit(recurring = false) {
    if (saving) return;
    const invalid = Array.from(editor.querySelectorAll("input")).find(
      (i) => !i.checkValidity(),
    );
    if (invalid) {
      invalid.reportValidity();
      return;
    }
    let number = 0;
    const ops = [];
    rows.forEach((r) => {
      const slot = r.deleted ? r.original?.slot || 1 : ++number;
      const patch = {
        kind: r.original ? "amend" : "claim",
        opId: r.opId,
        date,
        slot,
        startTime: r.startTime,
        subject: r.subject.trim(),
        group: r.group.trim(),
        status: r.deleted ? "canceled" : "scheduled",
      };
      if (r.original) {
        patch.lineageId = r.original.lessonId;
        patch.cellId = r.original.cellId;
        const heads =
          r.original.occurrence?.versions
            ?.filter((v) => v.head && v.live)
            .map((v) => v.seq)
            .filter(Boolean) || [];
        patch.expectedHeads = heads;
        if (heads.length) patch.supersedes = heads;
        const old = r.original;
        const changed =
          old.slot !== slot ||
          old.startTime !== patch.startTime ||
          old.subject !== patch.subject ||
          old.group !== patch.group ||
          !!old.occurrence?.canceled !== r.deleted;
        if (changed) ops.push(patch);
      } else if (!r.deleted) ops.push(patch);
    });
    if (!ops.length && !recurring) {
      finish();
      return;
    }
    saving = true;
    draw();
    try {
      const payload = { ops };
      if (recurring) {
        let slot = 0;
        payload.recurring = {
          opId: defaultOpId,
          date,
          expectedVersion: defaultRevision,
          slots: rows
            .filter((r) => !r.deleted)
            .map((r) => ({
              slot: ++slot,
              startTime: r.startTime,
              subject: r.subject.trim(),
              group: r.group.trim(),
              sourceSlot: r.original?.slot ?? null,
              sourceSubject: r.original?.subject ?? "",
              sourceGroup: r.original?.group ?? "",
              sourceTime: r.original?.startTime ?? "",
            })),
        };
      }
      await post("/api/timetable/batch", payload);
      dirty = false;
      active = false;
      location.reload();
    } catch (e) {
      say(
        e.status
          ? e.message
          : "Нет связи. Изменения ещё не отправлены. Оставьте редактор открытым и попробуйте снова.",
        true,
      );
      saving = false;
      draw();
    }
  }
  trigger?.addEventListener("click", async () => {
    trigger.disabled = true;
    try {
      const response = await fetch("/api/day/" + date, {
        credentials: "same-origin",
      });
      if (!response.ok)
        throw new Error("Не удалось загрузить расписание. Обновите страницу.");
      const view = await response.json();
      defaultOpId = uid();
      defaultRevision = view.defaultVersion;
      if (view.lessons.some((l) => l.occurrence?.fork))
        throw new Error(
          "В расписании есть разные версии урока. Сначала уточните их в меню сведений.",
        );
      rows = view.lessons.map((l) => ({
        id: l.lessonId,
        subject: l.subject,
        startTime: l.startTime,
        group: l.group || "",
        deleted: !!l.occurrence?.canceled,
        original: l,
        opId: uid(),
      }));
      active = true;
      dirty = false;
      lessons.hidden = true;
      if (labels) labels.hidden = true;
      editor.hidden = false;
      draw();
      if(phoneLayout.matches){
        editor.tabIndex=-1;editor.focus({preventScroll:true});
        editor.scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion:reduce)').matches?'auto':'smooth'});
      }else editor.querySelector("input")?.focus();
    } catch (e) {
      trigger.disabled = false;
      say(e.message, true);
    }
  });
  window.addEventListener("beforeunload", (e) => {
    if (active && dirty) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  window.addEventListener("online", flush);
  if (queue().length) flush();
})();

// Phone-only conveniences. Inputs, open editors and native edge gestures keep their own interactions.
(() => {
  const phone=matchMedia('(max-width:700px), (max-width:1000px) and (pointer:coarse)'),main=document.querySelector('main');
  if(!main)return;
  const editable=node=>node instanceof Element && !!node.closest('input:not([type=hidden]):not([type=date]):not([type=time]):not([type=checkbox]):not([type=radio]),textarea,[contenteditable=true]');
  function keyboard(){document.body.classList.toggle('mobile-keyboard-open',phone.matches&&editable(document.activeElement));}
  document.addEventListener('focusin',keyboard);
  document.addEventListener('focusout',()=>requestAnimationFrame(keyboard));
  if(phone.addEventListener)phone.addEventListener('change',keyboard);else phone.addListener?.(keyboard);
  const date=document.body.dataset.date;
  if(!document.querySelector('.dated-header') || !/^\d{4}-\d{2}-\d{2}$/.test(date))return;
  main.classList.add('swipe-days');
  try{
    const transition=JSON.parse(sessionStorage.getItem('td3.daySwipe')||'null');sessionStorage.removeItem('td3.daySwipe');
    if(phone.matches && transition?.date===date && Date.now()-transition.at<5000)document.body.classList.add('day-enter-'+transition.direction);
  }catch{}
  let swipe=null,navigating=false;
  function reset(){main.classList.remove('is-swiping');main.style.removeProperty('--swipe-offset');swipe=null;}
  function blocked(){return !phone.matches || navigating || !!document.querySelector('#timetable-editor:not([hidden]),details.more[open],details.evidence[open]') || !getSelection()?.isCollapsed;}
  main.addEventListener('pointerdown',event=>{
    if(swipe && event.pointerId!==swipe.id){reset();return;}
    if(event.pointerType==='mouse' || !event.isPrimary || blocked() || event.clientX<28 || event.clientX>innerWidth-28 || event.target.closest('a,button,input,textarea,select,summary,[contenteditable=true]'))return;
    swipe={id:event.pointerId,x:event.clientX,y:event.clientY,at:performance.now(),dx:0,dy:0,locked:false};
  });
  main.addEventListener('pointermove',event=>{
    if(!swipe || swipe.id!==event.pointerId)return;
    swipe.dx=event.clientX-swipe.x;swipe.dy=event.clientY-swipe.y;
    if(!swipe.locked && Math.abs(swipe.dy)>12 && Math.abs(swipe.dy)>Math.abs(swipe.dx)*.7){reset();return;}
    if(Math.abs(swipe.dx)>14 && Math.abs(swipe.dx)>Math.abs(swipe.dy)*1.7)swipe.locked=true;
    if(swipe.locked){event.preventDefault();main.classList.add('is-swiping');main.style.setProperty('--swipe-offset',Math.max(-28,Math.min(28,swipe.dx*.2))+'px');}
  },{passive:false});
  main.addEventListener('pointerup',event=>{
    if(!swipe || swipe.id!==event.pointerId)return;
    const gesture=swipe;reset();
    if(blocked() || !gesture.locked || Math.abs(gesture.dx)<64 || performance.now()-gesture.at>900)return;
    const next=new Date(date+'T12:00:00Z');next.setUTCDate(next.getUTCDate()+(gesture.dx<0?1:-1));
    const target=next.toISOString().slice(0,10),direction=gesture.dx<0?'next':'prev';
    try{sessionStorage.setItem('td3.daySwipe',JSON.stringify({date:target,direction,at:Date.now()}));}catch{}
    navigating=true;document.body.classList.add('day-changing');main.setAttribute('aria-busy','true');location.assign('/day/'+target);
  });
  main.addEventListener('pointercancel',reset);if(phone.addEventListener)phone.addEventListener('change',reset);else phone.addListener?.(reset);
})();
