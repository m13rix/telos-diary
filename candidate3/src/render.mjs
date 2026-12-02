import { esc, newId, iso } from "./util.mjs";
import { icon } from "./icons.mjs";

const fmt = (ms) => new Date(ms).toISOString().slice(11, 16);
const stamp = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
const opId = () => newId("o_");

const STATE_TEXT = {
  held: "Nothing on the board is standing: every line here is withheld by a steward. The lesson is not confirmed — ask the teacher.",
  unclaimed: "No entry — nobody has said anything about this lesson yet.",
  unknown: "Checked: the homework is unknown.",
  none: "Checked: there is no homework.",
  disputed: "Two classmates checked and disagree: one says no homework, the other says unknown.",
};

const OFFICIAL_TEXT = {
  text: "the official diary lists homework",
  none: "the official diary says there is no homework",
  unknown: "the official diary has this lesson but no homework text",
  canceled: "the official diary says this lesson is canceled",
  unlisted: "the official diary was read completely for this date and does not list this lesson",
  possible: "another consistent reading of the official diary exists, so it neither names nor excludes this lesson",
  uncertain: "two accounts read different official homework for this lesson",
  uncovered: "the official diary has not been read for this lesson",
};

const ASSURANCE_TEXT = {
  confirmed: "class and official diary agree",
  conflicting: "class and official diary disagree",
  "official-only": "only the official diary has homework for this",
  "confirmed-empty": "both say there is no homework",
  unlisted: "the official diary does not list this lesson",
  canceled: "canceled in the official diary",
  unknown: "unknown in the official diary",
  possible: "the official diary is not decisive here",
  independent: "the class board stands on its own; no official reading",
  uncovered: "no official reading for this lesson",
};

function authors(entry) {
  return entry.authors.map((a) => esc(a.name)).join(", ");
}
function time(ms) {
  return "<time datetime='" + iso(ms) + "'>" + fmt(ms) + "</time>";
}
function provenance(cell) {
  const a = cell.absent[0];
  if (!a) return "";
  return " <span class='prov'>by " + esc(a.author) + " · " + time(a.at) +
    (a.origin ? " · <span class='via'>via " + esc(a.origin) + "</span>" : "") + "</span>";
}
function form(action, fields, label, cls) {
  let inputs = "";
  for (const k of Object.keys(fields)) {
    if (fields[k] === undefined || fields[k] === null) continue;
    inputs += "<input type='hidden' name='" + esc(k) + "' value='" + esc(fields[k]) + "'>";
  }
  return "<form method='post' action='" + esc(action) + "' class='inline " + (cls || "") + "' data-ajax>" +
    inputs + "<button type='submit' class='ghost'>" + esc(label) + "</button></form>";
}

/* ------------------------------ official block ------------------------------ */

function officialBlock(lesson, csrf) {
  const c=lesson.cell,o=c.official;if(!o)return '';
  const labels={text:'Задание из дневника',none:'Ничего не задано',unknown:'Задание не указано',canceled:'Урок отменён',unlisted:'Урок не указан',possible:'Нужно уточнить',uncertain:'Есть разные сведения',uncovered:'Нет данных'};
  let out="<section class='info-section source-card official' data-official='"+esc(o.state)+"'><div class='info-section-heading'><h4>Официальный дневник</h4><span class='source-status'>"+esc(labels[o.state]??'Нет данных')+'</span></div>';
  if(o.state==='text'&&!o.contested)out+="<p class='off-hw'>"+esc(o.homework.text)+'</p>';
  else if(o.state==='uncertain'||(o.state==='text'&&o.contested))out+="<p class='source-explanation'>В источниках разные задания. Проверьте каждое:</p><ul class='entries'>"+(o.texts??[]).map(t=>"<li class='entry'><span class='entry-text'>"+esc(t)+'</span></li>').join('')+'</ul>';
  else out+="<p class='source-explanation'>"+esc(({none:'В дневнике отмечено, что домашнего задания нет.',unknown:'Урок есть в расписании, но текст задания пока не добавлен.',canceled:'В официальном расписании урок отмечен как отменённый.',unlisted:'В официальном дневнике на эту дату урок не указан.',possible:'Сведения об этом уроке пока неоднозначны.',uncovered:'Для этого урока пока нет сведений из официального дневника.'})[o.state]??'Проверьте сведения об уроке.')+'</p>';
  if(c.conflicts?.length)out+="<p class='info-warning' data-assurance='"+esc(c.assurance?.state??'')+"'>Данные класса и официального дневника отличаются. Задания класса не заменяют запись в источнике.</p>";
  if(o.observedAt)out+="<p class='source-updated'>"+esc(o.source==='gosuslugi'?'Госуслуги':String(o.source??'Источник'))+' · обновлено '+stamp(Number(o.observedAt))+'</p>';
  out+="<details class='off-history source-audit'><summary>Подробнее об источнике</summary><div class='audit-content'>";
  if(o.witnessId)out+="<p class='fine'>Запись источника: "+esc(String(o.witnessId))+'</p>';
  if(o.basis)out+="<p class='fine'>Сопоставление: "+esc(String(o.basis))+(o.dateMismatch?' · дата в источнике: '+esc(String(o.current?.item?.date??'')):'')+'</p>';
  if(o.orderDivergence)out+="<p class='info-warning'>Более старые сведения поступили позже. Проверьте время обновления.</p>";
  if(o.history?.length)out+="<ul class='source-readings'>"+o.history.map(h=>"<li data-reading='"+esc(String(h.witnessSeq))+"'><time>"+stamp(Number(h.observedAt??0))+'</time><span>'+esc(h.kind==='unlisted'?'Урок не указан':h.homework?.text??h.itemStatus??'Нет текста задания')+'</span></li>').join('')+'</ul>';
  if(c.conflicts?.length)out+="<ul class='conflicts'>"+c.conflicts.map(k=>"<li data-conflict='"+esc(k.kind)+"' data-newer='"+esc(k.newer)+"'>"+(k.newer==='official'?'Официальный дневник обновлён после записи класса.':'Запись класса добавлена после обновления дневника.')+'</li>').join('')+'</ul>';
  return out+'</div></details></section>';
}

function readShort(h) {
  if (!h) return "";
  if (h.kind === "unlisted") return "not listed";
  return String(h.homework?.text ?? h.itemStatus ?? "");
}

function controls(lesson,csrf){
  const base='/c/'+lesson.cellId,o=lesson.occurrence;
  const hidden=()=>"<input type='hidden' name='csrf' value='"+esc(csrf)+"'><input type='hidden' name='opId' value='"+opId()+"'>";
  let out="<details class='lesson-actions'><summary>"+icon('pencil')+"Изменить или перенести урок</summary><div class='lesson-tools'>";
  out+="<form method='post' action='"+base+"/edit' class='lesson-edit-form' data-ajax>"+hidden()+"<h4>Предмет и время</h4><label>Предмет<input type='text' name='subject' value='"+esc(lesson.subject)+"' maxlength='40' required></label><label>Начало<input type='time' name='startTime' value='"+esc(lesson.startTime)+"' required></label><button type='submit' class='ghost'>Сохранить урок</button></form>";
  out+="<form method='post' action='"+base+"/move' class='lesson-edit-form' data-ajax>"+hidden()+"<h4>Перенести на другую дату</h4><label>Дата<input type='date' name='toDate' value='"+esc(o?.effectiveDate??'')+"' required></label><label>Начало<input type='time' name='toStart' value='"+esc(lesson.startTime)+"' required></label><button type='submit' class='ghost'>Перенести урок</button></form></div></details>";
  if(o?.canceled)out+="<div class='lesson-cancellation'>"+form(base+'/restore',{csrf,opId:opId()},'Вернуть урок')+"<span class='fine'>"+esc(o.canceled.reason??'Урок был отменён')+'</span></div>';
  else out+="<details class='cancel-lesson'><summary>"+icon('trash-2')+"Отменить урок</summary><form method='post' action='"+base+"/cancel' class='lesson-cancel-form' data-ajax>"+hidden()+"<label>Причина <span class='fine'>(необязательно)</span><input type='text' name='reason' maxlength='200' placeholder='Например, учитель заболел'></label><button type='submit' class='ghost danger-button'>Отменить урок</button><p class='fine'>Урок и его задания останутся в истории. Отмену можно вернуть.</p></form></details>";
  const versions=o?.versions??[];
  if(versions.length)out+="<details class='timetable-audit'><summary>Изменения расписания</summary><ul class='source-readings'>"+versions.map(v=>'<li><span>'+esc(v.subject??'')+' · '+esc(v.date??'')+'</span><small>'+esc(v.author??'Исходное расписание')+(v.head?' · текущая версия':' · предыдущая версия')+'</small></li>').join('')+'</ul></details>';
  return out;
}

/* ------------------------------ the lesson card ------------------------------ */

const REASON_LABELS = {
  bullying: "Оскорбления или травля",
  unsafe: "Опасное содержание",
  personal: "Мои личные данные",
  spam: "Спам или бессмыслица",
  wrong: "Ошибка в задании",
  other: "Другая причина",
};

function reasonSelect(name, id) {
  return "<select name='" + name + "' id='" + id + "' required>" +
    Object.keys(REASON_LABELS).map((k) => "<option value='" + k + "'>" + esc(REASON_LABELS[k]) + "</option>").join("") +
    "</select>";
}

