'use strict';
/*
 * MyRouteMap 本体
 * - 地図・徒歩ルート・地名候補・地名検索：Google Maps Platform（Maps JavaScript API / Routes API / Places API (New)）
 * - 電車ルート（時間・路線・線路の形）：NAVITIME Route(totalnavi)（RapidAPI 経由、無料 Basic プラン 月500回）
 *
 * 料金対策
 * - 「ルート表示」を押したときだけ計算する
 * - 計算結果はこのページを開いている間だけメモリに置き、変わっていない区間は計算し直さない
 *   （ブラウザやファイルには保存しない。ページを閉じると消える）
 * - 歩いて WALK_ONLY_MIN 分以内の区間は NAVITIME を呼ばない（月500回の節約）
 * - ?mock=1 を付けて開くと、NAVITIME を使わない「テストモード」（見た目の確認用）
 *
 * ブラウザに保存するもの（localStorage）：保存したURLの一覧、NAVITIME の残り回数。ルートの結果は保存しない。
 */

const CFG = {
  WALK_ONLY_MIN: 15,
  MAP_ID: window.MYROUTEMAP_MAP_ID || 'DEMO_MAP_ID',
  MAX_POINTS: 20,
  CENTER: { lat: 35.6852, lng: 139.7528 }, // 開いたときの地図の中心（皇居）
  MOCK: /[?&]mock=1\b/.test(location.search),
  LONG_PRESS_MS: 350,
};

const $ = (s) => document.querySelector(s);
const gm = {};
let map = null;
let points = [];
let uidSeq = 1;
const results = new Map();
let polylines = [];            // [{index, line, poly, color}]
let markers = [];              // [{nums, div, marker}]
let selected = -1;             // クリックで固定した区間
let hover = -1;                // マウスを乗せている／長押ししている区間
let hoverPt = -1;              // マウスを乗せている／長押ししている地点
let computing = false;
let lastImported = '';         // 最後に読み込んだ上の欄の文字

/* ---------------- 起動 ---------------- */

function showMsg(text, type = '') {
  const el = $('#msg');
  el.textContent = text;
  el.className = 'msg ' + type;
}

function start() {
  registerServiceWorker();
  const gKey = window.MYROUTEMAP_API_KEY;
  if (!gKey || gKey.indexOf('AIza') !== 0) {
    showMsg('Google のAPIキーが設定されていません（config.js を確認してください）。', 'error');
    return;
  }
  window.gm_authFailure = () => {
    showMsg('Google にAPIキーを断られました。キーの「ウェブサイトの制限」にこのサイトのURLが入っているか確認してください（設定直後は反映まで数分かかります）。', 'error');
  };
  window.__mrmInit = () => init().catch((e) => {
    console.error(e);
    showMsg('地図の準備中にエラーが出ました：' + errText(e), 'error');
  });
  const s = document.createElement('script');
  s.src = 'https://maps.googleapis.com/maps/api/js?key=' + encodeURIComponent(gKey) +
    '&loading=async&callback=__mrmInit&language=ja&region=JP&v=weekly';
  s.async = true;
  s.onerror = () => showMsg('Google マップを読み込めませんでした。インターネット接続を確認してください。', 'error');
  document.head.appendChild(s);
}

async function init() {
  const [mapsLib, routesLib, placesLib, markerLib] = await Promise.all([
    google.maps.importLibrary('maps'),
    google.maps.importLibrary('routes'),
    google.maps.importLibrary('places'),
    google.maps.importLibrary('marker'),
  ]);
  gm.Route = routesLib.Route;
  gm.Place = placesLib.Place;
  gm.PlaceAutocompleteElement = placesLib.PlaceAutocompleteElement;
  gm.AdvancedMarkerElement = markerLib.AdvancedMarkerElement;

  map = new mapsLib.Map($('#map'), {
    center: CFG.CENTER, zoom: 12, mapId: CFG.MAP_ID,
    mapTypeControl: false, streetViewControl: false, fullscreenControl: true,
  });
  setupMyLocation();
  setupFullscreen();
  $('#detailsClose').onclick = closeDetails;

  if (CFG.MOCK) $('#mockBanner').hidden = false;
  loadQuota();
  setupKeyDialog();
  setupUrlBar();
  loadSaved(); // 開いたときに、30日を過ぎた緯度経度を消す
  setupDepart();
  setupTouchHover();
  $('#btnGo').onclick = go;
  $('#btnAdd').onclick = addBlank;
  $('#btnSave').onclick = saveCurrent;

  // ?url=経路のURL で開いたら、欄に入れて「ルート表示」まで自動で行う
  const fromQuery = urlFromQuery();
  if (fromQuery) {
    points = [makePoint(), makePoint()];
    render();
    $('#urlInput').value = fromQuery;
    await go();
    return;
  }
  const shared = await loadFromHash();
  if (!shared) {
    points = [makePoint(), makePoint()];
    render();
    showMsg('上の欄に Google マップの経路URLを貼るか、下の欄で地点を選んで「ルート表示」を押してください。');
  }
}

/* ---------------- 上のURL欄・保存したURL ---------------- */

// ページのURLの ?url= のうしろを取り出す。url= は最後に置く決まり（Google の経路URLをそのまま後ろにつなげてよい）。
// 例：https://（公開先）/?url=https://www.google.com/maps/dir/生麦駅/横浜駅/
// ?mock=1&url=… のように、ほかの指定は url= より前に書く
function urlFromQuery() {
  const q = location.search;
  const m = q.match(/[?&]url=/);
  if (!m) return '';
  let v = q.slice(m.index + m[0].length);
  if (/^https?%3A/i.test(v)) { try { v = decodeURIComponent(v); } catch (e) { /* そのまま使う */ } }
  return v.trim();
}

const SAVED_KEY = 'myroutemap.savedUrls';

// Google の規約：緯度経度は最大30日まで保存してよい。30日を過ぎた緯度経度は消す
// （URL・名前・住所は残るので、保存したルートはそのまま開ける。緯度経度は地点を探すときの目印に使っているだけ）
const COORDS_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

function loadSaved() {
  let list;
  try { list = JSON.parse(localStorage.getItem(SAVED_KEY) || '[]'); } catch (e) { return []; }
  let changed = false;
  list.forEach((s) => {
    if (s.coords && !(Date.now() - (s.savedAt || 0) < COORDS_KEEP_MS)) { delete s.coords; changed = true; }
  });
  if (changed) storeSaved(list);
  return list;
}
function storeSaved(list) {
  try { localStorage.setItem(SAVED_KEY, JSON.stringify(list)); return true; } catch (e) { return false; }
}

function setupUrlBar() {
  const ta = $('#urlInput');
  const box = $('#savedList');
  // 1行だけ表示（折り返さない）。長いURLでも高さは変わらない
  ta.addEventListener('input', renderSaved);
  ta.addEventListener('focus', renderSaved);
  ta.addEventListener('click', renderSaved);
  ta.addEventListener('blur', () => setTimeout(() => { box.hidden = true; }, 200));
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); box.hidden = true; go(); }
    if (e.key === 'Escape') box.hidden = true;
  });
}

// 仮：テスト用のルート（保存一覧の下にいつも出る。消せない）。いらなくなったら中身を空 [] にする
// テスト用のルート（samples.js。このパソコンだけで使い、公開しない）
const SAMPLE_ROUTES = window.MYROUTEMAP_SAMPLE_ROUTES || [];
function sampleUrl(r) {
  return 'https://www.google.com/maps/dir/' + r.names.map(encodeURIComponent).join('/') + '/';
}

function renderSaved() {
  const box = $('#savedList');
  const list = loadSaved();
  const q = $('#urlInput').value.trim();
  const all = list.concat(SAMPLE_ROUTES.map((r) => ({ url: sampleUrl(r), title: r.title, sample: r.sub })));
  if (!all.length || (q && all.some((s) => s.url === q))) { box.hidden = true; return; }
  box.replaceChildren();
  let lastHead = '';
  all.forEach((s, i) => {
    const headText = s.sample ? 'テスト用（仮）' : '保存したルート';
    if (headText !== lastHead) {
      const head = document.createElement('div'); head.className = 'saved-head'; head.textContent = headText;
      box.appendChild(head);
      lastHead = headText;
    }
    const row = document.createElement('div'); row.className = 'saved-item';
    const t = document.createElement('div'); t.className = 'saved-title';
    t.textContent = s.title;
    const d = document.createElement('div'); d.className = 'saved-sub';
    const dt = new Date(s.savedAt);
    d.textContent = s.sample || `${s.count}か所・${dt.getMonth() + 1}/${dt.getDate()} 保存`;
    const del = document.createElement('button'); del.className = 'saved-del'; del.textContent = '✕';
    del.title = 'この保存を消す';
    del.onmousedown = (e) => e.preventDefault(); // 欄からフォーカスを外さない
    del.onclick = (e) => {
      e.stopPropagation();
      if (!confirm(`「${s.title}」の保存を消しますか？`)) return;
      const l = loadSaved(); l.splice(i, 1); storeSaved(l); renderSaved();
    };
    const main = document.createElement('div'); main.className = 'saved-main'; main.append(t, d);
    row.append(main);
    if (!s.sample) row.append(del);
    row.onmousedown = (e) => e.preventDefault();
    row.onclick = () => {
      const ta = $('#urlInput');
      ta.value = s.url; box.hidden = true;
      showMsg('保存したルートを選びました。「ルート表示」を押してください。');
    };
    box.appendChild(row);
  });
  box.hidden = false;
}

