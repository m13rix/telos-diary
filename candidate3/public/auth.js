/* Credentials remain transient: never put them in storage, URLs, HTML strings or logs. */
(() => {
  'use strict';
  const LANG = (new URLSearchParams(location.search).get('lang') || document.documentElement.lang) === 'en' ? 'en' : 'ru';
  const T = (ru, en) => LANG === 'en' ? en : ru;
  const REMEMBER = new URLSearchParams(location.search).get('remember') !== '0';
  const csrf = document.querySelector('meta[name=csrf]')?.content || '';
  async function api(path, body) {
    let response, data;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), path === '/auth/finish' || path === '/api/diary/sync' ? 150000 : 40000);
    try {
      response = await fetch(path, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: body === undefined ? undefined : JSON.stringify(body) });
      data = await response.json();
    } catch { throw new Error(controller.signal.aborted ? T('Сервер слишком долго не отвечает. Попробуйте ещё раз.', 'The server is taking too long. Try again.') : T('Не удалось связаться с сервером. Проверьте соединение и попробуйте ещё раз.', 'Could not reach the server. Check your connection and try again.')); }
    finally { clearTimeout(timer); }
    if (!response.ok) { const error = new Error(data.message || T('Не удалось выполнить действие.', 'The action could not be completed.')); error.code = data.error; throw error; }
    return data;
  }
  const el = (tag, text) => { const node = document.createElement(tag); if (text) node.textContent = text; return node; };
  // Chromium 83 (the Android WebView used by the app) has no ParentNode.replaceChildren.
  const clear = node => { while (node.firstChild) node.removeChild(node.firstChild); };
  const providerText = value => String(value || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  const continueOnly = label => /^(?:продолжить|continue)[\s.…→›]*$/i.test(providerText(label));
  const buttonContents = new WeakMap();
  function buttonLoading(button, text) {
    if (!button) return;
    if (text) {
      if (!buttonContents.has(button)) buttonContents.set(button, [...button.childNodes]);
      const spinner = el('span'); spinner.className = 'entry-spinner'; spinner.setAttribute('aria-hidden', 'true');
      clear(button); button.append(spinner, el('span', text)); button.disabled = true; button.setAttribute('aria-busy', 'true');
    } else {
      if (buttonContents.has(button)) { clear(button); button.append(...buttonContents.get(button)); }
      buttonContents.delete(button); button.disabled = false; button.removeAttribute('aria-busy');
    }
  }
  document.querySelectorAll('a.entry-primary,a.entry-secondary').forEach(link=>link.addEventListener('click',event=>{
    if(event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
    if(link.classList.contains('is-navigating')){event.preventDefault();return;}
    link.classList.add('is-navigating');link.setAttribute('aria-disabled','true');
    buttonLoading(link,link.getAttribute('href')==='/auth'?T('Подключаемся…','Connecting…'):T('Открываем…','Opening…'));
  }));
  window.addEventListener('pageshow',()=>document.querySelectorAll('a.is-navigating').forEach(link=>{
    link.classList.remove('is-navigating');link.removeAttribute('aria-disabled');buttonLoading(link);
  }));
  // Native selects remain the no-JavaScript fallback; enhancement adds searchable comboboxes.
  function searchable(select, placeholder, onChange) {
    const field = select.parentElement, label = field.querySelector('label'), wrapper = el('div'); wrapper.className = 'entry-picker';
    const input = el('input'); input.type = 'search'; input.id = select.id + '-search'; input.autocomplete = 'off';
    input.placeholder = placeholder; input.required = true; input.setAttribute('role', 'combobox'); input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    const list = el('div'); list.id = select.id + '-options'; list.className = 'entry-options'; list.setAttribute('role', 'listbox'); list.hidden = true;
    input.setAttribute('aria-controls', list.id); label.htmlFor = input.id;
    wrapper.append(input, list); field.append(wrapper); select.hidden = true; select.required = false;
    let items = [], matches = [], active = -1, chosen = null;
    const normalize = s => s.toLocaleLowerCase('ru').replace(/ё/g, 'е');
    function close() { list.hidden = true; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); }
    function choose(item) { chosen = item; input.value = item.label; select.value = item.value; input.setCustomValidity(''); close(); onChange(); }
    function highlight() {
      [...list.querySelectorAll('[role=option]')].forEach((node,i) => {node.classList.toggle('is-active', i === active);});
      if (active >= 0) { input.setAttribute('aria-activedescendant', list.id + '-' + active); list.children[active]?.scrollIntoView({block:'nearest'}); }
    }
    function show(query = '') {
      matches = items.filter(item => normalize(item.label).includes(normalize(query))).slice(0, 80);
      clear(list); list.hidden = false; input.setAttribute('aria-expanded', 'true'); active = matches.length ? 0 : -1;
      for (const [i,item] of matches.entries()) {
        const option = el('div', item.label); option.id = list.id + '-' + i; option.setAttribute('role','option');
        option.setAttribute('aria-selected',String(item.value === select.value)); option.onmousedown = event => event.preventDefault();
        option.onclick = () => choose(item); list.append(option);
      }
      if (!matches.length) { const empty=el('p', items.length ? 'Ничего не найдено' : 'Сначала выберите школу'); empty.className='picker-empty'; list.append(empty); }
      highlight();
    }
    input.onfocus = () => { show(); if(chosen) input.select(); };
    input.oninput = () => { chosen = null; select.value = ''; input.setCustomValidity('Выберите вариант из списка.'); onChange(); show(input.value); };
    input.onkeydown = event => {
      if (event.key === 'Escape') { close(); return; }
      if (event.key === 'Tab') { close(); return; }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault(); if(list.hidden) show(chosen ? '' : input.value);
        else { active = Math.max(0, Math.min(matches.length - 1, active + (event.key === 'ArrowDown' ? 1 : -1))); highlight(); }
      }
      if (event.key === 'Enter' && !list.hidden) { event.preventDefault(); if(matches[active]) choose(matches[active]); }
    };
    input.onblur = close;
    document.addEventListener('pointerdown', event => { if(!wrapper.contains(event.target)) close(); });
    return { set(next, autoSingle = false) {
      items = next; chosen = null; clear(select); const blank=el('option'); blank.value=''; select.append(blank);
      for(const item of items){const option=el('option',item.label);option.value=item.value;select.append(option);}
      input.value = ''; select.value = ''; input.disabled = !items.length; input.setCustomValidity(''); close();
      if(autoSingle && items.length === 1) choose(items[0]);
    }};
  }
  const guest = document.querySelector('#guest-form');
  if (guest) {
    let groups = [];
    const status = document.querySelector('#guest-status'), button = guest.querySelector('button[type=submit]');
    guest.setAttribute('aria-busy','true'); buttonLoading(button,'Загружаем школы…');
    api('/api/catalogue').then(({ classes }) => {
      const select = document.querySelector('#guest-class'), school = document.querySelector('#guest-school');
      function updateGroups() {
        const area = document.querySelector('#guest-groups'); clear(area); groups=[];
        const c=classes.find(c=>c.classId===select.value); if(!c)return;
        for(const subject of [...new Set(c.groups.map(g=>g.subject))]){
          const field=el('div');field.className='entry-field';
          const s=el('select');s.dataset.subject=subject;s.id='group-'+groups.length;s.required=true;
          const label=el('label',subject+': группа');label.htmlFor=s.id;
          const blank=el('option','Выберите группу');blank.value='';s.append(blank);
          for(const g of c.groups.filter(g=>g.subject===subject)){const option=el('option',g.group);option.value=g.group;s.append(option);}
          field.append(label,s);area.append(field);groups.push(s);
        }
      }
      const classPicker=searchable(select,'Найдите класс',updateGroups);
      const schoolPicker=searchable(school,'Название школы или город',()=>{
        classPicker.set(classes.filter(c=>c.schoolId===school.value).map(c=>({value:c.classId,label:c.className+' · '+c.year.replace('-', '/')})),true);updateGroups();
      });
      classPicker.set([]);
      schoolPicker.set([...new Map(classes.map(c=>[c.schoolId,{value:c.schoolId,label:c.schoolName}])).values()],true);
    }).catch(e => { status.textContent=e.message; }).finally(()=>{guest.removeAttribute('aria-busy');buttonLoading(button);});
    guest.addEventListener('submit', async event => {
      event.preventDefault(); if(!guest.reportValidity())return;
      status.textContent='';buttonLoading(button,'Открываем дневник…');guest.setAttribute('aria-busy','true');
      try {
        const data=await api('/api/guest',{classId:guest.elements.classId.value,name:guest.elements.name.value,
          groups:groups.filter(s=>s.value).map(s=>({subject:s.dataset.subject,group:s.value}))});
        location.assign(data.redirect);
      }catch(e){status.textContent=e.message;buttonLoading(button);guest.removeAttribute('aria-busy');}
    });
  }
  const root = document.querySelector('#hosted-auth');
  if (root) {
    const start=document.querySelector('#auth-start'),cancel=document.querySelector('#auth-cancel'),status=document.querySelector('#auth-status'),
      area=document.querySelector('#remote-controls'),loading=document.querySelector('#auth-loading');
    let active=false,busy=false,signature='',timer,flowId='',waitingSince=0,actionError='',lastPhase='',lastScreen='',lastFields='',polling=null,otpRefresh=()=>{};
    const controls=new Map();
    const normalTitle=document.title,native=root.dataset.native==='true';
    if(native)document.body.classList.add('auth-native');
    let receivedStart=0, pollErrors=0, continueSince=0, continueId='';
    function markOtp(on){if(native)document.title=on?'Telos Diary · Verification code':normalTitle;}
    const schedule=()=>{clearTimeout(timer);if(active&&!busy)timer=setTimeout(poll,lastPhase==='starting'?400:pollErrors?Math.min(6000,1200*pollErrors):lastScreen==='waiting'?850:1500);};
    function setBusy(value){
      root.setAttribute('aria-busy',String(value));root.classList.toggle('is-pending',value);cancel.disabled=value;
      area.querySelectorAll('input,select,button').forEach(node=>{node.disabled=value||node.dataset.providerDisabled==='true';});
    }
    function showLoading(title,description,kind='sign-in'){
      if(kind!=='checking')markOtp(false);
      area.hidden=true;loading.hidden=false;loading.dataset.kind=kind;loading.querySelector('.auth-help')?.remove();
      const heading=loading.querySelector('#auth-loading-title'), detail=loading.querySelector('#auth-loading-description');
      if(heading.textContent!==title)heading.textContent=title;
      if(detail.textContent!==description)detail.textContent=description;
    }
    async function action(body,endpoint='/auth/action',button){
      if(busy)return;
      const checkingCode=controls.has('otp')&&Array.isArray(body.fields)&&body.fields.length>0;
      if(checkingCode&&area.contains(document.activeElement))document.activeElement.blur();
      busy=true;actionError='';clearTimeout(timer);setBusy(true);
      if(endpoint==='/auth/finish'){
        status.textContent='';
        showLoading(T('Готовим ваш дневник','Preparing your diary'),T('Загружаем расписание, задания и оценки.','Loading your timetable, homework and grades.'),'diary');
      }else if(checkingCode){
        status.textContent='';
        showLoading(T('Проверяем код','Checking your code'),T('Ждём ответ Госуслуг.','Waiting for Gosuslugi.'),'checking');
      }else{
        status.textContent=T('Выполняем вход…','Signing in…');buttonLoading(button,T('Входим…','Signing in…'));
      }
      try{
        await polling;
        const data=await api(endpoint,body);
        for(const input of controls.values())if(input.autocomplete==='current-password'||input.autocomplete==='one-time-code')input.value='';
        otpRefresh();
        if(data.redirect){active=false;location.assign(data.redirect);return;}
        render(data);
      }catch(e){
        actionError=e.message;status.textContent=e.message;area.hidden=false;loading.hidden=true;
        for(const input of controls.values())if(input.autocomplete==='current-password'||input.autocomplete==='one-time-code')input.value='';otpRefresh();
        if(['login-expired','login-timeout','provider-navigation-blocked','login-owner-changed'].includes(e.code)){
          active=false;area.hidden=true;start.hidden=false;markOtp(false);
        }
      }finally{busy=false;buttonLoading(button);setBusy(false);schedule();}
    }
    function render(data){
      if(data.flowId)flowId=data.flowId;
      if(data.phase!==lastPhase){actionError='';lastPhase=data.phase;}
      if(data.phase==='starting'){
        const slow=receivedStart&&Date.now()-receivedStart>8500;
        showLoading(slow?T('Госуслуги ещё открываются','Gosuslugi is still opening'):T('Открываем Госуслуги','Opening Gosuslugi'),
          slow?T('Окно входа отвечает дольше обычного. Можно подождать или вернуться назад.','The sign-in window is taking longer than usual. You can wait or go back.'):T('Подключаемся к Госуслугам…','Connecting to Gosuslugi…'));return;
      }
      if(data.phase==='error'){markOtp(false);status.textContent=data.message;active=false;loading.hidden=true;area.hidden=true;start.hidden=false;return;}
      start.hidden=true;
      status.textContent=actionError||providerText(data.message||data.note);
      const fields=data.fields||[],buttons=data.buttons||[];
      const otpFields=fields.filter(f=>!f.disabled&&['text','tel','number','password'].includes(f.type));
      const hasOtp=data.screen==='otp'||otpFields.some(f=>f.autocomplete==='one-time-code'||/код подтверждения|код для входа|проверочный код|код из (sms|смс|max)|подтвердите вход|verification code|one.time|одноразов/i.test(providerText(f.label)));
      const splitOtp=hasOtp&&otpFields.length>=4&&otpFields.length<=8,singleOtp=hasOtp&&otpFields.length===1;
      const screen=data.phase==='choose'?'choose':splitOtp||singleOtp?'otp':fields.some(f=>f.type==='password')?'password':fields.length?'challenge':'waiting';
      let fallback, manualContinue;
      if(screen==='waiting'){
        if(!waitingSince)waitingSince=Date.now();
        const enabled=buttons.filter(b=>!b.disabled);
        fallback=enabled.find(b=>/^(логин и пароль|пропустить|sign in with login and password|skip)$/i.test(providerText(b.label)));
        // A bare Continue is a waiting state, not a separate sign-in page.
        const bare=!fallback&&enabled.find(b=>continueOnly(b.label));
        if(bare){
          if(continueId!==bare.id){continueId=bare.id;continueSince=Date.now();}
          if(Date.now()-continueSince>=11000)manualContinue=bare;
        }else{continueId='';continueSince=0;}
        if(Date.now()-waitingSince>60000){
          status.textContent=T('Госуслуги не завершили этот шаг. Попробуйте открыть новое окно входа.','Gosuslugi did not finish this step. Try opening a new sign-in window.');
          active=false;start.hidden=false;loading.hidden=true;area.hidden=true;
          api('/auth/leave',{csrf,flowId}).catch(()=>{});return;
        }
      }else{waitingSince=0;continueId='';continueSince=0;}
      markOtp(screen==='otp');
      const next=JSON.stringify([data.phase,screen,fallback?.id,manualContinue?.id,fields,buttons.map(b=>[b.id,b.label,b.disabled]),data.pupils]);
      if(next===signature){
        const countdown=area.querySelector('.otp-countdown');
        if(countdown)countdown.textContent=data.resendAfter?T('Новый код через ','New code in ')+data.resendAfter:'';
        // The provider may return the same OTP form after a rejected code.
        if(screen==='otp'&&loading.dataset.kind==='checking'){loading.hidden=true;area.hidden=false;}
        return;
      }
      // Identical waiting states must keep the loader visible: there are no
      // controls to reveal yet (particularly noticeable on slower mobile loads).
      loading.hidden=true;area.hidden=false;
      const fieldIds=fields.map(f=>f.id).join(',');
      const drafts=!busy&&screen===lastScreen&&fieldIds===lastFields?new Map([...controls].map(([id,input])=>[id,{value:input.value,focused:document.activeElement===input,start:input.selectionStart,end:input.selectionEnd}])):new Map();
      signature=next;lastScreen=screen;lastFields=fieldIds;clear(area);controls.clear();otpRefresh=()=>{};
      if(screen==='choose'){
        area.append(el('h1',T('Выберите ученика','Choose a pupil')),el('p',T('Чей дневник открыть?','Whose diary should open?')));
        const choices=el('div');choices.className='pupil-choices';
        for(const pupil of data.pupils){
          const button=el('button');button.type='button';button.className='pupil-choice';
          const avatar=el('span',pupil.label.trim().split(/\s+/).slice(0,2).map(p=>Array.from(p)[0]||'').join('').toLocaleUpperCase('ru'));
          avatar.className='pupil-initials';avatar.setAttribute('aria-hidden','true');
          const name=el('span',pupil.label);name.className='pupil-name';button.append(avatar,name);
          button.onclick=()=>action({pupil:pupil.id},'/auth/finish',button);choices.append(button);
        }
        area.append(choices);return;
      }
      if(screen==='waiting'){
        if(fallback){area.append(el('h1',T('Продолжить вход','Continue sign-in')));const button=el('button',/логин/i.test(fallback.label)?T('Войти с логином и паролем','Sign in with login and password'):providerText(fallback.label));button.className='esia-submit';button.onclick=()=>action({button:fallback.id},'/auth/action',button);area.append(button);}
        else {
          showLoading(T('Продолжаем вход','Continuing sign-in'),T('Ждём ответ Госуслуг.','Waiting for Gosuslugi.'));
          if(manualContinue){
            const help=el('details');help.className='auth-help';
            help.append(el('summary',T('Вход не продолжается?','Sign-in not continuing?')),el('p',T('Госуслуги всё ещё предлагают завершить этот шаг вручную.','Gosuslugi is still asking you to finish this step manually.')));
            const proceed=el('button',T('Продолжить в Госуслугах','Continue in Gosuslugi'));proceed.type='button';proceed.className='esia-submit';
            proceed.onclick=()=>action({button:manualContinue.id},'/auth/action',proceed);
            help.append(proceed);loading.append(help);
          }
        }
        return;
      }
      const form=el('form');form.autocomplete='on';form.className='esia-form';
      let otpInput,otpLength,primary,submitCode;
      if(splitOtp||singleOtp){
        otpLength=splitOtp?otpFields.length:(otpFields[0].maxLength>=4&&otpFields[0].maxLength<=8?otpFields[0].maxLength:6);
        form.classList.add('esia-otp');
        form.append(el('h1',T('Код подтверждения','Verification code')));
        const hint=providerText(otpFields[0].label),matched=(hint.match(/\+7[\d\s*()-]{5,}/)||[])[0]?.trim();
        const phone=data.phoneHint||(matched?.includes('*')?matched:'');
        const prompt=el('p',T('Код из SMS или MAX','Code from SMS or MAX'));prompt.className='esia-prompt';prompt.id='otp-hint';
        if(phone)prompt.append(document.createTextNode(' · '),el('strong',phone));
        form.append(prompt);
        const label=el('label',T('Код подтверждения','Verification code'));label.className='auth-sr-only';label.htmlFor='remote-otp';
        const otp=el('div');otp.className='otp-entry';
        otpInput=el('input');otpInput.id='remote-otp';otpInput.type='text';otpInput.inputMode='numeric';otpInput.autocomplete='one-time-code';
        otpInput.maxLength=otpLength;otpInput.pattern='[0-9]{'+otpLength+'}';otpInput.setAttribute('aria-describedby','otp-hint');
        const slots=el('div');slots.className='otp-slots';slots.setAttribute('aria-hidden','true');
        for(let i=0;i<otpLength;i++){
          const slot=el('span');slot.style.setProperty('--slot-delay',i*25+'ms');slots.append(slot);
        }
        otp.append(slots,otpInput);form.append(label,otp);
        primary=el('button',T('Подтвердить код','Confirm code'));primary.type='submit';primary.className='esia-submit';form.append(primary);
        otpRefresh=()=>{
          const complete=otpInput.value.length===otpLength;
          otp.classList.toggle('is-complete',complete);
          [...slots.children].forEach((slot,i)=>{
            const digit=otpInput.value[i]||'';
            if(slot.textContent!==digit)slot.textContent=digit;
            slot.classList.toggle('is-filled',!!digit);
            slot.classList.toggle('is-current',!complete&&i===otpInput.value.length);
          });
          primary.dataset.providerDisabled=String(!complete);
          primary.disabled=busy||primary.dataset.providerDisabled==='true';
        };
        otpRefresh();controls.set('otp',otpInput);
        otpInput.addEventListener('input',()=>{
          otpInput.value=otpInput.value.replace(/[^0-9]/g,'').slice(0,otpLength);otpRefresh();actionError='';status.textContent='';
        });
        otpInput.addEventListener('paste',event=>{
          // Only the digits the user explicitly pasted; no clipboard reads outside this event.
          const pasted=(event.clipboardData?.getData('text')||'').trim();
          event.preventDefault();
          const digits=pasted.replace(/\s/g,'');
          if(!/^[0-9]+$/.test(digits)||digits.length!==otpLength)return;
          otpInput.value=digits;otpInput.dispatchEvent(new Event('input'));
        });
        submitCode=()=>{
          if(busy||otpInput.value.length!==otpLength)return;
          const value=otpInput.value;
          const codeFields=otpFields.map((f,i)=>({id:f.id,value:splitOtp?value[i]:value}));
          const confirm=singleOtp?buttons.find(b=>!b.disabled&&/^(подтвердить|войти|продолжить|далее|verify|continue)$/i.test(providerText(b.label))):null;
          action({fields:codeFields,...(confirm?{button:confirm.id}:{})},'/auth/action',primary);
        };
        const countdown=el('p',data.resendAfter?T('Новый код через ','New code in ')+data.resendAfter:'');countdown.className='otp-countdown';form.append(countdown);
        const resend=buttons.find(b=>/^(получить новый код|отправить код повторно)$/i.test(providerText(b.label)));
        if(resend){const button=el('button',T('Получить новый код','Get a new code'));button.type='button';button.className='esia-text-button';button.disabled=resend.disabled;button.dataset.providerDisabled=String(resend.disabled);button.onclick=()=>action({button:resend.id},'/auth/action',button);form.append(button);}
        requestAnimationFrame(()=>otpInput.focus());
      }else{
        form.append(el('h1',screen==='password'?(native?T('Вход через Госуслуги','Sign in with Gosuslugi'):T('Вход','Sign in')):T('Подтвердите вход','Confirm sign-in')));
        if(native&&screen==='password'){
          const hint=el('p',T('Войдите, чтобы открыть свой дневник и оценки.','Sign in to open your diary and grades.'));hint.className='auth-intro';form.append(hint);
        }
        const shown=screen==='password'?fields.filter(f=>f.type==='password'||['text','email','tel','number'].includes(f.type)).slice(0,2):fields;
        for(const field of shown){
          const wrap=el('div');wrap.className='esia-field';
          const isPassword=field.type==='password',label=el('label',screen==='password'?(isPassword?T('Пароль','Password'):T('Телефон, почта или СНИЛС','Phone, email or SNILS')):providerText(field.label)||T('Подтверждение','Confirmation'));
          const input=el('input');input.id='remote-'+field.id;label.htmlFor=input.id;input.type=isPassword?'password':'text';
          input.autocomplete=isPassword?'current-password':field.autocomplete||'username';input.required=true;
          input.disabled=field.disabled;input.dataset.providerDisabled=String(field.disabled);
          wrap.append(label);
          if(isPassword){const container=el('div');container.className='esia-password';const show=el('button',T('Показать','Show'));show.type='button';show.className='password-reveal';show.setAttribute('aria-label',T('Показать пароль','Show password'));show.setAttribute('aria-pressed','false');show.onclick=()=>{const reveal=input.type==='password';input.type=reveal?'text':'password';show.textContent=reveal?T('Скрыть','Hide'):T('Показать','Show');show.setAttribute('aria-label',reveal?T('Скрыть пароль','Hide password'):T('Показать пароль','Show password'));show.setAttribute('aria-pressed',String(reveal));};container.append(input,show);wrap.append(container);}
          else wrap.append(input);
          controls.set(field.id,input);form.append(wrap);
        }
        if(native&&screen==='password'&&window.TelosCredentials&&typeof window.TelosCredentials.save==='function'){
          try{window.TelosCredentials.debug('checkbox');}catch{}
          const save=el('label');save.className='auth-save';
          const box=el('input');box.type='checkbox';box.checked=REMEMBER;box.setAttribute('data-save-credentials','true');
          const tick=el('span');tick.className='auth-save-tick';tick.setAttribute('aria-hidden','true');
          save.append(box,tick,el('span',T('Запомнить на этом телефоне','Remember on this phone')));
          form.append(save);
        }
        const button=buttons.find(b=>/^(войти|продолжить|подтвердить|далее|sign in|continue)$/i.test(providerText(b.label)));
        if(button){primary=el('button',screen==='password'?T('Войти','Sign in'):providerText(button.label));primary.type='submit';primary.className='esia-submit';primary.dataset.providerDisabled=String(button.disabled);primary.disabled=button.disabled;form.append(primary);}
      }
      const saveCredentialsIfWanted=()=>{
        if(!native||!window.TelosCredentials||typeof window.TelosCredentials.save!=='function')return;
        try{window.TelosCredentials.debug('save-check');}catch{}
        const box=form.querySelector('.auth-save input');
        try{window.TelosCredentials.debug('box:'+(box?String(box.checked):'none'));}catch{}
        if(box&&!box.checked)return;
        const inputs=[...controls.values()];
        const pass=inputs.find(i=>i.autocomplete==='current-password')||inputs.find(i=>i.type==='password');
        const user=inputs.find(i=>i!==pass&&(i.autocomplete==='username'||['text','email','tel'].includes(i.type)));
        try{window.TelosCredentials.debug('fields:'+(!!user)+','+(!!pass));}catch{}
        if(!user||!pass||!user.value||!pass.value)return;
        try{window.TelosCredentials.debug('calling-save');window.TelosCredentials.save(user.value,pass.value);window.TelosCredentials.debug('called-save');}catch{}
      };
      form.onsubmit=event=>{
        event.preventDefault();if(otpInput){submitCode();return;}
        const button=buttons.find(b=>!b.disabled&&/^(войти|продолжить|подтвердить|далее|sign in|continue)$/i.test(providerText(b.label)));
        try{if(window.TelosCredentials)window.TelosCredentials.debug('submit:'+(!!button));}catch{}
        if(button){saveCredentialsIfWanted();action({fields:[...controls].map(([id,input])=>({id,value:input.value})),button:button.id},'/auth/action',primary);}
      };
      area.append(form);
      for(const [id,draft] of drafts){const input=controls.get(id);if(!input)continue;input.value=draft.value;
        if(draft.focused)requestAnimationFrame(()=>{input.focus();if(draft.start!==null)input.setSelectionRange(draft.start,draft.end);});
      }
      otpRefresh();
    }
    async function poll(){
      if(polling)return;
      if(!active||busy||document.hidden){schedule();return;}
      const pollingFlow=flowId;
      polling=api('/auth/status').then(data=>{if(active&&!busy&&flowId===pollingFlow){pollErrors=0;render(data);}}).catch(e=>{
        if(!active||busy||flowId!==pollingFlow)return;if(e.code!=='request-in-progress'){status.textContent=e.message;signature='';}
        if(['login-expired','login-timeout','provider-navigation-blocked','login-owner-changed'].includes(e.code)){
          active=false;start.hidden=false;loading.hidden=true;area.hidden=true;markOtp(false);
        }else if(e.code!=='request-in-progress'){
          pollErrors++;
          if(pollErrors>=3){start.hidden=false;}
          if(area.hidden)showLoading(T('Ждём ответ Госуслуг','Waiting for Gosuslugi'),T('Связь прервалась. Проверяем подключение снова.','The connection dropped. Checking again.'));
        }
      });
      await polling;polling=null;schedule();
    }
    async function begin(){
      if(busy)return;busy=true;start.hidden=true;signature='';actionError='';status.textContent='';setBusy(true);
      showLoading(T('Открываем Госуслуги','Opening Gosuslugi'),T('Подключаемся к Госуслугам…','Connecting to Gosuslugi…'));waitingSince=0;continueId='';continueSince=0;receivedStart=Date.now();pollErrors=0;
      try{const data=await api('/auth/start',{});flowId=data.flowId||'';active=true;lastPhase='starting';}
      catch(e){status.textContent=e.message;start.hidden=false;loading.hidden=true;}
      finally{busy=false;setBusy(false);if(active)poll();}
    }
    start.onclick=begin;
    cancel.onclick=async()=>{
      if(busy)return;busy=true;active=false;clearTimeout(timer);setBusy(true);buttonLoading(cancel,T('Закрываем…','Closing…'));
      try{await polling;await api('/auth/cancel',{});location.assign('/');}
      catch(e){if(e.code==='login-expired'){location.assign('/');return;}status.textContent=e.message;busy=false;active=true;buttonLoading(cancel);setBusy(false);schedule();}
    };
    const resume=()=>api('/auth/status').then(data=>{active=true;render(data);schedule();}).catch(e=>{
      if(e.code==='login-expired')begin();else{loading.hidden=true;status.textContent=e.message;start.hidden=false;}
    });
    // pagehide works with Safari's back/forward cache. Do not use beforeunload
    // or cancel on visibilitychange: the user may be switching to read an SMS.
    const leave=()=>{
      active=false;clearTimeout(timer);markOtp(false);
      for(const input of controls.values())input.value='';
      // The idle lease is the fallback if a browser cannot queue the beacon.
      try{if(flowId)navigator.sendBeacon('/auth/leave',new URLSearchParams({csrf,flowId}));}catch{}
    };
    window.addEventListener('pagehide',leave);
    if(native)window.addEventListener('td-native-leave',leave);
    window.addEventListener('pageshow',event=>{if(event.persisted){busy=false;signature='';flowId='';waitingSince=0;resume();}});
    document.addEventListener('visibilitychange',()=>{if(!document.hidden&&active&&!busy)poll();});
    if(root.dataset.fresh==='true')begin();else resume();
  }
  for (const [id, endpoint] of [['diary-sync', '/api/diary/sync'], ['diary-disconnect', '/api/diary/disconnect']]) {
    const button = document.getElementById(id); if (!button) continue;
    button.onclick = async () => { button.disabled = true; const status = document.querySelector('#diary-status'); status.textContent = endpoint.endsWith('/sync') ? 'Загружаем историю оценок и учебные недели. Это может занять немного времени…' : 'Подождите…';
      try { await api(endpoint, {}); location.reload(); } catch (e) { status.textContent = e.message; button.disabled = false; } };
  }
  if (document.getElementById('grade-history-upgrade')) document.getElementById('diary-sync')?.click();
})();
