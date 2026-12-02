(() => {
  const viewer = document.querySelector('[data-viewer]');
  if (!viewer) return;
  const stage = viewer.querySelector('.viewer-stage');
  const controls = viewer.querySelector('.viewer-controls');
  const slideButtons = [...viewer.querySelectorAll('[data-slide]')];
  const screens = [...stage.querySelectorAll('[data-screen]')];
  const toggle = viewer.querySelector('.play-toggle');
  const wide = matchMedia('(min-width: 860px) and (hover: hover) and (pointer: fine)');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const interval = 6400;
  let index = 0, timer = null, inView = false, paused = false, hovering = false;

  function canPlay() { return wide.matches && !motion.matches; }
  function syncTimer() {
    clearTimeout(timer);
    toggle.hidden = !canPlay();
    const action = paused ? 'Возобновить смену экранов' : 'Приостановить смену экранов';
    toggle.setAttribute('aria-label', action);
    toggle.title = action;
    toggle.dataset.paused = String(paused);
    if (canPlay() && inView && !document.hidden && !paused && !hovering && !viewer.contains(document.activeElement)) {
      timer = setTimeout(() => select((index + 1) % screens.length, false), interval);
    }
  }
  const targets = [
    [[.74,.116],[.245,.211],[.52,.932]],
    [[.76,.116],[.81,.18],[.32,.236]],
    [[.81,.364],[.82,.493],[.30,.568]],
  ];
  const svgNode = name => document.createElementNS('http://www.w3.org/2000/svg', name);
  const layers = screens.map((screen, i) => {
    const annotations = screen.querySelector('.annotations');
    const phone = screen.querySelector('.phone');
    const svg = svgNode('svg');
    svg.classList.add('leaders');
    svg.setAttribute('aria-hidden', 'true');
    annotations.prepend(svg);
    const notes = [...annotations.querySelectorAll('.note')].map((note, j) => {
      const pin = document.createElement('span');
      pin.className = 'pin-anchor';
      pin.setAttribute('aria-hidden', 'true');
      pin.style.setProperty('--x', targets[i][j][0] * 100 + '%');
      pin.style.setProperty('--y', targets[i][j][1] * 100 + '%');
      phone.append(pin);
      const group = svgNode('g'), line = svgNode('path'), dot = svgNode('circle');
      dot.setAttribute('r', '3.2');
      for (const el of [note, group]) el.style.setProperty('--order', j);
      group.append(line, dot);
      svg.append(group);
      return {pin, note, line, dot, right: note.classList.contains('right')};
    });
    return {annotations, phone, svg, notes};
  });
  function placeNotes() {
    const {annotations, phone, svg, notes} = layers[index];
    if (getComputedStyle(svg).display === 'none') {
      for (const {note} of notes) note.style.removeProperty('width');
      return;
    }
    const bounds = annotations.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const phoneBox = phone.getBoundingClientRect();
    const margin = 12, gap = 10;
    svg.setAttribute('viewBox', '0 0 ' + bounds.width + ' ' + bounds.height);
    for (const right of [false, true]) {
      const zone = right ? bounds.right - phoneBox.right : phoneBox.left - bounds.left;
      const width = Math.min(158, bounds.width * .26, zone - margin - gap);
      const rail = notes.filter(item => item.right === right).map(item => {
        item.note.style.width = Math.max(50, width) + 'px';
        const p = item.pin.getBoundingClientRect();
        return {...item, x: p.left - bounds.left, y: p.top - bounds.top, height: item.note.offsetHeight};
      }).sort((a, b) => a.y - b.y);
      // Pack each rail around its anchors, with a second pass for labels near the bottom.
      let floor = margin;
      for (const label of rail) {
        label.top = Math.max(floor, label.y - label.height / 2);
        floor = label.top + label.height + gap;
      }
      let ceiling = bounds.height - margin;
      for (const label of rail.reverse()) {
        label.top = Math.min(label.top, ceiling - label.height);
        ceiling = label.top - gap;
        label.note.style.setProperty('--label-top', label.top + 'px');
        const endX = right ? bounds.width - margin - label.note.offsetWidth : margin + label.note.offsetWidth;
        const endY = label.top + label.height / 2;
        const bend = endX + (label.x - endX) * .38;
        label.line.setAttribute('d', 'M ' + endX + ' ' + endY + ' H ' + bend + ' L ' + label.x + ' ' + label.y);
        label.dot.setAttribute('cx', label.x);
        label.dot.setAttribute('cy', label.y);
      }
    }
    annotations.dataset.placed = '';
  }
  new ResizeObserver(placeNotes).observe(stage);
  document.fonts?.ready.then(placeNotes);
  function select(next, manual) {
    index = next;
    viewer.dataset.viewed = '';
    if (manual) paused = true;
    stage.setAttribute('aria-live', manual ? 'polite' : 'off');
    screens.forEach((screen, i) => { screen.hidden = index !== i; });
    slideButtons.forEach((button, i) => button.setAttribute('aria-pressed', String(index === i)));
    placeNotes();
    syncTimer();
  }
  viewer.addEventListener('pointerenter', event => { if (event.pointerType === 'mouse') { hovering = true; syncTimer(); } });
  viewer.addEventListener('pointerleave', () => { hovering = false; syncTimer(); });
  viewer.addEventListener('focusin', syncTimer);
  viewer.addEventListener('focusout', () => queueMicrotask(syncTimer));
  slideButtons.forEach((button, i) => {
    button.addEventListener('click', () => select(i, true));
    button.addEventListener('keydown', event => {
      const moves = { ArrowRight: (i + 1) % screens.length, ArrowLeft: (i - 1 + screens.length) % screens.length, Home: 0, End: screens.length - 1 };
      if (!(event.key in moves)) return;
      event.preventDefault();
      const next = moves[event.key];
      select(next, true);
      slideButtons[next].focus();
    });
  });
  toggle.addEventListener('click', () => { paused = !paused; syncTimer(); });
  for (const query of [wide, motion]) query.addEventListener('change', syncTimer);
  document.addEventListener('visibilitychange', syncTimer);
  const observation = new IntersectionObserver(([entry]) => { inView = entry.intersectionRatio >= .55; syncTimer(); }, { threshold: .55 });
  observation.observe(stage);
  controls.hidden = false;
  syncTimer();
})();