// 今の地点から、Google マップでも開ける /maps/dir/ のURLを作る
function buildDirUrl(ps) {
  const segs = ps.map((p) => encodeURIComponent((p.name + (p.address ? '、' + shortAddr(p.address) : '')).replace(/\//g, '／')));
  return 'https://www.google.com/maps/dir/' + segs.join('/') + '/';
}

function saveCurrent() {
  const ok = points.filter((p) => p.status === 'ok');
  if (ok.length < 2 || ok.length !== points.length) {
    showMsg('保存するには、すべての地点の場所が決まっている必要があります。', 'error');
    return;
  }
  const url = buildDirUrl(ok);
  const title = ok[0].name + ' → ' + ok[ok.length - 1].name + (ok.length > 2 ? `（経由${ok.length - 2}か所）` : '');
  const coords = ok.map((p) => [Number(p.location.lat.toFixed(6)), Number(p.location.lng.toFixed(6))]);
  const list = loadSaved().filter((s) => s.url !== url);
  list.unshift({ url, title, count: ok.length, coords, savedAt: Date.now() });
  if (!storeSaved(list.slice(0, 50))) { showMsg('保存できませんでした（ブラウザの設定で保存が禁止されているかもしれません）。', 'error'); return; }
  $('#urlInput').value = url;
  lastImported = url;
  showMsg(`「${title}」を保存しました。上のURL欄をクリックすると、保存したルートから選べます。`, 'ok');
}

/* ---------------- 出発時刻 ---------------- */

function setupDepart() {
  const mode = $('#departMode'), at = $('#departAt');
  mode.onchange = () => {
    at.hidden = mode.value !== 'at';
    if (!at.hidden && !at.value) at.value = toLocalInput(new Date());
    render();
  };
  at.onchange = () => render();
}

function departValue() {
  return $('#departMode').value === 'at' && $('#departAt').value ? $('#departAt').value : '';
}

/* ---------------- ルート表示ボタン ---------------- */

async function go() {
  if (computing) return;
  const text = $('#urlInput').value.trim();
  if (text && text !== lastImported) {
    const ok = await importText(text);
    if (!ok) return;
  }
  await computeAll();
}

/* ---------------- 地点 ---------------- */

function makePoint(data = {}) {
  const p = {
    uid: uidSeq++,
    name: data.name || '',
    input: data.input || '',
    address: data.address || '',
    placeId: data.placeId || '',
    location: data.location || null,
    status: data.status || (data.location ? 'ok' : 'empty'),
    note: data.note || '',
    editing: false,
  };
  const li = document.createElement('li');
  li.className = 'point';
  li.innerHTML =
    '<div class="rail"><span class="dot" title="ドラッグで並べ替え"></span></div>' +
    '<div class="pbox">' +
    '  <div class="ptext" tabindex="0" title="クリックで場所を変える"></div>' +
    '  <div class="ac-host" hidden></div>' +
    '  <div class="pnote"></div>' +
    '</div>' +
    '<button class="info" title="この場所の詳しい情報（星の数・営業時間など）" aria-label="詳しい情報">ⓘ</button>' +
    '<button class="del" title="この地点を削除" aria-label="削除">✕</button>';
  p.li = li;
  li.querySelector('.ptext').onclick = () => startEdit(p);
  li.querySelector('.ptext').onkeydown = (e) => { if (e.key === 'Enter') startEdit(p); };
  li.querySelector('.del').onclick = () => removePoint(p);
  li.querySelector('.info').onclick = () => openDetails(p);
  setupDrag(li.querySelector('.rail'), p);
  setupMouseHover(li, () => pointHoverTarget(points.indexOf(p)));
  return p;
}

function ensureAutocomplete(p) {
  if (p.ac) return p.ac;
  const ac = new gm.PlaceAutocompleteElement({ includedRegionCodes: ['jp'] });
  ac.addEventListener('gmp-select', (ev) => onSelect(p, ev.placePrediction, null));
  ac.addEventListener('gmp-placeselect', (ev) => onSelect(p, null, ev.place));
  p.li.querySelector('.ac-host').appendChild(ac);
  p.ac = ac;
  return ac;
}

function startEdit(p) {
  p.editing = true;
  renderPointBox(p);
  const ac = ensureAutocomplete(p);
  // Google マップと同じく、今の名前を残したまま全選択にする（そのまま入力すれば置き換わる。コピー・切り取りもできる）
  try { ac.value = p.status === 'empty' ? '' : (p.name || p.input || ''); } catch (e) { /* 入れられなくても入力はできる */ }
  setTimeout(() => {
    try { ac.focus(); document.execCommand('selectAll'); } catch (e) { /* なし */ }
  }, 50);
}

async function onSelect(p, prediction, placeObj) {
  try {
    const place = placeObj || prediction.toPlace();
    let name = '';
    if (prediction) name = (prediction.mainText && prediction.mainText.text) || (prediction.text && prediction.text.text) || '';
    p.status = 'loading';
    p.editing = false;
    renderPointBox(p);
    await place.fetchFields({ fields: ['location', 'formattedAddress'] });
    Object.assign(p, {
      placeId: place.id, name: name || place.formattedAddress || '（名前なし）', input: '',
      address: place.formattedAddress || '', location: place.location.toJSON(), status: 'ok', note: '',
    });
  } catch (e) {
    console.error(e);
    p.status = 'error';
    p.note = '地点の情報を取得できませんでした：' + errText(e);
  }
  render();
}

function addBlank() {
  if (points.length >= CFG.MAX_POINTS) { showMsg(`地点は${CFG.MAX_POINTS}か所までです。`, 'error'); return; }
  const p = makePoint();
  points.push(p);
  render();
  startEdit(p);
  showMsg('空いた行に場所の名前を入れて、候補から選んでください。左の丸をドラッグすると好きな位置へ動かせます。');
}

function removePoint(p) {
  if (points.length <= 2) {
    points[points.indexOf(p)] = makePoint();
  } else {
    points.splice(points.indexOf(p), 1);
  }
  render();
}

// ドラッグで並べ替え（左の丸をつかむ。マウスとスマホの指の両方）
function setupDrag(handle, p) {
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    p.li.classList.add('dragging');
    let moved = false;
    const move = (ev) => {
      ev.preventDefault();
      const others = points.filter((q) => q !== p);
      let idx = others.findIndex((q) => {
        const r = q.li.getBoundingClientRect();
        return ev.clientY < r.top + r.height / 2;
      });
      if (idx < 0) idx = others.length;
      const cur = points.indexOf(p);
      if (idx !== cur) {
        points.splice(cur, 1);
        points.splice(idx, 0, p);
        moved = true;
        renderList();
      }
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      p.li.classList.remove('dragging');
      if (moved) render();
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
}

/* ---------------- 区間 ---------------- */

function pointKey(p) {
  return p.placeId || (p.location ? p.location.lat.toFixed(6) + ',' + p.location.lng.toFixed(6) : 'none' + p.uid);
}

function currentSections() {
  const dep = departValue() || 'now';
  const secs = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1];
    secs.push({ index: i, a, b, key: pointKey(a) + '|' + pointKey(b) + '|' + dep + (CFG.MOCK ? '|mock' : ''), ready: a.status === 'ok' && b.status === 'ok' });
  }
  return secs;
}

function mapsUrl(a, b) {
  const q = new URLSearchParams({ api: '1' });
  q.set('origin', a.name || (a.location ? a.location.lat + ',' + a.location.lng : ''));
  if (a.placeId) q.set('origin_place_id', a.placeId);
  q.set('destination', b.name || (b.location ? b.location.lat + ',' + b.location.lng : ''));
  if (b.placeId) q.set('destination_place_id', b.placeId);
  q.set('travelmode', 'transit');
  return 'https://www.google.com/maps/dir/?' + q.toString();
}

async function computeAll() {
  if (computing) return;
  const secs = currentSections();
  const notReady = points.filter((p) => p.status !== 'ok');
  if (notReady.length) {
    showMsg('場所が決まっていない地点があります（' + notReady.map((p) => points.indexOf(p) + 1).join('、') + '番目）。候補から選んでください。', 'error');
    return;
  }
  computing = true;
  $('#btnGo').disabled = true;
  let done = 0;
  const todo = secs.filter((s) => !results.has(s.key) || results.get(s.key).retry);
  try {
    for (const s of todo) {
      showMsg(`ルートを計算中…（${++done}/${todo.length}）`);
      results.set(s.key, { pending: true });
      renderList();
      results.set(s.key, await computeSection(s.a, s.b));
      render();
    }
    const fails = secs.filter((s) => { const r = results.get(s.key); return !r || !r.ok; }).length;
    showMsg(todo.length === 0 ? '変更がないので、前の計算結果をそのまま表示しています。' :
      fails ? `計算しました（${fails}区間は取得できませんでした）。` : '計算しました。', fails ? 'error' : 'ok');
    selected = -1;
    render();
    fitAll();
  } finally {
    computing = false;
    $('#btnGo').disabled = false;
  }
}

async function computeSection(a, b) {
  let walk = null, walkErr = null;
  try { walk = await googleWalk(a.location, b.location); } catch (e) { walkErr = e; console.error(e); }
  const walkMin = walk && walk.durationMillis != null ? Math.max(1, Math.round(walk.durationMillis / 60000)) : null;
  const walkLines = walk && walk.path ? [{ kind: 'walk', path: walk.path.map(toLL) }] : [];

  if (walkMin != null && walkMin <= CFG.WALK_ONLY_MIN) {
    return { ok: true, mode: 'walk', minutes: walkMin, lines: walkLines, sub: '' };
  }

  let nav = null, navErr = null;
  try {
    nav = CFG.MOCK ? mockNavitime(walkMin, walkLines) : await navitimeRoute(a.location, b.location);
  } catch (e) { navErr = e; console.error(e); }

  if (nav && nav.hasTrain && (walkMin == null || nav.minutes < walkMin)) {
    return { ok: true, mode: 'train', minutes: nav.minutes, transfers: nav.transfers, lines: nav.lines, sub: nav.detail, walkPart: Math.min(nav.walkPart || 0, nav.minutes) };
  }
  if (nav && !nav.hasTrain && walkMin == null) {
    return { ok: true, mode: 'walk', minutes: nav.minutes, lines: nav.lines, sub: '' };
  }
  if (walkMin != null) {
    if (navErr) {
      return {
        ok: true, warn: true, retry: true, mode: 'walk', minutes: walkMin, lines: walkLines,
        sub: '電車ルートは取得できませんでした（' + navErr.message + '）。徒歩の場合の時間です',
      };
    }
    return { ok: true, mode: 'walk', minutes: walkMin, lines: walkLines, sub: '歩いた方が早い区間です' };
  }
  return {
    ok: false, retry: true,
    reason: [walkErr && ('徒歩：' + errText(walkErr)), navErr && ('電車：' + navErr.message)].filter(Boolean).join('／') || '原因不明',
  };
}

// テストモード用のにせの電車ルート（徒歩の線を電車の線として描く）
function mockNavitime(walkMin, walkLines) {
  if (walkMin == null) throw new Error('テストモード：徒歩ルートがないため作れません');
  const pts = walkLines[0] ? walkLines[0].path : [];
  const k = Math.max(1, Math.floor(pts.length * 0.1));
  return {
    hasTrain: true,
    minutes: Math.max(3, Math.round(walkMin / 3)),
    transfers: walkMin > 90 ? 3 : walkMin > 60 ? 1 : 0,
    ...legsInfo(walkMin > 90
      ? [{ move: 'walk', time: 4 }, { move: 'train', line_name: 'テスト本線', time: 12 }, { move: 'walk', time: 3 },
        { move: 'train', line_name: 'テスト急行線', time: 9 }, { move: 'walk', time: 5 }, { move: 'train', line_name: 'テスト地下鉄みなと線', time: 7 },
        { move: 'walk', time: 2 }, { move: 'train', line_name: 'テストモノレール', time: 6 }, { move: 'walk', time: 3 }]
      : walkMin > 60
        ? [{ move: 'walk', time: 4 }, { move: 'train', line_name: 'テスト線', time: 10 }, { move: 'walk', time: 3 },
          { move: 'train', line_name: 'テスト線2', time: 8 }, { move: 'walk', time: 2 }]
        : [{ move: 'walk', time: 3 }, { move: 'train', line_name: 'テスト線', time: 8 }, { move: 'walk', time: 0 }, { move: 'walk', time: 2 }]),
    lines: [
      { kind: 'walk', path: pts.slice(0, k + 1) },
      { kind: 'train', path: pts.slice(k, pts.length - k) },
      { kind: 'walk', path: pts.slice(pts.length - k - 1) },
    ],
  };
}

async function googleWalk(from, to) {
  const { routes } = await gm.Route.computeRoutes({
    origin: from, destination: to, travelMode: 'WALKING', language: 'ja', region: 'jp',
    fields: ['durationMillis', 'path'],
  });
  if (!routes || !routes.length) throw new Error('徒歩ルートが見つかりませんでした');
  return routes[0];
}

/* ---------------- NAVITIME ---------------- */

function navParams(from, to) {
  const t = departValue() || toLocalInput(new Date());
  return {
    start: from.lat.toFixed(6) + ',' + from.lng.toFixed(6),
    goal: to.lat.toFixed(6) + ',' + to.lng.toFixed(6),
    start_time: t.length === 16 ? t + ':00' : t,
    // 乗り換えが少ない順の1本目を使う（指定しないと time_optimized＝到着が早い順）。
    // shape_transit も同じ並び順にして、線路の形が同じルートのものになるようにする
    order: 'transit',
  };
}

async function navitimeFetch(path, params) {
  const key = navKey();
  const host = window.MYROUTEMAP_RAPIDAPI_HOST || 'navitime-route-totalnavi.p.rapidapi.com';
  if (!key) {
    openKeyDialog();
    throw new Error('NAVITIME のキーが入っていません（右上の「電車ルート残り」を押すと入れられます）');
  }
  let res;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    res = await fetch(`https://${host}/${path}?` + new URLSearchParams(params), {
      headers: { 'X-RapidAPI-Key': key, 'X-RapidAPI-Host': host },
      signal: ctrl.signal,
    });
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'NAVITIME から20秒たっても返事がありませんでした' : 'NAVITIME に接続できませんでした');
  } finally {
    clearTimeout(timer);
  }
  updateQuota(res.headers);
  if (res.status === 429) throw new Error('NAVITIME の回数の上限に達しました（今月分を使い切ったか、1分あたりの上限です）');
  if (res.status === 401 || res.status === 403) {
    if (!configNavKey()) {
      openKeyDialog('NAVITIME にキーを断られました。キーをもう一度コピーして貼り直してください。');
      throw new Error('NAVITIME にキーを断られました（右上の「電車ルート残り」を押すと入れ直せます）');
    }
    throw new Error('NAVITIME に断られました（キーか登録を確認してください）');
  }
  if (!res.ok) throw new Error('NAVITIME のエラー（' + res.status + '）');
  return res.json();
}

