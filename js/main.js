import { Editor } from './editor.js';
import { openPdf, buildPdf, templatePage } from './pdfio.js';
import { store, prefs, setPref, persistStorage } from './store.js';
import { drawTemplateCanvas, PAPERS, KINDS, SPACINGS, DEFAULT_TPL, pageSize, tplLabel } from './templates.js';
import { drawObj, newId } from './ink.js';
import * as drive from './drive.js';
import { driveExplorer, ROOTS, BIG } from './explorer.js';
import { Learn } from './learn.js';
import { Calculator } from './calc.js';
import { icon, $, $$, h, esc, toast, modal, confirmBox, promptBox, popover, closePopovers, fmtDate, fmtSize } from './ui.js';

const COLORS = ['#1a1a1a', '#1f4fd1', '#d32f2f', '#2e7d32', '#8e24aa', '#ef6c00', '#ffffff'];
const MARKER_COLORS = ['#ffd400', '#7ee36f', '#ff86c8', '#6ec6ff', '#ffb74d', '#c792ea'];
const SIZES = {
  pen: [1, 2.2, 3.5, 6], pencil: [0.4, 0.8, 1.6, 2.6, 4], marker: [8, 14, 22, 32],
  shape: [0.8, 1.6, 3, 5], text: [10, 14, 20, 28], eraser: [10, 16, 28, 48],
};
// paleta da caixa de cores (editar cores), no estilo do Paint
const PAINT = [
  '#000000', '#808080', '#800000', '#808000', '#008000', '#008080', '#000080', '#800080', '#808040', '#004040', '#0080ff', '#004080', '#4000ff', '#804000', '#1a1a1a', '#5d4037',
  '#ffffff', '#c0c0c0', '#ff0000', '#ffff00', '#00ff00', '#00ffff', '#0000ff', '#ff00ff', '#ffff80', '#00ff80', '#80ffff', '#8080ff', '#ff0080', '#ff8040', '#f5e6c8', '#ffd1dc',
];
const palKey = t => t === 'marker' ? 'marker' : 'ink';
function palette(t) {
  const k = palKey(t), def = k === 'marker' ? MARKER_COLORS : COLORS, p = prefs().palettes?.[k];
  return Array.isArray(p) && p.length === def.length ? p.slice() : def.slice();
}
function setPalette(t, list) { setPref('palettes', { ...(prefs().palettes || {}), [palKey(t)]: list }); }
const TOOLS = [
  ['pen', 'pen', 'Caneta'], ['pencil', 'pencil', 'Lápis'], ['marker', 'marker', 'Marca-texto'],
  ['eraser', 'eraser', 'Borracha'], ['shape', 'shapes', 'Formas'], ['text', 'text', 'Texto'], ['lasso', 'lasso', 'Laço (selecionar)'],
];
const SHAPES = [['line', 'Linha'], ['arrow', 'Seta'], ['rect', 'Retângulo'], ['ellipse', 'Elipse / círculo'], ['triangle', 'Triângulo'], ['rtriangle', 'Triângulo retângulo']];

let ed;           // Editor
let learn;        // modo あ
let learnBusy = null;
let calc;
let cur = null;   // documento aberto
let saving = false;
let autosaveTimer;

// ============================================================ início
window.addEventListener('DOMContentLoaded', init);

function init() {
  buildEditorChrome();
  ed = new Editor($('#editor'), {
    onChange: () => { if (cur) { cur.dirty = true; cur._rev = (cur._rev || 0) + 1; updateSaveState(); scheduleAutosave(); } },
    onHistory: () => { $('#b-undo').disabled = !ed.canUndo(); $('#b-redo').disabled = !ed.canRedo(); },
    onTool: () => renderToolbar(),
    onPage: (i, n) => { $('#pageind').textContent = `${i + 1}/${n}`; },
    onZoom: z => { $('#zoomind').textContent = z + '%'; },
    onSelection: () => {},
    onClip: () => renderToolbar(),
    onToast: m => toast(m, { ms: 4200 }),
    onPenOnly: () => renderToolbar(),
    onSnip: async ({ src, w, h }) => {
      ed.clip = { w, h, objs: [{ t: 'img', id: newId(), x: 0, y: 0, w, h, src }], t: Date.now() };
      try { await store.set('snip', ed.clip); } catch {}
      renderToolbar();
    },
    onPenStats: st => setTimeout(() => {
      const el = $('#st-save');
      if (!el) return;
      el.textContent = `caneta: ${(1000 / st.gap).toFixed(0)} eventos/s · pior pausa ${st.max.toFixed(0)} ms · desenho ${st.work.toFixed(1)} ms · ${st.ptsPerEv.toFixed(1)} pts/evento`;
      clearTimeout(window.__stT); window.__stT = setTimeout(updateSaveState, 8000);
    }, 0),
    onLearn: async (i, pt, e, mode) => {
      if (!learn || !cur) return;
      if (mode === 'tap') { if (i < 0 || !pt) return learn.hide(); learnBusy = learn.begin(cur, i, ed.pages[i], pt); return; }
      if (mode === 'drag') { await learnBusy; if (pt) learn.move(pt); return; }
      if (mode === 'up') { await learnBusy; return learn.end(); }
      learn.hide();
    },
  });
  learn = new Learn(ed, $('#stage'));
  // último recorte (vale para todos os documentos, e sobrevive a fechar o app)
  store.get('snip').then(c => { if (c && (!ed.clip || (c.t || 0) > (ed.clip.t || 0))) { ed.clip = c; renderToolbar(); } }).catch(() => {});
  window.__caderno = { get ed() { return ed; }, get doc() { return cur; }, get learn() { return learn; } };
  setupLock();
  // renova o acesso ao Drive num toque da área de trabalho ou da barra (nunca no meio da escrita)
  document.addEventListener('pointerup', e => {
    if ($('#home').hidden && !e.target.closest('.topbar, .modal, .popover')) return;
    drive.renewIfNeeded().then(ok => { if (ok) filesEx?.reload(); });
  }, true);
  // app de verdade: nada de selecionar texto da interface nem menu de "copiar/pesquisar"
  document.addEventListener('contextmenu', e => { if (!e.target.closest('input, textarea, [contenteditable]')) e.preventDefault(); });
  document.addEventListener('selectstart', e => { if (!e.target.closest?.('input, textarea, [contenteditable]')) e.preventDefault(); });
  showHome();
  persistStorage();
  if (drive.isSignedIn()) setTimeout(importLibrary, 1500);
  // Abrir PDF pelo "Abrir com" do sistema (quando o navegador suporta)
  if ('launchQueue' in window) window.launchQueue.setConsumer(async lp => {
    const fh = lp.files?.[0];
    if (!fh) return;
    const f = await fh.getFile();
    openFromBytes(new Uint8Array(await f.arrayBuffer()), { name: f.name.replace(/\.pdf$/i, ''), source: { t: 'local' } });
  });
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  window.addEventListener('beforeunload', e => { if (cur?.dirty) { saveLocal(); } });
  document.addEventListener('visibilitychange', () => { if (document.hidden && cur) saveLocal(); });
}

// ============================================================ trava (não sair do app sem querer)
// Tela cheia: no Android o primeiro deslize da borda só mostra as barras do sistema, em vez de ir para a
// tela inicial. O "voltar" fica preso e a tela não apaga.
let locked = false, wakeLock = null;

function setupLock() {
  locked = !!prefs().locked;
  window.addEventListener('popstate', () => {
    if (!locked) return;
    history.pushState({ lock: 1 }, '');
    toast('Travado. Toque no cadeado para destravar.', { ms: 1800 });
  });
  // a tela cheia precisa de um toque para (re)entrar; reentra no primeiro toque se o sistema tirou
  document.addEventListener('pointerup', () => { if (locked) enterLock(); }, true);
  document.addEventListener('fullscreenchange', paintLock);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && locked) requestWake(); });
  if (locked) history.pushState({ lock: 1 }, '');
}

async function requestWake() {
  try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch {}
}

function enterLock() {
  const el = document.documentElement;
  if (!document.fullscreenElement && el.requestFullscreen) el.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
  requestWake();
}

function toggleLock() {
  locked = !locked;
  setPref('locked', locked);
  if (locked) { history.pushState({ lock: 1 }, ''); enterLock(); toast('Travado', { ms: 1200 }); }
  else {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    try { wakeLock?.release(); } catch {}
    wakeLock = null;
    toast('Destravado', { ms: 1200 });
  }
  paintLock();
}

function paintLock() {
  for (const b of $$('.lock-btn')) {
    b.classList.toggle('on', locked);
    b.innerHTML = icon(locked ? 'lock' : 'unlock', b.classList.contains('tray-btn') ? 'sm' : '');
  }
}

