/* Palabra Clara v2.0 - videollamada con subtítulos */
(() => {
  'use strict';

  // ---------- Configuración ----------
  const ID_PREFIX = 'teleo-cl-';           // prefijo de sala en el servidor de señalización
  const LANG = 'es-CL';                    // idioma del reconocimiento de voz
  const LOCAL_LANGS = ['es-CL', 'es-US', 'es-ES', 'es']; // variantes a probar en el teléfono
  const MAX_LINES = 6;                     // frases visibles en pantalla de quien lee
  const MAX_TEXT = 500;                    // largo máximo aceptado por mensaje de subtítulo
  const MAX_PIN_FAILS = 5;                 // intentos fallidos antes de cambiar la sala
  const AUTH_TIMEOUT_MS = 10000;           // tiempo para enviar la clave tras conectar
  const PEER_OPTS = {
    config: { iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' }
      // Servidor TURN propio (opcional, con costo):
      // { urls: 'turn:SU_SERVIDOR:3478', username: 'USUARIO', credential: 'CLAVE' }
    ]}
  };

  // ---------- Utilidades ----------
  const $ = id => document.getElementById(id);
  const show = id => { document.querySelectorAll('.screen').forEach(s => s.classList.remove('on')); $(id).classList.add('on'); };
  const store = {
    get(k, d){ try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } },
    set(k, v){ try { localStorage.setItem(k, v); } catch {} }
  };
  function randomFrom(alphabet, n){
    const r = new Uint32Array(n); crypto.getRandomValues(r);
    let s = ''; for (const x of r) s += alphabet[x % alphabet.length]; return s;
  }
  const newCode = () => randomFrom('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 6);
  const newPin = () => randomFrom('0123456789', 4);
  const isLocalPage = () => !/^https?:$/.test(location.protocol) || !window.isSecureContext;

  let peer = null, call = null, conn = null, localStream = null, wakeLock = null;
  let role = null; // 'host' (habla) | 'guest' (lee)

  async function getMedia(){
    return navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
  }

  function mediaError(e){
    const n = (e && e.name) || '';
    if (isLocalPage() || !navigator.mediaDevices) return 'Este archivo se abrió desde el teléfono, no desde internet. Abra la app desde su enlace https en Chrome.';
    if (n === 'NotAllowedError' || n === 'SecurityError') return 'Permiso de cámara o micrófono denegado. En Chrome toque el ícono junto a la dirección y permita Cámara y Micrófono. (' + n + ')';
    if (n === 'NotFoundError') return 'No se encontró cámara o micrófono. (' + n + ')';
    if (n === 'NotReadableError') return 'Otra app está usando la cámara o el micrófono. Ciérrela e intente de nuevo. (' + n + ')';
    return 'Sin acceso a cámara o micrófono. (' + (n || 'error desconocido') + ')';
  }

  async function keepAwake(){
    try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch {}
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && role) keepAwake(); });

  function attachRemote(stream){
    const v = $('remoteVideo');
    if (v.srcObject === stream) return;           // PeerJS puede entregar el mismo stream dos veces
    v.srcObject = stream;
    const p = v.play();
    if (p && p.catch) p.catch(err => { if (err && err.name === 'NotAllowedError') $('tapAudio').style.display = 'block'; });
  }
  $('tapAudio').onclick = () => { $('remoteVideo').play().catch(()=>{}); $('tapAudio').style.display = 'none'; };

  function setPill(text, ok){ const p = $('pill'); p.textContent = text; p.className = 'pill ' + (ok ? 'ok' : 'bad'); }
  function safeSend(c, msg){ try { if (c && c.open) c.send(msg); } catch {} }
  function closeLater(c){ setTimeout(() => { try { c.close(); } catch {} }, 400); }

  function hangUp(){
    stopRecognition();
    try { conn && conn.close(); } catch {}
    try { call && call.close(); } catch {}
    try { peer && peer.destroy(); } catch {}                  // la sala queda inutilizable: un solo uso
    if (localStream) localStream.getTracks().forEach(t => t.stop());
    try { wakeLock && wakeLock.release(); } catch {}
    peer = call = conn = localStream = wakeLock = null;
    authorizedPeer = null; textOnly = false; audioSender = null; everResult = false;
    const wasGuest = role === 'guest';
    role = null;
    $('captions').innerHTML = '';
    if (wasGuest) { show('join'); $('joinStatus').textContent = 'Llamada terminada.'; }
    else { history.replaceState(null, '', location.pathname); show('home'); }
  }

  // =========================================================
  //  RECONOCIMIENTO DE VOZ EN EL TELÉFONO (si Chrome lo ofrece)
  // =========================================================
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let localLang = null; // variante de español disponible en el teléfono, o null = servicio de Google

  async function prepareLocalSpeech(){
    if (!SR || typeof SR.available !== 'function') return;
    try {
      let candidate = null;
      for (const lang of LOCAL_LANGS) {
        const st = await SR.available({ langs: [lang], processLocally: true });
        if (st === 'available') { localLang = lang; return; }
        if (!candidate && (st === 'downloadable' || st === 'downloading')) candidate = lang;
      }
      if (candidate && typeof SR.install === 'function') {
        const ok = await SR.install({ langs: [candidate], processLocally: true });
        if (ok) localLang = candidate;
      }
    } catch {}
  }

  function speechModeText(){
    return localLang ? 'Su voz se procesa en este teléfono.' : 'Su voz se procesa con el servicio de Google.';
  }

  // =========================================================
  //  QUIEN HABLA (anfitrión): crea sala con clave, transcribe y envía texto
  // =========================================================
  let rec = null, wantRec = false, lastFinal = '';
  let roomPin = null, authorizedPeer = null, pinFails = 0;

  async function startHost(){
    role = 'host';
    prepareLocalSpeech();                                     // se inicia con el toque del usuario
    $('homeStatus').textContent = 'Pidiendo acceso a cámara y micrófono…';
    try { if (!localStream) localStream = await getMedia(); }
    catch (e) { role = null; $('homeStatus').innerHTML = '<span class="err"></span>'; $('homeStatus').firstChild.textContent = mediaError(e); return; }
    openRoom(0);
  }

  function openRoom(attempt, notice){
    const code = newCode();
    roomPin = newPin(); authorizedPeer = null; pinFails = 0;
    const link = location.origin + location.pathname + '?sala=' + code;
    $('linkBox').textContent = link;
    $('pinBox').textContent = roomPin;
    $('waitStatus').textContent = 'Conectando con el servidor…';
    show('waiting');

    const p = new Peer(ID_PREFIX + code, PEER_OPTS);
    peer = p;
    p.on('open', () => { $('waitStatus').textContent = (notice ? notice + ' ' : '') + 'Esperando que la otra persona abra el enlace y escriba la clave…'; });
    p.on('error', err => {
      if (err.type === 'unavailable-id' && attempt < 3) { try { p.destroy(); } catch {} openRoom(attempt + 1, notice); return; }
      if (err.type === 'peer-unavailable') return;
      $('waitStatus').textContent = 'Error de conexión: ' + err.type;
    });
    p.on('disconnected', () => { if (peer === p) { try { p.reconnect(); } catch {} } });

    // Control de acceso: solo una persona, y solo con la clave correcta
    p.on('connection', c => {
      if (authorizedPeer) {                                   // sala ocupada: rechazar
        c.on('open', () => { safeSend(c, { t: 'reject' }); closeLater(c); });
        notifyRejected();
        return;
      }
      let authed = false;
      const timer = setTimeout(() => { if (!authed) { try { c.close(); } catch {} } }, AUTH_TIMEOUT_MS);
      c.on('data', msg => {
        if (authed) return;                                   // quien lee no envía nada después de entrar
        if (!msg || msg.t !== 'auth' || typeof msg.pin !== 'string') { try { c.close(); } catch {} return; }
        if (authorizedPeer) { safeSend(c, { t: 'reject' }); closeLater(c); return; }
        if (msg.pin === roomPin) {
          authed = true; clearTimeout(timer);
          authorizedPeer = c.peer; conn = c;
          safeSend(c, { t: 'auth-ok' });
          $('waitStatus').textContent = 'Clave correcta. Conectando la llamada…';
          c.on('close', () => { if (role === 'host' && conn === c) hangUp(); });
        } else {
          pinFails++;
          safeSend(c, { t: 'auth-fail' }); closeLater(c);
          notifyRejected();
          if (pinFails >= MAX_PIN_FAILS) rotateRoom();
        }
      });
    });

    p.on('call', incoming => {
      if (!authorizedPeer || incoming.peer !== authorizedPeer || call) { try { incoming.close(); } catch {} return; }
      call = incoming;
      call.answer(localStream);
      call.on('stream', s => { enterCallHost(); attachRemote(s); });
      call.on('close', () => { if (role === 'host') hangUp(); });
    });

    $('btnShare').onclick = async () => {
      const txt = 'Entra a la videollamada con subtítulos: ' + link;
      if (navigator.share) { try { await navigator.share({ title: 'Palabra Clara', text: txt, url: link }); return; } catch {} }
      try { await navigator.clipboard.writeText(link); $('btnShare').textContent = 'Enlace copiado'; } catch {}
    };
    $('btnCopy').onclick = async () => {
      try { await navigator.clipboard.writeText(link); $('btnCopy').textContent = 'Copiado'; }
      catch { $('btnCopy').textContent = 'Copie el enlace manualmente'; }
    };
  }

  // Demasiados intentos fallidos: se descarta la sala y se crea otra con enlace y clave nuevos
  function rotateRoom(){
    const old = peer; peer = null;
    setTimeout(() => { try { old && old.destroy(); } catch {} }, 500);
    openRoom(0, 'Hubo varios intentos con clave incorrecta: se creó un enlace y una clave nuevos.');
  }

  let rejectedCount = 0;
  function notifyRejected(){
    rejectedCount++;
    if ($('call').classList.contains('on')) setPill('Se bloqueó un intento de conexión', false);
  }

  function enterCallHost(){
    if ($('call').classList.contains('on')) return;
    $('videos').classList.remove('guest');
    $('localVideo').srcObject = localStream;
    $('captions').innerHTML = '<div class="hint" id="hint"></div><div class="diag" id="diag"></div><div class="interim" id="interim"></div>';
    updateHint();
    $('captions').style.setProperty('--cap-size', '24px');
    setPill('Subtítulos conectados', true);
    $('bar').innerHTML = '';
    const mute = document.createElement('button'); mute.textContent = 'Silenciar'; mute.id = 'btnMute';
    mute.onclick = () => {
      const t = localStream.getAudioTracks()[0];
      if (!t) { if (textOnly) { mute.textContent = wantRec ? 'Activar mic' : 'Silenciar'; if (wantRec) stopRecognition(); else startRecognition(); } return; }
      t.enabled = !t.enabled; mute.textContent = t.enabled ? 'Silenciar' : 'Activar mic';
      if (t.enabled) startRecognition(); else stopRecognition();
    };
    const only = document.createElement('button'); only.textContent = 'Solo texto'; only.id = 'btnTextOnly';
    only.onclick = () => setTextOnly(!textOnly);
    const hang = document.createElement('button'); hang.className = 'hang'; hang.textContent = 'Colgar'; hang.onclick = hangUp;
    $('bar').append(mute, only, hang);
    show('call');
    keepAwake();
    startRecognition();
  }

  function updateHint(extra){
    const h = $('hint'); if (!h) return;
    h.textContent = extra || ('Lo que usted dice aparece aquí y en la pantalla de la otra persona. ' + speechModeText() +
      (textOnly ? ' Modo «Solo texto»: la otra persona lee, pero no escucha su voz.' : ''));
  }

  function send(msg){ safeSend(conn, msg); }

  function hostShowFinal(text){
    const cap = $('captions'), interim = $('interim');
    const d = document.createElement('div'); d.className = 'line'; d.textContent = text;
    cap.insertBefore(d, interim);
    const lines = cap.querySelectorAll('.line');
    if (lines.length > MAX_LINES) lines[0].remove();
    cap.scrollTop = cap.scrollHeight;
  }

  // ---------- Reconocimiento de voz con estrategias alternativas y diagnóstico ----------
  // Android puede entregar silencio al reconocimiento mientras la llamada usa el micrófono.
  // Si en 12 s no llega ningún resultado, se prueba la siguiente estrategia.
  const WATCHDOG_MS = 12000;
  let strategies = [], strat = 0, watchdog = null, everResult = false, textOnly = false, audioSender = null;
  const diag = { starts: 0, audio: 0, sound: 0, speech: 0, results: 0, noSpeech: 0, lastErr: '—' };

  function buildStrategies(){
    const list = [];
    if (textOnly) {
      if (localLang) list.push({ track: false, local: true, name: 'solo texto, en el teléfono' });
      list.push({ track: false, local: false, name: 'solo texto, Google' });
      return list;
    }
    if (localLang) list.push({ track: true, local: true, name: 'pista de la llamada, en el teléfono' });
    list.push({ track: true, local: false, name: 'pista de la llamada, Google' });
    list.push({ track: false, local: false, name: 'micrófono directo, Google' });
    return list;
  }

  function renderDiag(){
    const d = $('diag'); if (!d) return;
    const st = strategies[strat];
    d.textContent = 'Diagnóstico: ' + (st ? st.name : '—') + ' · inicios ' + diag.starts + ' · audio ' + diag.audio +
      ' · sonido ' + diag.sound + ' · voz ' + diag.speech + ' · resultados ' + diag.results +
      ' · sin voz ' + diag.noSpeech + ' · error ' + diag.lastErr;
  }

  function armWatchdog(){
    clearTimeout(watchdog);
    const resultsAtStart = diag.results;
    watchdog = setTimeout(() => {
      if (!wantRec || diag.results > resultsAtStart) return;
      if (strat < strategies.length - 1) {
        strat++; renderDiag();
        try { rec && rec.abort(); } catch {}
      } else if (!everResult) {
        setPill('No llegan subtítulos', false);
        if (!textOnly) updateHint('No se está reconociendo su voz. Toque «Solo texto»: la otra persona leerá lo que usted dice, pero dejará de escuchar su voz.');
        else updateHint('No se está reconociendo su voz ni en modo «Solo texto». Envíe una captura de la línea de diagnóstico.');
      }
    }, WATCHDOG_MS);
  }

  function startRecognition(){
    if (!SR) { setPill('Este navegador no transcribe voz. Use Chrome.', false); return; }
    wantRec = true;
    if (rec) return;
    strategies = buildStrategies(); strat = 0;
    rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onstart = () => { diag.starts++; renderDiag(); };
    rec.onaudiostart = () => { diag.audio++; renderDiag(); };
    rec.onsoundstart = () => { diag.sound++; renderDiag(); };
    rec.onspeechstart = () => { diag.speech++; renderDiag(); };
    rec.onresult = e => {
      diag.results++;
      if (!everResult) { everResult = true; setPill('Subtítulos conectados', true); updateHint(); }
      armWatchdog(); renderDiag();
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i], t = r[0].transcript.trim();
        if (!t) continue;
        if (r.isFinal) {
          if (t !== lastFinal) { lastFinal = t; hostShowFinal(t); send({ t: 'final', text: t.slice(0, MAX_TEXT) }); }
        } else interim += (interim ? ' ' : '') + t;
      }
      const el = $('interim'); if (el) el.textContent = interim;
      send({ t: 'interim', text: interim.slice(0, MAX_TEXT) });
    };
    rec.onerror = e => {
      diag.lastErr = e.error || '?';
      if (e.error === 'no-speech') diag.noSpeech++;
      renderDiag();
      const st = strategies[strat];
      if (st && st.local && (e.error === 'language-not-supported' || e.error === 'service-not-allowed')) {
        localLang = null; strategies = buildStrategies(); strat = 0; updateHint();
        return;                                               // falló el modo en el teléfono: seguir con Google
      }
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        wantRec = false; setPill('Transcripción bloqueada: revise el permiso de micrófono', false);
      } else if (e.error === 'audio-capture') {
        if (strat < strategies.length - 1) strat++;          // micrófono ocupado: probar otra forma
        setPill('El micrófono está ocupado; reintentando…', false);
      } else if (e.error === 'network') {
        setPill('Transcripción sin internet; reintentando…', false);
      }
    };
    rec.onend = () => {
      if (wantRec && role === 'host') setTimeout(() => { try { startRecRaw(); } catch {} }, 300);
      else { rec = null; clearTimeout(watchdog); }
    };
    startRecRaw();
  }

  function startRecRaw(){
    if (!rec || !wantRec) return;
    const st = strategies[strat] || { track: false, local: false };
    rec.lang = (st.local && localLang) || LANG;
    try { rec.processLocally = !!(st.local && localLang); } catch {}
    const track = st.track && localStream && localStream.getAudioTracks()[0];
    try { track ? rec.start(track) : rec.start(); }
    catch (e) { try { rec.start(); } catch {} }
    renderDiag();
    armWatchdog();
  }

  function stopRecognition(){
    wantRec = false;
    clearTimeout(watchdog);
    try { rec && rec.abort(); } catch {}
    rec = null;
    send({ t: 'interim', text: '' });
  }

  // «Solo texto»: libera el micrófono de la llamada para que el reconocimiento de voz lo pueda usar.
  // La otra persona sigue viendo el video y leyendo, pero deja de escuchar la voz.
  async function setTextOnly(on){
    const pc = call && call.peerConnection;
    if (!pc) return;
    if (!audioSender) audioSender = pc.getSenders().find(s => s.track && s.track.kind === 'audio') || null;
    const btn = $('btnTextOnly');
    stopRecognition();
    if (on) {
      const t = localStream.getAudioTracks()[0];
      try { if (audioSender) await audioSender.replaceTrack(null); } catch {}
      if (t) { t.stop(); localStream.removeTrack(t); }
      textOnly = true; if (btn) btn.textContent = 'Voz y texto';
    } else {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        const t = s.getAudioTracks()[0];
        localStream.addTrack(t);
        if (audioSender) await audioSender.replaceTrack(t);
      } catch {}
      textOnly = false; if (btn) btn.textContent = 'Solo texto';
    }
    const m = $('btnMute'); if (m) m.textContent = 'Silenciar';
    everResult = false;
    updateHint();
    startRecognition();
  }

  // =========================================================
  //  QUIEN LEE (invitada): escribe la clave y ve subtítulos grandes
  // =========================================================
  let capSize = parseInt(store.get('teleo-cap', '36'), 10) || 36;
  function applySize(){
    capSize = Math.max(22, Math.min(72, capSize));
    document.documentElement.style.setProperty('--cap-size', capSize + 'px');
    store.set('teleo-cap', String(capSize));
    const cap = $('captions'); if (cap) requestAnimationFrame(() => { cap.scrollTop = cap.scrollHeight; });
  }

  function setJoinStatus(text, isErr){
    const s = $('joinStatus'); s.textContent = '';
    const span = document.createElement('span'); if (isErr) span.className = 'err'; span.textContent = text; s.appendChild(span);
  }

  async function startGuest(code){
    const pin = ($('pinIn').value || '').replace(/\D/g, '');
    if (pin.length !== 4) { setJoinStatus('Escriba la clave de 4 números que le enviaron.', true); $('pinIn').focus(); return; }
    if (role) return;
    role = 'guest';
    setJoinStatus('Pidiendo acceso a cámara y micrófono…');
    try { if (!localStream) localStream = await getMedia(); }
    catch (e) { role = null; setJoinStatus(mediaError(e), true); return; }
    setJoinStatus('Conectando…');

    const hostId = ID_PREFIX + code;
    const p = new Peer(PEER_OPTS);
    peer = p;
    const fail = text => {
      clearTimeout(guard);
      setJoinStatus(text, true);
      try { p.destroy(); } catch {}
      if (peer === p) peer = null;
      conn = null; call = null; role = null;
    };
    p.on('error', err => {
      if ($('call').classList.contains('on')) return;
      fail(err.type === 'peer-unavailable' ? 'La llamada aún no está abierta o ya terminó.' : 'Error de conexión: ' + err.type);
    });
    let authed = false;
    const guard = setTimeout(() => {
      if (!authed && peer === p) fail('No se pudo conectar. La llamada no está disponible o ya terminó.');
    }, 15000);
    p.on('open', () => {
      const c = p.connect(hostId, { reliable: true });
      conn = c;
      c.on('open', () => safeSend(c, { t: 'auth', pin }));
      c.on('data', msg => {
        if (!msg || typeof msg.t !== 'string') return;
        if (!authed) {
          if (msg.t === 'auth-ok') {
            authed = true; clearTimeout(guard);
            call = p.call(hostId, localStream);
            call.on('stream', s => { enterCallGuest(); attachRemote(s); });
            call.on('close', () => { if (role === 'guest') hangUp(); });
          } else if (msg.t === 'auth-fail') {
            fail('Clave incorrecta. Revísela e intente de nuevo.');
          } else if (msg.t === 'reject') {
            fail('Esta llamada ya está en curso con otra persona.');
          }
          return;
        }
        onCaption(msg);
      });
      c.on('open', () => setPill('Subtítulos activos', true));
      c.on('close', () => { if (authed) setPill('Subtítulos desconectados', false); });
    });
  }

  function enterCallGuest(){
    if ($('call').classList.contains('on')) return;
    $('videos').classList.add('guest');
    $('localVideo').srcObject = localStream;
    $('captions').style.removeProperty('--cap-size');
    $('captions').innerHTML = '<div class="interim" id="interim"></div>';
    applySize();
    $('bar').innerHTML = '';
    const minus = document.createElement('button'); minus.textContent = 'A−'; minus.setAttribute('aria-label', 'Letra más chica');
    const plus = document.createElement('button'); plus.textContent = 'A+'; plus.setAttribute('aria-label', 'Letra más grande');
    const lbl = document.createElement('span'); lbl.className = 'sizeLbl'; lbl.textContent = 'Tamaño de letra';
    minus.onclick = () => { capSize -= 4; applySize(); };
    plus.onclick = () => { capSize += 4; applySize(); };
    const hang = document.createElement('button'); hang.className = 'hang'; hang.textContent = 'Colgar'; hang.onclick = hangUp;
    $('bar').append(minus, plus, lbl, hang);
    show('call');
    keepAwake();
  }

  function onCaption(msg){
    if ((msg.t !== 'final' && msg.t !== 'interim') || typeof msg.text !== 'string') return;
    const text = msg.text.slice(0, MAX_TEXT);
    const cap = $('captions'), interim = $('interim'); if (!interim) return;
    if (msg.t === 'final') {
      if (!text) return;
      cap.querySelectorAll('.line').forEach(l => l.classList.add('old'));
      const d = document.createElement('div'); d.className = 'line'; d.textContent = text;   // siempre texto plano
      cap.insertBefore(d, interim);
      const lines = cap.querySelectorAll('.line');
      if (lines.length > MAX_LINES) lines[0].remove();
      interim.textContent = '';
    } else {
      interim.textContent = text;
    }
    cap.scrollTop = cap.scrollHeight;
  }

  // ---------- Arranque ----------
  $('btnHost').onclick = () => startHost();
  $('btnCancel').onclick = hangUp;
  $('pinIn').addEventListener('input', () => { $('pinIn').value = $('pinIn').value.replace(/\D/g, '').slice(0, 4); });
  const params = new URLSearchParams(location.search);
  const sala = (params.get('sala') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (sala) {
    show('join');
    $('btnJoin').onclick = () => startGuest(sala);
    $('pinIn').addEventListener('keydown', e => { if (e.key === 'Enter') startGuest(sala); });
  }
  if (isLocalPage()) {
    $('homeStatus').innerHTML = '<span class="err">Este archivo se abrió desde el teléfono, no desde internet. Abra la app desde su enlace https en Chrome.</span>';
  }
})();