async function navitimeRoute(from, to) {
  const base = navParams(from, to);
  // limit=1 だと並び替える前の1本が返る（試して確認）ので、5本もらって並び替えた1本目を使う。何本もらっても NAVITIME 1回分
  const data = await navitimeFetch('route_transit', { ...base, limit: '5', shape: 'true' });
  const item = data.items && data.items[0];
  if (!item) throw new Error('電車ルートが見つかりませんでした');
  const moves = (item.sections || []).filter((s) => s.type === 'move');
  const trains = moves.filter((m) => m.move !== 'walk');
  let lines = geoJsonToLines(item.shapes);
  if (trains.length && !lines.some((l) => l.kind === 'train')) {
    try {
      const shape = await navitimeFetch('shape_transit', { ...base, options: 'transport_shape', format: 'geojson' });
      lines = geoJsonToLines(shape);
    } catch (e) { console.error(e); }
  }
  const sm = item.summary && item.summary.move ? item.summary.move : {};
  return {
    hasTrain: trains.length > 0,
    minutes: sm.time,
    transfers: sm.transit_count || 0,
    ...legsInfo(moves),
    lines,
  };
}

// 「徒歩4分 → 京急本線 12分 → 徒歩3分」のような中身の説明（続いた徒歩はまとめる。0分の徒歩は省く）
// 説明の文字と、その中の徒歩の分数（合計の内訳に使う）
function legsInfo(moves) {
  const walkPart = moves.filter((m) => m.move === 'walk').reduce((a, m) => a + Math.round(Number(m.time) || 0), 0);
  return { detail: legsText(moves), walkPart };
}