// ============================================================ biblioteca japonesa
// Livros de domínio público (Aozora Bunko) que vêm com o app: na primeira vez que entrar no Drive,
// vão para a pasta "Japonês" (usa a que já existir; se não houver, cria).
let libBusy = false;
async function importLibrary() {
  if (libBusy || !drive.isSignedIn()) return;
  const idx = await fetch('biblioteca/japones/index.json').then(r => r.json()).catch(() => null);
  if (!idx || prefs().libJp === idx.version) return;
  libBusy = true;
  try {
    const root = await drive.listFolder('root');
    const norm = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    let folder = root.find(f => f.mimeType === drive.FOLDER_MIME && ['japones', 'japanese', '日本語', 'japao', 'japonesa'].includes(norm(f.name)));
    if (!folder) folder = await drive.createFolder('Japonês', 'root');
    const have = new Set((await drive.listFolder(folder.id)).map(f => f.name));
    const todo = idx.files.filter(f => !have.has(f));
    for (const [k, name] of todo.entries()) {
      toast(`Livros japoneses → “${folder.name}”: ${k + 1}/${todo.length}`, { ms: 0 });
      const bytes = new Uint8Array(await fetch('biblioteca/japones/' + encodeURIComponent(name)).then(r => r.arrayBuffer()));
      await drive.createFile(name, folder.id, bytes);
    }
    setPref('libJp', idx.version);
    if (todo.length) { toast(`${todo.length} livros em “${folder.name}” no Drive`, { kind: 'ok', ms: 5000 }); filesEx?.reload(); }
  } catch (e) { toast('Não foi possível copiar os livros: ' + e.message, { kind: 'err', ms: 6000 }); }
  finally { libBusy = false; }
}
window.addEventListener('drive-signed-in', () => setTimeout(importLibrary, 500));

// ============================================================ tela inicial (área de trabalho)
// Documentos abertos: ficam na memória (PDF já carregado e posição de leitura) para voltar na hora,
// e no tablet (IndexedDB) para sobreviver ao fechar o app. Só baixa do Drive se o arquivo mudou lá.
const live = new Map();       // id -> doc carregado
const LIVE_MAX = 4;
function keepLive(doc) {
  if (!doc) return;
  if (ed.doc === doc) doc._view = { top: ed.viewer.scrollTop, left: ed.viewer.scrollLeft, zoom: ed.zoom, fit: ed.fitMode };
  live.delete(doc.id); live.set(doc.id, doc);
  while (live.size > LIVE_MAX) { const [k, d] = live.entries().next().value; live.delete(k); try { d.pdf?.destroy?.(); } catch {} }
}

async function showHome() {
  if (cur) {
    await saveLocal();
    keepLive(cur);
    const d = cur;
    if (d.dirty && d.source.t === 'drive') syncToDrive(d);   // envia sozinho em segundo plano
  }
  cur = null;
  $('#editor').hidden = true;
  $('#home').hidden = false;
  closePopovers();
  const home = $('#home');
  home.innerHTML = `
    <div class="desk">
      <div class="desk-icons" id="desk-icons"></div>
      <h1 class="wordart desk-logo">Caderno PDF</h1>
      <section class="window files-win" id="files-win" hidden>
        <div class="win-title"><span class="win-title-text" id="fw-title"></span>
          <span class="win-ctrls"><button id="fw-close" title="Fechar">×</button></span></div>
        <div class="win-body" id="home-drive"></div>
      </section>
    </div>
    <footer class="taskbar">
      <button class="btn tb-start" id="h-start"><span class="start-logo">${icon('pen', 'sm')}</span><b>Iniciar</b></button>
      <div class="tasks" id="h-tasks"></div>
      <span class="tb-tray"><button class="tray-btn lock-btn" id="h-lock" title="Travar">${icon('unlock', 'sm')}</button><button class="tray-btn" id="h-settings" title="Configurações">${icon('settings', 'sm')}</button><span id="h-clock"></span></span>
    </footer>
    <input type="file" id="h-file" accept="application/pdf,.pdf" hidden>`;
  renderDesktop();
  $('#fw-close').onclick = closeFilesWin;
  $('#h-start').onclick = ev => startMenu(ev.currentTarget);
  renderTasks();
  $('#h-settings').onclick = openSettings;
  $('#h-lock').onclick = toggleLock;
  paintLock();
  $('#h-file').onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    const bytes = new Uint8Array(await f.arrayBuffer());
    await openFromBytes(bytes, { name: f.name.replace(/\.pdf$/i, ''), source: { t: 'local' } });
  };
  const clock = () => { const c = $('#h-clock'); if (c) c.textContent = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }); };
  clock(); clearInterval(showHome._t); showHome._t = setInterval(clock, 20000);
  const ow = prefs().openWin;
  if (ow?.start) openFilesWin(ow.start, ow.path);
}

function startMenu(anchor) {
  popover(anchor, (pop, close) => {
    pop.classList.add('start-menu');
    pop.append(
      menuItem('plus', 'Nova nota', () => { close(); newNoteDialog(openFolder()); }),
      menuItem('folderplus', 'Nova pasta', () => { close(); desktopNewFolder(); }),
      menuItem('file', 'Abrir PDF do tablet', () => { close(); $('#h-file').click(); }),
      h('<hr>'),
      menuItem('settings', 'Configurações', () => { close(); openSettings(); }),
    );
  });
  // abre para cima, como o menu Iniciar
  const pop = $('.popover.start-menu');
  if (pop) { const r = anchor.getBoundingClientRect(); pop.style.top = Math.max(8, r.top - pop.offsetHeight - 2) + 'px'; pop.style.left = r.left + 'px'; }
}

// Botões dos documentos abertos na barra de tarefas
async function renderTasks() {
  const box = $('#h-tasks');
  if (!box) return;
  const docs = await store.listDocs().catch(() => []);
  box.innerHTML = '';
  for (const d of docs) {
    const src = d.source?.t === 'drive' ? icon('drive', 'sm') : d.source?.t === 'local' ? icon('folder', 'sm') : icon('file', 'sm');
    const b = h(`<div class="task" title="${esc(d.name)}"><button class="task-open">${src}<span class="task-name">${esc(d.name)}</span>${d.dirty ? '<span class="docs-dirty" title="Não enviado ao Drive">●</span>' : ''}</button><button class="task-x" title="Fechar">×</button></div>`);
    $('.task-open', b).onclick = () => resumeDoc(d.id);
    $('.task-x', b).onclick = async () => { if (await closeDoc(d)) renderTasks(); };
    box.appendChild(b);
  }
}

// Fecha um documento aberto. Por padrão SALVA antes: arquivo do Drive é enviado; nota nova vai para a pasta
// em que foi criada (ou pergunta onde). Só depois tira da memória e do tablet.
async function closeDoc(d) {
  const full = (cur && cur.id === d.id ? cur : null) || live.get(d.id) || { ...(await store.getDoc(d.id)), baseBytes: await store.getBytes(d.id) };
  if (!full?.pages) { await store.deleteDoc(d.id); return true; }
  if (full.dirty || full.source?.t !== 'drive') {
    if (!(await saveBeforeClose(full))) return false;
  }
  const l = live.get(d.id);
  if (l) { live.delete(d.id); try { l.pdf?.destroy?.(); } catch {} }
  await store.deleteDoc(d.id);
  return true;
}