/** One report form, collapsed, so the board stays readable and the report is still one tap away. */
function reportForm(base, csrf, fields, label) {
  let hidden = "";
  for (const k of Object.keys(fields)) {
    if (fields[k] === undefined || fields[k] === null) continue;
    hidden += "<input type='hidden' name='" + esc(k) + "' value='" + esc(fields[k]) + "'>";
  }
  const id = "r_" + (fields.targetSeq ?? fields.targetHoldSeq ?? String(fields.targets ?? "x")).toString().replace(/[^A-Za-z0-9]/g, "").slice(-10);
  return "<details class='report'><summary>" + esc(label) + "</summary>" +
    "<form method='post' action='" + esc(base + "/report") + "'>" +
    "<input type='hidden' name='csrf' value='" + esc(csrf) + "'>" + hidden +
    "<input type='hidden' name='targetKind' value='" + esc(fields.targetKind) + "'>" +
    "<label for='" + id + "_why'>Что нужно проверить?</label>" + reasonSelect("reason", id + "_why") +
    "<label for='" + id + "_note'>Комментарий для модератора (необязательно)</label>" +
    // A one-line input on purpose: the lesson card already has exactly one textarea (the homework
    // box), and the phone layout depends on that being predictable.
    "<input type='text' id='" + id + "_note' name='note' maxlength='280'>" +
    "<button type='submit'>Отправить модератору</button></form></details>";
}

function heldBlock(cell, csrf, lesson) {
  const held = cell.held ?? [];
  if (!held.length) return "";
  const base = "/c/" + lesson.cellId;
  let out = "<div class='held' data-held='" + held.length + "'>" +
    "<p class='state state-held' data-state='held'>" + held.length +
    (held.length === 1 ? " запись" : " записей") + " скрыто модератором. Решение можно пересмотреть.</p><ul>";
  for (const h of held) {
    const who = h.authors.map((a) => esc(a.name)).join(", ");
    const by = h.heldBy[0];
    out += "<li class='held-item' data-held-seq='" + (h.heldBy[0]?.seq ?? "") + "'>";
    if (h.text) {
      out += "<span class='entry-text sealed-open'>" + esc(h.text) + "</span>";
    } else {
      out += "<span class='entry-text sealed'>Скрыто модератором</span>";
    }
    out += "<span class='entry-meta'>" + who + " · " + time(h.authors[0]?.at ?? 0) +
      ((h.origins ?? []).length ? " · <span class='via'>via " + h.origins.map(esc).join(", ") + "</span>" : "") +
      (h.count > 1 ? " · " + h.count + " assertions" : "") + "</span>" +
      "<p class='fine'>Модератор: <strong>" + esc(by?.name ?? "?") + "</strong> · " + time(by?.at ?? 0) +
      " · причина: " + esc(REASON_LABELS[by?.reason] ?? by?.reason ?? "not stated") +
      (by?.mode === "line" ? " · решение относится ко всей записи" : "") +
      (h.overdue ? " · <span class='flag'>ожидает проверки</span>" : "") + "</p>";
    if (h.alsoRemovedBy?.length) {
      out += "<p class='fine'>Запись также убрал(а): " + h.alsoRemovedBy.map((x) => esc(x.name)).join(", ") +
        " — снятие ограничения само по себе не восстановит запись.</p>";
    }
    if (h.mine && h.appealable) {
      out += reportForm(base, csrf, { targetKind: "moderation", targetHoldSeq: by?.seq }, "Обжаловать решение");
    }
    out += "</li>";
  }
  return out + "</ul></div>";
}


/* ------------------------------ day sheet ------------------------------ */

function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

function chipText(c) {
  if (c.state === "text") return plural(c.entries.length, "line", "lines");
  return ({ none: "No homework", unknown: "Unknown", disputed: "Disagree", unclaimed: "Not added", held: "Withheld" })[c.state] ?? c.state;
}

function addForm(lesson, c, csrf) {
  const base = "/c/" + lesson.cellId;
  let out = "<form method='post' action='" + base + "/add' class='add' data-ajax>" +
    "<label class='sr-only' for='t_" + lesson.cellId + "'>Add homework for " + esc(lesson.subject) + "</label>" +
    "<div class='add-row'><textarea id='t_" + lesson.cellId + "' name='text' rows='1' maxlength='400' required " +
    "placeholder='Type the homework…'></textarea><button type='submit'>Add</button></div>" +
    "<input type='hidden' name='opId' value='" + opId() + "'>" +
    "<input type='hidden' name='csrf' value='" + esc(csrf) + "'>";
  if (c.entries.length) {
    out += "<details class='correction' data-key='correction'><summary>This is a correction</summary>" +
      "<label for='x_" + lesson.cellId + "'>What does it correct?</label>" +
      "<select id='x_" + lesson.cellId + "' name='contradicts'>" +
      "<option value=''>No — one more thing to do</option>" +
      c.entries.map((e) => "<option value='" + esc(e.text) + "'>Correction to: " + esc(e.text.slice(0, 60)) + "</option>").join("") +
      "</select></details>";
  }
  return out + "</form>";
}

function entryLine(e, lesson, csrf, base) {
  let out = "<li class='entry' data-entry='" + esc(e.entryId) + "'>" +
    "<span class='entry-text'>" + esc(e.text) + "</span>" +
    "<span class='entry-meta'>" + authors(e) + " · " + time(e.lastAt) +
    ((e.origins ?? []).length ? " · <span class='via'>via " + e.origins.map(esc).join(", ") + "</span>" : "") +
    (e.assertions > e.authors.length ? " · " + e.assertions + " записей" : "") +
    (e.contradicts ? " · уточнение записи «" + esc(e.contradicts) + "»" : "") +
    (e.subjectMismatch ? " · задание было добавлено до переименования предмета" : "") + "</span>" +
    "<span class='line-actions'>" +
    form(base + "/remove", { csrf, opId: opId(), text: e.text, targets: (e.addSeqs || []).join(",") }, "Убрать", "rm") +
    reportForm(base, csrf, { targetKind: "entry", text: e.text, targets: (e.addSeqs || []).join(",") }, "Сообщить об ошибке") +
    "</span>";
  if (e.heldAssertions) {
    out += "<p class='fine entry-note'>" + e.heldAssertions + " из " + e.assertions +
      " подтверждений скрыто модератором; остальные доступны.</p>";
  }
  if (e.disputedBy.length) {
    out += "<span class='disputed'>⚠ " + e.disputedBy.map((d) => esc(d.author) + " оспаривает запись: «" + esc(d.text) + "»").join("; ") + "</span>";
  }
  return out + "</li>";
}

function removedBlock(c, csrf, base) {
  const first = c.removed[0]?.removedBy[0];
  let out = "<details class='removed' data-key='removed'><summary>" +
    "Убранные записи: " + c.removed.length +
    (first ? " · " + esc(first.name) + " · " + fmt(first.at) : "") +
    "</summary><ul>";
  for (const r of c.removed) {
    const by = r.removedBy[0];
    out += "<li><span class='gone'>" + esc(r.text) + "</span> <span class='entry-meta'>Автор: " +
      r.authors.map((a) => esc(a.name)).join(", ") +
      (r.removedBy?.[0]?.origin ? " · <span class='via'>via " + esc(r.removedBy[0].origin) + "</span>" : "") +
      (by ? " · убрал(а) " + esc(by.name) + " · " + fmt(by.at) : "") + "</span>" +
      (by ? form(base + "/retract", { csrf, opId: opId(), targetSeq: by.seq }, "Вернуть") : "") + "</li>";
  }
  return out + "</ul></details>";
}

function absentBlock(c, csrf, base) {
  if (!c.absent.length) return "";
  const isText = c.state === "text";
  let out = "<div class='" + (isText ? "dissent" : "claims") + "'>";
  for (const a of c.absent) {
    out += "<div class='claim-row' data-absent='" + a.kind + "'>" +
      "<p class='claim'><strong>" + esc(a.author) + "</strong> " +
      (a.kind === "none" ? "отметил(а): ничего не задано" : "отметил(а): задание пока неизвестно") +
      " · " + time(a.at) + (isText ? " <span class='fine'>(добавленные задания сохраняются)</span>" : "") + "</p>" +
      "<span class='line-actions'>" +
      form(base + "/retract", { csrf, opId: opId(), targetSeq: a.seq }, "Отменить отметку") +
      reportForm(base, csrf, { targetKind: "absence", targetSeq: a.seq }, "Сообщить об ошибке") +
      "</span></div>";
  }
  return out + "</div>";
}

function officialInline(lesson) {
  const o = lesson.cell.official;
  if (!o || o.state === "uncovered") return "";
  let text;
  if (o.state === "text") text = o.contested ? "Official lists " + o.texts.length + " texts" : "Official: " + o.homework.text;
  else text = "Official: " + (OFFICIAL_TEXT[o.state] ?? o.state);
  return "<p class='official-inline'><span class='official-label'>Official</span> " + esc(text) +
    " <span class='fine'>· full reading in Details</span></p>";
}

function detailsPane(lesson,c,csrf,base){
  return controls(lesson,csrf)+"<div class='info-footer'><a class='hist text-button' href='"+base+"/history'>"+icon('history')+"История изменений</a><span>Задания и изменения сохраняются в истории</span></div>";
}