function legsText(moves) {
  const legs = [];
  moves.forEach((m) => {
    const t = Math.round(Number(m.time) || 0);
    if (m.move === 'walk') {
      if (t <= 0) return;
      const last = legs[legs.length - 1];
      if (last && last.walk) last.min += t; else legs.push({ walk: true, min: t });
    } else {
      legs.push({ walk: false, name: m.line_name || '電車', min: t });
    }
  });
  return legs.map((l) => (l.walk ? `徒歩${l.min}分` : `${l.name} ${l.min}分`)).join(' → ');
}

function geoJsonToLines(fc) {
  const out = [];
  if (!fc || !fc.features) return out;
  fc.features.forEach((f) => {
    const g = f.geometry || {};
    const parts = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    const pr = f.properties || {};
    const kind = pr.ways === 'walk' ? 'walk' : 'train';
    parts.forEach((cs) => out.push({ kind, path: cs.map((c) => ({ lat: c[1], lng: c[0] })) }));
  });
  return out;
}

/* ---------------- NAVITIME のキー ----------------
 * このパソコンでは config.js のキーを使う。公開先（config.js に NAVITIME のキーがない）では、
 * 最初に画面で貼ってもらい、その端末のブラウザ（localStorage）にだけ覚える。 */

const NAV_KEY_STORE = 'myroutemap.rapidapiKey';

function configNavKey() {
  const k = window.MYROUTEMAP_RAPIDAPI_KEY;
  return k && k.indexOf('ここに') !== 0 ? k : '';
}

function storedNavKey() {
  try { return localStorage.getItem(NAV_KEY_STORE) || ''; } catch (e) { return ''; }
}

function navKey() {
  return configNavKey() || storedNavKey();
}

function openKeyDialog(errText) {
  const dlg = $('#keyDialog');
  if (!dlg || dlg.open) return;
  $('#keyInput').value = '';
  $('#keyErr').textContent = errText || '';
  $('#keyDelete').hidden = !storedNavKey();
  dlg.showModal();
}

function setupKeyDialog() {
  const dlg = $('#keyDialog');
  $('#keyLater').onclick = () => dlg.close();
  $('#keySave').onclick = () => {
    const v = $('#keyInput').value.trim();
    if (!/^[A-Za-z0-9_-]{20,120}$/.test(v)) {
      $('#keyErr').textContent = 'キーの形が違うようです。X-RapidAPI-Key の値だけをコピーして貼ってください。';
      return;
    }
    try { localStorage.setItem(NAV_KEY_STORE, v); } catch (e) {
      $('#keyErr').textContent = 'このブラウザには保存できませんでした（プライベートモードでは保存できません）。';
      return;
    }
    dlg.close();
    showMsg('キーを保存しました。「ルート表示」を押すと電車ルートを調べます。');
  };
  $('#keyDelete').onclick = () => {
    try { localStorage.removeItem(NAV_KEY_STORE); } catch (e) { /* 消せなくても閉じる */ }
    dlg.close();
    showMsg('この端末に保存した NAVITIME のキーを消しました。');
  };
  // 「このルートのURLを保存」の下の「電車ルート残り」を押すと、キーを入れ直せる（config.js にキーがあるパソコンでは出さない）
  $('#quota').onclick = () => { if (!configNavKey()) openKeyDialog(); };
  if (!CFG.MOCK && !navKey()) openKeyDialog();
}

const QUOTA_KEY = 'myroutemap.quota';

function updateQuota(h) {
  const remain = h.get('x-ratelimit-requests-remaining');
  if (remain == null) return;
  const limit = h.get('x-ratelimit-requests-limit');
  const reset = h.get('x-ratelimit-requests-reset');
  const q = { remain: Number(remain), limit: limit ? Number(limit) : null, resetAt: reset ? Date.now() + Number(reset) * 1000 : null, checkedAt: Date.now() };
  try { localStorage.setItem(QUOTA_KEY, JSON.stringify(q)); } catch (e) { /* 表示だけする */ }
  showQuota(q, false);
}

function showQuota(q, fromMemory) {
  const el = $('#quota');
  if (!q) { el.textContent = '電車ルート残り：—'; return; }
  let s = `電車ルート残り：${q.remain}回` + (q.limit ? `／${q.limit}` : '');
  if (q.resetAt) {
    const d = new Date(q.resetAt);
    s += `（${d.getMonth() + 1}/${d.getDate()}に回復）`;
  }
  if (fromMemory) s += ' ※前回の確認時';
  el.textContent = s;
  el.title = fromMemory
    ? 'このブラウザで最後に電車ルートを調べたときの残り回数です。ほかの端末や人が使った分は入っていません。'
    : 'NAVITIME（電車ルート）の今月の残り回数';
  el.classList.toggle('low', q.remain < 50);
}

function loadQuota() {
  try {
    const q = JSON.parse(localStorage.getItem(QUOTA_KEY) || 'null');
    if (q && q.resetAt && q.resetAt < Date.now()) { showQuota(null); return; }
    showQuota(q, true);
  } catch (e) { showQuota(null); }
}

/* ---------------- 表示 ---------------- */

function render() {
  renderList();
  drawLines();
  drawMarkers();
}

function renderPointBox(p) {
  const text = p.li.querySelector('.ptext');
  const host = p.li.querySelector('.ac-host');
  const note = p.li.querySelector('.pnote');
  const i = points.indexOf(p);
  const role = i === 0 ? '出発地' : i === points.length - 1 ? '目的地' : '経由地';
  note.className = 'pnote';
  note.textContent = '';
  host.hidden = !p.editing;
  text.hidden = p.editing;
  text.classList.remove('placeholder');
  if (p.status === 'loading') { text.textContent = (p.name || '') + '　探しています…'; return; }
  if (p.status === 'empty') {
    text.textContent = role + 'を選択';
    text.classList.add('placeholder');
    return;
  }
  if (p.status === 'notfound' || p.status === 'error') {
    text.textContent = p.name || p.input || role + 'を選択';
    note.classList.add('bad');
    note.textContent = p.note || '見つかりませんでした。クリックして探し直してください。';
    return;
  }
  text.textContent = p.name + (p.address ? '、' + shortAddr(p.address) : '');
  text.title = text.textContent + '\n（クリックで場所を変える）';
  if (p.input && p.input !== p.name) {
    note.classList.add('warn');
    note.textContent = `貼り付けた名前：「${p.input}」→ 違っていたらクリックして探し直してください`;
  }
}

function renderList() {
  const list = $('#list');
  const secs = currentSections();
  const frag = document.createDocumentFragment();
  points.forEach((p, i) => {
    p.li.classList.toggle('first', i === 0);
    p.li.classList.toggle('last', i === points.length - 1);
    p.li.classList.toggle('hot', pointHot(i));
    const dot = p.li.querySelector('.dot');
    dot.textContent = i === points.length - 1 ? '' : String(i + 1);
    dot.dataset.n = i + 1;
    renderPointBox(p);
    frag.appendChild(p.li);
    if (i < secs.length) frag.appendChild(sectionRow(secs[i], secs.length));
  });
  list.replaceChildren(frag);
  renderTotal(secs);
}

function sectionRow(s, n) {
  const li = document.createElement('li');
  li.className = 'section' + (s.index === selected ? ' selected' : '') + (s.index === hover ? ' hot' : '');
  li.style.setProperty('--sec', sectionColor(s.index, n));
  const rail = document.createElement('div'); rail.className = 'rail'; rail.innerHTML = '<span class="dots"></span>';
  rail.title = `${s.index + 1}本目の区間（地図の線と同じ色）`;
  const body = document.createElement('div'); body.className = 'sec-body';
  const btn = document.createElement('button'); btn.className = 'route-btn'; btn.textContent = '経路';
  btn.title = 'Google マップで電車の経路を開く';
  btn.disabled = !s.ready;
  btn.onclick = (e) => { e.stopPropagation(); window.open(mapsUrl(s.a, s.b), '_blank', 'noopener'); };
  const res = document.createElement('div'); res.className = 'sec-result';
  const r = results.get(s.key);
  if (!s.ready) { res.classList.add('idle'); res.textContent = ''; }
  else if (!r) { res.classList.add('idle'); res.textContent = '「ルート表示」で計算します'; }
  else if (r.pending) { res.classList.add('idle'); res.textContent = '計算中…'; }
  else if (!r.ok) { res.classList.add('fail'); res.textContent = '取得できませんでした'; addSub(res, r.reason); }
  else {
    if (r.warn) res.classList.add('warn');
    const m = document.createElement('div'); m.className = 'min';
    if (r.mode === 'train') {
      m.textContent = `🚃 約${fmtMin(r.minutes)}` + (r.transfers ? `（乗り換え${r.transfers}回）` : '（乗り換えなし）');
    } else {
      m.textContent = `🚶 約${fmtMin(r.minutes)}`;
    }
    res.appendChild(m);
    addSub(res, r.sub, r.mode === 'train' ? 'legs' : '');
  }
  body.append(btn, res);
  li.append(rail, body);
  li.onclick = () => {
    selected = selected === s.index ? -1 : s.index;
    renderList();
    applyHighlight(true);
    // 地図が一覧の上にある並び（スマホの縦向き）のときだけ、地図まで戻す
    if (selected >= 0 && getComputedStyle($('.layout')).flexDirection === 'column-reverse') {
      $('.mapwrap').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };
  li._sec = s.index;
  setupMouseHover(li, () => [s.index, -1]);
  return li;
}

// マウスを乗せる／スマホで長押し → 区間なら線と両端の番号、地点ならその地点から次の地点までを強調（pointHoverTarget）。
// 行と行の間を通るときにいったん戻らないよう、離れたときは少し待ってから消す
// （②→区間→③と動かしても、②は1回大きくなって1回小さくなるだけ）。
let hoverOffTimer = null;
function hoverEnter(sec, pt) { clearTimeout(hoverOffTimer); setHover(sec, pt); }
function hoverLeave() { clearTimeout(hoverOffTimer); hoverOffTimer = setTimeout(() => setHover(-1, -1), 120); }

function setupMouseHover(li, which) {
  li.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') hoverEnter(...which()); });
  li.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hoverLeave(); });
}