async function saveBeforeClose(d) {
  const signed = async () => { try { await drive.signIn(); return true; } catch (e) { toast(e.message, { kind: 'err' }); return false; } };
  if (d.source?.t === 'drive') {
    if (!(await signed())) return false;
    return await syncToDrive(d);
  }
  let folder = d.source?.parentId ? { id: d.source.parentId, name: d.source.parentName || 'pasta' } : null;
  if (!folder) {
    const v = await modal({
      title: `Fechar “${d.name}”`,
      build: b => { b.innerHTML = '<p class="muted">Esta nota ainda não está no Drive.</p>'; },
      actions: [
        { label: 'Fechar sem salvar', value: () => 'discard' },
        { label: 'Baixar PDF', value: () => 'down' },
        { label: 'Salvar no Drive…', primary: true, value: () => 'drive' },
      ],
    });
    if (v === 'discard') return true;
    if (v === 'down') {
      const blob = new Blob([await buildPdf(d.baseBytes, d.pages, { title: d.name })], { type: 'application/pdf' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = d.name + '.pdf';
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      return true;
    }
    if (v !== 'drive') return false;
    if (!(await signed())) return false;
    folder = await driveBrowser({ mode: 'folder', startFolder: prefs().lastFolder || 'root' });
    if (!folder) return false;
  } else if (!(await signed())) return false;
  try {
    toast(`Enviando “${d.name}” ao Drive…`, { ms: 0 });
    const bytes = await buildPdf(d.baseBytes, d.pages, { title: d.name });
    await drive.createFile(d.name.endsWith('.pdf') ? d.name : d.name + '.pdf', folder.id, bytes);
    toast(`“${d.name}” salvo em “${folder.name}”`, { kind: 'ok' });
    return true;
  } catch (e) { toast('Não foi possível salvar: ' + (e.message || e), { kind: 'err', ms: 6000 }); return false; }
}

const pins = () => prefs().pins || [];
let filesEx = null;

function renderDesktop() {
  const box = $('#desk-icons');
  if (!box) return;
  box.innerHTML = '';
  const items = [
    { art: BIG.drive, name: 'Google Drive', start: ROOTS.root },
    { art: BIG.shared, name: 'Compartilhados', start: ROOTS.shared },
    { art: BIG.tablet, name: 'Neste tablet', start: ROOTS.local },
    ...pins().map(p => ({ art: BIG.folder, name: p.name, start: { id: p.id, name: p.name }, pin: true })),
  ];
  for (const it of items) {
    const el = h(`<button class="desk-icon">${it.art}<span>${esc(it.name)}</span></button>`);
    el.onclick = () => openFilesWin(it.start);
    if (it.pin) el.addEventListener('contextmenu', e => {
      e.preventDefault();
      popover(el, (pop, close) => {
        pop.append(menuItem('folder', 'Abrir', () => { close(); openFilesWin(it.start); }));
        pop.append(menuItem('x', 'Tirar da área de trabalho', () => { close(); setPref('pins', pins().filter(p => p.id !== it.start.id)); renderDesktop(); }));
      });
    });
    box.appendChild(el);
  }
}

function pinFolder(f) {
  if (!pins().some(p => p.id === f.id)) setPref('pins', [...pins(), { id: f.id, name: f.name }]);
  renderDesktop();
  toast(`“${f.name}” na área de trabalho`, { kind: 'ok' });
}

function openFolder() {
  const w = $('#files-win');
  if (!w || w.hidden || !filesEx || !drive.isSignedIn()) return undefined;
  const f = filesEx.current();
  return f;
}

function openFilesWin(start, startPath) {
  const w = $('#files-win');
  w.hidden = false;
  setPref('openWin', { start, path: startPath || [start] });
  $('#fw-title').innerHTML = `${start.id === 'local' ? icon('pages', 'sm') : start.id === 'root' ? icon('drive', 'sm') : icon('folder', 'sm')} <span id="fw-name">${esc(start.name)}</span>`;
  const body = $('#home-drive');
  body.className = 'win-body';
  filesEx = driveExplorer(body, {
    mode: 'browse', start, startPath,
    on: {
      navigate: path => setPref('openWin', { start, path }),
      openFile: openDriveFile,
      newNote: folder => newNoteDialog(folder?.local ? folder : drive.isSignedIn() ? folder : undefined),
      configure: openSettings,
      renderLocal: (el, folderId, nav) => renderRecents(el, folderId, nav),
      newLocalFolder,
      pin: pinFolder,
      title: n => { const t = $('#fw-name'); if (t) t.textContent = n; },
      pickFolder: title => driveBrowser({ mode: 'folder', title, button: 'Mover para cá' }),
    },
  });
}

function closeFilesWin() {
  $('#files-win').hidden = true;
  filesEx = null;
  setPref('openWin', null);
}

async function desktopNewFolder() {
  const n = await promptBox('Nova pasta', 'Nova pasta', { ok: 'Criar' });
  if (!n) return;
  try {
    await drive.signIn();
    const parent = openFolder() || ROOTS.root;
    const f = await drive.createFolder(n, parent.id);
    pinFolder({ id: f.id, name: f.name });
    filesEx?.reload();
  } catch (x) { toast('Não foi possível criar a pasta: ' + x.message, { kind: 'err', ms: 6000 }); }
}

// ---------- "Neste tablet": pastas do tablet + documentos guardados ----------
const lfolders = () => prefs().lfolders || [];
function newLocalFolder(name, parent = null) {
  setPref('lfolders', [...lfolders(), { id: 'lf_' + newId(), name, parent }]);
}
function folderPicker(anchor, onPick, skip) {
  popover(anchor, (pop, close) => {
    const all = [{ id: null, name: 'Neste tablet' }, ...lfolders().filter(f => f.id !== skip)];
    for (const f of all) pop.append(menuItem(f.id ? 'folder' : 'pages', f.name, () => { close(); onPick(f.id); }));
  }, { align: 'right' });
}

async function renderRecents(list, folderId = null, nav = {}) {
  const docs = (await store.listDocs().catch(() => [])).filter(d => (d.folder || null) === folderId);
  const fs = lfolders().filter(f => (f.parent || null) === folderId);
  list.innerHTML = '';
  if (!docs.length && !fs.length) { list.innerHTML = '<p class="pad muted">Vazio.</p>'; return 0; }
  const reload = () => (nav.reload ? nav.reload() : renderRecents(list, folderId, nav));
  for (const f of fs) {
    const el = h(`<div class="d-tile" role="listitem" tabindex="0">${BIG.folder}<span class="d-name">${esc(f.name)}</span><button class="btn tiny-btn d-more" title="Opções">${icon('more', 'sm')}</button></div>`);
    const menu = anchor => popover(anchor, (pop, close) => {
      pop.append(menuItem('rename', 'Renomear…', async () => {
        close();
        const n = await promptBox('Renomear pasta', f.name, { ok: 'Renomear' });
        if (n) { setPref('lfolders', lfolders().map(x => (x.id === f.id ? { ...x, name: n } : x))); reload(); }
      }));
      pop.append(menuItem('trash', 'Apagar pasta', async () => {
        close();
        if (!(await confirmBox('Apagar pasta?', `O que estiver dentro de “${f.name}” vai para a pasta de cima.`, { ok: 'Apagar', danger: true }))) return;
        const all = await store.listDocs();
        for (const d of all.filter(d => d.folder === f.id)) { d.folder = f.parent || null; await store.putDoc(d); }
        setPref('lfolders', lfolders().filter(x => x.id !== f.id).map(x => (x.parent === f.id ? { ...x, parent: f.parent || null } : x)));
        reload();
      }));
    }, { align: 'right' });
    el.addEventListener('click', ev => { if (!ev.target.closest('.d-more')) nav.enter?.({ id: f.id, name: f.name }); });
    el.addEventListener('contextmenu', ev => { ev.preventDefault(); menu(el); });
    $('.d-more', el).onclick = ev => menu(ev.currentTarget);
    list.appendChild(el);
  }
  for (const d of docs) {
    const el = h(`<div class="d-tile" role="listitem" tabindex="0"><span class="r-thumb"></span><span class="d-name">${esc(d.name)}</span><button class="btn tiny-btn d-more" title="Opções">${icon('more', 'sm')}</button>${d.dirty ? '<span class="d-badge" title="Não enviado ao Drive">!</span>' : ''}</div>`);
    const menu = anchor => popover(anchor, (pop, close) => {
      pop.append(menuItem('folder', 'Mover para pasta…', () => {
        close();
        folderPicker(anchor, async id => { d.folder = id; await store.putDoc(d); reload(); });
      }));
      pop.append(menuItem('trash', 'Remover deste tablet', async () => {
        close();
        if (await closeDoc(d)) { reload(); renderTasks(); }
      }));
    }, { align: 'right' });
    el.addEventListener('click', ev => { if (!ev.target.closest('.d-more')) resumeDoc(d.id); });
    el.addEventListener('contextmenu', ev => { ev.preventDefault(); menu(el); });
    $('.d-more', el).onclick = ev => menu(ev.currentTarget);
    list.appendChild(el);
    drawRecentThumb($('.r-thumb', el), d);
  }
  return docs.length + fs.length;
}

function drawRecentThumb(holder, d) {
  const p = d.pages?.[0];
  if (!p) return;
  const c = document.createElement('canvas');
  const s = 56 / p.h;
  c.width = Math.round(p.w * s * 2); c.height = Math.round(p.h * s * 2);
  const ctx = c.getContext('2d');
  ctx.setTransform(s * 2, 0, 0, s * 2, 0, 0);
  if (p.src.t === 'tpl' || p.tpl) drawTemplateCanvas(ctx, p.tpl || DEFAULT_TPL, p.w, p.h);
  else { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, p.w, p.h); }
  for (const o of p.objs || []) drawObj(ctx, o);
  holder.appendChild(c);
}

function menuItem(ic, label, fn, extra = '') {
  const b = h(`<button class="menu-item ${extra}">${icon(ic)}<span>${esc(label)}</span></button>`);
  b.onclick = fn;
  return b;
}

// ============================================================ abrir / criar
function busy(msg) {
  const el = $('#busy');
  if (msg === false) { el.hidden = true; return; }
  el.hidden = false;
  $('#busy-msg').textContent = msg;
}

async function openFromBytes(bytes, { name, source }) {
  busy('Abrindo PDF…');
  try {
    const r = await openPdf(bytes);
    const id = newId();
    cur = { id, name, source, baseBytes: bytes, pages: r.pages, pdf: r.pdf, ocConfig: r.ocConfig, dirty: false };
    await store.putBytes(id, bytes);
    await saveLocal();
    enterEditor();
    if (r.encrypted) toast('Este PDF é protegido; salvar pode não funcionar.', { kind: 'warn', ms: 5000 });
  } catch (e) {
    console.error(e);
    toast('Não foi possível abrir: ' + (e.message || e), { kind: 'err', ms: 6000 });
  } finally { busy(false); }
}

async function resumeDoc(id) {
  if (cur && cur.id !== id) { await saveLocal(); keepLive(cur); if (cur.dirty && cur.source.t === 'drive') syncToDrive(cur); }
  const l = live.get(id);
  if (l) { cur = l; live.delete(id); enterEditor(); return; }
  busy('Abrindo…');
  try {
    const d = await store.getDoc(id);
    const bytes = await store.getBytes(id);
    let pdf = null, ocConfig = null;
    if (bytes) {
      const r = await openPdf(bytes);
      pdf = r.pdf; ocConfig = r.ocConfig;
      for (const p of d.pages) if (p.src.t === 'pdf' && p.src.i >= r.pages.length) p.src = { t: 'tpl' };
    }
    cur = { ...d, baseBytes: bytes || null, pdf, ocConfig };
    enterEditor();
  } catch (e) {
    console.error(e);
    toast('Não foi possível abrir: ' + (e.message || e), { kind: 'err', ms: 6000 });
  } finally { busy(false); }
}

function enterEditor() {
  learn?.hide();
  $('#home').hidden = true;
  $('#editor').hidden = false;
  $('#doc-title').textContent = cur.name;
  if ($('#docs-lbl')) $('#docs-lbl').textContent = cur.name;
  ed.setDoc(cur);
  const v = cur._view;
  if (v) {
    if (!v.fit) { ed.zoom = v.zoom; ed.fitMode = false; ed._relayout(); ed.hooks.onZoom?.(ed.zoomPercent()); }
    ed.viewer.scrollTop = v.top; ed.viewer.scrollLeft = v.left; ed._scheduleRender();
  }
  if (!ed.tool) ed.setTool('pen');
  renderToolbar();
  updateSaveState();
  requestAnimationFrame(() => ed._onResize());
}

async function newNoteDialog(folder = null) {
  const r = await templateDialog({ title: folder ? `Nova nota em “${folder.name}”` : 'Nova nota', forNew: true });
  if (!r) return;
  const pages = Array.from({ length: r.count }, () => templatePage(r.tpl));
  const source = folder && !folder.local ? { t: 'new', parentId: folder.id, parentName: folder.name } : { t: 'new' };
  cur = { id: newId(), name: r.name, source, baseBytes: null, pages, pdf: null, ocConfig: null, dirty: true, folder: folder?.local ? folder.id : null };
  setPref('lastTpl', r.tpl);
  await saveLocal();
  enterEditor();
}

// ============================================================ escolha de modelo
function templateDialog({ title, forNew = false, initial }) {
  const tpl = { ...DEFAULT_TPL, ...(initial || prefs().lastTpl || {}) };
  let name = `Nota ${new Date().toLocaleDateString('pt-BR')}`;
  let count = 1;
  return modal({
    title, wide: true, className: 'tpl-modal',
    build: (b) => {
      b.innerHTML = `
        ${forNew ? `<label class="lbl">Nome<input class="field" id="t-name" value="${esc(name)}"></label>` : ''}
        <div class="lbl">Tipo de folha</div>
        <div class="tpl-grid" id="t-kinds"></div>
        <div class="opt-row">
          <div><div class="lbl">Cor do papel</div><div class="chips" id="t-paper"></div></div>
          <div id="t-sp-wrap"><div class="lbl">Tamanho do quadrado / linha</div><div class="chips" id="t-sp"></div></div>
        </div>
        <div class="opt-row">
          <div><div class="lbl">Orientação</div><div class="chips" id="t-or"></div></div>
          ${forNew ? `<div><div class="lbl">Páginas</div><div class="chips" id="t-count"></div></div>` : ''}
        </div>`;
      const paint = () => {
        const kinds = $('#t-kinds', b); kinds.innerHTML = '';
        for (const k of Object.keys(KINDS)) {
          const t = { ...tpl, kind: k };
          const card = h(`<button class="tpl-card ${tpl.kind === k ? 'on' : ''}"><span class="prev"></span><span>${KINDS[k]}</span></button>`);
          card.onclick = () => { tpl.kind = k; paint(); };
          $('.prev', card).appendChild(tplPreview(t, 92));
          kinds.appendChild(card);
        }
        const pc = $('#t-paper', b); pc.innerHTML = '';
        for (const [k, p] of Object.entries(PAPERS)) {
          const c = h(`<button class="chip swatch-chip ${tpl.paper === k ? 'on' : ''}" title="${esc(p.nome)}"><span class="sw" style="background:${p.bg};border-color:${p.line}"></span>${esc(p.nome.split(' (')[0])}</button>`);
          c.onclick = () => { tpl.paper = k; paint(); };
          pc.appendChild(c);
        }
        const sp = $('#t-sp', b); sp.innerHTML = '';
        $('#t-sp-wrap', b).style.visibility = ['grid', 'lines', 'dots', 'cornell'].includes(tpl.kind) ? 'visible' : 'hidden';
        for (const s of SPACINGS) {
          const c = h(`<button class="chip ${tpl.spacing === s ? 'on' : ''}">${String(s).replace('.', ',')} mm${s === 8.6 ? ' (exemplo)' : ''}</button>`);
          c.onclick = () => { tpl.spacing = s; paint(); };
          sp.appendChild(c);
        }
        const or = $('#t-or', b); or.innerHTML = '';
        for (const [k, l] of [['portrait', 'Retrato (A4 em pé)'], ['landscape', 'Paisagem (A4 deitado)']]) {
          const c = h(`<button class="chip ${tpl.orient === k ? 'on' : ''}">${l}</button>`);
          c.onclick = () => { tpl.orient = k; paint(); };
          or.appendChild(c);
        }
        const cc = $('#t-count', b);
        if (cc) {
          cc.innerHTML = '';
          for (const n of [1, 5, 10, 20]) {
            const c = h(`<button class="chip ${count === n ? 'on' : ''}">${n}</button>`);
            c.onclick = () => { count = n; paint(); };
            cc.appendChild(c);
          }
        }
      };
      paint();
      const ni = $('#t-name', b);
      if (ni) ni.oninput = () => { name = ni.value; };
    },
    actions: [
      { label: 'Cancelar', value: () => null },
      { label: forNew ? 'Criar' : 'Adicionar', primary: true, value: () => ({ tpl: { ...tpl }, name: (name || 'Nota').trim(), count }) },
    ],
  });
}

function tplPreview(tpl, height) {
  const { w, h: hh } = pageSize(tpl);
  const c = document.createElement('canvas');
  const s = height / hh;
  const dpr = Math.min(2, devicePixelRatio || 1);
  c.width = Math.round(w * s * dpr); c.height = Math.round(hh * s * dpr);
  c.style.width = Math.round(w * s) + 'px'; c.style.height = height + 'px';
  const ctx = c.getContext('2d');
  // amplia o desenho do padrão para ficar legível na miniatura
  const zoom = 2.2;
  ctx.setTransform(s * dpr * zoom, 0, 0, s * dpr * zoom, 0, 0);
  drawTemplateCanvas(ctx, tpl, w / zoom + 1, hh / zoom + 1);
  return c;
}

// ============================================================ barra de ferramentas
function buildEditorChrome() {
  const e = $('#editor');
  e.innerHTML = `
    <header class="topbar">
      <div class="tb-group">
        <button class="icon-btn" id="b-home" title="Fechar e voltar ao início">${icon('back')}</button>
        <button class="icon-btn" id="b-undo" title="Desfazer">${icon('undo')}</button>
        <button class="icon-btn" id="b-redo" title="Refazer">${icon('redo')}</button>
      </div>
      <div class="tb-group tools" id="tools"></div>
      <div class="tb-group">
        <button class="icon-btn" id="b-paste" title="Colar (toque na página)">${icon('paste')}</button>
        <button class="icon-btn" id="b-snip" title="Recortar um pedaço da página (vira o item do Colar)">${icon('camera')}</button>
        <button class="icon-btn" id="b-calc" title="Calculadora">${icon('calc')}</button>
      </div>
      <div class="optbar" id="optbar"></div>
      <div class="tb-group tb-right">
        <button class="docs-btn" id="b-docs" title="Documentos abertos">${icon('file', 'sm')}<span id="docs-lbl"></span><span class="dd">▾</span></button>
        <button class="icon-btn" id="b-assist" title="Prever formas (reta, seta, curva, círculo…) ao soltar a caneta">${icon('magic')}</button>
        <button class="icon-btn learn-btn" id="b-learn" title="Modo aprender língua: arraste a caneta sobre uma palavra japonesa do PDF">あ</button>
        <button class="icon-btn lock-btn" id="b-lock" title="Travar (tela cheia, não sai do app sem querer)">${icon('unlock')}</button>
        <button class="icon-btn" id="b-spen" title="Só a S Pen desenha" hidden>${icon('spen')}</button>
        <button class="icon-btn" id="b-pages" title="Páginas" hidden>${icon('pages')}</button>
        <button class="save-btn" id="b-save" title="Salvar">${icon('floppy')}<span id="save-lbl">Salvar</span></button>
        <button class="icon-btn" id="b-more" title="Mais">${icon('more')}</button>
      </div>
    </header>
    <div id="stage">
      <div id="viewer"><div id="sheet"></div></div>
      <canvas id="overlay"></canvas>
      <div id="selmenu" class="selmenu" hidden></div>
      <button class="fab" id="b-addpage" title="Adicionar página">${icon('plus')}</button>
      <aside id="pagepanel" class="pagepanel" hidden></aside>
    </div>
    <footer class="statusbar">
      <button class="sb-panel sb-title" id="b-title" title="Renomear"><span id="doc-src"></span><span id="doc-title"></span></button>
      <span class="sb-panel sb-grow" id="st-save">Pronto</span>
      <button class="sb-panel" id="pageind" title="Páginas">1 / 1</button>
      <button class="sb-panel" id="b-fitw" title="Ajustar à largura"><span id="zoomind">100%</span></button>
    </footer>`;
  $('#b-fitw').onclick = () => ed.fitWidth();

  const tools = $('#tools');
  for (const [id, ic, label] of TOOLS) {
    const b = h(`<button class="tool" data-tool="${id}" title="${label}">${icon(ic)}<span class="tool-dot"></span></button>`);
    b.onclick = () => {
      if (ed.learn) { ed.setLearn(false); learn.hide(); }
      if (ed.tool === id && id === 'shape') return shapeMenu(b);
      ed.setTool(id);
    };
    tools.appendChild(b);
  }
  $('#b-home').onclick = leaveEditor;
  $('#b-title').onclick = renameDoc;
  $('#b-undo').onclick = () => ed.undo();
  $('#b-redo').onclick = () => ed.redo();
  $('#b-paste').onclick = () => {
    if (!ed.clip) return toast('Nada copiado ainda. Selecione com o laço e toque em Copiar.');
    ed.setTool('paste', { stamp: ed.clip });
  };
  $('#b-snip').onclick = () => { if (ed.snipping) ed.cancelSnip(); else ed.startSnip(); renderToolbar(); };
  $('#b-calc').onclick = () => { calc = calc || new Calculator($('#stage')); calc.toggle(); };
  $('#b-spen').onclick = () => {
    ed.setPenOnly(!ed.penOnly);
    toast(ed.penOnly ? 'Só a S Pen desenha. Dedo: rolar e zoom.' : 'Dedo também desenha. Dois dedos: rolar e zoom.');
  };
  $('#b-pages').onclick = togglePagePanel;
  $('#pageind').onclick = togglePagePanel;
  $('#b-lock').onclick = toggleLock;
  $('#b-docs').onclick = ev => docsMenu(ev.currentTarget);
  $('#b-assist').onclick = () => ed.setShapeAssist(!ed.shapeAssist);
  $('#b-learn').onclick = () => { ed.setLearn(!ed.learn); if (!ed.learn) learn.hide(); renderToolbar(); };
  $('#b-save').onclick = () => saveDoc();
  $('#b-more').onclick = ev => moreMenu(ev.currentTarget);
  $('#b-addpage').onclick = () => addPageDialog();

  const sm = $('#selmenu');
  const smBtn = (ic, label, fn) => { const b = h(`<button title="${label}">${icon(ic)}<span>${label}</span></button>`); b.onclick = fn; sm.appendChild(b); };
  smBtn('copy', 'Copiar', () => { ed.copySelection(); renderToolbar(); toast('Copiado', { ms: 1200 }); });
  smBtn('cut', 'Recortar', () => { ed.cutSelection(); renderToolbar(); });
  smBtn('dup', 'Duplicar', () => ed.duplicateSelection());
  smBtn('palette', 'Cor', ev => colorPop(ev.currentTarget, c => ed.recolorSelection(c)));
  smBtn('stamp', 'Carimbo', saveSelectionAsStamp);
  smBtn('trash', 'Excluir', () => ed.deleteSelection());
}

function renderToolbar() {
  if (!ed) return;
  for (const b of $$('#tools .tool')) {
    const t = b.dataset.tool;
    b.classList.toggle('on', !ed.learn && ed.tool === t);
    const dot = $('.tool-dot', b);
    const c = ed.cfg[t]?.color;
    dot.style.background = c || 'transparent';
    dot.style.display = c ? '' : 'none';
    if (t === 'shape') b.innerHTML = icon(ed.cfg.shape.kind) + b.innerHTML.replace(/^<svg[\s\S]*?<\/svg>/, '');
  }
  $('#b-paste').classList.toggle('on', ed.tool === 'paste');
  $('#b-paste').disabled = !ed.clip;
  $('#b-spen').classList.toggle('on', ed.penOnly);
  renderOptbar();
}

function renderOptbar() {
  const ob = $('#optbar');
  const t = ed.tool;
  if (colorEd && (colorEd.t !== t || t === 'eraser' || t === 'lasso' || t === 'paste' || ed.learn)) closeColorEd(true);
  ob.innerHTML = '';
  $('#b-learn')?.classList.toggle('on', !!ed.learn);
  $('#b-assist')?.classList.toggle('on', !!ed.shapeAssist);
  $('#b-snip')?.classList.toggle('on', !!ed.snipping);
  if (ed.learn) {
    return;
  }
  if (t === 'paste') {
    return;
  }
  if (t === 'lasso') {
    if (ed.clip) { const b = h(`<button class="chip">${icon('paste', 'sm')} Colar</button>`); b.onclick = () => ed.pasteCenter(); ob.appendChild(b); }
    return;
  }
  const cfg = ed.cfg[t];
  if (t !== 'eraser') {
    const sw = h('<div class="swatches"></div>');
    const colors = palette(t), cur = cfg.color.toLowerCase();
    colors.forEach((c, i) => {
      const b = h(`<button class="swatch ${cur === c.toLowerCase() ? 'on' : ''}" style="--c:${c}" data-i="${i}"></button>`);
      b.onclick = () => { ed.setCfg(t, { color: c }); renderToolbar(); if (colorEd) openColorEd(t); };
      sw.appendChild(b);
    });
    const edit = h(`<button class="swatch edit ${colorEd ? 'on' : ''}" title="Editar a cor selecionada">${icon('palette', 'sm')}</button>`);
    edit.onclick = () => { if (colorEd) closeColorEd(); else openColorEd(t); };
    sw.appendChild(edit);
    ob.appendChild(sw);
  }

  const sizes = h('<div class="sizes"></div>');
  for (const s of SIZES[t]) {
    const dpx = Math.min(24, t === 'marker' ? 3 + s * 0.7 : t === 'eraser' ? 3 + s * 0.45 : 1.5 + s * 2.7);
    const vis = t === 'text' ? `<span class="aa" style="font-size:${8 + s / 2.2}px">A</span>` : `<span class="dot" style="width:${dpx}px;height:${dpx}px"></span>`;
    const b = h(`<button class="size ${Math.abs(cfg.size - s) < 0.01 ? 'on' : ''}" title="${String(s).replace('.', ',')}">${vis}</button>`);
    b.onclick = () => { ed.setCfg(t, { size: s }); renderOptbar(); };
    sizes.appendChild(b);
  }
  ob.appendChild(sizes);

  if (t === 'shape') {
    const sh = h('<div class="shapes"></div>');
    for (const [k, l] of SHAPES) {
      const b = h(`<button class="size ${cfg.kind === k ? 'on' : ''}" title="${l}">${icon(k)}</button>`);
      b.onclick = () => { ed.setCfg('shape', { kind: k }); renderToolbar(); };
      sh.appendChild(b);
    }
    const fill = h(`<button class="chip ${cfg.fill ? 'on' : ''}">Preencher</button>`);
    fill.onclick = () => { ed.setCfg('shape', { fill: cfg.fill ? null : cfg.color }); renderOptbar(); };
    sh.appendChild(fill);
    ob.appendChild(sh);
  }
}

// ---------- editar cor: faixa logo abaixo da barra, muda a cor do quadradinho selecionado ----------
let colorEd = null;
const hex2hsl = hex => {
  const n = parseInt(hex.slice(1), 16), r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  let hh = 0, ss = 0;
  if (d) {
    ss = d / (1 - Math.abs(2 * l - 1));
    hh = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    hh = (hh * 60 + 360) % 360;
  }
  return [Math.round(hh), Math.round(ss * 100), Math.round(l * 100)];
};
const hsl2hex = (hh, ss, ll) => {
  ss /= 100; ll /= 100;
  const k = n => (n + hh / 30) % 12, a = ss * Math.min(ll, 1 - ll);
  const f = n => Math.round(255 * (ll - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))));
  return '#' + [f(0), f(8), f(4)].map(x => x.toString(16).padStart(2, '0')).join('');
};