// URLs are built from immutable IDs, never from user-supplied filenames or external URLs.
function attachmentList(files = [], editable = false, entryIndex = 0) {
  if (!files.length) return '';
  return "<ul class='homework-attachments"+(editable?' retained-attachments':'')+"'>"+files.map(a=>{
    const url='/api/attachments/'+encodeURIComponent(a.id), name=esc(a.name);
    const image=/^image\/(jpeg|png|gif|webp)$/.test(a.contentType??'');
    return "<li data-file-id='"+esc(a.id)+"' data-file-entry='"+entryIndex+"'>"+
      "<a href='"+url+"' download='"+name+"'>"+(image?"<img src='"+url+"' alt='' loading='lazy'>":'')+
      "<span>"+name+"</span><small>"+esc(Math.ceil((a.size??0)/1024)+' КБ')+"</small></a>"+
      (editable?"<button type='button' class='text-button' data-remove-existing aria-label='Убрать файл "+name+"'>Убрать</button>":'')+"</li>";
  }).join('')+'</ul>';
}

function homeworkPreview(lesson) {
  const c = lesson.cell, h = c.headline ?? {};
  if (lesson.occurrence?.canceled) return "<p class='homework-empty'>Урок отменён</p>";
  let text = c.entries.length ? c.entries.map(e => e.text) : h.kind === 'text' && h.text ? [h.text] : [];
  const emptyText=c.state==='unclaimed'&&c.removed.length?'Задание убрано · '+(c.removed[0]?.removedBy?.[0]?.name??'участник класса')+'. Его можно вернуть из истории изменений.':'Задание пока не добавлено';
  let out = text.length ? (c.entries.length ? "<div class='homework-text entry-text'>"+c.entries.map(e=>"<div class='homework-entry' data-homework-entry-id='"+esc(e.entryId)+"'><p class='entry-content'>"+esc(e.text)+"</p>"+attachmentList(e.attachments)+"</div>").join('\n')+"</div>" : "<p class='homework-text entry-text'>" + esc(text.join('\n')) + '</p>')
    : "<p class='homework-empty'>" + esc(({none:'Без домашнего задания',unknown:'Задание пока неизвестно',disputed:'Есть разногласия — проверьте подробности',held:'Задание скрыто модератором',uncertain:'Нужно уточнить задание',canceled:'Отменён в официальном дневнике'})[c.state !== 'unclaimed' ? c.state : h.kind] ?? emptyText) + '</p>';
  if ((c.conflicts?.length ?? 0) || c.entries.some(e => e.disputedBy?.length) || (c.entries.length && c.absent.length)) out += "<span class='attention-note'>Есть разные сведения · подробнее в меню урока</span>";
  return out;
}

function homeworkEditor(lesson,csrf){
  const c=lesson.cell,base='/c/'+lesson.cellId;
  const text=c.entries.length?c.entries.map(e=>e.text).join('\n'):c.headline?.kind==='text'?c.headline.text??'':'';
  return "<form method='post' action='"+base+"/add' class='add homework-form compact-homework' data-ajax>"+
    "<input type='hidden' name='csrf' value='"+esc(csrf)+"'><input type='hidden' name='opId' value='"+opId()+"'>"+
    c.entries.map(e=>"<input type='hidden' data-homework-entry data-original='"+esc(e.text)+"' data-targets='"+esc(e.addSeqs.join(','))+"' data-attachments='"+esc(JSON.stringify(e.attachments??[]))+"'>").join('')+
    "<label class='sr-only' for='t_"+lesson.cellId+"'>Задание для "+esc(lesson.subject)+"</label><textarea id='t_"+lesson.cellId+"' name='text' rows='2' maxlength='19600' data-original='"+esc(text)+"' placeholder='Что нужно сделать?'>"+esc(text)+"</textarea>"+
    "<details class='attachment-editor'"+(c.entries.some(e=>e.attachments?.length)?" open":"")+"><summary>Файлы к заданию</summary><label class='attachment-picker' for='files_"+lesson.cellId+"'>Прикрепить файлы<input type='file' id='files_"+lesson.cellId+"' data-homework-files multiple></label><p class='fine'>Любые файлы · до 10 файлов по 10 МиБ. Новые файлы прикрепятся к первой строке задания.</p>"+
    c.entries.map((e,i)=>attachmentList(e.attachments,true,i)).join('')+
    "<ul class='pending-attachments'></ul><p class='attachment-status' role='status' aria-live='polite'></p><p class='attachment-warning' hidden>Файлы пока только в этой вкладке. Не закрывайте и не обновляйте страницу до сохранения.</p></details>"+
    "<div class='compact-editor-actions'><button type='button' class='ghost' data-close-pane>Отмена</button><button type='submit'>Сохранить</button></div></form>"+
    form(base+'/absent',{csrf,opId:opId(),kind:'none'},'Ничего не задано','homework-none');
}

function compactLessonInfo(lesson){
  const c=lesson.cell,o=c.official,source=c.headline?.source;
  const names=[...new Set(c.entries.flatMap(e=>e.authors.map(a=>a.name)))];
  const changed=Math.max(0,...c.entries.map(e=>e.lastAt));
  const label=({text:'Задание указано',none:'Ничего не задано',unknown:'Задание не указано',canceled:'Урок отменён',unlisted:'Урок не указан',uncovered:'Нет сведений',possible:'Нужно уточнить',uncertain:'Сведения расходятся'})[o?.state]??'Нет сведений';
  const fact=(key,value)=>"<div><dt>"+esc(key)+"</dt><dd>"+value+'</dd></div>';
  let out="<dl class='lesson-facts'>"+fact('Источник',esc(source==='official'?'Официальный дневник':c.entries.length?'Запись класса':c.absent.length?'Отметка класса':'Пока нет задания'));
  if(names.length)out+=fact('Кто уточнил',esc(names.join(', '))+(changed?' <span>· '+stamp(changed)+'</span>':''));
  out+=fact('В дневнике',esc(label)+(o?.observedAt?' <span>· '+stamp(Number(o.observedAt))+'</span>':''))+'</dl>';
  if(o?.state==='text'&&c.entries.length&&!c.entries.some(e=>e.text===o.homework?.text))out+="<p class='info-difference'>В официальном дневнике: "+esc(o.homework?.text??(o.texts??[]).join('\n'))+'</p>';
  if(o?.state==='uncertain'||o?.contested)out+="<p class='info-difference'>Сведения источников отличаются: "+(o.texts??[]).map(esc).join(' · ')+'</p>';
  if(c.held?.length)out+="<details class='moderation-audit'><summary>Скрытые записи</summary><ul>"+c.held.map(h=>'<li>'+esc(h.text??'Скрыто модератором')+'</li>').join('')+'</ul></details>';
  return out+"<div class='compact-info-footer'><p>Задание общее для класса. Предыдущие версии сохраняются в истории.</p><a class='hist' href='/c/"+lesson.cellId+"/history'>История изменений "+icon('arrow-up-right')+'</a></div>';
}

export function cellCard(lesson, csrf) {
  const c = lesson.cell, o = lesson.occurrence, base = '/c/' + lesson.cellId;
  const flags = (o?.canceled ? "<span class='flag'>Отменён</span>" : '') + (o?.fork || o?.slotConflict ? "<span class='flag warning'>Нужно уточнить расписание</span>" : '') + (lesson.newSince ? "<span class='flag'>Обновлено</span>" : '');
  const details=compactLessonInfo(lesson);
  return "<section class='lesson" + (o?.canceled ? ' canceled' : '') + "' id='c_" + lesson.cellId + "' data-cell='" + lesson.cellId + "' data-state='" + c.state + "' data-lines='" + c.entries.length + "' data-absent='" + c.absent.length + "' data-assurance='" + esc(c.assurance?.state ?? '') + "'>" +
    "<div class='lesson-when'><span class='slot'>" + lesson.slot + "</span><time class='time'>" + esc(lesson.startTime) + "</time></div>" +
    "<div class='lesson-heading'><h2 class='subject' tabindex='-1'>" + esc(lesson.subject) + "</h2>" + (lesson.group ? "<span class='group'>Группа " + esc(lesson.group) + '</span>' : '') + flags + '</div>' +
    "<div class='homework-preview'>" + homeworkPreview(lesson) + '</div>' +
    "<details class='more' data-key='more'><summary title='Добавить или изменить задание' aria-label='Добавить или изменить задание: " + esc(lesson.subject) + "'>" + icon(c.entries.length || c.headline?.kind === 'text' ? 'pencil' : 'plus') + "<span>Задание</span></summary><div class='pane homework-pane'>" + homeworkEditor(lesson,csrf) + '</div></details>' +
    "<details class='evidence' data-key='evidence'><summary title='Сведения и действия' aria-label='Сведения и действия: " + esc(lesson.subject) + "'>" + icon('ellipsis') + "</summary><div class='pane evidence-pane'>" + details + '</div></details></section>';
}

/* ------------------------------ shell + pages ------------------------------ */