// スマホ：長押しで強調。そのまま指を上下に動かすと、指の下の行を強調する（その間は画面がスクロールしない）
function setupTouchHover() {
  const list = $('#list');
  let timer = null, active = false, sx = 0, sy = 0, suppressUntil = 0;
  const targetAt = (x, y) => {
    const el = document.elementFromPoint(x, y);
    const li = el && el.closest('#list > li');
    if (!li) return null;
    if (li.classList.contains('section')) return [li._sec, -1];
    const k = points.findIndex((q) => q.li === li);
    return k >= 0 ? pointHoverTarget(k) : null;
  };
  const stop = () => { clearTimeout(timer); timer = null; };
  list.addEventListener('touchstart', (e) => {
    stop();
    if (e.touches.length !== 1) return;
    // 並べ替えの丸・削除ボタン・入力中の欄は対象外
    if (e.target.closest('.point .rail, .del, .ac-host')) return;
    const t = e.touches[0];
    sx = t.clientX; sy = t.clientY;
    timer = setTimeout(() => {
      timer = null;
      const w = targetAt(sx, sy);
      if (!w) return;
      active = true;
      hoverEnter(...w);
    }, CFG.LONG_PRESS_MS);
  }, { passive: true });
  list.addEventListener('touchmove', (e) => {
    const t = e.touches[0];
    if (active) {
      e.preventDefault();
      const w = targetAt(t.clientX, t.clientY);
      if (w) hoverEnter(...w);
    } else if (timer && Math.hypot(t.clientX - sx, t.clientY - sy) > 10) {
      stop(); // スクロールしようとしている
    }
  }, { passive: false });
  const end = () => {
    stop();
    if (!active) return;
    active = false;
    suppressUntil = Date.now() + 500; // 指を離したときのタップ扱いを止める
    clearTimeout(hoverOffTimer);
    setHover(-1, -1);
  };
  list.addEventListener('touchend', end);
  list.addEventListener('touchcancel', end);
  list.addEventListener('contextmenu', (e) => { if (active || timer) e.preventDefault(); }); // 長押しのメニューを出さない
  list.addEventListener('click', (e) => {
    if (Date.now() < suppressUntil) { e.stopPropagation(); e.preventDefault(); }
  }, true);
}

// 地点に乗せた／長押ししたときは、その地点から次の地点までの区間を強調する（地点・線・次の地点）。
// 最後の地点（目的地）だけは、1つ前の地点からの区間。地点が1つだけのときは、その地点だけ
function pointHoverTarget(k) {
  if (points.length < 2) return [-1, k];
  return [Math.min(k, points.length - 2), -1];
}

function pointHot(k) {
  if (hoverPt >= 0) return k === hoverPt;
  return hover >= 0 && (k === hover || k === hover + 1);
}

function setHover(sec, pt = -1) {
  if (hover === sec && hoverPt === pt) return;
  const linesChanged = hover !== sec;
  hover = sec; hoverPt = pt;
  document.querySelectorAll('#list .section').forEach((el) => el.classList.toggle('hot', el._sec === sec));
  points.forEach((p, k) => p.li.classList.toggle('hot', pointHot(k)));
  applyHighlight(false, linesChanged);
}

function addSub(el, text, cls = '') {
  if (!text) return;
  const s = document.createElement('div'); s.className = 'sub' + (cls ? ' ' + cls : ''); s.textContent = text; el.appendChild(s);
  if (cls) s.title = text; // 2行で切れたときも、マウスを乗せると全部見える
}

function renderTotal(secs) {
  const el = $('#total');
  el.textContent = '';
  const okRs = secs.map((s) => results.get(s.key)).filter((r) => r && r.ok);
  $('#btnSave').hidden = !points.length || points.some((p) => p.status !== 'ok');
  if (!okRs.length) return;
  const sum = okRs.reduce((a, r) => a + r.minutes, 0);
  // 左に「移動時間目安」、右に「合計 約○分」と「（電車約○分、徒歩約○分）」の2行
  // 内訳：電車の区間の中の徒歩（駅まで・乗り換え）は徒歩に数える。電車には待ち時間も入る
  const walk = okRs.reduce((a, r) => a + (r.mode === 'train' ? (r.walkPart || 0) : r.minutes), 0);
  const train = sum - walk;
  const label = document.createElement('div'); label.className = 'total-label'; label.textContent = '移動時間目安';
  const right = document.createElement('div'); right.className = 'total-right';
  const main = document.createElement('div'); main.className = 'total-sum'; main.textContent = '合計 約' + fmtMin(sum);
  right.appendChild(main);
  addSub(right, '（' + (train > 0 ? '電車約' + fmtMin(train) + '、' : '') + '徒歩約' + fmtMin(walk) + '）');
  el.append(label, right);
  const missing = secs.length - okRs.length;
  if (missing) addSub(right, `（${secs.length}区間のうち${missing}区間は含まれていません）`);
}

function fmtMin(m) {
  const h = Math.floor(m / 60), mm = m % 60;
  return h ? `${h}時間${mm}分` : `${mm}分`;
}

/* ---------------- 地図 ---------------- */

function sectionColor(i, n) {
  const light = n <= 1 ? 45 : 68 - (i / (n - 1)) * 48;
  return `hsl(220, 85%, ${light.toFixed(0)}%)`;
}

function lineStyle(line, state, color) {
  const op = state === 'dim' ? 0.25 : 1;
  const w = state === 'focus' ? 9 : 6;
  if (line.kind === 'casing') {
    return { strokeColor: '#0b2a5b', strokeOpacity: 0.55 * op, strokeWeight: w + 4, zIndex: state === 'focus' ? 19 : 4 };
  }
  if (line.kind === 'walk') {
    return {
      strokeOpacity: 0,
      icons: [{ icon: { path: 'M 0,-1 0,1', strokeOpacity: op, strokeColor: color, strokeWeight: w / 2, scale: state === 'focus' ? 4 : 3 }, offset: '0', repeat: '12px' }],
      zIndex: state === 'focus' ? 20 : 5,
    };
  }
  return { strokeColor: color, strokeOpacity: op, strokeWeight: w, zIndex: state === 'focus' ? 21 : 6 };
}

function drawLines() {
  if (!map) return;
  polylines.forEach((o) => o.poly.setMap(null));
  polylines = [];
  const secs = currentSections();
  secs.forEach((s) => {
    const r = results.get(s.key);
    if (!r || !r.ok) return;
    const color = sectionColor(s.index, secs.length);
    r.lines.forEach((line) => {
      const ls = line.kind === 'train' ? [{ kind: 'casing', path: line.path }, line] : [line];
      ls.forEach((l) => {
        const poly = new google.maps.Polyline({ path: l.path, map, clickable: false, ...lineStyle(l, 'normal', color) });
        polylines.push({ index: s.index, line: l, poly, color });
      });
    });
  });
  applyHighlight(false);
}