function openColorEd(t) {
  closeColorEd(true);
  const cols = palette(t);
  let slot = cols.findIndex(c => c.toLowerCase() === ed.cfg[t].color.toLowerCase());
  const el = h(`<div class="colorbar">
    <div class="cb-grid"></div>
    <div class="cb-now"><span></span></div>
    <div class="cb-sl">
      <label>Matiz<input type="range" min="0" max="359" data-k="0"></label>
      <label>Sat<input type="range" min="0" max="100" data-k="1"></label>
      <label>Lum<input type="range" min="0" max="100" data-k="2"></label>
    </div>
    <button class="cb-x" title="Fechar">×</button></div>`);
  const grid = $('.cb-grid', el), now = $('.cb-now span', el), sl = $$('.cb-sl input', el);
  let hsl = hex2hsl(ed.cfg[t].color);
  const paintSliders = () => {
    sl.forEach((r, k) => { r.value = hsl[k]; });
    sl[0].style.background = `linear-gradient(90deg, ${[0, 60, 120, 180, 240, 300, 359].map(x => hsl2hex(x, 100, 50)).join(',')})`;
    sl[1].style.background = `linear-gradient(90deg, ${hsl2hex(hsl[0], 0, hsl[2])}, ${hsl2hex(hsl[0], 100, hsl[2])})`;
    sl[2].style.background = `linear-gradient(90deg, #000, ${hsl2hex(hsl[0], hsl[1], 50)}, #fff)`;
  };
  const apply = (c, fromSliders) => {
    now.style.background = c;
    if (!fromSliders) { hsl = hex2hsl(c); }
    paintSliders();
    ed.setCfg(t, { color: c });
    if (slot >= 0) {
      const list = palette(t); list[slot] = c; setPalette(t, list);
      const b = $(`#optbar .swatch[data-i="${slot}"]`); if (b) b.style.setProperty('--c', c);
    }
    $$('.cb-grid button', el).forEach(b => b.classList.toggle('on', b.dataset.c === c.toLowerCase()));
  };
  for (const c of PAINT) {
    const b = h(`<button class="swatch" style="--c:${c}" data-c="${c}"></button>`);
    b.onclick = () => apply(c);
    grid.appendChild(b);
  }
  sl.forEach(r => { r.oninput = () => { hsl[+r.dataset.k] = +r.value; apply(hsl2hex(...hsl), true); }; });
  $('.cb-x', el).onclick = () => closeColorEd();
  el.addEventListener('pointerdown', e => e.stopPropagation());
  $('#stage').appendChild(el);
  // alinha com as cores da barra (sem sair da tela)
  const sr = $('#stage').getBoundingClientRect(), wr = $('#optbar .swatches')?.getBoundingClientRect();
  if (wr) el.style.left = Math.max(2, Math.min(sr.width - el.offsetWidth - 2, wr.left - sr.left)) + 'px';
  now.style.background = ed.cfg[t].color;
  paintSliders();
  $$('.cb-grid button', el).forEach(b => b.classList.toggle('on', b.dataset.c === ed.cfg[t].color.toLowerCase()));
  colorEd = { t, el };
  $('#optbar .swatch.edit')?.classList.add('on');
}
function closeColorEd(quiet) {
  if (!colorEd) return;
  colorEd.el.remove(); colorEd = null;
  if (!quiet) $('#optbar .swatch.edit')?.classList.remove('on');
}