export function shell({ title, p, csrf, body, date = "", script = "", androidDark = false }) {
  const diary = title.includes(' · ') || title === 'Расписание';
  return "<!doctype html><html lang='ru'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width, initial-scale=1'>" +
    "<meta name='referrer' content='no-referrer'><meta name='color-scheme' content='" + (androidDark ? 'dark' : 'light') + "'><meta name='theme-color' content='" + (androidDark ? '#0f1012' : '#f7f8fa') + "'><meta name='csrf' content='" + esc(csrf) + "'>" +
    "<title>" + esc(title) + " · Telos Diary</title><link rel='preload' href='/static/fonts/Onest.ttf' as='font' type='font/ttf' crossorigin>" +
    "<link rel='stylesheet' href='/static/app.css?v=files1'><link rel='stylesheet' href='/static/auth.css?v=" + (androidDark ? 'login15' : 'mobile6') + "'><script src='/static/app.js?v=files1' defer></script>" + (p ? "<script src='/static/diary-auto.js?v=auto2' defer></script>" : '') + (script ? "<script src='/static/" + esc(script === 'auth.js' ? 'auth.js?v=mobile6' : script) + "' defer></script>" : '') + "</head>" +
    "<body class='" + (p ? 'workspace' : 'welcome') + (androidDark ? ' android-dark' : '') + "' data-viewer='" + esc(p?.id ?? '') + "' data-date='" + esc(date) + "' data-csrf='" + esc(csrf) + "'" + (p ? " data-rendered-at='" + Date.now() + "'" : '') + "><a class='skip' href='#main'>К содержимому</a>" +
    "<header class='top'><a class='brand' href='/'><span class='brand-symbol'>" + icon('book-open') + "</span><span>telos<span class='brand-caption'>школьный дневник</span></span></a>" +
    (p ? "<div class='class-label'>ВАШ КЛАСС<span>" + esc(p.class_name) + "</span></div><nav class='topnav' aria-label='Разделы'><a href='/'" + (diary ? " aria-current='page'" : '') + ">" + icon('calendar-days') + "Дневник</a><a href='/grades" + (androidDark ? '?surface=android&amp;theme=dark' : '') + "'" + (title === 'Оценки' ? " aria-current='page'" : '') + ">" + icon('chart-column') + "Оценки</a></nav>" +
      "<div class='sidebar-bottom'><details class='utility-menu'><summary>" + icon('settings-2') + "Ещё" + icon('chevron-right') + "</summary><nav aria-label='Другие разделы'><a href='/auth'>Подключение дневника</a><a href='/programs'>Программы и API</a><a href='/review'>Сверка расписания</a><a href='/import'>Официальные данные</a><a href='" + (p.steward ? '/reports' : '/reports/mine') + "'>Обращения</a><a href='/timetable?advanced=1'>Настройка расписания</a></nav></details><div class='profile'><span class='avatar'>" + esc((p.name || 'У').slice(0,1).toUpperCase()) + "</span><span class='profile-name'>" + esc(p.name) + "<small>" + esc(p.class_name) + " класс</small></span><form method='post' action='/signout' class='inline'><input type='hidden' name='csrf' value='" + esc(csrf) + "'><button class='icon-button' aria-label='Выйти' title='Выйти' type='submit'>" + icon('log-out') + '</button></form></div></div>' : '') +
    "</header><main id='main' tabindex='-1'>" + body + '</main></body></html>';
}

export function landing({ flashCode, classes = [], legacy = false } = {}) {
  if (!legacy) {
    return shell({ title: 'Telos Diary', script:'auth.js?v=mobile6', body: "<section class='welcome-screen'><div class='welcome-intro'><p class='entry-eyebrow'>МЕНЬШЕ ПОИСКОВ. БОЛЬШЕ ЯСНОСТИ.</p><h1>Простой электронный дневник</h1><p class='welcome-description'>Расписание, домашние задания и оценки.<br>Один дневник для вас и вашего класса.</p>" +
      (flashCode ? "<p class='flash' role='status'>" + esc(FLASH[flashCode] || flashCode) + '</p>' : '') +
      "<div class='welcome-actions'><a class='button entry-primary' href='/auth'>"+gosuslugiIcon()+"Войти через Госуслуги</a><a class='button entry-secondary' href='/guest'>Открыть без аккаунта"+icon('arrow-up-right')+"</a></div><p class='entry-caption'>Без аккаунта — расписание и задания.<br>С Госуслугами — ещё и ваши личные оценки.</p><p class='entry-caption'><a href='/android'>Скачать Telos Diary для Android</a></p></div>"+
      "<div class='welcome-preview' aria-label='Пример дневника'><div class='preview-topline'><span>ДНЕВНИК</span><span>10А</span></div><h2>Понедельник, 7 сентября</h2><div class='preview-week' aria-hidden='true'><span class='selected'>ПН<b>7</b></span><span>ВТ<b>8</b></span><span>СР<b>9</b></span><span>ЧТ<b>10</b></span><span>ПТ<b>11</b></span><span class='weekend'>СБ<b>12</b></span><span class='weekend'>ВС<b>13</b></span></div><div class='preview-lesson'><time>08:00</time><div><h3>Алгебра</h3><p>§ 12, упражнения 3 и 4</p></div><span class='preview-pencil'>"+icon('pencil')+"</span></div><div class='preview-lesson'><time>08:55</time><div><h3>Литература</h3><p>Прочитать рассказ</p></div><span class='preview-pencil'>"+icon('pencil')+"</span></div><div class='preview-lesson'><time>09:55</time><div><h3>Физкультура</h3><p class='preview-empty'>Без домашнего задания</p></div><span class='preview-pencil'>"+icon('check')+"</span></div><p class='preview-caption'>Пример дневника · всё важное с первого взгляда</p></div></section>" });
  }
  const body = "<h1>Class diary</h1>" +
    "<p class='lede'>Synthetic classes only. Enter a join code and a name — no password, no account.</p>" +
    (flashCode ? "<p class='flash' role='status'>" + esc(FLASH[flashCode] || flashCode) + "</p>" : "") +
    "<form method='post' action='/join' class='card join'>" +
    "<label for='code'>Join code</label><input id='code' name='code' autocapitalize='characters' autocomplete='off' required>" +
    "<label for='name'>Your name</label><input id='name' name='name' maxlength='40' autocomplete='nickname' required>" +
    "<button type='submit'>Join class</button></form>" +
    "<p class='fine'>A second code adds a second subgroup to the same session (e.g. Informatics A and English B).</p>";
  return shell({ title: "Class diary", body });
}

// Use the supplied brand's actual vector artwork, served locally.
export function gosuslugiIcon() {
  return "<img class='esia-symbol' src='/static/brand/gosuslugi.svg' alt='' width='30' height='30'>";
}

export function guestPage({ classes = [] } = {}) {
  const schools=[...new Map(classes.map(c=>[c.schoolId,c.schoolName])).entries()];
  const schoolOptions=schools.map(([id,name])=>"<option value='"+esc(id)+"'>"+esc(name)+"</option>").join('');
  const options=classes.map(c=>"<option value='"+esc(c.classId)+"'>"+esc(c.className+' · '+c.schoolName+' · '+c.year)+'</option>').join('');
  return shell({title:'Выбрать класс',script:'auth.js?v=mobile6',body:"<section class='guest-onboarding'><a class='entry-back' href='/'>"+icon('chevron-left')+"Назад</a><h1>Найдите свой класс</h1><p class='entry-description'>Выберите школу и класс.<br>Имя можно добавить по желанию.</p>"+
    (classes.length?"<form id='guest-form' method='post' action='/guest'><div id='school-picker' class='entry-field'><label for='guest-school'>Школа</label><select id='guest-school'>"+schoolOptions+"</select></div><div class='entry-field'><label for='guest-class'>Класс</label><select id='guest-class' name='classId' required>"+options+"</select></div><div id='guest-groups'></div><div class='entry-field'><label for='guest-name'>Как вас зовут <span>необязательно</span></label><input id='guest-name' name='name' maxlength='40' autocomplete='nickname' placeholder='Имя'></div><button type='submit' class='entry-primary'>Открыть дневник"+icon('chevron-right')+"</button><p id='guest-status' role='status' aria-live='polite'></p></form><p class='entry-caption'>Оценки видны только при входе через Госуслуги.</p>":"<div class='guest-empty'>"+icon('calendar-days')+"<h2>Первый класс — за вами</h2><p>Пока ни один класс не подключён. Войдите через Госуслуги, и ваша школа появится здесь.</p><a class='button entry-primary' href='/auth'>Войти через Госуслуги</a></div>")+"</section>"});
}


const FLASH = {
  added: "Saved.",
  removed: "Removed. It is still listed under “removed” and can be restored.",
  none: "Recorded: no homework.",
  unknown: "Recorded: homework unknown.",
  undone: "Undone.",
  restored: "Restored.",
  rate: "Too many changes in an hour from this device.",
  bad: "That change was not valid.",
  "bad-code": "That join code is not valid.",
  canceled: "Lesson canceled. It stays visible and can be restored.",
  moved: "Lesson moved. Its homework went with it.",
  edited: "Lesson corrected.",
  fork: "Two people corrected this lesson at the same time — open the lesson and pick one.",
  addedlesson: "Lesson added.",
  slot: "That slot is already taken for this group.",
  pattern: "Pattern created.",
  overlap: "Another pattern already covers part of that range.",
  imported: "Official snapshot recorded as an observation. Nothing on the class board was overwritten.",
  dupe: "That snapshot id was already recorded with different content.",
  json: "The items were not valid JSON.",
  badslots: "Some slot lines could not be read, so nothing was created. One line per slot: weekday HH:MM Subject [group] [odd|even].",
  noslots: "No slot line was readable, so nothing was created.",
  linked: "Linked. The official item now belongs to that lesson.",
  joined: "You're in. This is today's board.",
  "signed-out": "Signed out. Join again with a class code.",
  adopted: "Lesson added from the official diary.",
  reported: "Sent to a teacher. Your note stays private. Nothing on the board changed.",
  duplicate: "You already reported this — it is still with a teacher.",
};

