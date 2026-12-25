(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  const all = selector => [...document.querySelectorAll(selector)];
  const root = document.documentElement;
  const storageKey = 'chimera-overdrive.language';
  const known = value => ['zh', 'en'].includes(value);
  const requested = new URL(location.href).searchParams.get('lang');
  let saved;
  try { saved = localStorage.getItem(storageKey); } catch { /* Storage is optional. */ }
  let preference = known(requested) ? requested : known(saved) ? saved : 'auto';
  let language;
  const localizations = [];
  for (const [key, attr] of [['zh', null], ['label', 'aria-label'], ['alt', 'alt'], ['sources', 'srcset'], ['source', 'src']]) {
    for (const element of all('[data-' + key + ']')) {
      const english = attr ? element.getAttribute(attr) : element.textContent;
      localizations.push(zh => {
        const value = zh ? element.dataset[key] : english;
        if (attr) {
          if (element.getAttribute(attr) !== value) element.setAttribute(attr, value);
          if (attr === 'src') element.closest('a').href = value;
        } else element.textContent = value;
      });
    }
  }

  function translate() {
    const browser = navigator.languages?.[0] || navigator.language || 'en';
    const zh = preference === 'auto' ? /^zh(?:-|$)/i.test(browser) : preference === 'zh';
    language = zh ? 'zh' : 'en';
    root.lang = zh ? 'zh-CN' : 'en';
    document.title = zh ? 'Chimera Overdrive — 8 种编程 CLI，一个会话工作台' :
      'Chimera Overdrive — One workspace for eight coding CLIs';
    const description = zh ? '找回 8 种编程 CLI 的对话，固定关键要求交给下一个 CLI，在独立 Git 工作树里比较多种实现。' :
      'Resume conversations across eight coding CLIs. Pin requirements before a fork, compare separate Git worktrees and review changes from one desktop app.';
    all('[name=description], [property="og:description"], [name="twitter:description"]').forEach(meta => meta.content = description);
    all('[property="og:title"], [name="twitter:title"]').forEach(meta => meta.content = document.title);
    $('[property="og:image:alt"]').content = zh ? 'Chimera Overdrive 与城市上空的机械龙' : 'Chimera Overdrive and a mechanical dragon over the city';
    localizations.forEach(apply => apply(zh));
    all('[data-lang]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.lang === preference)));
  }
  translate();

  const locale = $('#locale'), choices = $('#choices'), menu = $('.menu'), nav = $('#navigation');
  const open = button => button.getAttribute('aria-expanded') === 'true';
  function toggleMenu(button, show) {
    button.setAttribute('aria-expanded', String(show));
    if (button === locale) choices.hidden = !show;
    else {
      nav.classList.toggle('open', show);
      menu.querySelector('use').setAttribute('href', '#icon-' + (show ? 'close' : 'menu'));
    }
  }

  for (const [button, popup] of [[locale, choices], [menu, nav]]) {
    button.addEventListener('click', () => {
      toggleMenu(button, !open(button));
      if (open(button)) (popup.querySelector('[aria-pressed=true]') || popup.querySelector('a'))?.focus({preventScroll:true});
    });
    const outside = event => {
      if (!button.contains(event.target) && !popup.contains(event.target)) toggleMenu(button, false);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && open(button)) {
        toggleMenu(button, false);
        button.focus({preventScroll:true});
      }
    });
  }
  nav.addEventListener('click', () => toggleMenu(menu, false));
  choices.addEventListener('keydown', event => {
    const options = all('[data-lang]');
    if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      options[(options.indexOf(event.target) + step + options.length) % options.length].focus();
    }
  });

  function switchLanguage(value) {
    const anchor = all('main > section, details, .scene, footer').filter(el =>
      el.offsetHeight && el.getBoundingClientRect().top <= 110).at(-1);
    const top = anchor?.getBoundingClientRect().top;
    preference = value;
    translate();
    if (anchor) window.scrollBy({top: anchor.getBoundingClientRect().top - top, behavior: 'instant'});
  }
  choices.addEventListener('click', event => {
    const option = event.target.closest('[data-lang]');
    if (!option) return;
    const value = option.dataset.lang;
    const url = new URL(location.href);
    if (value === 'auto') url.searchParams.delete('lang');
    else url.searchParams.set('lang', value);
    try { history.replaceState(history.state, '', url); } catch { /* Local file preview. */ }
    try {
      if (value === 'auto') localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, value);
    } catch { /* A URL choice still works without storage. */ }
    clearTimeout(timer);
    result.textContent = '';
    result.classList.add('sr');
    copy.querySelector('use').setAttribute('href', '#icon-copy');
    toggleMenu(locale, false);
    locale.focus({preventScroll:true});
    switchLanguage(value);
  });
  window.addEventListener('languagechange', () => {
    if (preference === 'auto') switchLanguage('auto');
  });

  // Without script the sections and original, full-size screenshots are ordinary links and text.
  function makeTabs(group) {
    const buttons = [...group.querySelectorAll('button')];
    const panels = buttons.map(button => document.getElementById(button.getAttribute('aria-controls')));
    group.setAttribute('role', 'tablist');
    function select(index) {
      buttons.forEach((button, i) => {
        button.tabIndex = index === i ? 0 : -1;
        button.setAttribute('aria-selected', String(index === i));
        panels[i].hidden = index !== i;
      });
    }
    buttons.forEach((button, index) => {
      button.setAttribute('role', 'tab');
      panels[index].setAttribute('role', 'tabpanel');
      panels[index].setAttribute('aria-labelledby', button.id);
      panels[index].tabIndex = 0;
      button.addEventListener('click', () => select(index));
      button.addEventListener('keydown', event => {
        const keys = {ArrowLeft:index-1, ArrowRight:index+1, Home:0, End:buttons.length-1};
        if (!Object.hasOwn(keys, event.key)) return;
        event.preventDefault();
        const next = (keys[event.key] + buttons.length) % buttons.length;
        select(next);
        buttons[next].focus({preventScroll:true});
      });
    });
    select(0);
    return select;
  }
  const selectScene = makeTabs($('#scenes'));
  makeTabs($('#builds'))(1);

  const shots = all('.shot');
  const dialog = $('#viewer'), canvas = $('#canvas'), large = $('#large');
  let current = 0, scale = 1;
  function zoom(factor) {
    const x = (canvas.scrollLeft + canvas.clientWidth / 2) / canvas.scrollWidth;
    const y = (canvas.scrollTop + canvas.clientHeight / 2) / canvas.scrollHeight;
    scale = Math.min(6, Math.max(1, factor));
    const fit = Math.min(canvas.clientWidth, canvas.clientHeight * 1184 / 754);
    large.style.width = (fit * scale) + 'px';
    canvas.scrollLeft = x * canvas.scrollWidth - canvas.clientWidth / 2;
    canvas.scrollTop = y * canvas.scrollHeight - canvas.clientHeight / 2;
    $('#smaller').disabled = scale === 1;
    $('#bigger').disabled = scale === 6;
  }
  function show(index) {
    current = (index + shots.length) % shots.length;
    const shot = shots[current];
    $('#image-title').textContent = shot.closest('.scene').querySelector('h3').textContent;
    large.src = shot.href;
    large.alt = shot.querySelector('img').alt;
    if (!dialog.open) dialog.showModal();
    zoom(1);
  }
  shots.forEach((shot, index) => {
    if (!dialog.showModal) return;
    shot.setAttribute('aria-haspopup', 'dialog');
    shot.addEventListener('click', event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      show(index);
    });
  });
  $('#close').addEventListener('click', () => dialog.close());
  $('#prev').addEventListener('click', () => show(current - 1));
  $('#next').addEventListener('click', () => show(current + 1));
  $('#smaller').addEventListener('click', () => {
    zoom(scale - 1);
    if (scale === 1) $('#bigger').focus({preventScroll:true});
  });
  $('#bigger').addEventListener('click', () => {
    zoom(scale + 1);
    if (scale === 6) $('#smaller').focus({preventScroll:true});
  });
  large.addEventListener('click', () => zoom(scale > 1 ? 1 : 2));
  dialog.addEventListener('click', event => {
    if (event.target === dialog || event.target === canvas) dialog.close();
  });
  dialog.addEventListener('keydown', event => {
    if (event.key === '+' || event.key === '=') zoom(scale + 1);
    if (event.key === '-') zoom(scale - 1);
    if (scale > 1 && event.target === canvas) return;
    if (event.key === 'ArrowRight') show(current + 1);
    if (event.key === 'ArrowLeft') show(current - 1);
  });
  dialog.addEventListener('close', () => {
    selectScene(current);
    shots[current].focus({preventScroll:true});
  });
  window.addEventListener('resize', () => {
    if (dialog.open) zoom(scale);
  });

  const copy = $('#copy'), result = $('#result');
  let timer;
  copy.addEventListener('click', async () => {
    const code = $('#commands');
    const zh = language === 'zh';
    try {
      await navigator.clipboard.writeText(code.textContent);
      result.textContent = zh ? '命令已复制' : 'Commands copied';
      copy.querySelector('use').setAttribute('href', '#icon-check');
      copy.querySelector('span').textContent = zh ? '已复制' : 'Copied';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      result.classList.remove('sr');
      result.textContent = zh ? '已选中命令，请手动复制。' : 'Commands selected. Copy the selection manually.';
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      result.classList.add('sr');
      result.textContent = '';
      copy.querySelector('span').textContent = language === 'zh' ? '复制' : 'Copy';
      copy.querySelector('use').setAttribute('href', '#icon-copy');
    }, 2500);
  });
  root.classList.add('ready');
})();