function shapeMenu(anchor) {
  popover(anchor, (pop, close) => {
    for (const [k, l] of SHAPES) pop.append(menuItem(k, l, () => { ed.setCfg('shape', { kind: k }); close(); renderToolbar(); }, ed.cfg.shape.kind === k ? 'on' : ''));
  });
}

function colorPop(anchor, fn) {
  popover(anchor, (pop, close) => {
    const sw = h('<div class="swatches pad"></div>');
    for (const c of [...COLORS, ...MARKER_COLORS]) {
      const b = h(`<button class="swatch" style="--c:${c}"></button>`);
      b.onclick = () => { fn(c); close(); };
      sw.appendChild(b);
    }
    pop.appendChild(sw);
  });
}

// ============================================================ carimbos (itens reutilizáveis)
async function getStamps() { return (await store.get('stamps')) || []; }

async function saveSelectionAsStamp() {
  const s = ed.selectionAsStamp();
  if (!s) return;
  const name = await promptBox('Salvar como carimbo', 'Item', { ok: 'Salvar', placeholder: 'Nome (ex.: resistor, capacitor)' });
  if (name == null) return;
  const list = await getStamps();
  list.unshift({ id: newId(), name: name || 'Item', ...s });
  await store.set('stamps', list.slice(0, 60));
  toast('Carimbo salvo. Abra pelo botão de carimbos.');
}