function coverageBanner(view) {
  const c = view.coverage;
  if (!c) return "";
  const bits = [];
  if (!c.witnesses.length) bits.push("The official diary has not been read for this date.");
  else {
    if (c.current) bits.push("Official diary: " + esc(String(c.current.source)) + " " + stamp(Number(c.current.observedAt)) + " (" + esc(String(c.current.status)) + ")");
    bits.push(c.complete ? "a complete reading covers this date" : "no complete reading covers this date");
  }
  if (c.unlisted) bits.push(c.unlisted + " lesson" + (c.unlisted === 1 ? "" : "s") + " not listed by the official diary");
  if (c.conflicting) bits.push(c.conflicting + " disagree" + (c.conflicting === 1 ? "s" : ""));
  if (c.orderDivergence) bits.push("⚠ readings arrived out of order — see the lesson for both");
  return "<p class='coverage' data-complete='" + (c.complete ? "1" : "0") + "'>" + bits.join(" · ") + "</p>";
}


/* ------------------------------ date helpers ------------------------------ */

const WEEKDAYS = ["Воскресенье", "Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота"];
const WEEKDAYS_SHORT = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];

function dateParts(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? ""));
  return m ? { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) } : null;
}
function dateObj(value) {
  const p = dateParts(value);
  return p ? new Date(Date.UTC(p.y, p.m - 1, p.d)) : null;
}
function dateString(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate());
}
function addDate(value, n) {
  const d = dateObj(value);
  if (!d) return value;
  d.setUTCDate(d.getUTCDate() + n);
  return dateString(d);
}
function mondayOf(value) {
  const d = dateObj(value);
  if (!d) return value;
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return dateString(d);
}
function formatDay(value, { weekday = true } = {}) {
  const p = dateParts(value);
  const d = dateObj(value);
  if (!p || !d) return String(value ?? "");
  return (weekday ? WEEKDAYS[d.getUTCDay()] + " " : "") + p.d + " " + MONTHS[p.m - 1] + " " + p.y;
}
function formatShort(value) {
  const p = dateParts(value);
  const d = dateObj(value);
  return p && d ? WEEKDAYS_SHORT[d.getUTCDay()] + " " + p.d : String(value ?? "");
}
function weekLabel(value) {
  const start = mondayOf(value);
  const a = dateParts(start);
  const b = dateParts(addDate(start, 6));
  if (!a || !b) return "";
  return a.m === b.m
    ? "" + a.d + "–" + b.d + " " + MONTHS[a.m - 1]
    : "" + a.d + " " + MONTHS[a.m - 1] + " – " + b.d + " " + MONTHS[b.m - 1];
}

function weekStrip(view, dates, today) {
  const start = mondayOf(view.date);
  let out = "<nav class='week' aria-label='" + esc(weekLabel(view.date)) + "'>";
  for (let i = 0; i < 7; i++) {
    const ds = addDate(start, i);
    const p = dateParts(ds);
    const d = dateObj(ds);
    if (!p || !d) continue;
    const hasLessons = dates.includes(ds);
    const current = ds === view.date;
    const isToday = ds === today;
    const label = formatDay(ds) + (hasLessons ? ", есть уроки" : ", без уроков") + (isToday ? ", сегодня" : "");
    out += "<a class='week-day'" + (current ? " aria-current='date'" : "") +
      " data-lessons='" + (hasLessons ? "1" : "0") + "' data-today='" + (isToday ? "1" : "0") + "'" +
      " href='/day/" + ds + "' aria-label='" + esc(label) + "'>" +
      "<span class='dow' aria-hidden='true'>" + WEEKDAYS_SHORT[d.getUTCDay()].slice(0, 2) + "</span>" +
      "<span class='num' aria-hidden='true'>" + p.d + "</span>" +
      "<span class='day-hint' aria-hidden='true'>" + (isToday ? "Сегодня" : hasLessons ? "Учебный день" : "Без уроков") + "</span></a>";
  }
  return out + "</nav>";
}

function summaryModel(view) {
  const c = { total: view.lessons.length, lines: 0, empty: 0, none: 0, unknown: 0, disputed: 0, held: 0, canceled: 0 };
  for (const l of view.lessons) {
    if (l.occurrence?.canceled) { c.canceled += 1; continue; }
    const cell = l.cell;
    if (cell.state === "text") {
      c.lines += cell.entries.length;
      if (cell.absent.length) c.disputed += 1;
    } else if (cell.state === "unclaimed") {
      c.empty += 1;
    } else if (Object.prototype.hasOwnProperty.call(c, cell.state)) {
      c[cell.state] += 1;
    }
  }
  return c;
}

function summaryRows(c) {
  const rows = [[c.total, c.total === 1 ? "lesson" : "lessons", ""]];
  if (c.lines) rows.push([c.lines, c.lines === 1 ? "line" : "lines", "text"]);
  if (c.empty) rows.push([c.empty, "to add", "empty"]);
  if (c.none) rows.push([c.none, "no homework", "none"]);
  if (c.unknown) rows.push([c.unknown, "unknown", "unknown"]);
  if (c.disputed) rows.push([c.disputed, c.disputed === 1 ? "disagreement" : "disagreements", "disputed"]);
  if (c.held) rows.push([c.held, "withheld", "held"]);
  if (c.canceled) rows.push([c.canceled, "canceled", "canceled"]);
  return rows;
}

function summarySection(view, extra = "") {
  const c = summaryModel(view);
  const active = Math.max(0, c.total - c.canceled);
  const answered = Math.max(0, active - c.empty - c.held);
  const rows = summaryRows(c);
  const wait = view.lessons.filter((l) => l.cell.state === "unclaimed" && !l.occurrence?.canceled);
  const subjectCount = {};
  for (const l of wait) subjectCount[l.subject] = (subjectCount[l.subject] ?? 0) + 1;
  const gaps = wait.map((l) => subjectCount[l.subject] > 1 ? l.subject + " " + l.startTime : l.subject);
  return "<section class='summary' data-summary aria-labelledby='summary-head'>" +
    "<div class='summary-top'><h2 id='summary-head'>This day</h2>" +
    (c.total ? "<p class='summary-count'><strong data-answered>" + answered + "</strong> of <span data-active>" + active + "</span> answered</p>" : "") +
    "</div>" +
    (c.total
      ? "<progress class='meter' max='" + Math.max(1, active) + "' value='" + answered + "'" +
        (active === 0 ? " hidden" : "") + " aria-label='" +
        esc(answered + " of " + active + " active lessons have an answer") + "'>" +
        answered + " of " + c.total + "</progress>"
      : "") +
    "<ul class='summary-list' data-summary-list>" + rows.map(([n, label, kind]) =>
      "<li data-kind='" + esc(kind) + "'><span class='lbl'>" + esc(label) + "</span><span class='n'>" + n + "</span></li>").join("") +
    "</ul>" +
    (gaps.length && answered > 0 ? "<p class='summary-gaps'>Still waiting: " + gaps.map(esc).join(", ") + ".</p>" : "") +
    extra +
    "<p class='sr-only' role='status' aria-live='polite' data-summary-announce></p>" +
    "</section>";
}

/* ------------------------------ shell + pages ------------------------------ */

