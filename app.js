/**
 * Тренажёр 1С:Профессионал: интерфейс, состояние сессии, прогресс.
 * Вся расчётная логика — в app-core.js; здесь DOM, события и localStorage.
 */
(function () {
  'use strict';

  const Core = window.AppCore;
  const DATA = window.EXAM_DATA;
  const STORAGE_KEY = 'exam1c.progress.v1';
  const EXAM_KEY = 'exam1c.exam.current.v1'; // незавершённый экзамен (переживает перезагрузку)
  const EXAM_HISTORY_KEY = 'exam1c.exam.history.v1';
  const EXAM_HISTORY_LIMIT = 20;
  const FAVORITES_KEY = 'exam1c.favorites.v1';
  const FAVORITES_ID = '__favorites'; // «тема» из избранных вопросов для сессии и просмотра
  const DAILY_ID = '__daily'; // подборка «На сегодня» из всех тем
  const FLAGS_ID = '__flags'; // вопросы с пометкой «тут ошибка»
  const MISTAKES_ID = '__mistakes'; // вопросы, где когда-либо ошибались
  const MISTAKES_DRILL = 30; // сколько самых проблемных берём в тренировку
  const MISTAKES_PAGE = 30; // сколько вопросов списка показываем за раз
  const SESSION_KEY = 'exam1c.session.current.v1'; // незавершённый круг повторения
  const FLAGS_KEY = 'exam1c.flags.v1';
  const SYNC_KEY = 'exam1c.sync.v1'; // {url, key, lastOk, lastError}: куда отправлять прогресс
  const SYNC_DELAY_MS = 4000;

  const root = document.getElementById('app');
  if (!Core || !DATA || !Array.isArray(DATA.questions)) {
    root.innerHTML =
      '<div class="card empty"><h2>Не найден банк вопросов</h2>' +
      '<p class="muted">Рядом с файлом index.html должен лежать <code>data/questions.js</code>. ' +
      'Он собирается командой <code>node tools/build-bank.mjs</code>.</p></div>';
    return;
  }

  // --- прогресс ---

  let storageAvailable = true;
  function loadProgress() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      return Core.normalizeProgress(raw ? JSON.parse(raw) : null);
    } catch (error) {
      storageAvailable = false;
      return Core.emptyProgress();
    }
  }
  function saveProgress(progress) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(progress));
    } catch (error) {
      storageAvailable = false;
    }
    scheduleSync();
  }

  let progress = loadProgress();
  const questionsByCategory = new Map();
  for (const question of DATA.questions) {
    if (!questionsByCategory.has(question.categoryId)) questionsByCategory.set(question.categoryId, []);
    questionsByCategory.get(question.categoryId).push(question);
  }
  const categoryById = new Map((DATA.categories || []).map((c) => [c.id, c]));
  categoryById.set(FAVORITES_ID, { id: FAVORITES_ID, title: 'Избранное' });
  categoryById.set(DAILY_ID, { id: DAILY_ID, title: 'На сегодня' });
  categoryById.set(FLAGS_ID, { id: FLAGS_ID, title: 'Вопросы с пометкой' });
  categoryById.set(MISTAKES_ID, { id: MISTAKES_ID, title: 'Мои ошибки' });
  const questionById = new Map(DATA.questions.map((q) => [q.id, q]));

  // --- избранное ---

  function loadFavorites() {
    try {
      const raw = window.localStorage.getItem(FAVORITES_KEY);
      return Core.normalizeFavorites(raw ? JSON.parse(raw) : [], questionById);
    } catch (error) {
      return [];
    }
  }
  function saveFavorites() {
    try {
      window.localStorage.setItem(FAVORITES_KEY, JSON.stringify(favorites));
    } catch (error) {
      storageAvailable = false;
    }
    scheduleSync();
  }
  let favorites = loadFavorites();

  /** Вопросы темы или избранного (в порядке добавления). */
  function questionsOf(categoryId) {
    if (categoryId === FAVORITES_ID) return favorites.map((id) => questionById.get(id)).filter(Boolean);
    if (categoryId === FLAGS_ID) return Object.keys(flags).map((id) => questionById.get(id)).filter(Boolean);
    if (categoryId === DAILY_ID) return DATA.questions;
    if (categoryId === MISTAKES_ID) return mistakes().list.map((item) => item.question);
    return questionsByCategory.get(categoryId) || [];
  }

  function toggleFavorite(question) {
    favorites = Core.toggleFavorite(favorites, question.id);
    saveFavorites();
    return favorites.includes(question.id);
  }

  /** Кнопка-звёздочка «в избранное» для карточки вопроса. */
  function favoriteButton(question) {
    const button = el('button', { type: 'button', class: 'fav-btn', dataset: { fav: question.id } });
    const paint = (on) => {
      button.classList.toggle('is-on', on);
      button.textContent = on ? '★' : '☆';
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
      const label = on ? 'Убрать из избранного' : 'В избранное';
      button.setAttribute('aria-label', label);
      button.title = label + ' (F)';
    };
    paint(favorites.includes(question.id));
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      paint(toggleFavorite(question));
    });
    return button;
  }

  // --- пометки «тут ошибка в вопросе» ---

  let flags = Core.normalizeFlags(readJson(FLAGS_KEY), questionById);
  function saveFlags() {
    writeJson(FLAGS_KEY, flags);
    scheduleSync();
  }

  // --- синхронизация с сервером (по желанию) ---
  //
  // Включается ссылкой вида …/#sync=<адрес приёмника>&key=<ключ> (или ?sync=…&key=…, так
  // открывает Telegram) либо вставкой такой ссылки кнопкой «Синхронизация». При запуске
  // тренажёр сначала забирает с приёмника общий прогресс и объединяет его со своим, потом
  // отправляет изменения через несколько секунд после каждого ответа. Так прогресс общий
  // для всех устройств. Адрес и ключ хранятся только в localStorage, в коде их нет.

  let syncTimer = null;
  let syncReady = false; // общий прогресс уже забран: до этого ничего не отправляем
  let syncPending = false;

  function readSync() {
    const cfg = readJson(SYNC_KEY);
    return cfg && typeof cfg.url === 'string' && /^https:\/\//.test(cfg.url) && cfg.key ? cfg : null;
  }

  /** Достаёт адрес и ключ из ссылки (или её части после #). null — если в тексте их нет. */
  function parseSyncLink(text) {
    const raw = String(text || '').trim();
    const parts = [];
    const hashAt = raw.indexOf('#');
    const queryAt = raw.indexOf('?');
    if (queryAt >= 0) parts.push(raw.slice(queryAt + 1, hashAt > queryAt ? hashAt : undefined));
    if (hashAt >= 0) parts.push(raw.slice(hashAt + 1));
    if (queryAt < 0 && hashAt < 0) parts.push(raw);
    for (const part of parts) {
      const params = new URLSearchParams(part);
      const url = params.get('sync');
      const key = params.get('key');
      if (url && key && /^https:\/\//.test(url)) return { url, key };
    }
    return null;
  }

  function enableSync(found) {
    const current = readSync();
    if (current && current.url === found.url && current.key === found.key) return;
    writeJson(SYNC_KEY, { url: found.url, key: found.key, lastOk: 0, lastError: '' });
  }

  /** Объединяет общий прогресс с сервера с локальным: по вопросу побеждает более поздний ответ. */
  function mergeRemote(remote) {
    let changed = false;
    const remoteProgress = Core.normalizeProgress(remote && remote.progress);
    for (const [id, entry] of Object.entries(remoteProgress.questions)) {
      if (!questionById.has(id)) continue;
      const local = progress.questions[id];
      const merged = Core.mergeEntry(local, entry);
      if (merged !== local) {
        progress.questions[id] = merged;
        changed = true;
      }
    }
    if (remote && Array.isArray(remote.favorites)) {
      const union = Core.normalizeFavorites(favorites.concat(remote.favorites), questionById);
      if (union.length !== favorites.length) {
        favorites = union;
        saveFavorites();
      }
    }
    if (remote && remote.flags && typeof remote.flags === 'object') {
      const mergedFlags = Core.normalizeFlags({ ...remote.flags, ...flags }, questionById);
      if (Object.keys(mergedFlags).length !== Object.keys(flags).length) {
        flags = mergedFlags;
        saveFlags();
      }
    }
    if (remote && Array.isArray(remote.examHistory)) {
      const history = loadExamHistory();
      const known = new Set(history.map((r) => r.at));
      const added = remote.examHistory.filter((r) => r && typeof r === 'object' && !known.has(r.at));
      if (added.length) {
        const all = history.concat(added).sort((a, b) => (b.at || 0) - (a.at || 0));
        writeJson(EXAM_HISTORY_KEY, all.slice(0, EXAM_HISTORY_LIMIT));
        changed = true;
      }
    }
    if (changed) saveProgress(progress);
    return changed;
  }

  /** Забирает общий прогресс; после этого разрешает отправку. */
  function pullSync() {
    const cfg = readSync();
    if (!cfg) return;
    const finish = () => {
      syncReady = true;
      if (syncPending) sendSync();
    };
    try {
      window
        .fetch(cfg.url, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
          body: JSON.stringify({ key: cfg.key, action: 'pull' }),
        })
        .then((response) => {
          if (!response.ok) throw new Error(`ответ ${response.status}`);
          return response.json();
        })
        .then((remote) => {
          const changed = mergeRemote(remote);
          syncPending = true; // отправим объединённое, чтобы сервер узнал и локальные ответы
          if (changed && onHome) renderHome();
          finish();
        })
        .catch(() => {
          // Сервер недоступен — работаем локально; отправка всё равно безопасна:
          // сервер сам объединяет прогресс по вопросам и ничего не затирает.
          syncPending = true;
          finish();
        });
    } catch (error) {
      finish();
    }
  }

  function scheduleSync() {
    if (!readSync()) return;
    if (!syncReady) {
      syncPending = true;
      return;
    }
    if (syncTimer) window.clearTimeout(syncTimer);
    syncTimer = window.setTimeout(sendSync, SYNC_DELAY_MS);
  }

  function sendSync() {
    if (syncTimer) {
      window.clearTimeout(syncTimer);
      syncTimer = null;
    }
    const cfg = readSync();
    if (!cfg) return;
    if (!syncReady) {
      syncPending = true;
      return;
    }
    syncPending = false;
    const body = JSON.stringify({
      key: cfg.key,
      sentAt: Date.now(),
      progress,
      favorites,
      flags,
      examHistory: loadExamHistory(),
    });
    const mark = (patch) => {
      const current = readSync();
      if (current) writeJson(SYNC_KEY, { ...current, ...patch });
    };
    try {
      window
        .fetch(cfg.url, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
          body,
          keepalive: body.length < 60000,
        })
        .then((response) => mark(response.ok ? { lastOk: Date.now(), lastError: '' } : { lastError: `ответ ${response.status}` }))
        .catch(() => mark({ lastError: 'нет связи' }));
    } catch (error) {
      mark({ lastError: 'нет связи' });
    }
  }

  // Ссылка включения: запоминаем и убираем адрес с ключом из адресной строки.
  // Telegram дописывает свои параметры в # — их оставляем, ему они нужны.
  (function takeSyncFromLink() {
    const found = parseSyncLink(window.location.search + window.location.hash);
    if (found) {
      enableSync(found);
      const hash = new URLSearchParams(window.location.hash.slice(1));
      hash.delete('sync');
      hash.delete('key');
      const rest = hash.toString();
      window.history.replaceState(null, '', window.location.pathname + (rest ? `#${rest}` : ''));
    }
    pullSync();
  })();

  // Ушли со страницы или свернули приложение — отправляем, не дожидаясь таймера.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && (syncTimer || syncPending)) sendSync();
  });

  function syncStatusText() {
    const cfg = readSync();
    if (!cfg) return '';
    if (cfg.lastError) return `Синхронизация включена, последняя отправка не прошла (${cfg.lastError}). Повторю при следующем ответе.`;
    if (!cfg.lastOk) return 'Синхронизация включена.';
    const time = new Date(cfg.lastOk).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    return `Синхронизация включена · последняя отправка ${time}`;
  }

  function setupSync() {
    const cfg = readSync();
    if (cfg) {
      if (window.confirm('Синхронизация включена. Обновить прогресс с сервера и отправить свой сейчас?\n\nОтмена — ничего не менять.')) {
        syncReady = false;
        pullSync();
      }
      return;
    }
    const text = window.prompt('Вставьте ссылку синхронизации:');
    if (text === null) return;
    const found = parseSyncLink(text);
    if (!found) {
      window.alert('В этой ссылке нет адреса и ключа синхронизации.');
      return;
    }
    enableSync(found);
    syncReady = false;
    pullSync();
    renderHome();
  }

  function flagButton(question) {
    const button = el('button', { type: 'button', class: 'flag-btn' });
    const paint = () => {
      const on = Boolean(flags[question.id]);
      button.classList.toggle('is-on', on);
      button.textContent = on ? '⚑' : '⚐';
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
      const label = on ? 'Изменить пометку об ошибке' : 'Пометить: тут ошибка в вопросе';
      button.setAttribute('aria-label', label);
      button.title = label;
    };
    paint();
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      openFlagDialog(question, paint);
    });
    return button;
  }

  /** Звёздочка и пометка рядом, в правом верхнем углу карточки вопроса. */
  function questionTools(question) {
    return el('span', { class: 'question-tools' }, [flagButton(question), favoriteButton(question)]);
  }

  function openFlagDialog(question, repaint) {
    const current = flags[question.id];
    const text = el('textarea', {
      class: 'flag-dialog__text',
      rows: '4',
      maxlength: '500',
      'aria-label': 'Что не так с вопросом',
      placeholder: 'Например: опечатка в варианте, правильный ответ другой',
    });
    text.value = current ? current.note : '';
    const close = () => dialog.close();
    const apply = (next) => {
      if (next) flags[question.id] = next;
      else delete flags[question.id];
      saveFlags();
      close();
      if (browse.active && browse.categoryId === FLAGS_ID) renderBrowse(FLAGS_ID);
      else repaint();
    };
    const dialog = el('dialog', { class: 'flag-dialog' }, [
      el('h2', { text: 'Что не так с вопросом?' }),
      el('p', { class: 'muted flag-dialog__question', text: question.text }),
      text,
      el('div', { class: 'row' }, [
        el('button', { class: 'primary', onclick: () => apply({ note: text.value.trim(), at: Date.now() }) }, 'Сохранить'),
        current && el('button', { onclick: () => apply(null) }, 'Снять пометку'),
        el('button', { class: 'ghost', onclick: close }, 'Отмена'),
      ]),
    ]);
    dialog.addEventListener('close', () => dialog.remove());
    document.body.appendChild(dialog);
    dialog.showModal();
    text.focus();
  }

  function saveFile(name, content, type) {
    const blob = new Blob([content], { type });
    const link = el('a', { href: URL.createObjectURL(blob), download: name });
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  /** Текстовый отчёт по пометкам, чтобы по нему исправить банк. */
  function downloadFlagsReport() {
    const text = questionsOf(FLAGS_ID)
      .map((q) => {
        const answers = q.options.map((o, i) => `  ${o.correct ? '+' : ' '} ${i + 1}. ${o.text}`).join('\n');
        return `[${q.id}] ${q.categoryTitle}\n${q.text}\n${answers}\nЗаметка: ${flags[q.id].note || '(нет)'}`;
      })
      .join('\n\n');
    saveFile('flags-1c-trainer.txt', text, 'text/plain;charset=utf-8');
  }

  // --- утилиты DOM ---

  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'html') node.innerHTML = value;
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
        else if (value !== null && value !== undefined && value !== false) node.setAttribute(key, value === true ? '' : value);
      }
    }
    for (const child of [].concat(children || [])) {
      if (child === null || child === undefined || child === false) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  let onHome = false; // на экране главная: после подтягивания прогресса её можно перерисовать
  function clearRoot() {
    closeLightbox();
    root.textContent = '';
    onHome = false;
  }

  // --- Картинки к вопросам ---
  //
  // Картинки вырезаны со скриншотов тренажёра и довольно мелкие, поэтому по
  // нажатию открываются увеличенными поверх страницы (Esc или клик — закрыть).

  // --- Подсказки и объяснения (data/explanations.js) ---

  const EXPLANATIONS = window.EXAM_EXPLANATIONS || {};
  const GUIDES = window.EXAM_GUIDES || {};

  function explanationOf(question) {
    return EXPLANATIONS[question.id] || {};
  }

  // --- Ссылки на документацию ИТС (data/its-links.js) ---
  //
  // Показываются вместе с объяснением, то есть только после ответа: в тренировке,
  // в просмотре темы и в разборе экзамена. В Telegram Mini App внешняя ссылка
  // открывается через WebApp.openLink, иначе — в новой вкладке.

  const ITS_LINKS = window.ITS_LINKS || {};

  function openExternalLink(event) {
    const app = window.Telegram && window.Telegram.WebApp;
    if (app && typeof app.openLink === 'function' && app.initData) {
      event.preventDefault();
      app.openLink(event.currentTarget.href);
    }
  }

  function itsLinkBlock(question) {
    const link = ITS_LINKS[question.id];
    if (!link || !link.url) return null;
    return el('div', { class: 'its-link' }, [
      '📖 Пояснение в ИТС: ',
      el('a', {
        href: link.url,
        target: '_blank',
        rel: 'noopener noreferrer',
        title: link.book || null,
        onclick: openExternalLink,
        text: link.title,
      }),
      link.approx && el('span', { class: 'its-link__note', text: ' — ближайший раздел' }),
    ]);
  }

  function explanationBlock(question) {
    const text = explanationOf(question).e;
    const explain = text ? el('div', { class: 'explain' }, [el('b', { text: 'Почему так. ' }), text]) : null;
    const its = itsLinkBlock(question);
    if (!explain || !its) return explain || its;
    return el('div', { class: 'explain-group' }, [explain, its]);
  }

  let lightbox = null;

  function questionImage(question) {
    const image = question.image;
    if (!image || !image.src) return null;
    const img = el('img', {
      class: 'question__image',
      src: image.src,
      // В карточке показываем в 1,6 раза крупнее исходного кадра: файл
      // в 3-кратном разрешении, так что картинка остаётся чёткой.
      width: Math.round(image.w * 1.6),
      height: Math.round(image.h * 1.6),
      alt: 'Иллюстрация к вопросу',
      loading: 'lazy',
      decoding: 'async',
    });
    return el(
      'button',
      {
        type: 'button',
        class: 'question__figure',
        title: 'Открыть картинку крупно',
        'aria-label': 'Открыть картинку крупно',
        onclick: (event) => {
          event.stopPropagation();
          openLightbox(image);
        },
      },
      [img, el('span', { class: 'question__zoom', 'aria-hidden': 'true', text: '⤢ Увеличить' })],
    );
  }

  function openLightbox(image) {
    closeLightbox();
    // Файлы картинок хранятся в 3-кратном разрешении (image.w/h — исходный
    // размер кадра). Сначала картинка вписывается в экран, нажатие на неё
    // переключает режим «крупно» с прокруткой (до 3×, то есть 1 пиксель файла
    // на пиксель экрана), нажатие на фон закрывает окно.
    const img = el('img', {
      src: image.src,
      alt: 'Иллюстрация к вопросу',
      style: `width:${Math.round(image.w * 3)}px`,
      onclick: (event) => {
        event.stopPropagation();
        lightbox.classList.toggle('is-zoomed');
      },
    });
    const close = el('button', { type: 'button', class: 'lightbox__close', 'aria-label': 'Закрыть', onclick: closeLightbox }, '✕');
    lightbox = el(
      'div',
      { class: 'lightbox', role: 'dialog', 'aria-label': 'Картинка к вопросу', onclick: closeLightbox },
      [
        close,
        el('div', { class: 'lightbox__stage' }, [img]),
        el('span', { class: 'lightbox__hint', text: 'Нажмите на картинку, чтобы увеличить. Фон или Esc — закрыть' }),
      ],
    );
    document.body.appendChild(lightbox);
    document.body.classList.add('no-scroll');
  }

  function closeLightbox() {
    if (lightbox) lightbox.remove();
    lightbox = null;
    document.body.classList.remove('no-scroll');
  }

  function plural(n, one, few, many) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
    return many;
  }

  // --- состояние сессии ---

  const session = {
    categoryId: null,
    queue: [],
    pos: 0,
    question: null,
    selected: [],
    answered: false,
    label: '', // подпись круга в шапке: «перерешивание ошибок», «пропущенные вопросы»
    entries: [], // entries[i] — состояние i-го вопроса очереди: { selected, answered, ok, order }
    wrong: [], // вопросы, отвеченные неверно в этом круге, — для «Перерешать ошибки»
    answeredIds: new Set(),
    stats: { answers: 0, correct: 0, wrong: 0 },
  };

  // --- Экран: список тем ---

  function renderHome() {
    clearRoot();
    onHome = true;

    const totals = DataTotals();
    const head = el('header', { class: 'top' }, [
      el('div', { class: 'brand' }, [
        el('span', { class: 'brand__logo', 'aria-hidden': 'true', text: '1С' }),
        el('div', {}, [
          el('strong', { text: '1С:Профессионал' }),
          el('span', { text: 'тренажёр вопросов по платформе 8.3' }),
        ]),
      ]),
    ]);
    root.appendChild(head);

    const errorsPct = totals.total ? (totals.errors / totals.total) * 100 : 0;
    root.appendChild(
      el('section', { class: 'card hero' }, [
        el(
          'div',
          {
            class: 'ring',
            style: `--p:${totals.percent}`,
            role: 'img',
            'aria-label': `Изучено ${totals.percent}% банка`,
          },
          [el('b', { text: `${totals.percent}%` }), el('span', { text: 'изучено' })],
        ),
        el('div', { class: 'hero__body' }, [
          el('h1', { text: `${totals.total} ${plural(totals.total, 'вопрос', 'вопроса', 'вопросов')} в банке` }),
          el('div', { class: 'stats' }, [
            el('div', { class: 'stat-chip ok' }, [el('b', { text: String(totals.known) }), 'изучено']),
            el('div', { class: 'stat-chip' }, [el('b', { text: String(totals.learning) }), 'в работе']),
            el('div', { class: 'stat-chip bad' }, [el('b', { text: String(totals.errors) }), 'с ошибками']),
            el('div', { class: 'stat-chip' }, [el('b', { text: String(totals.untouched) }), 'не начато']),
          ]),
          el('div', { class: 'bar stacked' }, [
            el('i', { style: `width:${totals.percent}%` }),
            el('i', { class: 'bad', style: `width:${errorsPct.toFixed(1)}%` }),
          ]),
        ]),
      ]),
    );

    const resumeCard = renderResumeCard();
    if (resumeCard) root.appendChild(resumeCard);
    root.appendChild(renderDailyCard());
    root.appendChild(renderMistakesCard());

    root.appendChild(renderExamCard());

    root.appendChild(renderForecastCard());

    root.appendChild(renderFavoritesCard());
    const flagsCard = renderFlagsCard();
    if (flagsCard) root.appendChild(flagsCard);

    root.appendChild(el('h2', { class: 'section-title', text: 'Темы' }));
    const list = el('div', { class: 'categories' });
    for (const category of DATA.categories || []) {
      const questions = questionsByCategory.get(category.id) || [];
      if (!questions.length) continue;
      const summary = Core.progressFor(questions, progress);
      const actions = el('div', { class: 'category__actions' }, [
        el(
          'button',
          {
            class: 'primary small',
            onclick: () => startSession(category.id, 'all'),
          },
          'Повторять',
        ),
        el('button', { class: 'small', onclick: () => renderBrowse(category.id) }, 'Просмотр'),
        GUIDES[category.id] &&
          el('button', { class: 'small', onclick: () => renderGuide(category.id) }, 'Разбор'),
        summary.errors > 0 &&
          el(
            'button',
            { class: 'small', onclick: () => startSession(category.id, 'errors') },
            `Ошибки ${summary.errors}`,
          ),
        summary.untouched > 0 &&
          el(
            'button',
            { class: 'small', onclick: () => startSession(category.id, 'new') },
            `Новые ${summary.untouched}`,
          ),
      ]);

      list.appendChild(
        el('div', { class: 'card category' }, [
          el('div', {}, [
            el('div', { class: 'category__title', text: category.title }),
            el('div', { class: 'category__meta' }, [
              `${questions.length} ${plural(questions.length, 'вопрос', 'вопроса', 'вопросов')}`,
              summary.known > 0 && ` · изучено ${summary.known}`,
              summary.errors > 0 && ` · ошибок ${summary.errors}`,
            ]),
          ]),
          actions,
          el('div', { class: 'bar brand' }, [el('i', { style: `width:${summary.percent}%` })]),
        ]),
      );
    }
    root.appendChild(list);

    const reset = () => {
      if (!window.confirm('Сбросить весь прогресс? Это действие нельзя отменить.')) return;
      progress = Core.emptyProgress();
      saveProgress(progress);
      writeJson(SESSION_KEY, null);
      renderHome();
    };
    const exportProgress = () => {
      saveFile('progress-1c-trainer.json', JSON.stringify({ ...progress, favorites, flags }, null, 2), 'application/json');
    };
    const importProgress = () => {
      const input = el('input', { type: 'file', accept: '.json,application/json', style: 'display:none' });
      input.addEventListener('change', () => {
        const file = input.files && input.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          try {
            const parsed = JSON.parse(String(reader.result));
            progress = Core.normalizeProgress(parsed);
            saveProgress(progress);
            if (parsed && Array.isArray(parsed.favorites)) {
              favorites = Core.normalizeFavorites(parsed.favorites, questionById);
              saveFavorites();
            }
            if (parsed && parsed.flags) {
              flags = Core.normalizeFlags(parsed.flags, questionById);
              saveFlags();
            }
            renderHome();
          } catch (error) {
            window.alert('Не удалось прочитать файл прогресса.');
          }
        };
        reader.readAsText(file);
      });
      document.body.appendChild(input);
      input.click();
      input.remove();
    };

    root.appendChild(
      el('div', { class: 'toolbar' }, [
        el('button', { class: 'small', onclick: exportProgress }, 'Сохранить прогресс в файл'),
        el('button', { class: 'small', onclick: importProgress }, 'Загрузить прогресс'),
        el('button', { class: 'small', onclick: reset }, 'Сбросить прогресс'),
        el('button', { class: 'small', onclick: setupSync }, 'Синхронизация'),
      ]),
    );
    const syncText = syncStatusText();
    if (syncText) root.appendChild(el('p', { class: 'muted', style: 'margin-top:8px', text: syncText }));

    if (!storageAvailable) {
      root.appendChild(
        el('p', { class: 'muted', style: 'margin-top:12px' }, [
          'Браузер запретил локальное хранилище для этого файла — прогресс не сохранится между запусками. ' +
            'Откройте папку через локальный веб-сервер или разрешите хранилище для страницы.',
        ]),
      );
    }

    root.appendChild(
      el('p', { class: 'muted', style: 'margin-top:18px' }, [
        'Вопросы и ответы извлечены из ваших скриншотов: правильный вариант отмечен по зелёной подсветке кнопки. ' +
          'Всего в банке ' + DATA.questions.length + ' ' + plural(DATA.questions.length, 'вопрос', 'вопроса', 'вопросов') + '.',
      ]),
    );
  }

  function renderResumeCard() {
    const saved = loadSavedSession();
    if (!saved) return null;
    const category = categoryById.get(saved.categoryId);
    const done = saved.entries.filter((e) => e.answered).length;
    const total = saved.queue.length;
    return el('div', { class: 'card category home-card resume-card' }, [
      el('div', {}, [
        el('div', { class: 'category__title', text: 'Незавершённый круг' }),
        el('div', { class: 'category__meta', text: `${category.title} · отвечено ${done} из ${total}` }),
      ]),
      el('div', { class: 'category__actions' }, [
        el('button', { class: 'primary small', onclick: resumeSession }, 'Продолжить'),
        el('button', { class: 'small ghost', onclick: () => { writeJson(SESSION_KEY, null); renderHome(); } }, 'Сбросить'),
      ]),
    ]);
  }

  function renderDailyCard() {
    const { queue, counts } = Core.buildDaily(DATA.questions, progress);
    const today = Core.answeredToday(progress);
    const parts = [
      counts.errors > 0 && `ошибок ${counts.errors}`,
      counts.due > 0 && `повторить ${counts.due}`,
      counts.fresh > 0 && `новых ${counts.fresh}`,
    ].filter(Boolean);
    const met = today >= Core.DAILY.limit;
    return el('div', { class: 'card category home-card daily-card' }, [
      el('div', {}, [
        el('div', { class: 'category__title', text: 'На сегодня' }),
        el('div', { class: 'category__meta' }, [
          queue.length ? `${queue.length} ${plural(queue.length, 'вопрос', 'вопроса', 'вопросов')} из всех тем: ${parts.join(', ')}` : 'На сегодня вопросов больше нет.',
          today > 0 && ` · сегодня решено ${today}`,
          met && ' · норма выполнена',
        ]),
      ]),
      queue.length > 0 &&
        el('div', { class: 'category__actions' }, [
          el('button', { class: met ? 'small' : 'primary small', onclick: () => startSession(DAILY_ID, 'daily') }, met ? 'Ещё подборка' : 'Начать'),
        ]),
    ]);
  }

  function forecastRow(topic) {
    const percent = Math.round(topic.chance * 100);
    return el('div', { class: 'forecast__row' }, [
      el('div', { class: 'grow' }, [
        el('div', { class: 'forecast__title', text: topic.title }),
        el('div', {
          class: 'category__meta',
          text: topic.accuracy === null
            ? 'ещё не решали'
            : `верных ${Math.round(topic.accuracy * 100)}% из ${topic.attempts} ${plural(topic.attempts, 'ответа', 'ответов', 'ответов')}`,
        }),
      ]),
      el('div', { class: 'row' }, [
        el('b', { class: 'forecast__percent', text: `${percent}%` }),
        topic.notKnown > 0 &&
          el('button', { class: 'small', title: 'Вопросы темы, кроме изученных', onclick: () => startSession(topic.id, 'unknown') }, 'Тренировать'),
      ]),
      el('div', { class: 'bar brand' }, [el('i', { style: `width:${percent}%` })]),
    ]);
  }

  function renderForecastCard() {
    const result = Core.forecast(DATA.categories, questionsByCategory, progress);
    const count = result.topics.length;
    const need = Core.passScoreFor(count);
    return el('section', { class: 'card home-card forecast' }, [
      el('h2', { text: 'Прогноз экзамена' }),
      el('div', { class: 'forecast__head' }, [
        el('b', { class: 'forecast__score', text: `≈ ${Math.round(result.pass * 100)}%` }),
        el('div', { class: 'muted' }, [
          `шанс набрать ${need} из ${count}. Ожидаемо верных: ${result.expected.toFixed(1).replace('.', ',')}.`,
        ]),
      ]),
      el('div', { class: 'forecast__label', text: 'Самые слабые темы' }),
      ...result.topics.slice(0, 3).map(forecastRow),
      count > 3 &&
        el('details', { class: 'forecast__more' }, [
          el('summary', { text: 'Все темы' }),
          ...result.topics.slice(3).map(forecastRow),
        ]),
      el('p', {
        class: 'muted forecast__note',
        text: 'Оценка примерная: она считается по статусам ваших вопросов (изучен, в работе, с ошибкой, не начат), а не по результатам настоящих экзаменов.',
      }),
    ]);
  }

  function renderFlagsCard() {
    const count = questionsOf(FLAGS_ID).length;
    if (!count) return null;
    return el('div', { class: 'card category home-card' }, [
      el('div', {}, [
        el('div', { class: 'category__title' }, [el('span', { class: 'flag-mark', 'aria-hidden': 'true', text: '⚑ ' }), 'Вопросы с пометкой']),
        el('div', { class: 'category__meta', text: `${count} ${plural(count, 'вопрос', 'вопроса', 'вопросов')}, где вы заметили ошибку` }),
      ]),
      el('div', { class: 'category__actions' }, [
        el('button', { class: 'small', onclick: () => renderBrowse(FLAGS_ID) }, 'Список'),
        el('button', { class: 'small', onclick: downloadFlagsReport }, 'Скачать список'),
      ]),
    ]);
  }

  function renderFavoritesCard() {
    const list = questionsOf(FAVORITES_ID);
    const count = list.length;
    const summary = Core.progressFor(list, progress);
    return el('div', { class: 'card category favorites-card' }, [
      el('div', {}, [
        el('div', { class: 'category__title' }, [el('span', { class: 'fav-star', 'aria-hidden': 'true', text: '★ ' }), 'Избранное']),
        el('div', { class: 'category__meta' }, [
          count
            ? `${count} ${plural(count, 'вопрос', 'вопроса', 'вопросов')} из разных тем` +
                (summary.errors > 0 ? ` · ошибок ${summary.errors}` : '')
            : 'Пока пусто. Отмечайте трудные вопросы звёздочкой ☆ в тренировке, просмотре или разборе экзамена.',
        ]),
      ]),
      count > 0 &&
        el('div', { class: 'category__actions' }, [
          el('button', { class: 'primary small', onclick: () => startSession(FAVORITES_ID, 'all') }, 'Повторять'),
          el('button', { class: 'small', onclick: () => renderBrowse(FAVORITES_ID) }, 'Просмотр'),
          summary.errors > 0 &&
            el('button', { class: 'small', onclick: () => startSession(FAVORITES_ID, 'errors') }, `Ошибки ${summary.errors}`),
        ]),
    ]);
  }

  function DataTotals() {
    return Core.progressFor(DATA.questions, progress);
  }

  // --- Экран: сессия ---

  /**
   * Один круг по вопросам: каждый вопрос показывается ровно один раз, ошибки
   * в очередь не возвращаются. Перерешать их можно с экрана итогов.
   * list — явный список вопросов (ошибки или пропущенные прошлого круга), label — подпись такого круга.
   */
  function startSession(categoryId, mode, list, label) {
    const queue = list
      ? Core.shuffle(list)
      : mode === 'daily'
        ? Core.buildDaily(DATA.questions, progress).queue
        : Core.buildQueue(questionsOf(categoryId), progress, mode);
    if (!queue.length) {
      window.alert(
        mode === 'errors'
          ? 'Здесь пока нет вопросов с ошибками.'
          : mode === 'daily'
            ? 'На сегодня вопросов больше нет.'
            : categoryId === FAVORITES_ID
              ? 'В избранном пока нет вопросов.'
              : 'Подходящих вопросов нет.',
      );
      return;
    }
    session.categoryId = categoryId;
    session.queue = queue;
    session.pos = 0;
    session.entries = queue.map((q) => ({ selected: [], answered: false, ok: false, order: Core.shuffleOrder(q) }));
    session.wrong = [];
    session.label = label || '';
    session.answeredIds = new Set();
    session.stats = { answers: 0, correct: 0, wrong: 0 };
    showQuestion();
  }

  function showQuestion() {
    const entry = session.entries[session.pos];
    session.question = session.queue[session.pos];
    session.selected = entry.selected; // тот же массив: отметки многоответного вопроса переживают листание
    session.answered = entry.answered;
    persistSession();
    renderSession();
  }

  function persistSession() {
    writeJson(SESSION_KEY, {
      categoryId: session.categoryId,
      label: session.label,
      ids: session.queue.map((q) => q.id),
      pos: session.pos,
      entries: session.entries,
    });
  }

  /** Сохранённый круг. Пустой (ничего не отвечено, первый вопрос) и устаревший не восстанавливаем. */
  function loadSavedSession() {
    const saved = readJson(SESSION_KEY);
    if (!saved || !Array.isArray(saved.ids) || !saved.ids.length || !categoryById.has(saved.categoryId)) return null;
    const queue = saved.ids.map((id) => questionById.get(id));
    if (queue.some((q) => !q) || !Array.isArray(saved.entries) || saved.entries.length !== queue.length) return null;
    const entries = saved.entries.map((e, i) => ({
      selected: e && Array.isArray(e.selected) ? e.selected : [],
      answered: Boolean(e && e.answered),
      ok: Boolean(e && e.ok),
      order: Core.normalizeOrder(e && e.order, queue[i].options.length),
    }));
    const pos = Math.min(Math.max(0, Number(saved.pos) || 0), queue.length - 1);
    if (pos === 0 && !entries.some((e) => e.answered)) return null;
    return { categoryId: saved.categoryId, label: saved.label || '', queue, entries, pos };
  }

  function resumeSession() {
    const saved = loadSavedSession();
    if (!saved) {
      renderHome();
      return;
    }
    const answered = saved.entries.filter((e) => e.answered);
    Object.assign(session, saved, {
      answeredIds: new Set(saved.queue.filter((_, i) => saved.entries[i].answered).map((q) => q.id)),
      wrong: saved.queue.filter((_, i) => saved.entries[i].answered && !saved.entries[i].ok),
      stats: {
        answers: answered.length,
        correct: answered.filter((e) => e.ok).length,
        wrong: answered.filter((e) => !e.ok).length,
      },
    });
    showQuestion();
    window.scrollTo(0, 0);
  }

  /** Листание внутри круга. Отвеченный вопрос открывается с ответом и второй раз не засчитывается. */
  function goToQuestion(pos) {
    if (pos < 0 || pos >= session.queue.length) return;
    session.pos = pos;
    showQuestion();
    window.scrollTo(0, 0);
  }

  function goForward() {
    if (session.pos + 1 >= session.queue.length) renderSummary();
    else goToQuestion(session.pos + 1);
  }

  function updateSessionMeta() {
    const total = session.queue.length;
    const done = session.answeredIds.size;
    if (session.metaEls) {
      session.metaEls.remainingEl.textContent = `Осталось ${total - done}`;
      session.metaEls.statsEl.textContent = `верно ${session.stats.correct} · ошибок ${session.stats.wrong}`;
    }
    const sessionBar = document.getElementById('session-bar');
    if (sessionBar) sessionBar.style.width = `${total ? Math.round((done / total) * 100) : 0}%`;
  }

  function categoryTitle() {
    const category = categoryById.get(session.categoryId);
    return category ? category.title : session.categoryId;
  }

  function renderSession() {
    clearRoot();
    const question = session.question;
    const total = session.queue.length;

    const remainingEl = el('span');
    const statsEl = el('span');
    session.metaEls = { remainingEl, statsEl };

    const head = el('div', { class: 'session__head' }, [
      el('div', { class: 'row spread' }, [
        el('div', { class: 'grow' }, [
          el('div', { class: 'category__title', text: categoryTitle() }),
          el('div', { class: 'session__meta' }, [
            session.label && el('span', { text: session.label }),
            el('span', { text: `Вопрос ${session.pos + 1} из ${total}` }),
            remainingEl,
            statsEl,
          ]),
        ]),
        el('button', { class: 'ghost small', onclick: exitSession, title: 'Выйти (Esc)' }, 'Выйти'),
      ]),
      el('div', { class: 'bar', style: 'margin-top:10px' }, [
        el('i', { id: 'session-bar' }),
      ]),
    ]);
    root.appendChild(head);

    const banner = el('div', { class: 'banner', id: 'banner' });
    root.appendChild(banner);

    const card = el('div', { class: 'card' }, []);
    if ([DAILY_ID, FAVORITES_ID, MISTAKES_ID].includes(session.categoryId)) {
      card.appendChild(el('div', { class: 'question__note', text: question.categoryTitle }));
    }
    card.appendChild(
      el('div', { class: 'question__head' }, [
        el('div', { class: 'question', text: question.text }),
        questionTools(question),
      ]),
    );
    const figure = questionImage(question);
    if (figure) card.appendChild(figure);
    const notes = [];
    if (question.questionTruncated) notes.push('в кадре текст вопроса был обрезан');
    if (question.needsReview) notes.push('помечен для проверки');
    if (notes.length) {
      card.appendChild(el('div', { class: 'question__note', text: `(${notes.join('; ')})` }));
    }
    if (question.multi) {
      card.appendChild(el('div', { class: 'question__note', text: 'Вопрос с несколькими правильными вариантами — отметьте все и нажмите «Проверить».' }));
    }

    const options = el('div', { class: 'options', id: 'options' }, []);
    session.entries[session.pos].order.forEach((index, shown) => {
      const option = question.options[index];
      const button = el(
        'button',
        {
          class: 'option',
          type: 'button',
          dataset: { index: String(index) },
          'aria-pressed': 'false',
          onclick: () => onOptionClick(index),
        },
        [
          el('span', { class: 'option__key', text: String(shown + 1) }),
          el('span', { class: 'option__text', text: option.text }),
        ],
      );
      options.appendChild(button);
    });
    card.appendChild(options);
    const hint = explanationOf(question).h;
    if (hint) {
      const hintText = el('div', { class: 'explain explain--hint hidden', id: 'hint', text: hint });
      const hintButton = el(
        'button',
        {
          type: 'button',
          class: 'small ghost hint-btn',
          id: 'hint-btn',
          title: 'Подсказка (H)',
          onclick: () => {
            hintText.classList.remove('hidden');
            hintButton.remove();
          },
        },
        'Подсказка',
      );
      card.appendChild(hintButton);
      card.appendChild(hintText);
    }
    root.appendChild(card);

    // «Проверить» нужна только многоответному вопросу и появляется после первого выбора.
    const checkButton = el('button', { class: 'primary hidden', id: 'check', onclick: answer }, 'Проверить');
    const isLast = session.pos + 1 >= total;
    const foot = el('div', { class: 'session__foot' }, [
      el('button', { id: 'prev', onclick: () => goToQuestion(session.pos - 1), disabled: session.pos === 0 }, '← Назад'),
      el('span', {
        class: 'muted session__keys',
        html: '<kbd>1</kbd>…<kbd>9</kbd> — ответ, <kbd>←</kbd> <kbd>→</kbd> — листать, <kbd>Enter</kbd> — дальше',
      }),
      el('div', { class: 'row' }, [
        checkButton,
        el('button', { id: 'action', onclick: goForward }, isLast ? 'Итоги' : 'Вперёд →'),
      ]),
    ]);
    root.appendChild(foot);

    updateSessionMeta();
    if (session.answered) paintAnswered(question, session.entries[session.pos].ok);
    else renderSelectionState();
  }

  function onOptionClick(index) {
    if (session.answered) return;
    const question = session.question;
    if (question.multi) {
      const at = session.selected.indexOf(index);
      if (at >= 0) session.selected.splice(at, 1);
      else session.selected.push(index);
      renderSelectionState();
      persistSession();
      return;
    }
    session.selected = [index];
    answer();
  }

  function renderSelectionState() {
    root.querySelectorAll('.option').forEach((node) => {
      const index = Number(node.dataset.index);
      const picked = session.selected.includes(index);
      node.classList.toggle('is-picked', picked);
      node.setAttribute('aria-pressed', picked ? 'true' : 'false');
    });
    const check = document.getElementById('check');
    if (check) check.classList.toggle('hidden', session.selected.length === 0);
  }

  function answer() {
    if (session.answered || !session.selected.length) return;
    const question = session.question;
    const isCorrect = Core.checkAnswer(question, session.selected);
    const entry = session.entries[session.pos];
    entry.selected = session.selected;
    entry.answered = true;
    entry.ok = isCorrect;
    session.answered = true;
    session.stats.answers += 1;
    if (isCorrect) session.stats.correct += 1;
    else session.stats.wrong += 1;

    Core.recordAnswer(progress, question.id, isCorrect, Date.now(), Core.wrongOptionIds(question, session.selected));
    saveProgress(progress);

    session.answeredIds.add(question.id);
    if (!isCorrect) session.wrong.push(question);
    persistSession();

    paintAnswered(question, isCorrect);
    updateSessionMeta();
    document.getElementById('action').focus();
  }

  /** Показывает на карточке результат ответа: и сразу после него, и при возврате к вопросу. */
  function paintAnswered(question, isCorrect) {
    const correct = Core.correctIndexes(question);
    root.querySelector('.options').classList.add('locked');
    root.querySelectorAll('.option').forEach((node) => {
      const index = Number(node.dataset.index);
      const chosen = session.selected.includes(index);
      if (correct.includes(index)) node.classList.add('is-correct');
      else if (chosen) node.classList.add('is-chosen-wrong');
      node.classList.remove('is-picked');
      node.disabled = false;
    });

    const banner = document.getElementById('banner');
    banner.textContent = isCorrect ? 'Верно' : 'Неверно';
    banner.className = `banner show ${isCorrect ? 'ok' : 'bad'}`;

    // После ответа подсказка больше не нужна — показываем объяснение.
    const hintButton = document.getElementById('hint-btn');
    if (hintButton) hintButton.remove();
    const hintText = document.getElementById('hint');
    if (hintText) hintText.remove();
    const explanation = explanationBlock(question);
    if (explanation) root.querySelector('.options').after(explanation);
    const picks = picksBlock(question);
    if (picks) root.querySelector('.options').after(picks);

    document.getElementById('check').classList.add('hidden');
    document.getElementById('action').classList.add('primary');
  }

  function onKeyDown(event) {
    if (document.querySelector('dialog[open]')) return; // Esc и ввод текста обрабатывает сам диалог
    if (lightbox) {
      if (event.key === 'Escape' || event.key === 'Enter') {
        event.preventDefault();
        closeLightbox();
      }
      return;
    }
    if (exam.active) {
      onExamKeyDown(event);
      return;
    }
    if (browse.active) {
      if (event.key === 'Escape') leaveBrowse();
      return;
    }
    if (!session.question || !root.querySelector('.options')) return;
    const question = session.question;
    if (event.key === 'Escape') {
      exitSession();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      // На экране итогов тоже есть .options (список ошибок), но кнопки #action там нет.
      if (!session.answered) answer();
      else if (document.getElementById('action')) goForward();
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      if (!document.getElementById('action')) return;
      event.preventDefault();
      goToQuestion(session.pos + (event.key === 'ArrowLeft' ? -1 : 1));
      return;
    }
    if (['f', 'F', 'а', 'А'].includes(event.key)) {
      const star = root.querySelector('.fav-btn');
      if (star) {
        event.preventDefault();
        star.click();
      }
      return;
    }
    if (['h', 'H', 'р', 'Р'].includes(event.key)) {
      const hintButton = document.getElementById('hint-btn');
      if (hintButton) {
        event.preventDefault();
        hintButton.click();
      }
      return;
    }
    const digit = Number(event.key);
    if (Number.isInteger(digit) && digit >= 1 && digit <= 9) {
      const index = digit - 1;
      if (index < question.options.length) {
        event.preventDefault();
        onOptionClick(session.entries[session.pos].order[index]);
      }
    }
  }

  // Единственный обработчик клавиатуры на всё приложение: он сам понимает,
  // на каком экране находится пользователь.
  document.addEventListener('keydown', onKeyDown);

  // Свайп влево и вправо листает вопросы в тренировке и на экзамене.
  const SWIPE_MIN_PX = 70;
  let touchStart = null;

  function insideHorizontalScroll(node) {
    for (let n = node; n && n !== root; n = n.parentElement) {
      if (n.scrollWidth > n.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(n).overflowX)) return true;
    }
    return false;
  }

  root.addEventListener('touchstart', (event) => {
    const t = event.touches[0];
    touchStart = event.touches.length === 1 ? { x: t.clientX, y: t.clientY, target: event.target } : null;
  }, { passive: true });

  root.addEventListener('touchend', (event) => {
    if (!touchStart) return;
    const start = touchStart;
    touchStart = null;
    const t = event.changedTouches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) < SWIPE_MIN_PX || Math.abs(dy) > Math.abs(dx) / 2 || insideHorizontalScroll(start.target)) return;
    const step = dx < 0 ? 1 : -1;
    if (exam.active) goToExamQuestion(exam.pos + step);
    else if (session.question && document.getElementById('action')) goToQuestion(session.pos + step);
  }, { passive: true });

  function exitSession() {
    session.question = null;
    renderHome();
  }

  // --- Экран: итоги ---

  function renderSummary() {
    clearRoot();
    const stats = session.stats;
    const answered = stats.correct + stats.wrong;
    const percent = answered ? Math.round((stats.correct / answered) * 100) : 0;
    const skippedList = session.queue.filter((_, i) => !session.entries[i].answered);
    const skipped = skippedList.length;
    writeJson(SESSION_KEY, null);

    root.appendChild(
      el('div', { class: 'top' }, [
        el('div', { class: 'brand' }, [
          el('strong', { text: categoryTitle() }),
          el('span', { text: 'итоги сессии' }),
        ]),
      ]),
    );

    const card = el('div', { class: 'card' }, [
      el('h2', { text: 'Сессия завершена' }),
      el('div', { class: 'summary__grid' }, [
        el('div', { class: 'stat' }, [el('b', { text: String(stats.correct) }), 'верных ответов']),
        el('div', { class: 'stat' }, [el('b', { text: String(stats.wrong) }), 'ошибок']),
        el('div', { class: 'stat' }, [el('b', { text: `${percent}%` }), 'доля верных']),
        el('div', { class: 'stat' }, [el('b', { text: String(stats.answers) }), 'всего ответов']),
      ]),
      el('p', { class: 'muted' }, [
        session.wrong.length
          ? 'Прогресс сохранён. Вопросы с ошибками помечены и перечислены ниже — их можно перерешать отдельным кругом.'
          : 'Прогресс сохранён. Ошибок в этом круге нет.',
        skipped > 0 && ` Без ответа осталось ${skipped} ${plural(skipped, 'вопрос', 'вопроса', 'вопросов')}.`,
      ]),
    ]);
    root.appendChild(card);

    const wrong = session.wrong.slice();
    const retry = () => startSession(session.categoryId, 'all', wrong, 'перерешивание ошибок');
    const isDaily = session.categoryId === DAILY_ID;
    const isMistakes = session.categoryId === MISTAKES_ID;

    const summary = Core.progressFor(questionsOf(session.categoryId), progress);
    root.appendChild(
      el('p', { class: 'muted', style: 'margin-top:12px' }, [
        `${session.categoryId === FAVORITES_ID ? 'В избранном' : isMistakes ? 'Среди вопросов с ошибками' : isDaily ? 'Во всём банке' : `В теме «${categoryTitle()}»`} изучено ${summary.known} из ${summary.total} (${summary.percent}%), с ошибками ${summary.errors}.`,
      ]),
    );

    const foot = el('div', { class: 'toolbar' }, [
      wrong.length > 0 && el('button', { class: 'primary', onclick: retry }, `Перерешать ошибки (${wrong.length})`),
      skipped > 0 &&
        el('button', { onclick: () => startSession(session.categoryId, 'all', skippedList, 'пропущенные вопросы') }, `Решить пропущенные (${skipped})`),
      // все ошибки темы, включая прошлые сессии, — если их больше, чем в этом круге
      summary.errors > wrong.length &&
        el('button', { onclick: () => startSession(session.categoryId, 'errors') }, `Все ошибки (${summary.errors})`),
      isMistakes
        ? el('button', { onclick: renderMistakes }, 'К моим ошибкам')
        : el('button', { onclick: () => startSession(session.categoryId, isDaily ? 'daily' : 'all') }, isDaily ? 'Ещё подборка' : 'Пройти заново'),
      el('button', { class: 'ghost', onclick: renderHome }, 'К списку тем'),
    ]);
    root.appendChild(foot);

    if (wrong.length) {
      root.appendChild(el('h2', { style: 'margin:24px 0 12px', text: 'Ошибки этого круга' }));
      const list = el('div', { class: 'categories' });
      for (const question of wrong) {
        const options = el('div', { class: 'options locked' });
        const order = session.entries[session.queue.indexOf(question)].order;
        question.options.forEach((option, index) => {
          if (!option.correct) return;
          options.appendChild(
            el('div', { class: 'option is-correct' }, [
              el('span', { class: 'option__key', text: String(order.indexOf(index) + 1) }),
              el('span', { class: 'option__text', text: option.text }),
            ]),
          );
        });
        list.appendChild(
          el('div', { class: 'card' }, [
            el('div', { class: 'question__head' }, [
              el('div', { class: 'question', text: question.text }),
              questionTools(question),
            ]),
            questionImage(question),
            options,
            picksBlock(question),
            explanationBlock(question),
          ]),
        );
      }
      root.appendChild(list);
    }
  }

  // --- Просмотр вопросов темы ---
  //
  // Все вопросы темы списком, правильный ответ сразу выделен. Без проверки
  // и без записи в прогресс — просто читать. Есть поиск по тексту вопроса
  // и вариантов и режим «только правильные ответы».

  const browse = { active: false, categoryId: null, query: '', onlyCorrect: false };

  function normalizeSearch(text) {
    return String(text || '').toLowerCase().replace(/ё/g, 'е');
  }

  function renderBrowse(categoryId) {
    browse.active = true;
    browse.categoryId = categoryId;
    browse.query = '';
    session.question = null;
    clearRoot();
    window.scrollTo(0, 0);

    const category = categoryById.get(categoryId);
    const questions = questionsOf(categoryId);

    root.appendChild(
      el('header', { class: 'top' }, [
        el('div', { class: 'brand' }, [
          el('strong', { text: category ? category.title : categoryId }),
          el('span', { text: 'просмотр вопросов' }),
        ]),
        el('div', { class: 'row' }, [
          GUIDES[categoryId] &&
            el('button', { class: 'small', onclick: () => renderGuide(categoryId) }, 'Разбор'),
          categoryId === FLAGS_ID
            ? el('button', { class: 'small', onclick: downloadFlagsReport }, 'Скачать список')
            : el('button', { class: 'small', onclick: () => { browse.active = false; startSession(categoryId, 'all'); } }, 'Повторять'),
          el('button', { class: 'ghost small', onclick: leaveBrowse, title: 'К списку тем (Esc)' }, 'Назад'),
        ]),
      ]),
    );

    const search = el('input', {
      type: 'search',
      class: 'browse__search',
      placeholder: 'Поиск по вопросам и ответам',
      'aria-label': 'Поиск по вопросам и ответам',
      autocomplete: 'off',
    });
    const onlyCorrect = el('input', { type: 'checkbox', id: 'browse-only-correct' });
    onlyCorrect.checked = browse.onlyCorrect;
    const counter = el('span', { class: 'muted' });

    root.appendChild(
      el('div', { class: 'browse__tools' }, [
        search,
        el('div', { class: 'row spread' }, [
          el('label', { class: 'browse__toggle', for: 'browse-only-correct' }, [onlyCorrect, ' Только правильные ответы']),
          counter,
        ]),
      ]),
    );

    const list = el('div', { class: 'categories' });
    root.appendChild(list);

    function draw() {
      const query = normalizeSearch(browse.query.trim());
      const shown = questions.filter(
        (q) =>
          !query ||
          normalizeSearch(q.text).includes(query) ||
          q.options.some((o) => normalizeSearch(o.text).includes(query)),
      );
      counter.textContent = query
        ? `Найдено ${shown.length} из ${questions.length}`
        : `${questions.length} ${plural(questions.length, 'вопрос', 'вопроса', 'вопросов')}`;

      list.textContent = '';
      if (!shown.length) {
        list.appendChild(
          el('div', {
            class: 'card empty',
            text: questions.length ? 'Ничего не найдено.' : categoryId === FLAGS_ID ? 'Пометок больше нет.' : 'В избранном пока нет вопросов.',
          }),
        );
        return;
      }
      for (const question of shown) {
        const status = Core.statusOf(question, progress);
        const options = el('div', { class: 'options locked' });
        question.options.forEach((option, index) => {
          if (browse.onlyCorrect && !option.correct) return;
          options.appendChild(
            el('div', { class: `option${option.correct ? ' is-correct' : ''}` }, [
              el('span', { class: 'option__key', text: String(index + 1) }),
              el('span', { class: 'option__text', text: option.text }),
            ]),
          );
        });
        const number = questions.indexOf(question) + 1;
        list.appendChild(
          el('div', { class: 'card' }, [
            el('div', { class: 'row spread' }, [
              el('div', {
                class: 'question__note',
                style: 'margin:0',
                text: categoryId === FAVORITES_ID || categoryId === FLAGS_ID ? question.categoryTitle : `Вопрос ${number}`,
              }),
              el('div', { class: 'row' }, [
                status === 'known' && el('span', { class: 'pill ok', text: 'Изучен' }),
                status === 'learning' && el('span', { class: 'pill', text: 'В работе' }),
                status === 'error' && el('span', { class: 'pill bad', text: 'С ошибкой' }),
                questionTools(question),
              ]),
            ]),
            el('div', { class: 'question', text: question.text }),
            questionImage(question),
            question.needsReview &&
              el('div', { class: 'question__note', text: '(помечен для проверки: формулировка могла распознаться не полностью)' }),
            options,
            picksBlock(question),
            explanationBlock(question),
            categoryId === FLAGS_ID && flags[question.id].note &&
              el('div', { class: 'explain explain--hint' }, [el('b', { text: 'Заметка. ' }), flags[question.id].note]),
          ]),
        );
      }
    }

    search.addEventListener('input', () => {
      browse.query = search.value;
      draw();
    });
    onlyCorrect.addEventListener('change', () => {
      browse.onlyCorrect = onlyCorrect.checked;
      draw();
    });
    draw();
  }

  function leaveBrowse() {
    browse.active = false;
    renderHome();
  }

  // --- Мои ошибки: статистика за всё время ---

  const mistakesView = { topic: '', sort: 'share' };

  function mistakes() {
    return Core.mistakeStats(DATA.categories, DATA.questions, progress);
  }

  /** «Чаще выбирал: …» — неверные варианты, которые выбирали в этом вопросе. */
  function picksBlock(question) {
    const picks = Core.topPicks(question, progress.questions[question.id]).slice(0, 3);
    if (!picks.length) return null;
    return el('div', { class: 'picks' }, [
      el('b', { text: 'Чаще выбирал: ' }),
      picks.map((p) => `«${p.text}» — ${p.count} ${plural(p.count, 'раз', 'раза', 'раз')}`).join('; '),
    ]);
  }

  function renderMistakesCard() {
    const stats = mistakes();
    const count = stats.list.length;
    return el('div', { class: 'card category home-card' }, [
      el('div', {}, [
        el('div', { class: 'category__title', text: 'Мои ошибки' }),
        el('div', {
          class: 'category__meta',
          text: count
            ? `За всё время ошибок ${stats.wrong} в ${count} ${plural(count, 'вопросе', 'вопросах', 'вопросах')}`
            : 'Здесь будет статистика: на чём вы чаще всего ошибаетесь.',
        }),
      ]),
      el('div', { class: 'category__actions' }, [el('button', { class: 'small', onclick: renderMistakes }, 'Открыть')]),
    ]);
  }

  /** Карточка вопроса в списке ошибок: ответ строится только при раскрытии. */
  function mistakeItem({ question, wrong, seen }) {
    const body = el('div', { class: 'mistake__body' });
    const details = el('details', { class: 'card mistake' }, [
      el('summary', {}, [
        el('span', { class: 'pill bad', text: `ошибок ${wrong} из ${seen}` }),
        el('span', { class: 'mistake__topic', text: question.categoryTitle }),
        el('span', { class: 'mistake__text', text: question.text }),
      ]),
      body,
    ]);
    details.addEventListener('toggle', () => {
      if (!details.open || body.firstChild) return;
      const options = el('div', { class: 'options locked' });
      question.options.forEach((option, index) => {
        options.appendChild(
          el('div', { class: `option${option.correct ? ' is-correct' : ''}` }, [
            el('span', { class: 'option__key', text: String(index + 1) }),
            el('span', { class: 'option__text', text: option.text }),
          ]),
        );
      });
      for (const node of [questionTools(question), questionImage(question), options, picksBlock(question), explanationBlock(question)]) {
        if (node) body.appendChild(node);
      }
    });
    return details;
  }

  function renderMistakes() {
    browse.active = true;
    browse.categoryId = MISTAKES_ID;
    session.question = null;
    clearRoot();
    window.scrollTo(0, 0);

    const stats = mistakes();
    root.appendChild(
      el('header', { class: 'top' }, [
        el('div', { class: 'brand' }, [el('strong', { text: 'Мои ошибки' }), el('span', { text: 'статистика за всё время' })]),
        el('div', { class: 'row' }, [el('button', { class: 'ghost small', onclick: leaveBrowse, title: 'К списку тем (Esc)' }, 'Назад')]),
      ]),
    );

    const accuracy = stats.accuracy === null ? '—' : `${Math.round(stats.accuracy * 100)}%`;
    root.appendChild(
      el('div', { class: 'summary__grid mistakes__totals' }, [
        el('div', { class: 'stat' }, [el('b', { text: String(stats.answers) }), 'ответов всего']),
        el('div', { class: 'stat' }, [el('b', { text: String(stats.wrong) }), 'ошибок']),
        el('div', { class: 'stat' }, [el('b', { text: accuracy }), 'верных']),
        el('div', { class: 'stat' }, [el('b', { text: String(stats.list.length) }), 'вопросов с ошибками']),
      ]),
    );
    if (!stats.list.length) {
      root.appendChild(el('div', { class: 'card empty', text: 'Ошибок пока нет.' }));
      return;
    }

    // Темы: нажатие отбирает вопросы темы, повторное — снимает отбор.
    const topicsCard = el('section', { class: 'card' });
    const listHead = el('div', { class: 'mistakes__head' });
    const list = el('div', { class: 'mistakes__list' });
    const more = el('div', { class: 'toolbar' });
    const topics = stats.topics.filter((t) => t.wrong > 0);
    if (!topics.some((t) => t.id === mistakesView.topic)) mistakesView.topic = '';
    let limit = MISTAKES_PAGE;

    function drawTopics() {
      topicsCard.textContent = '';
      const sortButton = (value, label) =>
        el('button', {
          class: `small${mistakesView.sort === value ? ' is-on' : ''}`,
          'aria-pressed': mistakesView.sort === value ? 'true' : 'false',
          onclick: () => { mistakesView.sort = value; drawTopics(); },
        }, label);
      topicsCard.appendChild(
        el('div', { class: 'row spread' }, [
          el('h2', { text: 'Темы' }),
          el('div', { class: 'row mistakes__sort' }, [sortButton('share', 'по доле'), sortButton('count', 'по числу')]),
        ]),
      );
      for (const topic of Core.sortTopics(topics, mistakesView.sort)) {
        const percent = Math.round(topic.share * 100);
        topicsCard.appendChild(
          el('button', {
            type: 'button',
            class: `mistakes__topic${mistakesView.topic === topic.id ? ' is-on' : ''}`,
            'aria-pressed': mistakesView.topic === topic.id ? 'true' : 'false',
            onclick: () => select(mistakesView.topic === topic.id ? '' : topic.id),
          }, [
            el('span', { class: 'forecast__title', text: topic.title }),
            el('b', { class: 'forecast__percent', text: `${percent}%` }),
            el('span', { class: 'category__meta', text: `ошибок ${topic.wrong} из ${topic.attempts} ${plural(topic.attempts, 'ответа', 'ответов', 'ответов')}` }),
            el('span', { class: 'bar' }, [el('i', { class: 'bad', style: `width:${percent}%` })]),
          ]),
        );
      }
    }

    const filtered = () => stats.list.filter((item) => !mistakesView.topic || item.question.categoryId === mistakesView.topic);

    function drawList() {
      const items = filtered();
      const count = Math.min(MISTAKES_DRILL, items.length);
      const topic = topics.find((t) => t.id === mistakesView.topic);
      const filter = el('select', { class: 'mistakes__filter', 'aria-label': 'Отбор по теме' }, [
        el('option', { value: '', text: 'Все темы' }),
        ...topics.map((t) => el('option', { value: t.id, text: `${t.title} (${t.questions})` })),
      ]);
      filter.value = mistakesView.topic;
      filter.addEventListener('change', () => select(filter.value));
      listHead.textContent = '';
      listHead.appendChild(el('h2', { text: `Вопросы с ошибками: ${items.length}` }));
      listHead.appendChild(filter);
      listHead.appendChild(
        el('button', {
          class: 'primary',
          onclick: () => {
            browse.active = false;
            startSession(MISTAKES_ID, 'all', items.slice(0, count).map((item) => item.question), topic ? topic.title : 'самые частые');
          },
        }, `Прорешать эти вопросы (${count})`),
      );
      list.textContent = '';
      for (const item of items.slice(0, limit)) list.appendChild(mistakeItem(item));
      more.textContent = '';
      if (items.length > limit) {
        more.appendChild(
          el('button', { class: 'small', onclick: () => { limit += MISTAKES_PAGE; drawList(); } }, `Показать ещё (${items.length - limit})`),
        );
      }
    }

    function select(topicId) {
      mistakesView.topic = topicId;
      limit = MISTAKES_PAGE;
      drawTopics();
      drawList();
    }

    for (const node of [topicsCard, listHead, list, more]) root.appendChild(node);
    drawTopics();
    drawList();
  }

  // --- Разбор темы (data/guides.js) ---
  //
  // Теория по теме: схема, таблицы, ловушки экзамена, шпаргалка. Текст
  // статичный и собственный, поэтому вставляется как готовая разметка.
  // Esc и «Назад» возвращают к списку тем (тот же флаг, что у просмотра).

  function renderGuide(categoryId) {
    const guide = GUIDES[categoryId];
    if (!guide) return;
    browse.active = true;
    session.question = null;
    clearRoot();
    window.scrollTo(0, 0);

    root.appendChild(
      el('header', { class: 'top' }, [
        el('div', { class: 'brand' }, [el('strong', { text: guide.title }), el('span', { text: 'разбор темы' })]),
        el('div', { class: 'row' }, [
          el('button', { class: 'small', onclick: () => renderBrowse(categoryId) }, 'Вопросы'),
          el('button', { class: 'small', onclick: () => { browse.active = false; startSession(categoryId, 'all'); } }, 'Повторять'),
          el('button', { class: 'ghost small', onclick: leaveBrowse, title: 'К списку тем (Esc)' }, 'Назад'),
        ]),
      ]),
    );
    root.appendChild(el('article', { class: 'card guide', html: guide.html }));
  }

  // --- Режим экзамена ---
  //
  // Как на настоящем тестировании: билет из 14 вопросов (по одному из каждой
  // темы), 30 минут, зачёт от 12 верных. Правильные ответы во время экзамена
  // не показываются; между вопросами можно свободно переходить и менять ответ.

  const exam = {
    active: false,
    questions: [],
    answers: [], // answers[i] — выбранные индексы вариантов
    orders: [], // orders[i] — порядок показа вариантов i-го вопроса
    pos: 0,
    startedAt: 0,
    deadline: 0,
    timerId: null,
  };

  function readJson(key) {
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      return null;
    }
  }
  function writeJson(key, value) {
    try {
      if (value === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
      storageAvailable = false;
    }
  }

  function loadExamHistory() {
    const list = readJson(EXAM_HISTORY_KEY);
    return Array.isArray(list) ? list.filter((r) => r && typeof r === 'object') : [];
  }

  /** Незавершённый экзамен из хранилища (или null, если его нет либо он битый). */
  function loadSavedExam() {
    const saved = readJson(EXAM_KEY);
    if (!saved || !Array.isArray(saved.ids) || !saved.ids.length) return null;
    const questions = saved.ids.map((id) => questionById.get(id));
    if (questions.some((q) => !q)) return null; // банк обновился — старый билет не восстановить
    return {
      questions,
      answers: Array.isArray(saved.answers) ? saved.answers.map((a) => (Array.isArray(a) ? a : [])) : [],
      orders: questions.map((q, i) => Core.normalizeOrder(saved.orders && saved.orders[i], q.options.length)),
      pos: Number(saved.pos) || 0,
      startedAt: Number(saved.startedAt) || Date.now(),
      deadline: Number(saved.deadline) || Date.now(),
    };
  }

  function persistExam() {
    writeJson(EXAM_KEY, {
      ids: exam.questions.map((q) => q.id),
      answers: exam.answers,
      orders: exam.orders,
      pos: exam.pos,
      startedAt: exam.startedAt,
      deadline: exam.deadline,
    });
  }

  function secondsLeft() {
    return Math.max(0, Math.round((exam.deadline - Date.now()) / 1000));
  }

  function formatDate(stamp) {
    try {
      return new Date(stamp).toLocaleString('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch (error) {
      return '';
    }
  }

  function renderExamCard() {
    const minutes = Math.round(Core.EXAM.durationSec / 60);
    const saved = loadSavedExam();
    const history = loadExamHistory();
    const passedCount = history.filter((r) => r.passed).length;

    const startButton = saved
      ? el('button', { class: 'primary', onclick: resumeExam }, `Продолжить экзамен`)
      : el('button', { class: 'primary', onclick: startExam }, 'Начать экзамен');

    const card = el('div', { class: 'card exam-card' }, [
      el('div', { class: 'row spread' }, [
        el('div', { class: 'grow' }, [
          el('h2', { text: 'Режим экзамена' }),
          el('p', { class: 'muted', style: 'margin:0' }, [
            `${Core.EXAM.questionCount} вопросов — по одному из каждой темы, ${minutes} минут, ` +
              `для зачёта нужно ${Core.EXAM.passScore} верных. Ответы покажут только в конце.`,
          ]),
        ]),
        el('div', { class: 'row' }, [
          saved && el('button', { class: 'small ghost', onclick: abandonSavedExam }, 'Начать заново'),
          startButton,
        ]),
      ]),
    ]);

    if (history.length) {
      const recent = history.slice(0, 5);
      card.appendChild(
        el('div', { class: 'exam-history' }, [
          el('div', { class: 'muted' }, [
            `Попыток: ${history.length}, сдано: ${passedCount}. Последние:`,
          ]),
          el(
            'ul',
            {},
            recent.map((r) =>
              el('li', {}, [
                el('span', { class: `pill ${r.passed ? 'ok' : 'bad'}`, text: r.passed ? 'Сдано' : 'Не сдано' }),
                ` ${r.correct} из ${r.total} · ${Core.formatTime(r.seconds)} · ${formatDate(r.at)}`,
              ]),
            ),
          ),
        ]),
      );
    }
    return card;
  }

  function startExam() {
    const questions = Core.buildExam(DATA.categories, questionsByCategory);
    if (!questions.length) {
      window.alert('Не удалось собрать билет: в банке нет вопросов.');
      return;
    }
    exam.questions = questions;
    exam.answers = questions.map(() => []);
    exam.orders = questions.map((q) => Core.shuffleOrder(q));
    exam.pos = 0;
    exam.startedAt = Date.now();
    exam.deadline = exam.startedAt + Core.EXAM.durationSec * 1000;
    beginExam();
  }

  function resumeExam() {
    const saved = loadSavedExam();
    if (!saved) {
      renderHome();
      return;
    }
    Object.assign(exam, saved);
    exam.pos = Math.min(Math.max(0, exam.pos), exam.questions.length - 1);
    while (exam.answers.length < exam.questions.length) exam.answers.push([]);
    if (secondsLeft() <= 0) {
      exam.active = true;
      finishExam(true);
      return;
    }
    beginExam();
  }

  function abandonSavedExam() {
    if (!window.confirm('Удалить незавершённый экзамен и начать новый?')) return;
    writeJson(EXAM_KEY, null);
    startExam();
  }

  function beginExam() {
    exam.active = true;
    session.question = null;
    persistExam();
    stopExamTimer();
    exam.timerId = window.setInterval(tickExam, 1000);
    renderExam();
  }

  function stopExamTimer() {
    if (exam.timerId) window.clearInterval(exam.timerId);
    exam.timerId = null;
  }

  function tickExam() {
    const left = secondsLeft();
    const timer = document.getElementById('exam-timer');
    if (timer) {
      timer.textContent = Core.formatTime(left);
      timer.classList.toggle('low', left <= 5 * 60);
    }
    if (left <= 0) finishExam(true);
  }

  function answeredCount() {
    return exam.answers.filter((a) => a.length > 0).length;
  }

  function renderExam() {
    clearRoot();
    const question = exam.questions[exam.pos];
    const total = exam.questions.length;
    const selected = exam.answers[exam.pos];
    const left = secondsLeft();

    const head = el('div', { class: 'session__head' }, [
      el('div', { class: 'row spread' }, [
        el('div', { class: 'grow' }, [
          el('div', { class: 'category__title', text: 'Экзамен' }),
          el('div', { class: 'session__meta' }, [
            el('span', { text: `Вопрос ${exam.pos + 1} из ${total} · отвечено ${answeredCount()}` }),
          ]),
        ]),
        el('span', {
          id: 'exam-timer',
          class: `exam-timer${left <= 5 * 60 ? ' low' : ''}`,
          title: 'Осталось времени',
          text: Core.formatTime(left),
        }),
        el('button', { class: 'ghost small', onclick: confirmLeaveExam, title: 'Прервать (Esc)' }, 'Прервать'),
      ]),
      el(
        'div',
        { class: 'exam-nav', role: 'navigation', 'aria-label': 'Вопросы билета' },
        exam.questions.map((q, i) =>
          el(
            'button',
            {
              type: 'button',
              class: `exam-nav__item${exam.answers[i].length ? ' is-answered' : ''}${i === exam.pos ? ' is-current' : ''}`,
              'aria-current': i === exam.pos ? 'true' : false,
              title: q.categoryTitle,
              onclick: () => goToExamQuestion(i),
            },
            String(i + 1),
          ),
        ),
      ),
    ]);
    root.appendChild(head);

    const card = el('div', { class: 'card' }, [
      el('div', { class: 'question__note', text: question.categoryTitle }),
      el('div', { class: 'question', text: question.text }),
      questionImage(question),
      question.multi &&
        el('div', { class: 'question__note', text: 'Несколько правильных вариантов — отметьте все.' }),
    ]);
    const options = el('div', { class: 'options' });
    exam.orders[exam.pos].forEach((index, shown) => {
      const option = question.options[index];
      const picked = selected.includes(index);
      options.appendChild(
        el(
          'button',
          {
            class: `option${picked ? ' is-picked' : ''}`,
            type: 'button',
            'aria-pressed': picked ? 'true' : 'false',
            onclick: () => toggleExamOption(index),
          },
          [
            el('span', { class: 'option__key', text: String(shown + 1) }),
            el('span', { class: 'option__text', text: option.text }),
          ],
        ),
      );
    });
    card.appendChild(options);
    root.appendChild(card);

    const isLast = exam.pos >= total - 1;
    root.appendChild(
      el('div', { class: 'session__foot' }, [
        el('button', { onclick: () => goToExamQuestion(exam.pos - 1), disabled: exam.pos === 0 }, 'Назад'),
        el('span', { class: 'muted', html: '<kbd>1</kbd>…<kbd>9</kbd> — ответ, <kbd>←</kbd> <kbd>→</kbd> — вопросы' }),
        isLast
          ? el('button', { class: 'primary', onclick: confirmFinishExam }, 'Завершить')
          : el('button', { class: 'primary', onclick: () => goToExamQuestion(exam.pos + 1) }, 'Далее'),
      ]),
    );
    if (!isLast) {
      root.appendChild(
        el('div', { class: 'toolbar', style: 'justify-content:flex-end' }, [
          el('button', { class: 'small ghost', onclick: confirmFinishExam }, 'Завершить досрочно'),
        ]),
      );
    }
  }

  function toggleExamOption(index) {
    const question = exam.questions[exam.pos];
    const current = exam.answers[exam.pos];
    if (question.multi) {
      const at = current.indexOf(index);
      if (at >= 0) current.splice(at, 1);
      else current.push(index);
    } else {
      exam.answers[exam.pos] = current.length === 1 && current[0] === index ? [] : [index];
    }
    persistExam();
    renderExam();
  }

  function goToExamQuestion(index) {
    if (index < 0 || index >= exam.questions.length) return;
    exam.pos = index;
    persistExam();
    renderExam();
    window.scrollTo(0, 0);
  }

  function confirmFinishExam() {
    const missing = exam.questions.length - answeredCount();
    const text = missing
      ? `Без ответа ${missing} ${plural(missing, 'вопрос', 'вопроса', 'вопросов')} — они будут засчитаны как неверные. Завершить экзамен?`
      : 'Завершить экзамен и посмотреть результат?';
    if (window.confirm(text)) finishExam(false);
  }

  function confirmLeaveExam() {
    if (!window.confirm('Прервать экзамен? Результат не будет засчитан.')) return;
    stopExamTimer();
    exam.active = false;
    writeJson(EXAM_KEY, null);
    renderHome();
  }

  function finishExam(timeUp) {
    if (!exam.active) return;
    stopExamTimer();
    exam.active = false;

    const result = Core.gradeExam(exam.questions, exam.answers);
    const finishedAt = Math.min(Date.now(), exam.deadline);
    const seconds = Math.round((finishedAt - exam.startedAt) / 1000);

    // Ответы экзамена попадают в общий прогресс: ошибки появятся в «Ошибки» по темам.
    result.items.forEach((item, i) =>
      Core.recordAnswer(progress, item.id, item.ok, Date.now(), Core.wrongOptionIds(exam.questions[i], item.selected)),
    );
    saveProgress(progress);

    const history = loadExamHistory();
    history.unshift({
      at: Date.now(),
      correct: result.correct,
      total: result.total,
      passed: result.passed,
      seconds,
      timeUp: Boolean(timeUp),
      items: result.items.map((item) => ({ id: item.id, ok: Boolean(item.ok), answered: Boolean(item.answered) })),
    });
    writeJson(EXAM_HISTORY_KEY, history.slice(0, EXAM_HISTORY_LIMIT));
    writeJson(EXAM_KEY, null);
    sendSync();

    renderExamResult(result, seconds, timeUp);
  }

  function renderExamResult(result, seconds, timeUp) {
    clearRoot();
    window.scrollTo(0, 0);

    root.appendChild(
      el('div', { class: 'top' }, [
        el('div', { class: 'brand' }, [el('strong', { text: 'Экзамен' }), el('span', { text: 'результат' })]),
      ]),
    );

    root.appendChild(
      el('div', { class: `exam-result ${result.passed ? 'ok' : 'bad'}` }, [
        el('b', { text: result.passed ? 'Сдано' : 'Не сдано' }),
        el('span', {
          text:
            `${result.correct} из ${result.total} верных, нужно ${result.need}` +
            (timeUp ? ' · время вышло' : ''),
        }),
      ]),
    );

    const wrong = result.items.filter((i) => i.answered && !i.ok).length;
    const skipped = result.items.filter((i) => !i.answered).length;
    root.appendChild(
      el('div', { class: 'summary__grid' }, [
        el('div', { class: 'stat' }, [el('b', { text: String(result.correct) }), 'верно']),
        el('div', { class: 'stat' }, [el('b', { text: String(wrong) }), 'ошибок']),
        el('div', { class: 'stat' }, [el('b', { text: String(skipped) }), 'без ответа']),
        el('div', { class: 'stat' }, [el('b', { text: Core.formatTime(seconds) }), 'затрачено']),
      ]),
    );

    root.appendChild(
      el('div', { class: 'toolbar', style: 'margin-top:0' }, [
        el('button', { class: 'primary', onclick: startExam }, 'Новый экзамен'),
        el('button', { class: 'ghost', onclick: renderHome }, 'К списку тем'),
      ]),
    );

    root.appendChild(el('h2', { style: 'margin:24px 0 12px', text: 'Разбор билета' }));
    const list = el('div', { class: 'categories' });
    result.items.forEach((item, i) => {
      const question = exam.questions[i];
      const correct = Core.correctIndexes(question);
      const status = item.ok ? 'Верно' : item.answered ? 'Неверно' : 'Без ответа';
      const options = el('div', { class: 'options locked' });
      exam.orders[i].forEach((index, shown) => {
        const option = question.options[index];
        const chosen = item.selected.includes(index);
        let cls = 'option';
        if (correct.includes(index)) cls += ' is-correct';
        else if (chosen) cls += ' is-chosen-wrong';
        options.appendChild(
          el('div', { class: cls }, [
            el('span', { class: 'option__key', text: String(shown + 1) }),
            el('span', { class: 'option__text', text: option.text }),
          ]),
        );
      });
      list.appendChild(
        el('div', { class: 'card' }, [
          el('div', { class: 'row spread' }, [
            el('div', { class: 'question__note', style: 'margin:0', text: `${i + 1}. ${question.categoryTitle}` }),
            el('div', { class: 'row' }, [
              el('span', { class: `pill ${item.ok ? 'ok' : 'bad'}`, text: status }),
              questionTools(question),
            ]),
          ]),
          el('div', { class: 'question', text: question.text }),
          questionImage(question),
          options,
          picksBlock(question),
          explanationBlock(question),
        ]),
      );
    });
    root.appendChild(list);
  }

  function onExamKeyDown(event) {
    if (event.key === 'Escape') {
      confirmLeaveExam();
      return;
    }
    if (event.key === 'ArrowRight' || event.key === 'Enter') {
      event.preventDefault();
      if (exam.pos < exam.questions.length - 1) goToExamQuestion(exam.pos + 1);
      else if (event.key === 'Enter') confirmFinishExam();
      return;
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      goToExamQuestion(exam.pos - 1);
      return;
    }
    const digit = Number(event.key);
    if (Number.isInteger(digit) && digit >= 1 && digit <= 9) {
      const question = exam.questions[exam.pos];
      if (digit - 1 < question.options.length) {
        event.preventDefault();
        toggleExamOption(exam.orders[exam.pos][digit - 1]);
      }
    }
  }

  // --- запуск ---

  // Открыт как Mini App в Telegram: подключаем его скрипт (только там) и разворачиваем окно на весь экран.
  if (/tgWebApp/.test(window.location.hash)) {
    const tg = document.createElement('script');
    tg.src = 'https://telegram.org/js/telegram-web-app.js';
    tg.onload = () => {
      const app = window.Telegram && window.Telegram.WebApp;
      if (!app) return;
      app.ready();
      app.expand();
      if (typeof app.disableVerticalSwipes === 'function') app.disableVerticalSwipes();
    };
    document.head.appendChild(tg);
  }

  renderHome();
})();