async function stampsMenu(anchor) {
  const list = await getStamps();
  popover(anchor, (pop, close) => {
    pop.classList.add('stamps-pop');
    pop.innerHTML = `<div class="pop-title">Carimbos</div>`;
    if (!list.length) pop.appendChild(h('<p class="muted small pad">Selecione algo com o laço e toque em “Carimbo” para guardar aqui. Depois é só tocar para colar quantas vezes quiser — em qualquer documento.</p>'));
    const grid = h('<div class="stamp-grid"></div>');
    for (const s of list) {
      const b = h(`<div class="stamp"><button class="st-use"><span class="st-prev"></span><small>${esc(s.name)}</small></button><button class="st-del" title="Excluir">${icon('x', 'sm')}</button></div>`);
      $('.st-prev', b).appendChild(stampThumb(s));
      $('.st-use', b).onclick = () => { close(); ed.setTool('paste', { stamp: s });  };
      $('.st-del', b).onclick = async ev => {
        ev.stopPropagation();
        const all = (await getStamps()).filter(x => x.id !== s.id);
        await store.set('stamps', all); b.remove();
      };
      grid.appendChild(b);
    }
    pop.appendChild(grid);
  }, { align: 'right' });
}

function stampThumb(s) {
  const c = document.createElement('canvas');
  const box = 64, dpr = 2;
  const sc = Math.min(box / Math.max(1, s.w), box / Math.max(1, s.h), 3);
  c.width = box * dpr; c.height = box * dpr;
  c.style.width = box + 'px'; c.style.height = box + 'px';
  const ctx = c.getContext('2d');
  ctx.setTransform(sc * dpr, 0, 0, sc * dpr, (box - s.w * sc) / 2 * dpr, (box - s.h * sc) / 2 * dpr);
  for (const o of s.objs) drawObj(ctx, o);
  return c;
}

// ============================================================ páginas
async function addPageDialog() {
  const i = ed.currentPageIndex();
  const p = ed.pages[i];
  const r = await templateDialog({ title: 'Adicionar página', initial: p?.tpl || prefs().lastTpl });
  if (!r) return;
  setPref('lastTpl', r.tpl);
  ed.insertPage(templatePage(r.tpl), i + 1);
  ed.scrollToPage(i + 1, true);
  if (!$('#pagepanel').hidden) renderPagePanel();
}

function togglePagePanel() {
  const pp = $('#pagepanel');
  pp.hidden = !pp.hidden;
  $('#b-pages').classList.toggle('on', !pp.hidden);
  if (!pp.hidden) renderPagePanel();
}

let thumbObs;
function renderPagePanel() {
  const pp = $('#pagepanel');
  const curI = ed.currentPageIndex();
  pp.innerHTML = `<div class="pp-head"><b>Páginas</b><span class="muted">${ed.pages.length}</span><button class="icon-btn" id="pp-close">${icon('x')}</button></div>
    <div class="pp-actions">
      <button class="chip" id="pp-add">${icon('plus', 'sm')} Nova</button>
      <button class="chip" id="pp-dup">${icon('dup', 'sm')} Duplicar</button>
      <button class="chip" id="pp-up">${icon('up', 'sm')}</button>
      <button class="chip" id="pp-down">${icon('down', 'sm')}</button>
      <button class="chip danger" id="pp-del">${icon('trash', 'sm')}</button>
    </div>
    <div class="pp-list" id="pp-list"></div>`;
  $('#pp-close').onclick = togglePagePanel;
  $('#pp-add').onclick = addPageDialog;
  $('#pp-dup').onclick = () => { const i = ed.currentPageIndex(); ed.duplicatePage(i); ed.scrollToPage(i + 1); renderPagePanel(); };
  $('#pp-up').onclick = () => { const i = ed.currentPageIndex(); ed.movePage(i, -1); ed.scrollToPage(Math.max(0, i - 1)); renderPagePanel(); };
  $('#pp-down').onclick = () => { const i = ed.currentPageIndex(); ed.movePage(i, 1); ed.scrollToPage(Math.min(ed.pages.length - 1, i + 1)); renderPagePanel(); };
  $('#pp-del').onclick = async () => {
    const i = ed.currentPageIndex();
    if (ed.pages.length <= 1) return toast('O documento precisa de pelo menos uma página.');
    if (!(await confirmBox('Excluir página?', `A página ${i + 1} será removida (dá para desfazer).`, { ok: 'Excluir', danger: true }))) return;
    ed.deletePage(i); renderPagePanel();
  };
  const list = $('#pp-list');
  thumbObs?.disconnect();
  thumbObs = new IntersectionObserver(ents => {
    for (const en of ents) if (en.isIntersecting) { thumbObs.unobserve(en.target); drawThumb(en.target); }
  }, { root: list, rootMargin: '200px' });
  ed.pages.forEach((p, i) => {
    const item = h(`<button class="pp-item ${i === curI ? 'on' : ''}"><span class="pp-thumb" style="aspect-ratio:${p.w}/${p.h}"></span><small>${i + 1}</small></button>`);
    item.onclick = () => { ed.scrollToPage(i); $$('.pp-item', list).forEach(x => x.classList.remove('on')); item.classList.add('on'); };
    item._page = p;
    list.appendChild(item);
    thumbObs.observe(item);
  });
  $('.pp-item.on', list)?.scrollIntoView({ block: 'center' });
}

async function drawThumb(item) {
  const p = item._page;
  const holder = $('.pp-thumb', item);
  const W = 150, s = W / p.w;
  const c = document.createElement('canvas');
  c.width = Math.round(p.w * s * 1.5); c.height = Math.round(p.h * s * 1.5);
  const ctx = c.getContext('2d');
  const k = c.width / p.w;
  try {
    if (p.src.t === 'tpl') { ctx.setTransform(k, 0, 0, k, 0, 0); drawTemplateCanvas(ctx, p.tpl, p.w, p.h); }
    else {
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      const pg = await cur.pdf.getPage(p.src.i + 1);
      const params = { canvasContext: ctx, viewport: pg.getViewport({ scale: k }) };
      if (cur.ocConfig) params.optionalContentConfigPromise = Promise.resolve(cur.ocConfig);
      await pg.render(params).promise;
    }
    ctx.setTransform(k, 0, 0, k, 0, 0);
    for (const o of p.objs) drawObj(ctx, o);
  } catch {}
  holder.appendChild(c);
}

// ============================================================ menus
function moreMenu(anchor) {
  popover(anchor, (pop, close) => {
    pop.append(
      menuItem('spen', ed.penOnly ? 'Dedo também desenha' : 'Só a S Pen desenha', () => { close(); $('#b-spen').click(); }),
      menuItem('stamp', 'Carimbos…', () => { close(); stampsMenu($('#b-more')); }),
      menuItem('pages', 'Páginas', () => { close(); togglePagePanel(); }),
      menuItem('fit', 'Ajustar à largura', () => { close(); ed.fitWidth(); }),
      menuItem('plus', 'Adicionar página', () => { close(); addPageDialog(); }),
      menuItem('trash', 'Limpar anotações desta página', async () => {
        close();
        if (await confirmBox('Limpar página?', 'Remove tudo o que você escreveu nesta página (dá para desfazer).', { ok: 'Limpar', danger: true })) ed.clearPage(ed.currentPageIndex());
      }),
      h('<hr>'),
      menuItem('drive', cur.source.t === 'drive' ? 'Salvar cópia no Drive…' : 'Salvar no Drive…', () => { close(); saveToDriveAs(); }),
      menuItem('download', 'Baixar PDF no tablet', () => { close(); downloadPdf(); }),
    );
    if (navigator.canShare) pop.append(menuItem('drive', 'Enviar ao app Drive…', () => { close(); sendToDriveApp(); }));
    if (navigator.canShare) pop.append(menuItem('upload', 'Compartilhar PDF…', () => { close(); sharePdf(); }));
    pop.append(h('<hr>'), menuItem('settings', 'Configurações', () => { close(); openSettings(); }));
  }, { align: 'right' });
}