export function dayPage({ p, view, dates, today, csrf, flashCode }) {
  const d = dateObj(view.date), dp = dateParts(view.date);
  const title = WEEKDAYS[d.getUTCDay()] + ', ' + dp.d + ' ' + MONTHS[dp.m-1];
  const pending = (view.officialOnly?.ambiguous?.length ?? 0) + (view.officialOnly?.unmatched?.length ?? 0);
  const count = view.lessons.filter(l => !l.occurrence?.canceled).length;
  const body = "<div class='workspace-context'><span>Дневник</span><span class='context-divider'>/</span><span>" + esc(p.class_name) + " класс</span></div>" +
    "<header class='day-header dated-header'><div><p class='eyebrow'>" + (view.date === today ? 'Сегодня' : dp.y + ' год') + "</p><h1>" + esc(title) + "</h1><p class='day-sub'>" + (count ? count + ' ' + (count % 10 === 1 && count % 100 !== 11 ? 'урок' : count % 10 > 1 && count % 10 < 5 && (count % 100 < 12 || count % 100 > 14) ? 'урока' : 'уроков') : 'День без уроков') + '</p></div>' +
    "</header>" +
    "<section class='calendar' aria-label='Выбор даты'><div class='calendar-toolbar'><strong>" + esc(weekLabel(view.date)) + "</strong><div class='calendar-controls'><a class='text-button' href='/day/" + today + "'>Сегодня</a><a class='icon-button' href='/day/" + addDate(view.date,-7) + "' aria-label='Предыдущая неделя' title='Предыдущая неделя'>" + icon('chevron-left') + "</a><a class='icon-button' href='/day/" + addDate(view.date,7) + "' aria-label='Следующая неделя' title='Следующая неделя'>" + icon('chevron-right') + "</a><label class='date-picker icon-button' title='Выбрать дату'>" + icon('calendar-days') + "<input type='date' data-jump-date aria-label='Перейти к дате' value='" + view.date + "'></label></div></div>" + weekStrip(view,dates,today) + '</section>' +
    "<div id='flash' class='flash-region' role='status' aria-live='polite' aria-atomic='true'>" + (flashCode ? "<p class='flash'>" + esc(FLASH[flashCode] ?? flashCode) + '</p>' : '') + '</div>' +
    "<section class='day-content'><div class='section-heading'><div><h2>Уроки и задания</h2><span class='fine'>" + (count ? 'Всё, что нужно на этот день' : 'Можно перевести дух') + "</span></div><button type='button' class='text-button js-only' aria-label='Изменить расписание' title='Изменить расписание' data-edit-timetable>" + icon('pencil') + "Изменить расписание</button><noscript><a href='/timetable?advanced=1'>Изменить расписание</a></noscript></div>" +
    "<div class='sheet-labels' aria-hidden='true'><span>Время</span><span>Предмет</span><span>Домашнее задание</span></div><div class='day-main' id='lessons' tabindex='-1'>" +
    (view.lessons.length ? view.lessons.map(l => cellCard(l,csrf)).join('') : "<div class='empty-day'>" + icon('calendar-check') + "<h3>В этот день нет уроков</h3><p>Расписание на другие дни — в календаре выше.</p></div>") + '</div>' +
    "<div id='timetable-editor' hidden></div>" +
    (pending || view.timetableConflicts?.length ? "<div class='day-notice'>" + icon('circle-help') + "Есть сведения, которые нужно сверить. <a href='/review'>Проверить</a></div>" : '') +
    "<details class='day-record'><summary>Источники и изменения за день</summary>" + coverageBanner(view) + "<p><a href='/import'>Официальные данные</a> · <a href='/timetable?advanced=1'>История расписания</a></p>" +
    ((view.movedOut ?? []).length ? '<ul>' + view.movedOut.map(m => "<li>" + esc(m.subject) + " → <a href='/day/" + esc(m.movedTo.date) + "'>" + esc(m.movedTo.date) + '</a></li>').join('') + '</ul>' : '') +
    ((view.withdrawn ?? []).length ? '<ul>' + view.withdrawn.map(w => '<li>' + esc(w.subject) + ' · ' + esc(w.reason) + '</li>').join('') + '</ul>' : '') + '</details></section>';
  return shell({title:p.class_name+' · '+title,p,csrf,body,date:view.date});
}

const KIND = { add: "entry", remove: "removed a line", none: "no homework", unknown: "unknown", retract: "undo" };

export function historyPage({ p, cell, ops, nextBefore, csrf, date, lesson, asOf = null }) {
  let items = "";
  for (const o of ops) {
    const action = o.live
      ? form("/c/" + cell.cellId + "/retract", { csrf, opId: opId(), targetSeq: o.seq }, "Отменить отметку")
      : o.retractedBy
        ? form("/c/" + cell.cellId + "/retract", { csrf, opId: opId(), targetSeq: o.retractedBy.seq }, "Вернуть")
        : o.suppressedBy
          ? form("/c/" + cell.cellId + "/retract", { csrf, opId: opId(), targetSeq: o.suppressedBy.seq }, "Вернуть")
          : "";
    const label = o.kind === "hold"
      ? "withheld by a steward (" + esc(o.mode ?? "assertion") + (o.reason ? ", " + esc(REASON_LABELS[o.reason] ?? o.reason) : "") + ")"
      : (o.kind === "add" || o.kind === "remove")
        ? o.kind + ": " + (o.textWithheld ? "<span class='sealed'>Скрыто модератором</span>" : esc(o.text))
        : esc(KIND[o.kind]);
    items += "<li class='" + (o.live ? "live" : "dead") + "' data-seq='" + o.seq + "' data-kind='" + o.kind + "'>" +
      "<span class='seq'>#" + o.seq + "</span> <span class='what'>" + label + "</span> " +
      "<span class='entry-meta'>" + esc(o.author) + " · " + time(o.at) +
      (o.live ? "" : o.retractedBy ? " · undone by " + esc(o.retractedBy.author)
        : o.suppressedBy ? " · убрал(а) " + esc(o.suppressedBy.author) : "") +
      (o.kind === "retract" ? " · targets #" + o.targetSeq : "") +
      "</span>" + action + "</li>";
  }
  const body = "<h1>History · " + esc(lesson.subject) + " · " + date + "</h1>" +
    (asOf != null ? "<p class='flash' role='status'>Replaying the board as it stood at change #" + esc(String(asOf)) +
      " — this is what a reader saw then, computed from the same log.</p>" : "") +
    "<p class='lede'>Every change is kept. Undo is another entry in this list, so it can itself be undone.</p>" +
    "<p><a href='/day/" + date + "#c_" + cell.cellId + "'>← back to the day</a></p>" +
    "<ul class='history'>" + (items || "<li>No changes yet.</li>") + "</ul>" +
    (nextBefore ? "<p><a href='?before=" + nextBefore + "'>Older changes</a></p>" : "");
  return shell({ title: "History", p, csrf, body, date });
}

export function timetablePage(args) {
  return advancedTimetablePage(args);
}