// hover（一時的）があればそれを、なければクリックで固定した区間を強調する
// 地点に乗せているときは、その地点の番号だけを強調する（線は区間のときだけ変える）
function applyHighlight(fit, lines = true) {
  const focus = hover >= 0 ? hover : selected;
  if (lines) {
    polylines.forEach((o) => {
      const st = focus < 0 ? 'normal' : o.index === focus ? 'focus' : 'dim';
      o.poly.setOptions(lineStyle(o.line, st, o.color));
    });
  }
  const hotNums = hoverPt >= 0 ? [hoverPt + 1] : focus >= 0 ? [focus + 1, focus + 2] : null;
  markers.forEach((m) => {
    const hot = !!hotNums && m.nums.some((n) => hotNums.includes(n));
    m.div.classList.toggle('hot', hot);
    m.div.classList.toggle('dim', !!hotNums && !hot);
    m.marker.zIndex = hot ? 1000 : null;
  });
  if (fit && selected >= 0) {
    const b = new google.maps.LatLngBounds();
    let n = 0;
    polylines.filter((o) => o.index === selected).forEach((o) => o.line.path.forEach((pt) => { b.extend(pt); n++; }));
    [points[selected], points[selected + 1]].forEach((p) => { if (p && p.location) { b.extend(p.location); n++; } });
    if (n) map.fitBounds(b, 60);
  }
}

function drawMarkers() {
  if (!map) return;
  markers.forEach((m) => { m.marker.map = null; });
  markers = [];
  const groups = new Map();
  points.forEach((p, i) => {
    if (p.status !== 'ok' || !p.location) return;
    const k = p.location.lat.toFixed(5) + ',' + p.location.lng.toFixed(5);
    if (!groups.has(k)) groups.set(k, { position: p.location, nums: [], names: [], point: p });
    const g = groups.get(k);
    g.nums.push(i + 1);
    g.names.push(`${i + 1}. ${p.name}`);
  });
  groups.forEach((g) => {
    const div = document.createElement('div');
    div.className = 'marker-num' + (g.nums.length > 1 ? ' multi' : '') + (g.nums.includes(points.length) ? ' goal' : '');
    div.textContent = g.nums.join('・');
    const marker = new gm.AdvancedMarkerElement({ map, position: g.position, content: div, title: g.names.join('\n') + '\n（クリックで詳しい情報）', gmpClickable: true });
    marker.addListener('click', () => openDetails(g.point));
    markers.push({ nums: g.nums, div, marker });
  });
  applyHighlight(false);
}

function fitAll() {
  const b = new google.maps.LatLngBounds();
  let n = 0;
  polylines.forEach((o) => o.line.path.forEach((pt) => { b.extend(pt); n++; }));
  points.forEach((p) => { if (p.location) { b.extend(p.location); n++; } });
  if (n) map.fitBounds(b, 40);
}

/* ---------------- 現在地と向き ---------------- */
// ブラウザの位置情報とスマホの方位センサーを使う（Google のAPIは呼ばないので、料金も回数もかからない）
// 位置情報は https のページか localhost でしか使えない。位置はどこにも保存しない。
const myLoc = {
  on: false, watchId: null, btn: null, marker: null, circle: null, el: null, cone: null,
  pos: null, heading: null, rot: 0, sensorAt: 0, centered: false, raf: 0, orientEvent: '',
};

// 「全画面」ボタン（地図の左上）。ブラウザで開いたときでも、アドレスバーや一番上の時刻・電池の表示を消せる。
// ホーム画面から全画面で開いているとき・全画面にできないブラウザ（iPhone など）では出さない
function setupFullscreen() {
  const d = document;
  const can = d.fullscreenEnabled || d.webkitFullscreenEnabled;
  if (!can) return;
  const btn = d.createElement('button');
  btn.type = 'button';
  btn.className = 'fs-btn';
  const fsEl = () => d.fullscreenElement || d.webkitFullscreenElement;
  const update = () => {
    const on = !!fsEl();
    // 全画面のアプリとして開いている（自分で全画面にしたのではない）ときは隠す
    btn.hidden = !on && window.matchMedia('(display-mode: fullscreen)').matches;
    btn.textContent = on ? '全画面を解除' : '⛶ 全画面';
    btn.title = on ? '全画面をやめる' : 'アドレスバーなどを隠して、画面いっぱいに表示する';
  };
  btn.onclick = async () => {
    try {
      if (fsEl()) await (d.exitFullscreen || d.webkitExitFullscreen).call(d);
      else {
        const el = d.documentElement;
        await (el.requestFullscreen || el.webkitRequestFullscreen).call(el, { navigationUI: 'hide' });
      }
    } catch (e) {
      console.error(e);
      showMsg('全画面にできませんでした：' + errText(e), 'error');
    }
  };
  d.addEventListener('fullscreenchange', update);
  d.addEventListener('webkitfullscreenchange', update);
  window.matchMedia('(display-mode: fullscreen)').addEventListener('change', update);
  update();
  map.controls[google.maps.ControlPosition.TOP_LEFT].push(btn);
}

// ホーム画面に追加できるようにする（sw.js。ルート検索の通信はキャッシュしない）
function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('service worker を登録できませんでした', e));
  });
}

function setupMyLocation() {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'myloc-btn';
  btn.title = '現在地を表示（もう一度押すと現在地へ戻る。現在地が真ん中のときに押すと止める）';
  btn.setAttribute('aria-label', '現在地');
  btn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="3.5" fill="currentColor"/>' +
    '<circle cx="12" cy="12" r="7.5" fill="none" stroke="currentColor" stroke-width="2"/>' +
    '<path d="M12 1.5v3M12 19.5v3M1.5 12h3M19.5 12h3" stroke="currentColor" stroke-width="2"/></svg>';
  btn.onclick = onMyLocClick;
  map.controls[google.maps.ControlPosition.RIGHT_BOTTOM].push(btn);
  myLoc.btn = btn;
}

function onMyLocClick() {
  if (!myLoc.on) { startMyLoc(); return; }
  if (myLoc.pos && !nearCenter(myLoc.pos)) { // 地図を動かしていたら、現在地へ戻る
    map.panTo(myLoc.pos);
    if (map.getZoom() < 15) map.setZoom(16);
    return;
  }
  stopMyLoc();
}

function nearCenter(pos) {
  const b = map.getBounds();
  if (!b) return true;
  const c = map.getCenter(), ne = b.getNorthEast(), sw = b.getSouthWest();
  return Math.abs(pos.lat - c.lat()) < (ne.lat() - sw.lat()) * 0.1 &&
    Math.abs(pos.lng - c.lng()) < (ne.lng() - sw.lng()) * 0.1;
}