async function renameDoc() {
  const n = await promptBox('Nome do documento', cur.name, { ok: 'Renomear' });
  if (!n) return;
  cur.name = n;
  $('#doc-title').textContent = n; if ($('#docs-lbl')) $('#docs-lbl').textContent = n;
  if (cur.source.t === 'drive') cur.renamePending = true;
  cur.dirty = true; updateSaveState(); scheduleAutosave();
}

// Lista de documentos abertos/recentes na barra: troca rápida e × para fechar.
async function docsMenu(anchor) {
  if (cur) await saveLocal();
  const docs = await store.listDocs().catch(() => []);
  popover(anchor, (pop, close) => {
    pop.classList.add('docs-pop');
    pop.appendChild(h(`<div class="docs-head">Documentos (${docs.length})</div>`));
    if (!docs.length) pop.appendChild(h('<p class="pad muted">Nenhum.</p>'));
    for (const d of docs) {
      const on = cur && d.id === cur.id;
      const src = d.source?.t === 'drive' ? icon('drive', 'sm') : d.source?.t === 'local' ? icon('folder', 'sm') : icon('file', 'sm');
      const row = h(`<div class="docs-row ${on ? 'on' : ''}"><button class="docs-open">${src}<span class="docs-name">${esc(d.name)}</span>${d.dirty ? '<span class="docs-dirty" title="Não enviado ao Drive">●</span>' : ''}</button><button class="docs-x" title="Fechar">×</button></div>`);
      $('.docs-open', row).onclick = async () => { close(); if (!on) { await saveLocal(); resumeDoc(d.id); } };
      $('.docs-x', row).onclick = async () => {
        if (on) await saveLocal();
        if (!(await closeDoc(d))) return;
        row.remove();
        if (on) {
          cur = null;
          const rest = docs.filter(x => x.id !== d.id);
          close();
          if (rest.length) resumeDoc(rest[0].id); else showHome();
        }
        docs.splice(docs.indexOf(d), 1);
        $('.docs-head', pop).textContent = `Documentos (${docs.length})`;
      };
      pop.appendChild(row);
    }
  }, { align: 'right' });
}

async function leaveEditor() {
  showHome();
}

// ============================================================ salvar
function updateSaveState() {
  const b = $('#b-save'), l = $('#save-lbl');
  if (!cur || !b) return;
  const src = cur.source.t;
  $('#doc-src').innerHTML = src === 'drive' ? icon('drive', 'sm') : src === 'local' ? icon('folder', 'sm') : icon('file', 'sm');
  b.classList.toggle('dirty', !!cur.dirty);
  b.classList.toggle('busy', saving);
  l.textContent = saving ? 'Salvando…' : cur.dirty ? (src === 'drive' ? 'Salvar' : 'Salvar…') : (src === 'drive' ? 'No Drive' : 'Salvo');
  const st = $('#st-save');
  if (st) st.textContent = saving ? 'Salvando… aguarde' : cur.dirty ? (src === 'drive' ? 'Não enviado ao Drive (guardado no tablet)' : 'Guardado no tablet') : (src === 'drive' ? 'Salvo no Drive' : 'Pronto');
  b.title = src === 'drive' ? 'Salvar no Google Drive (substitui o arquivo; o Drive guarda versões anteriores)' : 'Salvar no Google Drive ou baixar';
}

// Guarda no tablet quando você para de escrever (nunca no meio de um traço, para não engasgar a caneta)
function scheduleAutosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    if (ed.gesture) return scheduleAutosave();
    (window.requestIdleCallback || (f => setTimeout(f, 0)))(() => { if (ed.gesture) scheduleAutosave(); else saveLocal(); }, { timeout: 4000 });
  }, 2000);
}

async function saveLocal(doc = cur) {
  if (!doc) return;
  if (doc === cur) clearTimeout(autosaveTimer);
  const rec = {
    id: doc.id, name: doc.name, source: doc.source, dirty: !!doc.dirty, renamePending: !!doc.renamePending, folder: doc.folder || null,
    pages: doc.pages.map(p => ({ id: p.id, w: p.w, h: p.h, m: p.m, src: p.src, tpl: p.tpl, objs: p.objs })),
    pageCount: doc.pages.length, updatedAt: Date.now(),
  };
  try { await store.putDoc(rec); } catch (e) { console.warn('rascunho não salvo', e); }
}

async function build() {
  return buildPdf(cur.baseBytes, cur.pages, { title: cur.name });
}

// Depois de gravar, o PDF salvo passa a ser a nova base do documento
async function adoptSaved(bytes) {
  cur.pages.forEach((p, k) => { p.src = { t: 'pdf', i: k }; });
  const r = await openPdf(bytes);
  cur.baseBytes = bytes;
  cur.pdf?.destroy?.();
  cur.pdf = r.pdf; cur.ocConfig = r.ocConfig;
  ed.undoStack = ed.undoStack.filter(a => a.kind !== 'pages');
  ed.redoStack = ed.redoStack.filter(a => a.kind !== 'pages');
  ed.hooks.onHistory();
  ed.refreshAll();
  await store.putBytes(cur.id, bytes);
}

async function saveDoc() {
  if (!cur || saving) return false;
  if (cur.source.t === 'new' && cur.source.parentId && drive.isConfigured()) {
    return saveToDriveAs({ id: cur.source.parentId, name: cur.source.parentName || 'pasta' });
  }
  if (cur.source.t !== 'drive') {
    const api = drive.isConfigured();
    const v = await modal({
      title: 'Salvar',
      build: b => { b.innerHTML = '<p class="muted">Onde salvar?</p>'; },
      actions: [
        { label: 'Baixar no tablet', value: () => 'down' },
        ...(navigator.canShare ? [{ label: 'Enviar ao app Drive', primary: !api, value: () => 'app' }] : []),
        ...(api ? [{ label: 'Salvar no Google Drive', primary: true, value: () => 'drive' }] : []),
      ],
    });
    if (v === 'drive') return saveToDriveAs();
    if (v === 'down') return downloadPdf();
    if (v === 'app') return sendToDriveApp();
    return false;
  }
  saving = true; updateSaveState();
  try {
    await drive.signIn();
    const meta = await drive.getMeta(cur.source.fileId);
    if (cur.source.modifiedTime && meta.modifiedTime !== cur.source.modifiedTime) {
      saving = false; updateSaveState();
      const v = await modal({
        title: 'O arquivo mudou no Drive',
        build: b => { b.innerHTML = `<p class="muted">“${esc(meta.name)}” foi alterado em outro lugar depois que você abriu. Substituir mesmo assim? (O Drive guarda a versão anterior em “Gerenciar versões”.)</p>`; },
        actions: [{ label: 'Cancelar', value: () => null }, { label: 'Salvar como cópia', value: () => 'copy' }, { label: 'Substituir', primary: true, value: () => 'over' }],
      });
      if (v === 'copy') return saveToDriveAs();
      if (v !== 'over') return false;
      saving = true; updateSaveState();
    }
    busy('Gerando PDF…');
    const bytes = await build();
    busy('Enviando para o Drive…');
    let res = await drive.updateFile(cur.source.fileId, bytes);
    if (cur.renamePending) {
      res = await renameOnDrive(cur.source.fileId, cur.name);
      cur.renamePending = false;
    }
    cur.source = { ...cur.source, modifiedTime: res.modifiedTime };
    await adoptSaved(bytes);
    cur.dirty = false;
    await saveLocal();
    toast('Salvo no Google Drive', { kind: 'ok' });
    return true;
  } catch (e) {
    console.error(e);
    toast('Não foi possível salvar no Drive: ' + (e.message || e) + ' — suas alterações estão guardadas no tablet.', { kind: 'err', ms: 7000 });
    return false;
  } finally { saving = false; busy(false); updateSaveState(); }
}

// Envia ao Drive um documento que já não está na tela (ao voltar para a área de trabalho).
const syncing = new Map();     // id -> envio em andamento
async function syncToDrive(d) {
  if (syncing.has(d.id)) { const ok = await syncing.get(d.id); if (!d.dirty) return ok; }
  if (!drive.isConfigured() || !drive.isSignedIn()) return false;
  const job = syncNow(d);
  syncing.set(d.id, job);
  return job;
}

async function syncNow(d) {
  const rev = d._rev || 0;
  try {
    const meta = await drive.getMeta(d.source.fileId);
    if (d.source.modifiedTime && meta.modifiedTime !== d.source.modifiedTime) {
      toast(`“${d.name}” mudou no Drive: abra para escolher a versão.`, { kind: 'warn', ms: 6000 });
      return false;
    }
    toast(`Enviando “${d.name}” ao Drive…`, { ms: 0 });
    const bytes = await buildPdf(d.baseBytes, d.pages, { title: d.name });
    let res = await drive.updateFile(d.source.fileId, bytes);
    if (d.renamePending) { res = await renameOnDrive(d.source.fileId, d.name); d.renamePending = false; }
    // o arquivo salvo vira a nova base deste documento
    d.pages.forEach((p, k) => { p.src = { t: 'pdf', i: k }; });
    const r = await openPdf(bytes);
    try { d.pdf?.destroy?.(); } catch {}
    d.baseBytes = bytes; d.pdf = r.pdf; d.ocConfig = r.ocConfig;
    d.source = { ...d.source, modifiedTime: res.modifiedTime };
    d.dirty = (d._rev || 0) !== rev;          // escreveu mais enquanto enviava? continua marcado
    await store.putBytes(d.id, bytes);
    await saveLocal(d);
    if (ed.doc === d) { ed.refreshAll(); updateSaveState(); }
    toast(`“${d.name}” salvo no Drive`, { kind: 'ok' });
    renderTasks();
    return true;
  } catch (e) {
    toast(`Não foi possível enviar “${d.name}”: ${e.message || e} (continua guardado no tablet)`, { kind: 'err', ms: 6000 });
    return false;
  } finally { syncing.delete(d.id); }
}