function advancedTimetablePage({ p, patterns, history, csrf, today, flashCode, regular }) {
  const weekdayNames = ['', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье'];
  const recovered = regular?.slots.length ? "<section class='regular-timetable'><h2>Повторяющиеся уроки</h2><p class='fine'>Восстановлено по занятиям " + esc(regular.sourceFrom) + ' — ' + esc(regular.sourceTo) + ". Каникулы учитываются отдельно; изменения класса сохраняются.</p><div class='regular-week'>" +
    [...new Set(regular.slots.map(s => s.weekday))].map(w => "<section><h3>" + weekdayNames[w] + '</h3><ol>' + regular.slots.filter(s => s.weekday === w).map(s => "<li><time>" + esc(s.startTime) + '</time> ' + esc(s.subject) + (s.group ? ' · ' + esc(s.group) : '') + '</li>').join('') + '</ol></section>').join('') + '</div></section>' : '';
  const pats = patterns.length
    ? "<ul class='patterns'>" + patterns.map((x) => "<li data-pattern='" + esc(x.patternId) + "'>" +
        "<strong>" + esc(x.from) + " → " + esc(x.to) + "</strong> · every " + esc(String(x.periodDays)) + " days" +
        (x.parityAnchor ? " · anchor " + esc(x.parityAnchor) : "") +
        " · " + x.slots.length + " slots · by " + esc(x.author ?? "") +
        (x.note ? " · " + esc(x.note) : "") + "</li>").join("") + "</ul>"
    : "<p class='empty'>No recurring pattern has been declared. Dates without a lesson are <em>unknown</em>, not empty.</p>";
  const hist = (history.ops || []).slice(0, 40).map((o) =>
    "<li class='" + (o.live ? "live" : "dead") + "' data-seq='" + o.seq + "' data-kind='" + esc(o.kind) + "'>" +
    "<span class='seq'>#" + o.seq + "</span> <span class='what'>" + esc(o.summary ?? o.kind) + "</span> " +
    "<span class='entry-meta'>" + esc(o.author) + " · " + time(o.at) +
    (o.live ? "" : " · withdrawn") + "</span></li>").join("");
  const body = "<h1>Timetable</h1>" +
    recovered +
    (flashCode ? "<p class='flash' role='status'>" + esc(FLASH[flashCode] || flashCode) + "</p>" : "") +
    (regular?.slots.length && !patterns.length ? '' : "<h2>Declared recurrence</h2>" + pats) +
    "<h2>Add one dated lesson</h2>" +
    "<form method='post' action='/lessons/add' class='card stack'>" +
    "<input type='hidden' name='csrf' value='" + esc(csrf) + "'><input type='hidden' name='opId' value='" + opId() + "'>" +
    "<label>Date <input type='date' name='date' value='" + esc(today) + "' required></label>" +
    "<label>Start <input type='time' name='startTime' value='08:30' required></label>" +
    "<label>Subject <input type='text' name='subject' maxlength='40' required></label>" +
    "<label>Group (blank = whole class) <input type='text' name='group' maxlength='8'></label>" +
    "<button type='submit'>Add lesson</button></form>" +
    "<h2>Declare a pattern</h2>" +
    "<p class='lede'>One line per slot: <code>weekday HH:MM Subject [group] [odd|even]</code>. Weekday 1 = Monday. Odd/even only with a 14-day cycle and an explicit anchor date, so an alternating week can never flip at a year boundary.</p>" +
    "<form method='post' action='/timetable/create' class='card stack'>" +
    "<input type='hidden' name='csrf' value='" + esc(csrf) + "'><input type='hidden' name='opId' value='" + opId() + "'>" +
    "<label>From <input type='date' name='from' required></label>" +
    "<label>To <input type='date' name='to' required></label>" +
    "<label>Cycle <select name='periodDays'><option value='7'>7 days</option><option value='14'>14 days</option></select></label>" +
    "<label>Cycle anchor (14-day only) <input type='date' name='parityAnchor'></label>" +
    "<label>Slots <textarea name='slots' rows='6' placeholder='1 08:30 Algebra&#10;1 09:25 History&#10;2 10:30 Informatics A'></textarea></label>" +
    "<label><input type='checkbox' name='supersede'> replace an overlapping pattern</label>" +
    "<label><input type='checkbox' name='overwrite'> cancel lessons that already occupy these slots</label>" +
    "<button type='submit'>Create pattern</button></form>" +
    "<h2>Recent timetable statements</h2><ul class='history'>" + (hist || "<li>None yet.</li>") + "</ul>";
  return shell({ title: "Timetable", p, csrf, body, date: today });
}

export function reviewPage({ p, items, csrf, flashCode }) {
  const rows = items.length
    ? items.map((r) => {
        const cands = (r.candidates ?? []).map((c) =>
          "<li><form method='post' action='/review/link' class='inline'>" +
          "<input type='hidden' name='csrf' value='" + esc(csrf) + "'><input type='hidden' name='opId' value='" + opId() + "'>" +
          "<input type='hidden' name='witnessSeq' value='" + esc(String(r.witnessSeq)) + "'>" +
          "<input type='hidden' name='itemKey' value='" + esc(r.itemKey) + "'>" +
          "<input type='hidden' name='lineageId' value='" + esc(c.lineageId) + "'>" +
          "<button type='submit' class='ghost'>" + esc(c.subject) + " " + esc(String(c.slot)) + " " + esc(c.startTime) + (c.group ? " · " + esc(c.group) : "") + "</button>" +
          "</form></li>").join("");
        const sugg = (r.suggestions ?? []).map((s) =>
          "<li><form method='post' action='/review/link' class='inline'>" +
          "<input type='hidden' name='csrf' value='" + esc(csrf) + "'><input type='hidden' name='opId' value='" + opId() + "'>" +
          "<input type='hidden' name='witnessSeq' value='" + esc(String(r.witnessSeq)) + "'>" +
          "<input type='hidden' name='itemKey' value='" + esc(r.itemKey) + "'>" +
          "<input type='hidden' name='lineageId' value='" + esc(s.lineageId) + "'>" +
          "<button type='submit' class='ghost'>moved to " + esc(s.date) + " " + esc(s.startTime) + " · " + esc(s.subject) + "</button>" +
          "</form></li>").join("");
        return "<li class='review' data-reason='" + esc(r.reason) + "' data-witness='" + esc(String(r.witnessSeq)) + "' data-item='" + esc(r.itemKey) + "'>" +
          "<p><strong>" + esc(r.subject) + "</strong> " + esc(r.date) + " · slot " + esc(String(r.slot ?? "?")) + " · " + esc(r.startTime ?? "") +
          (r.group ? " · group " + esc(r.group) : "") + " · " + esc(r.reason) +
          (r.homework?.text ? " · “" + esc(r.homework.text) + "»" : "") + "</p>" +
          "<p class='fine'>from " + esc(String(r.source)) + "/" + esc(String(r.witnessId)) + " · basis " + esc(r.basis ?? "") + "</p>" +
          (cands ? "<ul class='cands'>" + cands + "</ul>" : "") +
          (sugg ? "<ul class='cands'>" + sugg + "</ul>" : "") +
          "<form method='post' action='/review/adopt' class='inline'>" +
          "<input type='hidden' name='csrf' value='" + esc(csrf) + "'><input type='hidden' name='opId' value='" + opId() + "'>" +
          "<input type='hidden' name='witnessSeq' value='" + esc(String(r.witnessSeq)) + "'>" +
          "<input type='hidden' name='itemKey' value='" + esc(r.itemKey) + "'>" +
          "<button type='submit' class='ghost'>Add this lesson to the board</button></form>" +
          "</li>";
      }).join("")
    : "<li class='empty'>Nothing to review. Every official entry is either placed or absent from this date.</li>";
  const body = "<h1>Review</h1>" +
    (flashCode ? "<p class='flash' role='status'>" + esc(FLASH[flashCode] || flashCode) + "</p>" : "") +
    "<p class='lede'>Official entries the software will not place by itself. Nothing here was guessed, and nothing is silently dropped: either resolve it, or add the lesson the official diary lists.</p>" +
    "<ul class='review-list'>" + rows + "</ul>";
  return shell({ title: "Review", p, csrf, body });
}

export function importPage({ p, witnesses, csrf, today, flashCode }) {
  const rows = witnesses.length
    ? "<ul class='witnesses'>" + witnesses.map((w) =>
        "<li data-witness='" + esc(String(w.witnessSeq)) + "'><strong>" + esc(String(w.source)) + "/" + esc(String(w.witnessId)) + "</strong>" +
        " · seen " + stamp(Number(w.observedAt)) + " · " + esc(String(w.status)) +
        " · " + w.dates.length + " dates · by " + esc(String(w.scope.map((m) => m.subject + ":" + m.group).join(", "))) +
        (w.counts ? " · " + w.counts.named + " placed, " + w.counts.ambiguous + " ambiguous, " + w.counts.unmatched + " unmatched" : "") +
        "</li>").join("") + "</ul>"
    : "<p class='empty'>No official snapshot has been recorded.</p>";
  const body = "<h1>Official diary</h1>" +
    (flashCode ? "<p class='flash' role='status'>" + esc(FLASH[flashCode] || flashCode) + "</p>" : "") +
    "<p class='lede'>A snapshot is an <em>observation</em>: it never edits the class board. Coverage is scoped to your own groups, because that is all your account can see. A complete snapshot is evidence that a lesson was <em>not listed</em>; a partial or failed one is not.</p>" +
    "<form method='post' action='/import' class='card stack'>" +
    "<input type='hidden' name='csrf' value='" + esc(csrf) + "'>" +
    "<label>Source <input type='text' name='source' value='synthetic-official' maxlength='40' required></label>" +
    "<label>Snapshot id <input type='text' name='witnessId' value='snap-" + esc(String(Date.now())) + "' maxlength='80' required></label>" +
    "<label>Seen at (ISO) <input type='text' name='observedAt' value='" + new Date().toISOString().slice(0, 16) + "Z' required></label>" +
    "<label>Status <select name='status'><option value='complete'>complete</option><option value='partial'>partial</option><option value='failed'>failed</option></select></label>" +
    "<label>Dates (comma separated, blank = from items) <input type='text' name='dates' placeholder='2026-03-09,2026-03-10'></label>" +
    "<label>Items (JSON array) <textarea name='items' rows='8' placeholder='[{\"itemKey\":\"i1\",\"date\":\"2026-03-09\",\"slot\":1,\"startTime\":\"08:30\",\"subject\":\"Algebra\",\"group\":\"\",\"homework\":\"p.42\"}]'></textarea></label>" +
    "<button type='submit'>Record snapshot</button></form>" +
    "<h2>Recorded snapshots</h2>" + rows;
  return shell({ title: "Official diary", p, csrf, body, date: today });
}

export function errorPage({ status, title, detail, p }) {
  return shell({
    title,
    p,
    body: "<h1>" + esc(title) + "</h1><p class='lede'>" + esc(detail) + "</p><p><a href='/'>Back</a></p>",
  });
}

/* ------------------------------ moderation pages ------------------------------ */

const MOD_FLASH = {
  held: "Withheld. It is still readable by you and by its author, and one tap from release.",
  heldnone: "Nothing was withheld — the line changed since the page was rendered.",
  gone: "That line is no longer there, so nothing was withheld.",
  released: "Released. Exactly what was withheld is back.",
  closed: "Report closed. The board was not changed.",
  reopened: "Report reopened.",
  self: "You cannot judge your own case: another steward has to look at this one.",
  appeal: "Appeal filed. A different steward must decide it.",
  reported: "Sent to a teacher. Nothing on the board changed.",
  duplicate: "You already reported this — it is still with a teacher.",
  withdrew: "Report taken back.",
  limited: "Too many actions in an hour.",
  bad: "That action was not valid.",
};

function caseBlock(cs, csrf, reviewHours) {
  const openReports = cs.reports.filter((r) => r.status === "open");
  const first = openReports[0] ?? cs.reports[0];
  let out = "<section class='case" + (cs.actionable ? "" : " unreachable") + "' data-case='" + esc(cs.caseKey) + "'" +
    " data-actionable='" + (cs.actionable ? "1" : "0") + "' data-overdue='" + (cs.overdue ? "1" : "0") + "'>";
  out += "<h2>" + esc(cs.subject ?? "?") + " · " + esc(cs.date ?? "?") + " · slot " + esc(String(cs.slot ?? "?")) +
    (cs.group ? " · group " + esc(cs.group) : "") + "</h2>";
  out += "<p class='case-line'>" + (cs.kind === "entry"
    ? "<span class='entry-text'>" + esc(cs.text) + "</span>"
    : cs.kind === "absence" ? "<em>an absence claim</em>" : "<em>an appeal of a hold</em>") + "</p>";
  out += "<p class='entry-meta'>" + cs.reportCount + " report" + (cs.reportCount === 1 ? "" : "s") + " · " +
    Object.entries(cs.reasons).map(([k, v]) => esc(REASON_LABELS[k] ?? k) + " ×" + v).join(" · ") +
    " · " + cs.liveSeqs.length + " standing · " + cs.heldSeqs.length + " withheld · " + cs.goneSeqs.length + " gone" +
    (cs.overdue ? " · <span class='flag'>overdue</span>" : "") +
    (cs.unreachable ? " · <strong>lesson is " + esc(cs.unreachable) + " — evidence only</strong>" : "") + "</p>";
  out += "<ul class='case-reports'>";
  for (const r of cs.reports) {
    out += "<li data-report='" + r.id + "' data-status='" + esc(r.status) + "'><strong>" + esc(r.reporter ?? "?") + "</strong> · " +
      esc(REASON_LABELS[r.reason] ?? r.reason) + " · " + time(r.at) +
      (r.note ? "<p class='note'>" + esc(r.note) + "</p>" : "") +
      "<p class='fine'><a href='/c/" + esc(cs.cellId) + "/history?asOf=" + esc(String(r.evidenceSeq)) + "'>board as they saw it (#" +
      esc(String(r.evidenceSeq)) + ")</a> · " + esc(r.status) + "</p>";
    if (r.status === "open" && !cs.selfReview) {
      out += "<form method='post' action='/reports/close' class='inline'>" +
        "<input type='hidden' name='csrf' value='" + esc(csrf) + "'>" +
        "<input type='hidden' name='opId' value='" + opId() + "'>" +
        "<input type='hidden' name='reportId' value='" + r.id + "'>" +
        "<select name='disposition' aria-label='how it was closed'>" +
        "<option value='no-action'>no action needed</option>" +
        "<option value='handled'>handled</option>" +
        "<option value='duplicate'>duplicate report</option>" +
        "</select><button type='submit' class='ghost'>Close</button></form>";
    }
    out += "</li>";
  }
  out += "</ul>";
  if (cs.actionable && !cs.selfReview) {
    const targets = (cs.liveSeqs.length ? cs.liveSeqs : cs.goneSeqs).join(",");
    if (cs.liveSeqs.length || cs.kind === "moderation") {
      out += "<div class='case-actions'>";
      out += "<form method='post' action='/reports/hold' class='inline'>" +
        "<input type='hidden' name='csrf' value='" + esc(csrf) + "'>" +
        "<input type='hidden' name='opId' value='" + opId() + "'>" +
        "<input type='hidden' name='reportId' value='" + first.id + "'>" +
        "<input type='hidden' name='mode' value='assertion'>" +
        "<input type='hidden' name='reason' value='" + esc(first.reason) + "'>" +
        "<button type='submit'>" + (cs.liveSeqs.length > 12
          ? "Withhold 12 of " + cs.liveSeqs.length + " (then press again)"
          : "Withhold " + (cs.liveSeqs.length === 1 ? "this entry" : "these " + cs.liveSeqs.length + " entries")) + "</button></form>";
      // A line hold names ONE author; offering it on a line many classmates wrote would be a button
      // that cannot work.
      if (cs.kind === "entry" && cs.authorCount === 1) {
        out += "<form method='post' action='/reports/hold' class='inline'>" +
          "<input type='hidden' name='csrf' value='" + esc(csrf) + "'>" +
          "<input type='hidden' name='opId' value='" + opId() + "'>" +
          "<input type='hidden' name='reportId' value='" + first.id + "'>" +
          "<input type='hidden' name='mode' value='line'>" +
          "<input type='hidden' name='reason' value='" + esc(first.reason) + "'>" +
          "<button type='submit' class='ghost'>Withhold this line, incl. re-adds</button></form>";
      }
      out += "</div>";
    } else {
      out += "<p class='fine'>Nothing is standing here any more, so there is nothing to withhold. Close the report.</p>";
    }
  } else if (cs.selfReview) {
    out += "<p class='fine'>This is your own line or your own hold. You can concede (release), but a different steward must decide.</p>";
  }
  for (const h of cs.holds) {
    if (!cs.actionable) break;
    out += "<form method='post' action='/reports/release' class='inline'>" +
      "<input type='hidden' name='csrf' value='" + esc(csrf) + "'>" +
      "<input type='hidden' name='opId' value='" + opId() + "'>" +
      "<input type='hidden' name='holdSeq' value='" + h.seq + "'>" +
      "<button type='submit' class='ghost'>Release hold #" + h.seq + (h.overdue ? " (overdue)" : "") + "</button></form>";
  }
  out += "</section>";
  return out;
}

export function reportsPage({ p, queue, log, csrf, flashCode }) {
  const cases = queue?.cases ?? [];
  const body = "<h1>Reports</h1>" +
    (flashCode ? "<p class='flash' role='status'>" + esc(MOD_FLASH[flashCode] || flashCode) + "</p>" : "") +
    "<p class='lede'>A report is a private notice. It never changes the board by itself, and a count of reports is never a verdict.</p>" +
    "<p class='coverage' data-cases='" + queue?.counts.cases + "'>" +
    (queue?.counts.cases ?? 0) + " case" + (queue?.counts.cases === 1 ? "" : "s") + " · " +
    (queue?.counts.open ?? 0) + " open report" + (queue?.counts.open === 1 ? "" : "s") + " · " +
    (queue?.counts.held ?? 0) + " under a hold · " +
    (queue?.counts.overdue ?? 0) + " older than " + esc(String(queue?.reviewHours ?? 72)) + "h · " +
    (queue?.counts.holdsLive ?? 0) + " hold" + ((queue?.counts.holdsLive ?? 0) === 1 ? "" : "s") + " in force" +
    ((queue?.counts.omitted ?? 0) > 0 ? " · " + queue.counts.omitted + " more not shown" : "") + "</p>" +
    (cases.length ? cases.map((cs) => caseBlock(cs, csrf, queue?.reviewHours ?? 72)).join("")
      : "<p class='empty'>No reports waiting.</p>") +
    "<h2>Withheld right now</h2>" +
    ((queue?.holds ?? []).length
      ? "<ul class='history mod-holds'>" + queue.holds.map((h) =>
          "<li data-hold='" + h.seq + "'><span class='what'>hold #" + h.seq + "</span> " +
          "<span class='entry-meta'>" + esc(h.actor ?? "?") + " · " + time(h.at) + " · " +
          esc(String(h.targets)) + " assertion" + (h.targets === 1 ? "" : "s") + " · " +
          esc(h.mode) + (h.reason ? " · " + esc(REASON_LABELS[h.reason] ?? h.reason) : "") +
          (h.overdue ? " · <span class='flag'>overdue</span>" : "") +
          (h.unattended ? " · <span class='flag'>no open notice</span>" : "") + "</span>" +
          "<form method='post' action='/reports/release' class='inline'>" +
          "<input type='hidden' name='csrf' value='" + esc(csrf) + "'>" +
          "<input type='hidden' name='opId' value='" + opId() + "'>" +
          "<input type='hidden' name='holdSeq' value='" + h.seq + "'>" +
          "<button type='submit' class='ghost'>Release</button></form></li>").join("") + "</ul>"
      : "<p class='empty'>Nothing is withheld in the lessons you can see.</p>") +
    "<h2>Every moderation act</h2><ul class='history mod-log'>" +
    ((log?.items ?? []).slice(0, 80).map((i) =>
      "<li data-act='" + esc(i.act) + "'><span class='what'>" + esc(i.act) + "</span> " +
      "<span class='entry-meta'>" + esc(i.actor ?? "?") + " · " + time(i.at) +
      (i.subject ? " · about " + esc(i.subject) : "") +
      (i.reason ? " · " + esc(REASON_LABELS[i.reason] ?? i.reason) : "") +
      (i.targets?.length ? " · #" + i.targets.join(", #") : "") +
      (i.live === false ? " · undone" : "") + "</span></li>").join("") || "<li>Nothing yet.</li>") +
    "</ul>";
  return shell({ title: "Reports", p, csrf, body });
}

export function myReportsPage({ p, mine, csrf, flashCode }) {
  const rows = mine?.reports ?? [];
  const body = "<h1>My reports</h1>" +
    (flashCode ? "<p class='flash' role='status'>" + esc(MOD_FLASH[flashCode] || flashCode) + "</p>" : "") +
    "<p class='lede'>What you sent, and whether a teacher has looked at it. Nobody is told that you reported.</p>" +
    (rows.length ? "<ul class='history'>" + rows.map((r) =>
      "<li data-status='" + esc(r.status) + "'><span class='what'>" + esc(REASON_LABELS[r.reason] ?? r.reason) + "</span> " +
      "<span class='entry-meta'>" + time(r.at) + " · " + esc(r.status) +
      (r.overdue && r.status !== "closed" && r.status !== "withdrawn" ? " · <span class='flag'>waiting a while</span>" : "") + "</span>" +
      (r.status === "open" || r.status === "held"
        ? form("/reports/withdraw", { csrf, opId: opId(), reportId: r.id }, "Take it back")
        : "") + "</li>").join("") + "</ul>"
      : "<p class='empty'>You have not reported anything.</p>") +
    "<p class='fine'><a href='/'>← back to the diary</a></p>";
  return shell({ title: "My reports", p, csrf, body });
}