function startMyLoc() {
  if (!('geolocation' in navigator)) { showMsg('このブラウザでは現在地を取得できません。', 'error'); return; }
  if (!window.isSecureContext) {
    showMsg('現在地は https のページ（公開したサイト）か localhost でしか使えません。', 'error');
    return;
  }
  myLoc.on = true;
  myLoc.centered = false;
  myLoc.btn.classList.add('on', 'wait');
  startHeading();
  myLoc.watchId = navigator.geolocation.watchPosition(onMyPos, onMyPosErr,
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
  showMsg('現在地を探しています…（位置情報の許可を聞かれたら「許可」を選んでください）');
}

function stopMyLoc(msg) {
  if (myLoc.watchId != null) navigator.geolocation.clearWatch(myLoc.watchId);
  if (myLoc.orientEvent) window.removeEventListener(myLoc.orientEvent, onOrient);
  if (myLoc.marker) myLoc.marker.map = null;
  if (myLoc.circle) myLoc.circle.setMap(null);
  Object.assign(myLoc, {
    on: false, watchId: null, marker: null, circle: null, el: null, cone: null,
    pos: null, heading: null, sensorAt: 0, orientEvent: '',
  });
  myLoc.btn.classList.remove('on', 'wait');
  showMsg(msg || '現在地の表示を止めました。', msg ? 'error' : '');
}

function onMyPos(p) {
  if (!myLoc.on) return;
  const c = p.coords;
  myLoc.pos = { lat: c.latitude, lng: c.longitude };
  myLoc.btn.classList.remove('wait');
  if (!myLoc.marker) {
    const el = document.createElement('div');
    el.className = 'myloc';
    el.innerHTML = '<div class="myloc-cone"></div><div class="myloc-dot"></div>';
    myLoc.el = el;
    myLoc.cone = el.querySelector('.myloc-cone');
    myLoc.marker = new gm.AdvancedMarkerElement({ map, position: myLoc.pos, content: el, title: '現在地', zIndex: 2000 });
    myLoc.circle = new google.maps.Circle({
      map, center: myLoc.pos, radius: c.accuracy, clickable: false, zIndex: 1,
      strokeColor: '#1a73e8', strokeOpacity: 0.35, strokeWeight: 1, fillColor: '#1a73e8', fillOpacity: 0.12,
    });
    if (myLoc.heading != null) drawHeading();
  } else {
    myLoc.marker.position = myLoc.pos;
    myLoc.circle.setCenter(myLoc.pos);
    myLoc.circle.setRadius(c.accuracy);
  }
  // 方位センサーがないとき：歩いている間は、進んでいる方向を向きとして使う
  if (Date.now() - myLoc.sensorAt > 3000 && c.heading != null && !isNaN(c.heading) && (c.speed || 0) > 0.5) {
    setHeading(c.heading);
  }
  if (!myLoc.centered) {
    myLoc.centered = true;
    map.panTo(myLoc.pos);
    if (map.getZoom() < 15) map.setZoom(16);
    showMsg('現在地を表示しました（誤差 約' + Math.round(c.accuracy) + 'm）。' +
      'もう一度ボタンを押すと止まります（地図を動かしたあとは、現在地へ戻ります）。', 'ok');
  }
}

function onMyPosErr(e) {
  if (!myLoc.on) return;
  if (e.code === 1) {
    stopMyLoc('位置情報の利用が許可されていません。アドレス欄の左のアイコン（スマホではブラウザやスマホの設定）で、このサイトの位置情報を「許可」にしてください。');
  } else if (!myLoc.pos) {
    stopMyLoc(e.code === 3
      ? '現在地が分かりませんでした（時間切れ）。空が見える場所で、もう一度ボタンを押してください。'
      : '現在地が分かりませんでした。スマホの位置情報（GPS）がオンになっているか確認してください。');
  }
  // すでに位置が出ているときは、一時的に取れなくても表示を続ける
}

// 向き：Android の Chrome は deviceorientationabsolute（北を基準にした向き）、iPhone は webkitCompassHeading
function startHeading() {
  const D = window.DeviceOrientationEvent;
  if (!D) return;
  const add = () => {
    myLoc.orientEvent = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
    window.addEventListener(myLoc.orientEvent, onOrient);
  };
  if (typeof D.requestPermission === 'function') {
    // iPhone（と新しい Chrome）はボタンを押したときに許可を聞く。
    // 断られた場合も、センサーの値が来ないだけなので、受け取る準備はしておく
    D.requestPermission().catch(() => {}).then(() => { if (myLoc.on && !myLoc.orientEvent) add(); });
  } else {
    add();
  }
}

function onOrient(e) {
  let h = null;
  if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading;
  else if (e.absolute && e.alpha != null) h = 360 - e.alpha;
  if (h == null) return;
  const ang = (screen.orientation && screen.orientation.angle) || window.orientation || 0; // 横向きの補正
  myLoc.sensorAt = Date.now();
  setHeading(h + ang);
}

function setHeading(h) {
  h = ((h % 360) + 360) % 360;
  if (myLoc.heading == null) {
    myLoc.rot = h;
  } else { // 359°→1° のときに逆回りでぐるっと回らないようにする
    let d = h - (((myLoc.rot % 360) + 360) % 360);
    if (d > 180) d -= 360;
    if (d < -180) d += 360;
    myLoc.rot += d;
  }
  myLoc.heading = h;
  if (!myLoc.raf) myLoc.raf = requestAnimationFrame(() => { myLoc.raf = 0; drawHeading(); });
}

function drawHeading() {
  if (!myLoc.cone) return;
  myLoc.cone.style.transform = 'rotate(' + myLoc.rot.toFixed(1) + 'deg)';
  myLoc.el.classList.add('has-heading');
}

/* ---------------- 地点の詳しい情報（左から出るパネル） ---------------- */
// Places API (New) の Place Details。星の数・営業時間・Webサイト・電話は「Enterprise」区分で、無料は月1,000回（2026-12 公式で確認）。
// 規約で保存できないので、ページを開いている間だけメモリに置く（同じ場所は取り直さない）。
// 使いすぎ防止に、このブラウザで1日 DETAILS_PER_DAY 回までにする（回数だけは保存してよい）。
// 口コミの本文（Enterprise + Atmosphere）と写真（Place Details Photos）は別の区分なので取らない。
const DETAILS_PER_DAY = 25;
const DETAILS_COUNT_KEY = 'myroutemap.detailsCount';
const DETAILS_FIELDS = ['displayName', 'formattedAddress', 'rating', 'userRatingCount', 'regularOpeningHours',
  'websiteURI', 'nationalPhoneNumber', 'googleMapsURI', 'primaryTypeDisplayName', 'businessStatus'];
const detailsMemo = new Map(); // placeId → 取得した情報（ページを閉じると消える）
let detailsOpenFor = '';

function todayKey() { return toLocalInput(new Date()).slice(0, 10); }
function detailsUsed() {
  try {
    const c = JSON.parse(localStorage.getItem(DETAILS_COUNT_KEY) || 'null');
    return c && c.date === todayKey() ? c.n : 0;
  } catch (e) { return 0; }
}
function countDetails() {
  try { localStorage.setItem(DETAILS_COUNT_KEY, JSON.stringify({ date: todayKey(), n: detailsUsed() + 1 })); } catch (e) { /* 数えられなくても表示はする */ }
}

function closeDetails() {
  $('#details').hidden = true;
  detailsOpenFor = '';
}

async function openDetails(p) {
  const box = $('#details');
  const body = $('#detailsBody');
  box.hidden = false;
  if (!p || !p.placeId) {
    body.innerHTML = '';
    body.append(detailsTitle(p ? p.name : ''), detailsNote('この地点は Google の場所の情報と結びついていないため、詳しい情報を出せません。地点の欄をクリックして、候補から選び直すと出せるようになります。'));
    return;
  }
  detailsOpenFor = p.placeId;
  let info = detailsMemo.get(p.placeId);
  if (!info) {
    if (detailsUsed() >= DETAILS_PER_DAY) {
      body.innerHTML = '';
      body.append(detailsTitle(p.name), detailsNote('今日の詳しい情報の表示は、上限の' + DETAILS_PER_DAY + '回に達しました（無料の範囲に収めるため）。明日また使えます。下のボタンから Google マップで見ることはできます。'),
        detailsMapsLink('https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(p.name) + '&query_place_id=' + encodeURIComponent(p.placeId)));
      return;
    }
    body.innerHTML = '';
    body.append(detailsTitle(p.name), detailsNote('読み込んでいます…'));
    try {
      const place = new gm.Place({ id: p.placeId, requestedLanguage: 'ja' });
      countDetails();
      await place.fetchFields({ fields: DETAILS_FIELDS });
      info = place;
      detailsMemo.set(p.placeId, info);
    } catch (e) {
      console.error(e);
      if (detailsOpenFor !== p.placeId) return;
      body.innerHTML = '';
      body.append(detailsTitle(p.name), detailsNote('詳しい情報を取得できませんでした：' + errText(e)));
      return;
    }
    if (detailsOpenFor !== p.placeId) return; // 待っている間に別の場所を開いた
  }
  renderDetails(info, p);
}

function detailsTitle(name) {
  const h = document.createElement('h2'); h.className = 'd-name'; h.textContent = name || '（名前なし）'; return h;
}
function detailsNote(text) {
  const d = document.createElement('div'); d.className = 'd-note'; d.textContent = text; return d;
}
function detailsMapsLink(url) {
  const a = document.createElement('a'); a.className = 'd-maps'; a.href = url; a.target = '_blank'; a.rel = 'noopener';
  a.textContent = 'Google マップで開く（写真・口コミ）'; return a;
}
function detailsRow(icon, node) {
  const r = document.createElement('div'); r.className = 'd-row';
  const i = document.createElement('span'); i.className = 'd-icon'; i.textContent = icon;
  r.append(i, node); return r;
}

function renderDetails(pl, p) {
  const body = $('#detailsBody');
  body.innerHTML = '';
  body.appendChild(detailsTitle(pl.displayName || p.name));

  // 星の数
  const meta = document.createElement('div'); meta.className = 'd-meta';
  if (pl.rating != null) {
    const num = document.createElement('span'); num.className = 'd-rating'; num.textContent = Number(pl.rating).toFixed(1);
    const stars = document.createElement('span'); stars.className = 'd-stars';
    stars.innerHTML = '<span class="d-stars-bg">★★★★★</span><span class="d-stars-fg">★★★★★</span>';
    stars.querySelector('.d-stars-fg').style.width = (Math.max(0, Math.min(5, pl.rating)) / 5 * 100) + '%';
    stars.title = '5点中 ' + Number(pl.rating).toFixed(1);
    meta.append(num, stars);
    if (pl.userRatingCount != null) {
      const c = document.createElement('span'); c.className = 'd-count'; c.textContent = '(' + Number(pl.userRatingCount).toLocaleString('ja-JP') + ')';
      meta.appendChild(c);
    }
  } else {
    meta.appendChild(document.createTextNode('評価なし'));
  }
  body.appendChild(meta);
  const kind = pl.primaryTypeDisplayName;
  if (kind) { const t = document.createElement('div'); t.className = 'd-type'; t.textContent = kind; body.appendChild(t); }
  if (pl.businessStatus && pl.businessStatus !== 'OPERATIONAL') {
    const t = document.createElement('div'); t.className = 'd-closed';
    t.textContent = pl.businessStatus === 'CLOSED_PERMANENTLY' ? '閉業' : '臨時休業中';
    body.appendChild(t);
  }

  const rows = document.createElement('div'); rows.className = 'd-rows';
  if (pl.formattedAddress) rows.appendChild(detailsRow('📍', Object.assign(document.createElement('span'), { textContent: shortAddr(pl.formattedAddress) })));

  // 営業時間：今日の行を出して、クリックで1週間分
  const wd = pl.regularOpeningHours && pl.regularOpeningHours.weekdayDescriptions;
  if (wd && wd.length) {
    const det = document.createElement('details'); det.className = 'd-hours';
    const sum = document.createElement('summary');
    const today = (new Date().getDay() + 6) % 7; // 0=月曜（Google の並び）
    sum.textContent = '今日 ' + String(wd[today] || wd[0]).replace(/^[^:：]+[:：]\s*/, '');
    det.appendChild(sum);
    wd.forEach((line, k) => {
      const d = document.createElement('div'); d.textContent = line;
      if (k === today) d.className = 'today';
      det.appendChild(d);
    });
    rows.appendChild(detailsRow('🕒', det));
  }
  if (pl.websiteURI) {
    const a = document.createElement('a'); a.href = pl.websiteURI; a.target = '_blank'; a.rel = 'noopener';
    a.textContent = pl.websiteURI.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
    rows.appendChild(detailsRow('🌐', a));
  }
  if (pl.nationalPhoneNumber) {
    const a = document.createElement('a'); a.href = 'tel:' + pl.nationalPhoneNumber.replace(/[^\d+]/g, ''); a.textContent = pl.nationalPhoneNumber;
    rows.appendChild(detailsRow('📞', a));
  }
  body.appendChild(rows);
  body.appendChild(detailsMapsLink(pl.googleMapsURI ||
    ('https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(p.name) + '&query_place_id=' + encodeURIComponent(p.placeId))));
  const left = DETAILS_PER_DAY - detailsUsed();
  body.appendChild(Object.assign(document.createElement('div'), {
    className: 'd-foot', textContent: '情報：Google　／　今日の詳しい情報の取得 残り' + Math.max(0, left) + '回（同じ場所は数えません）',
  }));
}

/* ---------------- 読み込み ---------------- */

function parseImport(text) {
  text = (text || '').trim();
  if (!text) return { error: 'URL欄が空です。' };
  if (/maps\.app\.goo\.gl|goo\.gl\/maps/i.test(text)) {
    return { error: '短縮URL（maps.app.goo.gl など）は読めません。Google マップで経路を開き、ブラウザのアドレス欄に出る https://www.google.com/maps/dir/… の形のURLを貼ってください。' };
  }
  let items;
  const m = text.match(/https?:\/\/(?:www\.)?google\.[a-z.]+\/maps\/dir\/([^\s?#]*)/i);
  if (m) {
    const segs = m[1].split('/');
    const full = segs
      .filter((s) => s && !s.startsWith('@') && !s.startsWith('data=') && !s.startsWith('am='))
      .map((s) => { s = s.replace(/\+/g, ' '); try { return decodeURIComponent(s); } catch (e) { return s; } })
      .map((s) => s.trim()).filter(Boolean);
    const data = segs.find((s) => s.startsWith('data=')) || '';
    let coords = [...data.matchAll(/!1d(-?[\d.]+)!2d(-?[\d.]+)/g)].map((x) => ({ lat: Number(x[2]), lng: Number(x[1]) }));
    // このサイトで保存したURLなら、保存しておいた緯度経度を手がかりにする
    const saved = loadSaved().find((s) => s.url === text);
    if (saved && saved.coords && saved.coords.length === full.length) coords = saved.coords.map(([lat, lng]) => ({ lat, lng }));
    items = full.map((q, i) => {
      const label = q.split(/、\s*〒|,\s*〒/)[0].replace(/[、,]\s*日本$/, '').trim();
      return { query: label, fallback: label !== q ? q : '', label, bias: coords.length === full.length ? coords[i] : null };
    });
  } else if (/^https?:\/\//i.test(text)) {
    return { error: 'このURLは読めません。https://www.google.com/maps/dir/地点1/地点2/… の形のURLか、1行に1地点の地名リストを貼ってください。' };
  } else {
    items = text.split(/\r?\n|→|⇒|➡/)
      .map((s) => s.replace(/^\s*(?:\d+\s*[.)．、:：]|[(（]\d+[)）]|[・\-*•●○◯]|[①-⑳])\s*/, '').trim())
      .filter(Boolean)
      .map((s) => ({ query: s, label: s, bias: null }));
  }
  if (items.length < 2) return { error: '地点が2つ以上見つかりませんでした。' };
  if (items.length > CFG.MAX_POINTS) return { error: `地点は${CFG.MAX_POINTS}か所までです（${items.length}か所ありました）。` };
  return { items };
}

// 上の欄の文字を読み込む。全部見つかれば true
async function importText(text) {
  const r = parseImport(text);
  if (r.error) { showMsg(r.error, 'error'); return false; }
  selected = -1; hover = -1; hoverPt = -1;
  points = r.items.map((it) => makePoint({ name: it.label, input: it.label, status: 'loading' }));
  render();
  let bad = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const it = r.items[i];
    showMsg(`地名を探しています…（${i + 1}/${points.length}）`);
    try {
      const req = {
        textQuery: it.query, fields: ['id', 'displayName', 'formattedAddress', 'location'],
        language: 'ja', region: 'jp', maxResultCount: 1,
      };
      if (it.bias) req.locationBias = { center: it.bias, radius: 300 };
      let { places } = await gm.Place.searchByText(req);
      if ((!places || !places.length) && it.fallback) {
        ({ places } = await gm.Place.searchByText({ ...req, textQuery: it.fallback }));
      }
      if (places && places.length) {
        const pl = places[0];
        Object.assign(p, {
          placeId: pl.id, name: pl.displayName || p.input, address: pl.formattedAddress || '',
          location: pl.location.toJSON(), status: 'ok', note: '',
        });
      } else {
        Object.assign(p, { status: 'notfound', note: `「${p.input}」が見つかりませんでした。クリックして探し直してください。` });
        bad++;
      }
    } catch (e) {
      console.error(e);
      Object.assign(p, { status: 'error', note: `「${p.input}」を探せませんでした：${errText(e)}` });
      bad++;
    }
    render();
  }
  lastImported = text.trim();
  fitAll();
  if (bad) {
    showMsg(`${bad}か所が見つかりませんでした。赤い地点をクリックして探し直してから「ルート表示」を押してください。`, 'error');
    return false;
  }
  return true;
}

/* ---------------- 古い共有URL（#r=…）を開いたとき ---------------- */

function b64urlDecode(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

async function loadFromHash() {
  const m = location.hash.match(/#r=([A-Za-z0-9_-]+)/);
  if (!m) return false;
  let data;
  try { data = JSON.parse(b64urlDecode(m[1])); } catch (e) { return false; }
  if (!Array.isArray(data) || data.length < 2) return false;
  points = data.slice(0, CFG.MAX_POINTS).map(([name, placeId]) => makePoint({ name: String(name || ''), placeId: String(placeId || ''), status: 'loading' }));
  render();
  for (const p of points) {
    try {
      const place = new gm.Place({ id: p.placeId });
      await place.fetchFields({ fields: ['location', 'formattedAddress'] });
      Object.assign(p, { location: place.location.toJSON(), address: place.formattedAddress || '', status: 'ok' });
    } catch (e) {
      console.error(e);
      Object.assign(p, { status: 'notfound', note: `「${p.name}」の場所を取得できませんでした。クリックして探し直してください。` });
    }
    render();
  }
  fitAll();
  showMsg('行程を読み込みました。「ルート表示」を押すと、所要時間と地図の線を計算します。', 'ok');
  return true;
}

/* ---------------- 小物 ---------------- */

// 住所の頭の「日本、」を取る
function shortAddr(a) { return String(a || '').replace(/^日本、\s*/, ''); }

function toLL(pt) {
  const lat = typeof pt.lat === 'function' ? pt.lat() : pt.lat;
  const lng = typeof pt.lng === 'function' ? pt.lng() : pt.lng;
  return { lat: Number(lat), lng: Number(lng) };
}

function toLocalInput(d) {
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}`;
}

function errText(e) {
  const s = (e && (e.message || String(e))) || '';
  if (/QUOTA|RESOURCE_EXHAUSTED|OVER_QUERY_LIMIT|429/i.test(s)) return '今日の利用回数の上限に達しました（日本時間の夕方に回復します）';
  if (/REQUEST_DENIED|PERMISSION_DENIED|API key|403/i.test(s)) return 'Google に断られました（APIキーの設定を確認してください）';
  return s.slice(0, 120);
}

start();