async function renameOnDrive(id, name) {
  const t = await drive.signIn();
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?supportsAllDrives=true&fields=id,name,modifiedTime,parents`, {
    method: 'PATCH', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: name.endsWith('.pdf') ? name : name + '.pdf' }),
  });
  return r.json();
}

async function saveToDriveAs(folder = null) {
  if (!drive.isConfigured()) { toast('Configure o Google Drive primeiro.'); openSettings(); return false; }
  if (!folder) folder = await driveBrowser({ mode: 'folder', startFolder: cur.source.parentId || prefs().lastFolder || 'root' });
  if (!folder) return false;
  const name = await promptBox(`Salvar em “${folder.name}” com o nome`, cur.name, { ok: 'Salvar' });
  if (!name) return false;
  saving = true; updateSaveState();
  try {
    busy('Gerando PDF…');
    const bytes = await build();
    busy('Enviando para o Drive…');
    const res = await drive.createFile(name.endsWith('.pdf') ? name : name + '.pdf', folder.id, bytes);
    setPref('lastFolder', folder.id);
    cur.name = name.replace(/\.pdf$/i, '');
    $('#doc-title').textContent = cur.name;
  if ($('#docs-lbl')) $('#docs-lbl').textContent = cur.name;
    cur.source = { t: 'drive', fileId: res.id, parentId: folder.id, modifiedTime: res.modifiedTime };
    cur.renamePending = false;
    await adoptSaved(bytes);
    cur.dirty = false;
    await saveLocal();
    toast(`Salvo em “${folder.name}” no Drive`, { kind: 'ok' });
    return true;
  } catch (e) {
    console.error(e);
    toast('Não foi possível salvar no Drive: ' + (e.message || e), { kind: 'err', ms: 7000 });
    return false;
  } finally { saving = false; busy(false); updateSaveState(); }
}

async function pdfBlob() {
  busy('Gerando PDF…');
  try { return new Blob([await build()], { type: 'application/pdf' }); } finally { busy(false); }
}

async function downloadPdf() {
  try {
    const blob = await pdfBlob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = (cur.name || 'nota') + '.pdf';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    if (cur.source.t !== 'drive') { cur.dirty = false; updateSaveState(); saveLocal(); }
    toast('PDF baixado (pasta Downloads).', { kind: 'ok' });
    return true;
  } catch (e) { toast('Erro ao gerar PDF: ' + e.message, { kind: 'err' }); return false; }
}

// Sem Google Cloud: gera o PDF e entrega ao app do Google Drive pela folha de compartilhamento do Android.
// (O Android só deixa abrir a lista de apps logo após um toque, então o PDF é gerado antes e o toque em "Enviar" abre a lista.)
async function sendToDriveApp() {
  let file;
  try {
    busy('Gerando PDF…');
    file = new File([await build()], (cur.name || 'nota') + '.pdf', { type: 'application/pdf' });
  } catch (e) { toast('Erro ao gerar PDF: ' + e.message, { kind: 'err' }); return false; }
  finally { busy(false); }
  if (!navigator.canShare?.({ files: [file] })) { toast('Este navegador não envia arquivos para outros apps. Use “Baixar no tablet”.', { kind: 'err' }); return false; }
  let sent = null;
  const v = await modal({
    title: 'Enviar ao Google Drive',
    build: b => { b.innerHTML = '<p>Toque em <b>Enviar</b> e escolha <b>Drive</b>.</p>'; },
    actions: [
      { label: 'Cancelar', value: () => null },
      { label: 'Enviar', primary: true, value: () => { sent = navigator.share({ files: [file], title: cur.name }); return 'go'; } },
    ],
  });
  if (v !== 'go' || !sent) return false;
  try {
    await sent;
    if (cur.source.t !== 'drive') { cur.dirty = false; updateSaveState(); saveLocal(); }
    toast('Enviado. Confira no app do Drive.', { kind: 'ok' });
    return true;
  } catch (e) { if (e.name !== 'AbortError') toast('Não foi possível enviar: ' + e.message, { kind: 'err' }); return false; }
}

async function sharePdf() {
  try {
    const blob = await pdfBlob();
    const file = new File([blob], (cur.name || 'nota') + '.pdf', { type: 'application/pdf' });
    if (navigator.canShare({ files: [file] })) await navigator.share({ files: [file], title: cur.name });
  } catch (e) { if (e.name !== 'AbortError') toast('Não foi possível compartilhar: ' + e.message, { kind: 'err' }); }
}

// ============================================================ Google Drive
async function driveOpenDialog() {
  const f = await driveBrowser({ mode: 'open' });
  if (f) openDriveFile(f);
}

async function openDriveFile(f) {
  // já está aberto/guardado no tablet? então abre na hora, sem baixar
  const docs = await store.listDocs().catch(() => []);
  const local = docs.find(d => d.source?.t === 'drive' && d.source.fileId === f.id);
  if (local) {
    const changed = f.modifiedTime && local.source.modifiedTime && f.modifiedTime !== local.source.modifiedTime;
    if (!changed) return resumeDoc(local.id);
    if (local.dirty) {
      const v = await modal({
        title: 'O arquivo mudou no Drive',
        build: b => { b.innerHTML = `<p class="muted">“${esc(local.name)}” foi alterado em outro lugar e você também tem alterações neste tablet.</p>`; },
        actions: [{ label: 'Abrir a minha versão', value: () => 'mine' }, { label: 'Baixar a do Drive', primary: true, value: () => 'drive' }],
      });
      if (v === 'mine') return resumeDoc(local.id);
      if (v !== 'drive') return;
    }
    live.delete(local.id);
    await store.deleteDoc(local.id);
  }
  busy('Baixando do Drive…');
  try {
    const bytes = await drive.download(f.id, (got, total) => busy(`Baixando do Drive… ${total ? Math.round(got / total * 100) + '%' : fmtSize(got)}`));
    busy(false);
    await openFromBytes(bytes, { name: f.name.replace(/\.pdf$/i, ''), source: { t: 'drive', fileId: f.id, parentId: f.parents?.[0], modifiedTime: f.modifiedTime } });
  } catch (e) {
    busy(false);
    toast('Erro ao abrir do Drive: ' + (e.message || e), { kind: 'err', ms: 6000 });
  }
}

function driveBrowser({ mode, startFolder, title, button }) {
  return modal({
    title: title || (mode === 'open' ? 'Abrir do Google Drive' : 'Salvar em…'), wide: true, className: 'drive-modal',
    build: (b, close, foot) => {
      const ex = driveExplorer(b, {
        mode, startFolder,
        on: { openFile: f => close(f), configure: () => { close(null); openSettings(); } },
      });
      if (mode === 'folder') {
        foot.innerHTML = '';
        const cancel = h('<button class="btn">Cancelar</button>');
        const here = h(`<button class="btn primary">${esc(button || 'Salvar nesta pasta')}</button>`);
        cancel.onclick = () => close(null);
        here.onclick = () => close(ex.current());
        foot.append(cancel, here);
      } else foot.remove();
    },
  });
}

// ============================================================ configurações
function openSettings() {
  modal({
    title: 'Configurações', wide: true,
    build: (b, close) => {
      const p = prefs();
      b.innerHTML = `
        <h4>Google Drive</h4>
        <div class="row gap">
          <button class="btn" id="s-test">${icon('drive', 'sm')} Entrar / testar</button>
          <button class="btn" id="s-out">${icon('logout', 'sm')} Sair da conta Google</button>
        </div>
        <details class="adv"><summary>Avançado</summary>
          <label class="lbl">ID do cliente OAuth (vazio = padrão do app)<input class="field mono" id="s-cid" value="${esc(p.clientId || '')}"></label>
        </details>
        <h4>Escrita</h4>
        <label class="switch"><input type="checkbox" id="s-pen" ${p.penOnly ? 'checked' : ''}><span></span>Só a S Pen desenha (o dedo rola e dá zoom)</label>
        <label class="switch"><input type="checkbox" id="s-meter" ${p.penMeter ? 'checked' : ''}><span></span>Medidor da caneta (mostra no rodapé depois de cada traço)</label>
        <h4>Armazenamento</h4>
        <p class="muted small" id="s-store">…</p>
`;
      $('#s-cid', b).onchange = e => { setPref('clientId', e.target.value.trim()); drive.signOut(); };
      $('#s-pen', b).onchange = e => ed.setPenOnly(e.target.checked);
      $('#s-meter', b).onchange = e => { setPref('penMeter', e.target.checked); ed.penMeter = e.target.checked; };
      $('#s-test', b).onclick = async () => {
        setPref('clientId', $('#s-cid', b).value.trim());
        try { await drive.signIn(); const f = await drive.listFolder('root'); toast(`Conectado (${f.length} itens no Meu Drive)`, { kind: 'ok' }); }
        catch (e) { toast(e.message, { kind: 'err', ms: 6000 }); }
      };
      $('#s-out', b).onclick = () => { drive.signOut(); localStorage.removeItem('caderno.driveUsed'); toast('Você saiu da conta Google.'); };
      navigator.storage?.estimate?.().then(est => { $('#s-store', b).textContent = `Usando ${fmtSize(est.usage)} de rascunhos locais neste tablet.`; });
    },
    actions: [{ label: 'Fechar', primary: true, value: () => { setPref('clientId', $('#s-cid')?.value.trim() || prefs().clientId || ''); if (!$('#home').hidden) showHome(); return true; } }],
  });
}
