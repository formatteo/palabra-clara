/* Palabra Clara v4.12 - videollamada con subtítulos */
(() => {
  'use strict';

  // ---------- Configuración ----------
  const ID_PREFIX = 'teleo-cl-';           // prefijo de sala en el servidor de señalización
  const LANG = 'es-CL';                    // idioma del reconocimiento de voz
  const LOCAL_LANGS = ['es-CL', 'es-US', 'es-ES', 'es']; // variantes a probar en el teléfono
  const APP_VERSION = '4.12';
  // v4.3: en pantalla solo la frase actual (amarilla, arriba) y la anterior (gris, abajo). Sin desplazar nada.
  const MAX_LINES = 1;            // v4.8: solo la frase actual (en tiempo real); no quedan frases anteriores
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
  const show = id => { document.querySelectorAll('.screen').forEach(s => s.classList.remove('on')); $(id).classList.add('on'); onShow(); };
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

  // ---------- Registro de conexión (solo registra; no cambia el comportamiento) ----------
  const LOG_MAX = 80;
  const connLog = [];                                         // { t, msg, n }
  function hhmmss(){ const d = new Date(); const z = n => String(n).padStart(2, '0'); return z(d.getHours()) + ':' + z(d.getMinutes()) + ':' + z(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0'); }
  function logLines(){ return connLog.map(e => e.t + '  ' + e.msg + (e.n > 1 ? '  (×' + e.n + ')' : '')); }
  function clog(msg){
    const last = connLog[connLog.length - 1], prev2 = connLog[connLog.length - 2];
    if (last && last.msg === msg) { last.n++; last.t = hhmmss(); }              // repetido seguido
    else if (prev2 && prev2.msg === msg) { prev2.n++; prev2.t = hhmmss(); }     // repetido alternado (dos mensajes en bucle)
    else connLog.push({ t: hhmmss(), msg, n: 1 });
    if (connLog.length > LOG_MAX) connLog.splice(0, connLog.length - LOG_MAX);
    const text = logLines().join('\n');
    document.querySelectorAll('.logtext').forEach(el => { el.textContent = text; el.scrollTop = el.scrollHeight; });
  }
  const shortId = id => (id || '').slice(-6);
  // Vigila el estado de la conexión directa (ICE) de un canal de datos o de una llamada
  function watchIce(obj, label, onState){
    let tries = 0;
    const hook = () => {
      const pc = obj && obj.peerConnection;
      if (!pc) { if (++tries < 50) setTimeout(hook, 100); return; }
      if (pc.__watched) return; pc.__watched = true;
      pc.addEventListener('iceconnectionstatechange', () => clog(label + ' · ICE: ' + pc.iceConnectionState));
      pc.addEventListener('connectionstatechange', () => {
        clog(label + ' · conexión: ' + pc.connectionState);
        if (onState) onState(pc.connectionState);
      });
    };
    hook();
  }

  let peer = null, call = null, conn = null, localStream = null, wakeLock = null;
  let role = null; // 'host' (habla) | 'guest' (lee)

  // =========================================================
  //  MODO APP NATIVA (Android): el micrófono lo capta la app una sola vez.
  //  El mismo audio va a la llamada (por AudioWorklet) y al reconocimiento de Google.
  // =========================================================
  const NATIVE = !!(window.PalabraNative && typeof window.PalabraNative.startMic === 'function');
  const PUBLIC_URL = 'https://formatteo.github.io/palabra-clara/';
  const ANDROID_PACKAGE = 'cl.palabraclara.app';
  let nativePort = null, nativeCtx = null, nativeNode = null, nativeEngine = '';
  const nativeHandlers = { asr: null, state: null, rtc: null };
  // v4.0: llamada nativa (audio y video de Android, con cancelación de eco). true mientras está en uso.
  let nrtc = false, nativeAec = null;
  if (NATIVE) {
    document.documentElement.classList.add('native');
    window.addEventListener('message', e => {
      if (e.data === 'palabra-port' && e.ports && e.ports[0]) { nativePort = e.ports[0]; nativePort.onmessage = onNativeMessage; }
    });
  }
  function onNativeMessage(ev){
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    if (m.t === 'pcm' && nativeNode && typeof m.d === 'string') {
      const bin = atob(m.d), n = bin.length >> 1, f = new Float32Array(n);
      for (let i = 0; i < n; i++) { let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8); if (v >= 0x8000) v -= 0x10000; f[i] = v / 32768; }
      nativeNode.port.postMessage(f, [f.buffer]);
    } else if (m.t === 'asr' && nativeHandlers.asr) nativeHandlers.asr(m);
    else if (m.t === 'state' && nativeHandlers.state) nativeHandlers.state(m);
    else if (m.t === 'rtc') onNativeRtc(m);
    else if (m.t === 'ping') { try { window.PalabraNative.pong(m.n | 0); } catch {} }
    else if (m.t === 'gap') clog('Android detuvo esta pantalla ' + (m.s | 0) + ' s (segundo plano). Subtítulos enviados directo a la otra persona en ese tiempo: ' + (m.sent | 0));
    else if (m.t === 'life') {
      clog('App Android: ' + (m.s === 'pause' ? 'en segundo plano' : m.s === 'resume' ? 'de vuelta en pantalla' : String(m.s)));
      if (m.s === 'resume') reconnectNow('app de vuelta en pantalla');
    }
  }
  async function nativeAudioTrack(){
    nativeCtx = new AudioContext({ sampleRate: 16000 });
    await nativeCtx.audioWorklet.addModule('pcm-worklet.js');
    nativeNode = new AudioWorkletNode(nativeCtx, 'pcm-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] });
    const dest = nativeCtx.createMediaStreamDestination();
    nativeNode.connect(dest);
    if (nativeCtx.state === 'suspended') { try { await nativeCtx.resume(); } catch {} }
    return dest.stream.getAudioTracks()[0];
  }
  function stopNativeAudio(){
    try { window.PalabraNative.stopAsr(); } catch {}
    try { window.PalabraNative.stopMic(); } catch {}
    try { nativeCtx && nativeCtx.close(); } catch {}
    nativeCtx = null; nativeNode = null;
  }

  function rtcAvailable(){
    if (typeof window.PalabraNative.rtcAvailable !== 'function') return false;
    try { const r = window.PalabraNative.rtcAvailable(); return r === true || r === 'true'; } catch { return false; }
  }
  // Eventos de la llamada nativa
  function onNativeRtc(m){
    if (m.k === 'ready') { nativeAec = !!m.aec; clog('Llamada nativa lista · cancelación de eco del teléfono: ' + (m.aec ? 'sí' : 'no (se usa la de WebRTC)') + ' · supresión de ruido: ' + (m.ns ? 'sí' : 'no')); renderAnyDiag(); return; }
    if (m.k === 'cam') {
      camInfo = String(m.s || '').slice(0, 80); renderAnyDiag();
      if (!/^cámara \d/.test(camInfo)) clog('Cámara: ' + camInfo);       // cambios y errores al registro (no el tamaño)
      const b = $('btnCamSwitch'); if (b && /trasera|frontal/.test(camInfo)) b.textContent = /trasera/.test(camInfo) && !/no hay/.test(camInfo) ? 'Cámara frontal' : 'Cámara trasera';
      return;
    }
    if (m.k === 'camlist') { clog('Cámaras del teléfono: ' + String(m.s || '').slice(0, 160)); return; }
    if (m.k === 'err') { clog('Llamada nativa: ' + String(m.s || '?').slice(0, 120)); return; }
    if (nativeHandlers.rtc) nativeHandlers.rtc(m);
  }
  // Posición de los videos nativos: la app los dibuja sobre los recuadros de la página
  function nativeLayout(){
    if (!nrtc) return;
    const on = role === 'host' && $('call').classList.contains('on');
    const box = el => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; };
    try { window.PalabraNative.rtcLayout(JSON.stringify({ show: on, vw: window.innerWidth, r: remoteCamOn ? box($('videos')) : null, l: box($('localVideo')) })); } catch {}
  }
  function onShow(){ if (nrtc) requestAnimationFrame(nativeLayout); }
  window.addEventListener('resize', () => { if (nrtc) requestAnimationFrame(nativeLayout); });

  async function getMedia(){
    if (NATIVE && role === 'host' && rtcAvailable()) {
      // v4.0: cámara y micrófono los maneja la llamada nativa (la página no los abre)
      const ok = window.PalabraNative.rtcStart();
      if (ok !== true && ok !== 'true') { const e = new Error('mic'); e.name = 'NotAllowedError'; throw e; }
      nrtc = true;
      document.documentElement.classList.add('nrtc');
      clog('Llamada nativa con cancelación de eco: activada');
      return new MediaStream();
    }
    if (NATIVE && role === 'host') {
      clog('Llamada nativa no disponible en este teléfono → se usa el modo anterior');
      const v = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
      const started = window.PalabraNative.startMic();
      if (started !== true && started !== 'true') { v.getTracks().forEach(t => t.stop()); const e = new Error('mic'); e.name = 'NotAllowedError'; throw e; }
      const a = await nativeAudioTrack();
      return new MediaStream([v.getVideoTracks()[0], a]);
    }
    // v4.9: la cámara de quien lee SÍ se envía (usted la ve); lo que se oculta es su propia imagen en su pantalla
    return navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
  }

  function mediaError(e){
    const n = (e && e.name) || '';
    if (NATIVE) return 'Sin acceso a cámara o micrófono. Revise los permisos de la app Palabra Clara en Ajustes. (' + (n || 'error') + ')';
    if (isLocalPage() || !navigator.mediaDevices) return 'Este archivo se abrió desde el teléfono, no desde internet. Abra la app desde su enlace https en Chrome.';
    if (n === 'NotAllowedError' || n === 'SecurityError') return 'Permiso de cámara o micrófono denegado. En Chrome toque el ícono junto a la dirección y permita Cámara y Micrófono. (' + n + ')';
    if (n === 'NotFoundError') return 'No se encontró cámara o micrófono. (' + n + ')';
    if (n === 'NotReadableError') return 'Otra app está usando la cámara o el micrófono. Ciérrela e intente de nuevo. (' + n + ')';
    return 'Sin acceso a cámara o micrófono. (' + (n || 'error desconocido') + ')';
  }

  async function keepAwake(){
    try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch {}
  }
  document.addEventListener('visibilitychange', () => {
    clog('Pantalla: ' + (document.visibilityState === 'visible' ? 'visible' : 'oculta (segundo plano)'));
    if (document.visibilityState === 'visible') reconnectNow('pantalla visible');
    if (document.visibilityState === 'visible' && role) keepAwake();
  });

  // ---------- Cámara: diagnóstico, reintento y cambio de cámara ----------
  let camInfo = '', camTimer = null, camRetries = 0, camBusy = false, camFacing = 'user';
  function videoSender(){
    const pc = call && call.peerConnection;
    if (!pc) return null;
    const s = pc.getSenders().find(x => x.track && x.track.kind === 'video');
    if (s) return s;
    const t = pc.getTransceivers().find(x => x.receiver && x.receiver.track && x.receiver.track.kind === 'video');   // cámara apagada
    return t ? t.sender : null;
  }
  // v4.9: quien lee no ve su propia imagen al entrar (su cámara igual se envía). El botón la muestra u oculta.
  let guestCamOn = false;             // true = ve su propia imagen
  function setGuestCam(on){
    guestCamOn = on;
    $('videos').classList.toggle('selfoff', !on);
    clog('Imagen propia: ' + (on ? 'visible' : 'oculta'));
    updateCamBtn();
  }
  function updateCamBtn(){
    const b = $('btnCam'); if (!b) return;
    b.textContent = guestCamOn ? 'Ocultar mi imagen' : 'Ver mi imagen';
    b.classList.toggle('on', guestCamOn);
  }
  async function replaceVideo(constraints){
    const s = await navigator.mediaDevices.getUserMedia({ video: constraints, audio: false });
    const nt = s.getVideoTracks()[0];
    const old = localStream.getVideoTracks()[0];
    const sender = videoSender();
    if (sender) await sender.replaceTrack(nt);
    if (old) { localStream.removeTrack(old); old.stop(); }
    localStream.addTrack(nt);
    const v = $('localVideo'); v.srcObject = null; v.srcObject = localStream;
    try { await v.play(); } catch {}
  }
  function camState(){
    const v = $('localVideo'), t = localStream && localStream.getVideoTracks()[0];
    const ok = !!(t && t.readyState === 'live' && !t.muted && v.videoWidth > 0);
    camInfo = 'cámara ' + (ok ? v.videoWidth + '×' + v.videoHeight
      : (t ? t.readyState + (t.muted ? ', sin imagen' : '') + ', ' + v.videoWidth + '×' + v.videoHeight : 'sin pista'));
    return ok;
  }
  function startCamWatch(){
    clearInterval(camTimer); camRetries = 0;
    camTimer = setInterval(async () => {
      if (!role || !$('call').classList.contains('on')) { clearInterval(camTimer); return; }
      const ok = camState();
      if (role === 'host') { if (NATIVE) renderNativeDiag(); else renderDiag(); }
      if (!ok && camRetries < 2 && !camBusy) {                  // sin imagen: volver a pedir la cámara
        camBusy = true; camRetries++;
        try { await replaceVideo(camRetries === 1 ? true : { facingMode: camFacing }); }
        catch (e) { camInfo = 'cámara error ' + (e && e.name || ''); }
        camBusy = false;
      }
    }, 3000);
  }
  async function switchCamera(){
    if (nrtc) { try { window.PalabraNative.rtcSwitchCamera(); } catch {} return; }
    if (camBusy) return;
    camBusy = true;
    camFacing = camFacing === 'user' ? 'environment' : 'user';
    try { await replaceVideo({ facingMode: camFacing }); } catch {}
    $('localVideo').classList.toggle('back', camFacing === 'environment');
    camBusy = false;
  }
  let speakerOn = true;
  function setSpeaker(on){
    speakerOn = on;
    if (NATIVE && typeof window.PalabraNative.setSpeaker === 'function') { try { window.PalabraNative.setSpeaker(on); } catch {} }
  }

  // ---------- Pruebas de sonido: nivel del audio recibido, tono de prueba y modos de salida ----------
  let outCtx = null, remoteMeter = null, remoteLevel = 0, levelTimer = null, audioInfo = '';
  // Prueba real (v3.2): en la app, el audio recibido solo se escuchó con la salida «multimedia»
  const SOUND_MODES = ['llamada', 'multimedia'];
  const DEFAULT_SOUND = NATIVE ? 1 : 0;
  let soundMode = DEFAULT_SOUND, webAudioSrc = null;
  function ensureOutCtx(){
    try { if (!outCtx) outCtx = new (window.AudioContext || window.webkitAudioContext)(); if (outCtx.state === 'suspended') outCtx.resume(); } catch {}
    return outCtx;
  }
  function rms(an){ const a = new Float32Array(an.fftSize); an.getFloatTimeDomainData(a); let x = 0; for (let i = 0; i < a.length; i++) x += a[i] * a[i]; return Math.sqrt(x / a.length); }
  function renderAnyDiag(){ if (role === 'host') { if (NATIVE) renderNativeDiag(); else renderDiag(); } }
  // Nivel del audio recibido según las estadísticas de la conexión (fiable dentro de la app)
  function startRemoteMeter(){
    clearInterval(levelTimer); remoteLevel = 0;
    let prev = null;
    levelTimer = setInterval(async () => {
      const pc = call && call.peerConnection; if (!pc) return;   // en la llamada nativa el nivel llega por onNativeRtc
      let r = null;
      try { const stats = await pc.getStats(); stats.forEach(x => { if (x.type === 'inbound-rtp' && (x.kind === 'audio' || x.mediaType === 'audio')) r = x; }); } catch {}
      if (!r) { audioInfo = 'audio recibido: sin datos · salida ' + SOUND_MODES[soundMode]; renderAnyDiag(); return; }
      let lvl = typeof r.audioLevel === 'number' ? r.audioLevel : null;
      if (lvl === null && prev && typeof r.totalAudioEnergy === 'number') {
        const de = r.totalAudioEnergy - prev.e, dd = r.totalSamplesDuration - prev.d;
        if (dd > 0) lvl = Math.sqrt(Math.max(0, de) / dd);
      }
      const flowing = prev ? (r.bytesReceived || 0) > prev.b : true;
      prev = { e: r.totalAudioEnergy || 0, d: r.totalSamplesDuration || 0, b: r.bytesReceived || 0 };
      remoteLevel = Math.max(lvl || 0, remoteLevel * 0.6);
      audioInfo = 'audio recibido ' + (!flowing ? 'no llega' : remoteLevel > 0.01 ? 'sí (' + remoteLevel.toFixed(2) + ')' : 'en silencio') +
        ' · salida ' + SOUND_MODES[soundMode];
      renderAnyDiag();
    }, 1000);
  }
  function applySoundMode(){
    const v = $('remoteVideo');
    if (NATIVE && typeof window.PalabraNative.setAudioMode === 'function') { try { window.PalabraNative.setAudioMode(soundMode === 1 ? 'media' : 'call'); } catch {} }
    if (NATIVE && soundMode === 0) setSpeaker(true);
    v.muted = false;
    try { v.play(); } catch {}
  }
  // Tono de prueba: primero por un elemento de audio (mismo camino que la voz) y luego por Web Audio
  function wavTone(freq, secs){
    const rate = 16000, n = Math.floor(rate * secs), b = new ArrayBuffer(44 + n * 2), d = new DataView(b);
    const w = (o, str) => { for (let i = 0; i < str.length; i++) d.setUint8(o + i, str.charCodeAt(i)); };
    w(0, 'RIFF'); d.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt '); d.setUint32(16, 16, true); d.setUint16(20, 1, true);
    d.setUint16(22, 1, true); d.setUint32(24, rate, true); d.setUint32(28, rate * 2, true); d.setUint16(32, 2, true); d.setUint16(34, 16, true);
    w(36, 'data'); d.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) d.setInt16(44 + i * 2, Math.round(Math.sin(2 * Math.PI * freq * i / rate) * 12000), true);
    return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
  }
  function testTone(){
    try { const a = new Audio(wavTone(440, 0.7)); a.play().catch(() => {}); } catch {}
    setTimeout(() => {
      try { const ctx = ensureOutCtx(); const o = ctx.createOscillator(), g = ctx.createGain();
        o.frequency.value = 880; g.gain.value = 0.3; o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.7); } catch {}
    }, 1100);
  }
  function addSoundTools(){
    const box = document.createElement('div'); box.className = 'tools';
    if (nrtc) {                                                 // llamada nativa: siempre modo llamada (con cancelación de eco)
      const sp = document.createElement('button'); sp.id = 'btnSpk'; sp.textContent = 'Salida: ' + (speakerOn ? 'altavoz' : 'auricular');
      sp.onclick = () => { setSpeaker(!speakerOn); sp.textContent = 'Salida: ' + (speakerOn ? 'altavoz' : 'auricular'); };
      box.append(sp); $('diag').after(box); return;
    }
    const t = document.createElement('button'); t.textContent = 'Probar sonido'; t.id = 'btnTone'; t.onclick = testTone;
    box.append(t);
    if (NATIVE) {                                               // la salida solo se puede cambiar en la app
      const m = document.createElement('button'); m.id = 'btnMode'; m.textContent = 'Salida: ' + SOUND_MODES[soundMode];
      m.onclick = () => { soundMode = (soundMode + 1) % SOUND_MODES.length; m.textContent = 'Salida: ' + SOUND_MODES[soundMode]; applySoundMode(); };
      box.append(m);
    }
    $('diag').after(box);
  }

  function attachRemote(stream){
    const v = $('remoteVideo');
    if (v.srcObject === stream) return;           // PeerJS puede entregar el mismo stream dos veces
    v.srcObject = stream;
    const p = v.play();
    if (p && p.catch) p.catch(err => { if (err && err.name === 'NotAllowedError') $('tapAudio').style.display = 'block'; });
    if (role === 'host') { startRemoteMeter(); if (NATIVE) applySoundMode(); }
    else if (NATIVE) setSpeaker(true);
  }
  $('tapAudio').onclick = () => { $('remoteVideo').play().catch(()=>{}); $('tapAudio').style.display = 'none'; };

  function setPill(text, ok){ const p = $('pill'); p.textContent = text; p.className = 'pill ' + (ok ? 'ok' : 'bad'); }
  function safeSend(c, msg){ try { if (c && c.open) c.send(msg); } catch {} }
  function closeLater(c){ setTimeout(() => { try { c.close(); } catch {} }, 400); }

  // =========================================================
  //  LLAMADA (audio y video) — v4.0
  //  La negociación viaja por el canal de datos, que solo existe después de validar la clave.
  //  Quien lee (navegador) ofrece; quien habla responde, con WebRTC del navegador o con la
  //  llamada nativa de la app (cancelación de eco del teléfono, como WhatsApp).
  // =========================================================
  const MAX_SDP = 60000;
  function cleanCand(c){
    if (!c || typeof c.candidate !== 'string' || c.candidate.length > 1000) return null;
    return { candidate: c.candidate, sdpMid: typeof c.sdpMid === 'string' ? c.sdpMid.slice(0, 32) : null,
      sdpMLineIndex: Number.isInteger(c.sdpMLineIndex) ? c.sdpMLineIndex : 0 };
  }
  function cleanSdp(d){
    if (!d || (d.type !== 'offer' && d.type !== 'answer') || typeof d.sdp !== 'string' || d.sdp.length > MAX_SDP) return null;
    return { type: d.type, sdp: d.sdp };
  }
  // Llamada con el WebRTC de la página (quien lee siempre; quien habla si usa el navegador)
  function webLink(c, offerer, onRemote, onState){
    const pc = new RTCPeerConnection(PEER_OPTS.config);
    const link = { peerConnection: pc, closed: false,
      close(){ if (link.closed) return; link.closed = true; try { pc.close(); } catch {} } };
    let remoteSet = false; const pending = [];
    if (localStream) localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
    // Sin cámara (apagada): igual se reserva el video, para encenderla después sin renegociar y para recibir la imagen
    if (!localStream || !localStream.getVideoTracks().length) pc.addTransceiver('video', { direction: 'sendrecv' });
    // v4.7: quien lee abre un canal de subtítulos dentro de la llamada. Si quien habla usa la app,
    // los subtítulos llegan directo por aquí, aunque Android pause la pantalla de la app.
    if (offerer) {
      const dc = pc.createDataChannel('subtitulos', { ordered: true });
      dc.onopen = () => clog('Canal directo de subtítulos: abierto');
      dc.onmessage = e => { if (!link.closed) onDirectCaption(e.data); };
    }
    pc.onicecandidate = e => { const x = e.candidate && cleanCand(e.candidate.toJSON()); if (x && !link.closed) safeSend(c, { t: 'sig', c: x }); };
    // Una sola transmisión con todo lo recibido (la cámara encendida después llega sin «stream» propio)
    const remote = new MediaStream();
    pc.ontrack = e => { if (link.closed) return; if (!remote.getTracks().includes(e.track)) remote.addTrack(e.track); onRemote(remote); };
    pc.addEventListener('iceconnectionstatechange', () => clog('Llamada · ICE: ' + pc.iceConnectionState));
    pc.addEventListener('connectionstatechange', () => { clog('Llamada · conexión: ' + pc.connectionState); if (!link.closed) onState(pc.connectionState); });
    link.onSignal = async m => {
      if (link.closed) return;
      try {
        const d = cleanSdp(m.sdp), x = cleanCand(m.c);
        if (d && (d.type === 'answer') === offerer) {
          await pc.setRemoteDescription(d); remoteSet = true;
          for (const q of pending.splice(0)) { try { await pc.addIceCandidate(q); } catch {} }
          if (d.type === 'offer') {
            await pc.setLocalDescription(await pc.createAnswer());
            clog('Llamada: respuesta enviada');
            safeSend(c, { t: 'sig', sdp: { type: 'answer', sdp: pc.localDescription.sdp } });
          } else clog('Llamada: respuesta recibida');
        } else if (x) {
          if (remoteSet) await pc.addIceCandidate(x); else pending.push(x);
        }
      } catch (e) { clog('Llamada: error de negociación ' + (e && (e.name || e.message) || e)); }
    };
    if (offerer) (async () => {
      try {
        await pc.setLocalDescription(await pc.createOffer());
        clog('Llamada: oferta enviada');
        safeSend(c, { t: 'sig', sdp: { type: 'offer', sdp: pc.localDescription.sdp } });
      } catch (e) { clog('Llamada: error al ofrecer ' + (e && (e.name || e.message) || e)); }
    })();
    return link;
  }
  // Llamada nativa de la app (solo quien habla)
  function nativeLink(c, onRemote, onState){
    const link = { native: true, closed: false, id: -1,
      close(){ if (link.closed) return; link.closed = true; if (nativeHandlers.rtc === handler) nativeHandlers.rtc = null; try { window.PalabraNative.rtcClose(); } catch {} } };
    let prevBytes = -1, level = 0, gotTrack = false;
    const handler = m => {
      if (link.closed || m.id !== link.id) return;
      if (m.k === 'answer' && typeof m.sdp === 'string') { clog('Llamada nativa: respuesta enviada'); safeSend(c, { t: 'sig', sdp: { type: 'answer', sdp: m.sdp } }); }
      else if (m.k === 'cand') { const x = cleanCand(m.c); if (x) safeSend(c, { t: 'sig', c: x }); }
      else if (m.k === 'ice') clog('Llamada nativa · ICE: ' + m.s);
      else if (m.k === 'conn') { clog('Llamada nativa · conexión: ' + m.s); onState(m.s); }
      else if (m.k === 'track') { if (!gotTrack) { gotTrack = true; clog('Llamada nativa: video y audio recibidos'); onRemote(); } }
      else if (m.k === 'stats') {
        const flowing = prevBytes < 0 || m.bytes > prevBytes; prevBytes = m.bytes;
        level = Math.max(m.lvl > 0 ? m.lvl : 0, level * 0.6);
        audioInfo = 'audio recibido ' + (m.bytes < 0 ? 'sin datos' : !flowing ? 'no llega' : level > 0.01 ? 'sí (' + level.toFixed(2) + ')' : 'en silencio');
        renderAnyDiag();
      }
    };
    nativeHandlers.rtc = handler;
    link.onSignal = m => {
      if (link.closed) return;
      const d = cleanSdp(m.sdp), x = cleanCand(m.c);
      try {
        if (d && d.type === 'offer') { link.id = Number(window.PalabraNative.rtcOffer(d.sdp)); clog('Llamada nativa: oferta recibida'); }
        else if (x) window.PalabraNative.rtcCandidate(JSON.stringify(x));
      } catch (e) { clog('Llamada nativa: error ' + (e && e.message || e)); }
    };
    return link;
  }

  let hanging = false;
  function hangUp(){
    if (hanging || (!role && !peer)) return;                  // ya se está colgando o ya se colgó
    hanging = true;
    try { doHangUp(); } finally { hanging = false; }
  }
  function doHangUp(){
    clog('Colgar (' + (role || 'sin rol') + ')');
    stopRecognition();
    if (NATIVE && role === 'host') stopNativeAudio();
    if (nrtc) {
      nrtc = false; nativeHandlers.rtc = null;
      try { window.PalabraNative.rtcLayout(JSON.stringify({ show: false })); } catch {}
      try { window.PalabraNative.rtcStop(); } catch {}
      document.documentElement.classList.remove('nrtc');
    }
    clearInterval(camTimer); camInfo = ''; camFacing = 'user'; $('localVideo').classList.remove('back');
    clearInterval(levelTimer); clearInterval(micTimer); audioInfo = ''; remoteMeter = null;
    soundMode = DEFAULT_SOUND; $('remoteVideo').muted = false;
    clearTimeout(retryTimer); clearTimeout(reconnectTimer);
    if (NATIVE) { try { window.PalabraNative.stopCallService(); } catch {} }
    const c0 = conn, k0 = call, p0 = peer;
    safeSend(c0, { t: 'bye' });                               // la otra persona sabe que se colgó a propósito
    setTimeout(() => {
      try { c0 && c0.close(); } catch {}
      try { k0 && k0.close(); } catch {}
      try { p0 && p0.destroy(); } catch {}                  // la sala queda inutilizable: un solo uso
    }, 300);
    if (localStream) localStream.getTracks().forEach(t => t.stop());
    try { wakeLock && wakeLock.release(); } catch {}
    peer = call = conn = localStream = wakeLock = null;
    authorizedPeer = null; textOnly = false; audioSender = null; stalled = false; failedCycles = 0; strategies = []; strat = 0;
    clearInterval(meterTimer); if (meterSrc) { try { meterSrc.disconnect(); } catch {} meterSrc = null; }
    const wasGuest = role === 'guest';
    role = null;
    clearTimeout(clearTimer);
    $('captions').innerHTML = ''; sentFinals = 0; nativeMuted = false; diag.flushed = 0;
    guestCamOn = false; remoteCamOn = true; $('videos').classList.remove('selfoff', 'remoteoff');
    if ($('pill').parentNode !== $('videos')) $('videos').insertBefore($('pill'), $('tapAudio'));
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
    if (NATIVE) return 'Su voz se procesa con el reconocimiento de Google del teléfono' + (nativeEngine ? ' (' + nativeEngine + ').' : '.');
    return localLang ? 'Su voz se procesa en este teléfono.' : 'Su voz se procesa con el servicio de Google.';
  }

  // =========================================================
  //  QUIEN HABLA (anfitrión): crea sala con clave, transcribe y envía texto
  // =========================================================
  let rec = null, wantRec = false, lastFinal = '', nativeMuted = false;
  let roomPin = null, authorizedPeer = null, pinFails = 0;

  async function startHost(){
    role = 'host';
    clog('── Iniciar llamada · Versión ' + APP_VERSION + (NATIVE ? ' (app)' : ' (navegador)'));
    if (!NATIVE) {
      ensureAudioCtx();                                       // requiere el toque del usuario
      prepareLocalSpeech();                                   // se inicia con el toque del usuario
    }
    $('homeStatus').textContent = 'Pidiendo acceso a cámara y micrófono…';
    try { if (!localStream) localStream = await getMedia(); }
    catch (e) { role = null; $('homeStatus').innerHTML = '<span class="err"></span>'; $('homeStatus').firstChild.textContent = mediaError(e); return; }
    if (NATIVE) { try { const ok = window.PalabraNative.startCallService(); clog('Servicio en primer plano: ' + (ok ? 'activo' : 'no disponible')); } catch { clog('Servicio en primer plano: no disponible en esta versión de la app'); } }
    openRoom(0);
  }

  // ---------- Reconexión con el servidor (misma sala) ----------
  let roomCode = null, reconnectTimer = null, reconnectDelay = 1000;
  function scheduleReconnect(p){
    clearTimeout(reconnectTimer);
    const d = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, 10000);     // espera creciente: 1, 2, 4, 8, 10 s
    reconnectTimer = setTimeout(() => {
      if (peer !== p || p.destroyed || !p.disconnected) return;
      clog('Reconectando con el servidor (mismo código ' + roomCode + ')');
      try { p.reconnect(); } catch (e) { clog('Reconexión falló: ' + (e && e.message || e)); }
    }, d);
  }
  function reconnectNow(why){
    if (role !== 'host' || !peer || peer.destroyed || !peer.disconnected) return;
    clog('Reconexión inmediata (' + why + ')');
    clearTimeout(reconnectTimer); reconnectDelay = 1000;
    try { peer.reconnect(); } catch (e) { clog('Reconexión falló: ' + (e && e.message || e)); }
  }

  let byeReceived = false;
  // Se perdió la conexión con la otra persona: la sala sigue abierta con el MISMO enlace y clave
  function hostLost(reason){
    if (role !== 'host' || (!authorizedPeer && !call && !conn)) return;
    clog('Conexión perdida (' + reason + ') → la sala sigue abierta con el mismo enlace y clave');
    stopRecognition();
    const c0 = conn, k0 = call;
    conn = null; call = null; authorizedPeer = null; audioSender = null;
    try { c0 && c0.close(); } catch {}
    try { k0 && k0.close(); } catch {}
    clearInterval(levelTimer); clearInterval(camTimer);
    $('captions').innerHTML = '';
    show('waiting');
    $('waitStatus').textContent = 'Se perdió la conexión. Esperando que la otra persona vuelva a entrar (su pantalla se reconecta sola)…';
    if (peer && !peer.destroyed && peer.disconnected) scheduleReconnect(peer);
  }

  function openRoom(attempt, notice, keep){
    const code = keep ? roomCode : newCode();
    roomCode = code;
    if (!keep) { roomPin = newPin(); pinFails = 0; }
    authorizedPeer = null; byeReceived = false; reconnectDelay = 1000;
    const link = (NATIVE ? PUBLIC_URL : location.origin + location.pathname) + '?sala=' + code;
    $('linkBox').textContent = link;
    $('pinBox').textContent = roomPin;
    $('waitStatus').textContent = 'Conectando con el servidor…';
    show('waiting');

    clog('── Sala creada: ' + code + ' (intento ' + (attempt + 1) + ')' + (notice ? ' · ' + notice : ''));
    const p = new Peer(ID_PREFIX + code, PEER_OPTS);
    peer = p;
    let opened = false;
    p.on('open', id => {
      opened = true; reconnectDelay = 1000;
      clog('Servidor: conectado como ' + id);
      if (!authorizedPeer && $('waiting').classList.contains('on') && !/Se perdió/.test($('waitStatus').textContent))
        $('waitStatus').textContent = (notice ? notice + ' ' : '') + 'Esperando que la otra persona abra el enlace y escriba la clave…';
    });
    p.on('error', err => {
      clog('Servidor: error «' + err.type + '» ' + (err.message || '') + (peer === p ? '' : ' (sala antigua)'));
      if (err.type === 'unavailable-id') {
        if (!opened && attempt < 3) {                         // código ocupado al CREAR la sala: elegir otro
          clog('Código ocupado al crear la sala → se elige otro código');
          try { p.destroy(); } catch {} openRoom(attempt + 1, notice); return;
        }
        // Al RECONECTAR: el servidor aún recuerda el código. No se destruye nada; se reintenta con el mismo código.
        clog('El servidor aún tiene registrado el código → se reintenta con el MISMO código');
        return;
      }
      if (err.type === 'peer-unavailable' || err.type === 'network') return;
      if (!authorizedPeer) $('waitStatus').textContent = 'Error de conexión: ' + err.type;
    });
    p.on('disconnected', () => {
      clog('Servidor: desconectado' + (peer === p ? ' → se reintentará con el mismo código' : ' (sala antigua)'));
      if (peer === p) scheduleReconnect(p);
    });
    p.on('close', () => clog('Servidor: sala ' + code + ' cerrada'));

    // Control de acceso: solo una persona, y solo con la clave correcta
    p.on('connection', c => {
      clog('Solicitud de conexión de …' + shortId(c.peer));
      watchIce(c, 'Canal …' + shortId(c.peer), st => { if (st === 'failed' && conn === c) hostLost('canal sin conexión'); });
      c.on('open', () => clog('Canal abierto con …' + shortId(c.peer)));
      c.on('close', () => clog('Canal cerrado con …' + shortId(c.peer)));
      c.on('error', e => clog('Canal: error ' + (e && (e.type || e.message) || e)));
      if (authorizedPeer) {                                   // sala ocupada: rechazar
        clog('Sala ocupada → se rechaza a …' + shortId(c.peer));
        c.on('open', () => { safeSend(c, { t: 'reject' }); closeLater(c); });
        notifyRejected();
        return;
      }
      let authed = false, timer = null;
      // El plazo para recibir la clave cuenta desde que el canal está ABIERTO
      c.on('open', () => {
        timer = setTimeout(() => { if (!authed) { clog('Plazo de clave agotado (' + (AUTH_TIMEOUT_MS / 1000) + ' s desde que se abrió el canal) → se cierra la conexión de …' + shortId(c.peer)); try { c.close(); } catch {} } }, AUTH_TIMEOUT_MS);
      });
      c.on('data', msg => {
        if (authed) {                                         // después de entrar: «bye» o negociación de la llamada
          if (msg && msg.t === 'bye' && conn === c) { byeReceived = true; clog('La otra persona colgó'); hangUp(); }
          else if (msg && msg.t === 'sig' && conn === c) hostSignal(c, msg);
          else if (msg && msg.t === 'cam' && conn === c) setRemoteCam(!!msg.on);
          return;
        }
        if (msg && msg.t === 'auth') clog('Clave recibida: ' + (msg.pin === roomPin ? 'correcta' : 'incorrecta'));
        if (!msg || msg.t !== 'auth' || typeof msg.pin !== 'string') { try { c.close(); } catch {} return; }
        if (authorizedPeer) { safeSend(c, { t: 'reject' }); closeLater(c); return; }
        if (msg.pin === roomPin) {
          authed = true; clearTimeout(timer);
          authorizedPeer = c.peer; conn = c; byeReceived = false;
          safeSend(c, { t: 'auth-ok' });
          $('waitStatus').textContent = 'Clave correcta. Conectando la llamada…';
          c.on('close', () => { if (role === 'host' && conn === c) { if (byeReceived) hangUp(); else hostLost('canal cerrado'); } });
        } else {
          pinFails++;
          safeSend(c, { t: 'auth-fail' }); closeLater(c);
          notifyRejected();
          if (pinFails >= MAX_PIN_FAILS) rotateRoom();
        }
      });
    });

    // Desde la v4.0 la llamada se negocia por el canal autenticado; no se aceptan llamadas por el servidor
    p.on('call', incoming => { clog('Llamada por el servidor de …' + shortId(incoming.peer) + ' rechazada (versión anterior)'); try { incoming.close(); } catch {} });

    $('btnShare').onclick = async () => {
      const txt = 'Entra a la videollamada con subtítulos: ' + link;
      if (NATIVE && typeof window.PalabraNative.share === 'function') { try { window.PalabraNative.share(txt); return; } catch {} }
      if (navigator.share) { try { await navigator.share({ title: 'Palabra Clara', text: txt, url: link }); return; } catch {} }
      try { await navigator.clipboard.writeText(link); $('btnShare').textContent = 'Enlace copiado'; } catch {}
    };
    $('btnCopy').onclick = async () => {
      try { await navigator.clipboard.writeText(link); $('btnCopy').textContent = 'Copiado'; }
      catch { $('btnCopy').textContent = 'Copie el enlace manualmente'; }
    };
  }

  // Cámara de la otra persona (v4.8): si está apagada se muestra un aviso en vez de una imagen negra
  let remoteCamOn = true;
  function setRemoteCam(on){
    if (remoteCamOn !== on) clog('Cámara de la otra persona: ' + (on ? 'encendida' : 'apagada'));
    remoteCamOn = on;
    $('videos').classList.toggle('remoteoff', !on);
    if (nrtc) requestAnimationFrame(nativeLayout);
  }

  // Negociación de la llamada (solo desde el canal autenticado)
  function hostSignal(c, msg){
    const d = cleanSdp(msg.sdp);
    if (d && d.type === 'offer') {
      if (call) { clog('Nueva oferta de llamada → se reemplaza la anterior'); const k0 = call; call = null; audioSender = null; try { k0.close(); } catch {} }
      clog('Llamada: oferta recibida → se contesta' + (nrtc ? ' (llamada nativa)' : ''));
      const onState = st => {
        if (call !== k) return;
        if (st === 'disconnected') setPill('Conexión inestable…', false);
        if (st === 'connected') setPill('Subtítulos conectados', true);
        if (st === 'failed') hostLost('llamada sin conexión');
      };
      const k = nrtc
        ? nativeLink(c, () => { if (call === k) { enterCallHost(); requestAnimationFrame(nativeLayout); } }, onState)
        : webLink(c, false, s => { if (call !== k) return; clog('Llamada: video y audio recibidos'); enterCallHost(); attachRemote(s); }, onState);
      call = k;
    }
    if (call && call.onSignal) call.onSignal(msg);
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
    $('captions').innerHTML = '<div class="interim" id="interim"></div><div class="hint" id="hint"></div><div class="diag" id="diag"></div>';   // v4.5: el texto va arriba
    addSoundTools();
    $('captions').style.setProperty('--cap-size', '24px');
    setPill('Activando subtítulos…', false);
    $('bar').innerHTML = '';
    const mute = document.createElement('button'); mute.textContent = 'Silenciar'; mute.id = 'btnMute';
    nativeMuted = false;
    mute.onclick = () => {
      if (nrtc) {                                             // llamada nativa: silencia la llamada y el reconocimiento
        nativeMuted = !nativeMuted;
        try { window.PalabraNative.rtcMute(nativeMuted); } catch {}
        mute.textContent = nativeMuted ? 'Activar mic' : 'Silenciar';
        if (nativeMuted) stopRecognition(); else startRecognition();
        return;
      }
      const t = localStream.getAudioTracks()[0];
      if (!t) { if (textOnly) { mute.textContent = wantRec ? 'Activar mic' : 'Silenciar'; if (wantRec) stopRecognition(); else startRecognition(); } return; }
      t.enabled = !t.enabled; mute.textContent = t.enabled ? 'Silenciar' : 'Activar mic';
      if (NATIVE) { try { window.PalabraNative.setMuted(!t.enabled); } catch {} }
      if (t.enabled) startRecognition(); else stopRecognition();
    };
    const hang = document.createElement('button'); hang.className = 'hang'; hang.textContent = 'Colgar'; hang.onclick = hangUp;
    const cam = document.createElement('button'); cam.id = 'btnCamSwitch'; cam.textContent = nrtc ? 'Cámara trasera' : 'Cámara'; cam.setAttribute('aria-label', 'Cambiar cámara'); cam.onclick = switchCamera;
    if (!nrtc) startCamWatch();                        // en la llamada nativa la cámara la vigila la app
    if (nrtc) $('captions').before($('pill'));          // el video nativo cubre el recuadro: el aviso va bajo el video
    if (NATIVE) {
      $('bar').classList.add('many');
      $('bar').append(mute, cam, hang);                  // en la app nativa no hace falta «Solo texto»
      show('call');
      keepAwake();
      updateHint();
      startRecognition();
      return;
    }
    const only = document.createElement('button'); only.textContent = 'Solo texto'; only.id = 'btnTextOnly';
    only.onclick = () => setTextOnly(!textOnly);
    $('bar').classList.add('many');
    $('bar').append(mute, only, cam, hang);
    show('call');
    keepAwake();
    updateHint();
    lastResultAt = Date.now();
    attachMeter();
    startMonitor();
    // Activación automática: repetir al inicio el cambio de micrófono que habilita el reconocimiento en Android
    setTimeout(() => { if (role === 'host') cycleMic('inicio'); }, 1000);
  }

  function updateHint(extra){
    const h = $('hint'); if (!h) return;
    if (extra) { h.dataset.warn = '1'; h.style.display = ''; } else delete h.dataset.warn;   // los avisos siempre se ven
    h.textContent = extra || ('Lo que usted dice aparece aquí y en la pantalla de la otra persona. ' + speechModeText() +
      (textOnly ? ' Modo «Solo texto»: la otra persona lee, pero no escucha su voz.' : ''));
  }

  let sentFinals = 0;
  function send(msg){ if (msg.t === 'final' && conn && conn.open) sentFinals++; safeSend(conn, msg); }

  // v4.2: la frase más reciente va ARRIBA y en amarillo; las anteriores bajan en gris.
  // Solo una línea es amarilla: la que se está diciendo («…») o, si ya terminó, la última confirmada.
  function markOld(cap){ cap.querySelectorAll('.line:not(.old)').forEach(l => l.classList.add('old')); }
  function addFinalLine(cap, interim, text, max){
    markOld(cap);
    const d = document.createElement('div'); d.className = 'line'; d.textContent = text;   // siempre texto plano
    interim.after(d);
    const lines = cap.querySelectorAll('.line');
    if (lines.length > max) lines[lines.length - 1].remove();
    scheduleClear(d, text);
  }
  // v4.12: la frase terminada se borra sola según su largo, con criterios de guías de subtitulado:
  //  - 12 caracteres por segundo (regla de los seis segundos; más lento que los 14 c/s sugeridos para adultos mayores);
  //  - mínimo 2 s (pauta de subtitulado para personas sordas o con pérdida auditiva: al menos 2 s por línea);
  //  - máximo 7 s (duración máxima por subtítulo de Netflix y la BBC).
  // Si usted vuelve a hablar antes, la frase nueva la reemplaza como siempre.
  const CLEAR_CPS = 12, CLEAR_MIN_MS = 2000, CLEAR_MAX_MS = 7000;
  let clearTimer = null;
  function clearDelay(text){
    const chars = String(text).trim().length;
    return Math.min(CLEAR_MAX_MS, Math.max(CLEAR_MIN_MS, Math.round(chars / CLEAR_CPS * 1000)));
  }
  function scheduleClear(line, text){
    clearTimeout(clearTimer);
    clearTimer = setTimeout(() => {
      if (!line.isConnected) return;
      line.classList.add('fade');
      setTimeout(() => line.remove(), 400);
    }, clearDelay(text));
  }
  function showInterim(t){
    const el = $('interim'); if (!el) return;
    if (t) markOld($('captions'));
    el.textContent = t;
    fitCurrent();
  }
  // Si la frase actual es tan larga que no cabe, se muestran sus últimas palabras («… »), nunca se corta lo nuevo
  function fitCurrent(){
    const cap = $('captions'); if (!cap) return;
    cap.scrollTop = 0;
    const el = cap.querySelector('.interim:not(:empty)') || cap.querySelector('.line:not(.old)');
    if (!el) return;
    const max = cap.getBoundingClientRect().bottom - el.getBoundingClientRect().top - 12;
    if (max <= 0 || el.offsetHeight <= max) return;
    const words = el.textContent.replace(/^… /, '').split(' ');
    while (words.length > 1 && el.offsetHeight > max) { words.shift(); el.textContent = '… ' + words.join(' '); }
  }
  // v4.4: puntuación para quien lee. El reconocimiento de Google entrega puntos, comas y signos cuando
  // el teléfono lo permite; aquí se completa lo propio del español y lo que falte:
  //  - mayúscula inicial;
  //  - signos de apertura «¿» y «¡» (Google suele entregar solo «?» y «!»);
  //  - si la frase llega sin ningún signo: «¿…?» cuando empieza con una palabra interrogativa con tilde,
  //    o punto final en los demás casos (solo en frases terminadas, no en la que se está diciendo).
  // Palabras que casi siempre inician una pregunta («qué» y «cuánto» se excluyen: suelen ser exclamaciones, «¡qué rico!»)
  const INTERROG = /^(cómo|cuándo|dónde|adónde|por qué|quién|quiénes|cuál|cuáles)(?=[\s,]|$)/i;
  const ASKWORD = /,\s+((?:qué|cómo|cuándo|dónde|adónde|por qué|quién|quiénes|cuál|cuáles|cuánto|cuánta|cuántos|cuántas)(?=[\s,]|$))/i;
  function abrirSigno(sent, sign){
    const open = sign === '?' ? '¿' : '¡';
    if (sent.includes(open)) return sent;
    const m = sent.match(ASKWORD);                                 // «Hola mamá, ¿cómo estás?»
    if (sign === '?' && m) return sent.slice(0, m.index) + ', ¿' + sent.slice(m.index).replace(/^,\s+/, '');
    return open + sent;
  }
  // tone (v4.5): entonación medida por la app en la voz: 'q' la voz subió al final (pregunta),
  // 'e' más fuerte y aguda que lo habitual (exclamación). Tiene prioridad sobre el punto final.
  function puntuar(t, final, tone){
    t = String(t || '').replace(/\s+/g, ' ').trim();
    if (!t) return t;
    t = t.replace(/\s+([.,;:!?])/g, '$1');                         // sin espacio antes de los signos
    const parts = t.match(/.+?(?:[.!?…]+(?=\s|$)|$)/g) || [t];     // oraciones con su signo final (no corta «5.30»)
    const out = parts.map((p, i) => {
      let x = p.trim(); if (!x) return '';
      if (final && i === parts.length - 1 && (tone === 'q' || tone === 'e')) {
        const sign = tone === 'q' || INTERROG.test(x.replace(/^[¿¡]/, '')) ? '?' : '!';   // «cómo estás» dicho fuerte sigue siendo pregunta
        if (!/[?!]$/.test(x)) x = x.replace(/[.…]+$/, '') + sign;
      }
      const end = x.match(/[.!?…]+$/);
      if (end && /[?!]/.test(end[0])) x = abrirSigno(x, end[0].includes('?') ? '?' : '!');
      else if (!end && final && i === parts.length - 1) x = INTERROG.test(x.replace(/^[¿¡]/, '')) ? abrirSigno(x + '?', '?') : x + '.';
      return x.replace(/^([¿¡]?)(\p{Ll})/u, (a, o, c) => o + c.toUpperCase());   // mayúscula al inicio de cada oración
    });
    return out.filter(Boolean).join(' ');
  }

  function hostShowFinal(text){
    const cap = $('captions'), interim = $('interim');
    const h = $('hint'); if (h && !h.dataset.warn) h.style.display = 'none';   // la ayuda se oculta al llegar el primer texto
    addFinalLine(cap, interim, text, MAX_LINES);
    fitCurrent();
  }

  // ---------- Reconocimiento de voz con recuperación automática ----------
  // En Android la llamada puede quedarse con el micrófono y el reconocimiento recibe silencio.
  // Un medidor de volumen sobre el micrófono de la llamada detecta cuando usted habla; si habla
  // y no llega texto, la app suelta y vuelve a tomar el micrófono (lo mismo que hacía el botón).
  const STALL_MS = 4000;          // habla sin texto durante este tiempo: aviso «Esperando texto…»
  const RECOVER_MS = 7000;        // habla sin texto durante este tiempo: cambio automático de micrófono
  const RECOVER_GAP_MS = 10000;   // tiempo mínimo entre dos cambios automáticos
  const SPEECH_RMS = 0.02;        // umbral de volumen considerado voz
  let strategies = [], strat = 0, textOnly = false, audioSender = null;
  let audioCtx = null, analyser = null, meterSrc = null, meterTimer = null;
  let lastResultAt = 0, speechMs = 0, lastCycleAt = 0, failedCycles = 0, stalled = false, cycling = false;
  const diag = { starts: 0, audio: 0, sound: 0, speech: 0, results: 0, noSpeech: 0, cycles: 0, lastErr: '—' };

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
      ' · sin voz ' + diag.noSpeech + ' · recuperaciones ' + diag.cycles + ' · error ' + diag.lastErr + (camInfo ? ' · ' + camInfo : '') + (audioInfo ? ' · ' + audioInfo : '');
  }

  // Medidor de volumen (se procesa en el teléfono; no graba ni envía nada)
  function ensureAudioCtx(){
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch {}
  }
  function attachMeter(){
    try {
      ensureAudioCtx(); if (!audioCtx) return;
      if (meterSrc) { try { meterSrc.disconnect(); } catch {} meterSrc = null; }
      const t = localStream && localStream.getAudioTracks()[0]; if (!t) return;
      if (!analyser) { analyser = audioCtx.createAnalyser(); analyser.fftSize = 1024; }
      meterSrc = audioCtx.createMediaStreamSource(new MediaStream([t]));
      meterSrc.connect(analyser);
    } catch {}
  }
  function level(){
    if (!analyser || !meterSrc) return 0;
    const a = new Float32Array(analyser.fftSize); analyser.getFloatTimeDomainData(a);
    let sum = 0; for (let i = 0; i < a.length; i++) sum += a[i] * a[i];
    return Math.sqrt(sum / a.length);
  }

  function setStalled(on){
    if (stalled === on) return;
    stalled = on;
    send({ t: 'status', s: on ? 'stalled' : 'ok' });
    if (on) setPill('Recuperando subtítulos…', false); else setPill('Subtítulos conectados', true);
  }

  function startMonitor(){
    clearInterval(meterTimer);
    speechMs = 0;
    meterTimer = setInterval(() => {
      if (role !== 'host' || textOnly || !wantRec || cycling) return;
      const t = localStream && localStream.getAudioTracks()[0];
      if (!t || !t.enabled) return;
      if (audioCtx && audioCtx.state === 'suspended') { try { audioCtx.resume(); } catch {} }
      const now = Date.now();
      if (level() > SPEECH_RMS) speechMs += 250; else speechMs = Math.max(0, speechMs - 100);
      const sinceResult = now - lastResultAt;
      if (speechMs >= 1500 && sinceResult > STALL_MS) setStalled(true);
      if (stalled && speechMs >= 2500 && sinceResult > RECOVER_MS && now - lastCycleAt > RECOVER_GAP_MS) {
        failedCycles++;
        if (failedCycles >= 2 && strat < strategies.length - 1) strat++;   // tras un intento fallido, probar otra forma
        if (failedCycles >= 3) updateHint('El reconocimiento de voz se está recuperando con dificultad. Si continúa, toque «Solo texto»: la otra persona leerá lo que usted dice, pero no escuchará su voz.');
        cycleMic('recuperación');
      }
    }, 250);
  }

  function onRecognized(){
    lastResultAt = Date.now(); speechMs = 0;
    if (failedCycles) { failedCycles = 0; updateHint(); }
    setStalled(false);
    if ($('pill').textContent !== 'Subtítulos conectados') setPill('Subtítulos conectados', true);
  }

  // Reconocimiento con el motor nativo de Android (recibe el mismo audio que la llamada)
  let nativeApi = '';
  function renderNativeDiag(){
    const d = $('diag'); if (!d) return;
    d.textContent = 'Diagnóstico (app' + (nrtc ? ', llamada nativa' + (nativeAec === null ? '' : nativeAec ? ', eco: teléfono' : ', eco: WebRTC') : '') + '): ' +
      (nativeEngine || '—') + ' · sesiones ' + diag.starts + ' · voz ' + diag.speech +
      ' · resultados ' + diag.results + ' · enviados ' + sentFinals + ' · entonación ¿? ' + (diag.toneQ || 0) + ' ¡! ' + (diag.toneE || 0) + (diag.flushed ? ' · rescatados ' + diag.flushed : '') + ' · sin voz ' + diag.noSpeech + ' · error ' + diag.lastErr + (nativeApi ? ' · Android API ' + nativeApi : '') + (camInfo ? ' · ' + camInfo : '') + (audioInfo ? ' · ' + audioInfo : '');
  }
  function startNativeRecognition(){
    wantRec = true;
    nativeHandlers.asr = m => {
      if (typeof m.text !== 'string') return;
      let t = m.text.trim();
      diag.results++; renderNativeDiag();
      if (!t) return;
      onRecognized();
      if (m.kind === 'final') {
        // v4.0: no se descartan frases repetidas (antes «sí, sí» dicho dos veces se perdía)
        t = puntuar(t, true, m.tone);
        // v4.6: el registro muestra cómo se midió la entonación de cada frase (para ajustar con evidencia)
        if (typeof m.toneInfo === 'string') clog('Entonación «' + t.slice(0, 40) + '» → ' + (m.tone === 'q' ? 'pregunta' : m.tone === 'e' ? 'exclamación' : 'afirmación') + ' · ' + m.toneInfo.slice(0, 160));
        if (m.tone === 'q') diag.toneQ = (diag.toneQ || 0) + 1;
        if (m.tone === 'e') diag.toneE = (diag.toneE || 0) + 1;
        hostShowFinal(t); send({ t: 'final', text: t.slice(0, MAX_TEXT), seq: Number.isInteger(m.seq) ? m.seq : undefined });
        if (m.flush) diag.flushed = (diag.flushed || 0) + 1;
        showInterim('');
        send({ t: 'interim', text: '' });
      } else {
        t = puntuar(t, false);
        showInterim(t);
        send({ t: 'interim', text: t.slice(-MAX_TEXT) });   // lo más nuevo nunca se corta
      }
    };
    nativeHandlers.state = m => {
      if (m.engine) { nativeEngine = String(m.engine).slice(0, 40); updateHint(); }
      if (m.s === 'listening') { diag.starts++; if ($('pill').textContent === 'Activando subtítulos…') setPill('Subtítulos conectados', true); }
      if (m.s === 'speech') diag.speech++;
      if (m.s === 'error') { diag.lastErr = String(m.err || '?').slice(0, 40); if (m.err === 'no-speech') diag.noSpeech++; }
      if (m.s === 'unsupported') { setPill('Este teléfono no permite subtítulos sin cortar la voz', false); updateHint('Su versión de Android no permite que el reconocimiento de Google use el audio de la llamada. Se necesita Android 13 o superior.'); }
      if (m.s === 'info' && m.detail === 'sin-puntuacion-automatica') clog('Reconocimiento: este teléfono no admite puntuación automática en español; se agrega de forma básica');
      if (m.s === 'info' && /^reinicio-/.test(m.detail || '')) clog('Reconocimiento reiniciado: ' + ({ 'reinicio-sin-respuesta': 'usted hablaba y Google no respondía', 'reinicio-envio-bloqueado': 'el audio no avanzaba hacia Google' }[m.detail] || m.detail));
      if (m.s === 'error' && m.err) clog('Reconocimiento: error ' + m.err);
      if (m.api) nativeApi = m.api;
      renderNativeDiag();
    };
    try { window.PalabraNative.startAsr(LANG); } catch { setPill('No se pudo iniciar el reconocimiento de voz', false); }
  }

  function startRecognition(){
    if (NATIVE && role === 'host') { startNativeRecognition(); return; }
    if (!SR) { setPill('Este navegador no transcribe voz. Use Chrome.', false); return; }
    wantRec = true;
    if (rec) return;
    if (!strategies.length || strat >= strategies.length) { strategies = buildStrategies(); strat = 0; }
    rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onstart = () => { diag.starts++; renderDiag(); };
    rec.onaudiostart = () => { diag.audio++; renderDiag(); };
    rec.onsoundstart = () => { diag.sound++; renderDiag(); };
    rec.onspeechstart = () => { diag.speech++; renderDiag(); };
    rec.onresult = e => {
      diag.results++; onRecognized(); renderDiag();
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i], t = r[0].transcript.trim();
        if (!t) continue;
        if (r.isFinal) {
          if (t !== lastFinal) { lastFinal = t; const f = puntuar(t, true); hostShowFinal(f); send({ t: 'final', text: f.slice(0, MAX_TEXT) }); }
        } else interim += (interim ? ' ' : '') + t;
      }
      interim = puntuar(interim, false);
      showInterim(interim);
      send({ t: 'interim', text: interim.slice(-MAX_TEXT) });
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
        if (strat < strategies.length - 1) strat++;
        setPill('El micrófono está ocupado; reintentando…', false);
      } else if (e.error === 'network') {
        setPill('Transcripción sin internet; reintentando…', false);
      }
    };
    rec.onend = () => {
      const me = rec;
      if (wantRec && role === 'host') setTimeout(() => { if (rec === me) { try { startRecRaw(); } catch {} } }, 300);
      else if (rec === me) rec = null;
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
  }

  function stopRecognition(){
    if (NATIVE && role === 'host') { try { window.PalabraNative.stopAsr(); } catch {} }
    wantRec = false;
    const r = rec; rec = null;
    try { r && r.abort(); } catch {}
    send({ t: 'interim', text: '' });
  }

  function getAudioSender(){
    const pc = call && call.peerConnection;
    if (!pc) return null;
    if (!audioSender) audioSender = pc.getSenders().find(s => s.track && s.track.kind === 'audio') || null;
    return audioSender;
  }
  async function releaseCallMic(){
    const sender = getAudioSender();
    const t = localStream.getAudioTracks()[0];
    try { if (sender) await sender.replaceTrack(null); } catch {}
    if (t) { t.stop(); localStream.removeTrack(t); }
    if (meterSrc) { try { meterSrc.disconnect(); } catch {} meterSrc = null; }
  }
  async function takeCallMic(enabled){
    const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    const t = s.getAudioTracks()[0];
    t.enabled = enabled !== false;
    localStream.addTrack(t);
    const sender = getAudioSender();
    if (sender) await sender.replaceTrack(t);
    attachMeter();
  }
  const wait = ms => new Promise(r => setTimeout(r, ms));

  // Cambio de micrófono: suelta el micrófono de la llamada, deja que el reconocimiento lo tome,
  // y luego lo vuelve a tomar para la llamada (la voz se corta menos de 2 segundos).
  async function cycleMic(reason){
    if (cycling || textOnly || role !== 'host' || !getAudioSender()) return;
    const cur = localStream.getAudioTracks()[0];
    if (cur && !cur.enabled) return;                          // micrófono silenciado por usted: no tocar
    cycling = true; lastCycleAt = Date.now(); speechMs = 0;
    if (reason !== 'inicio') { diag.cycles++; renderDiag(); }
    try {
      stopRecognition();
      await releaseCallMic();
      startRecognition();
      await wait(1200);
      stopRecognition();
      await takeCallMic(true);
      await wait(200);
    } catch {}
    cycling = false;
    lastCycleAt = Date.now();
    if (role === 'host') startRecognition();
    if (reason === 'inicio') setPill('Subtítulos conectados', true);
  }

  // «Solo texto»: libera el micrófono de la llamada para que el reconocimiento de voz lo use siempre.
  async function setTextOnly(on){
    if (!getAudioSender() || cycling) return;
    const btn = $('btnTextOnly');
    stopRecognition();
    if (on) {
      await releaseCallMic();
      textOnly = true; if (btn) btn.textContent = 'Voz y texto';
      setStalled(false);
    } else {
      try { await takeCallMic(true); } catch {}
      textOnly = false; if (btn) btn.textContent = 'Solo texto';
      lastResultAt = Date.now(); failedCycles = 0;
    }
    strategies = buildStrategies(); strat = 0;
    const m = $('btnMute'); if (m) m.textContent = 'Silenciar';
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
    requestAnimationFrame(fitCurrent);
  }

  function setJoinStatus(text, isErr){
    const s = $('joinStatus'); s.textContent = '';
    const span = document.createElement('span'); if (isErr) span.className = 'err'; span.textContent = text; s.appendChild(span);
  }

  // ---------- Quien lee: entrada con reintentos y reconexión automática ----------
  const JOIN_RETRY_MS = 60000;        // al entrar: sigue intentando durante 60 s (por ejemplo, si la otra app está volviendo)
  const REJOIN_RETRY_MS = 120000;     // si se corta la llamada: intenta volver a entrar durante 2 min
  const RETRY_GAP_MS = 5000;
  const ATTEMPT_TIMEOUT_MS = 20000;   // plazo de cada intento
  let guestCode = null, guestPin = null, retryTimer = null, retryUntil = 0, guestByeReceived = false;

  async function startGuest(code, opts){
    opts = opts || {};
    const pin = opts.pin || ($('pinIn').value || '').replace(/\D/g, '');
    if (pin.length !== 4) { setJoinStatus('Escriba la clave de 4 números que le enviaron.', true); $('pinIn').focus(); return; }
    if (role && !opts.retry) return;
    if (!opts.retry) { guestCode = code; guestPin = pin; retryUntil = Date.now() + JOIN_RETRY_MS; }
    role = 'guest';
    if (!opts.retry) {
      clog('── Entrando a la sala ' + code + ' · Versión ' + APP_VERSION + (NATIVE ? ' (app)' : ' (navegador)'));
      setJoinStatus('Pidiendo acceso a cámara y micrófono…');
      try { if (!localStream) localStream = await getMedia(); }
      catch (e) { role = null; setJoinStatus(mediaError(e), true); return; }
      clog('Cámara y micrófono: concedidos');
      if (NATIVE) { try { window.PalabraNative.startCallService(); } catch {} }
    } else {
      clog('Nuevo intento de entrada a la sala ' + code + (opts.rejoin ? ' (reconexión)' : ''));
    }
    setJoinStatus(opts.rejoin ? 'Se perdió la conexión. Reconectando…' : opts.retry ? 'Esperando la llamada… (reintentando)' : 'Conectando…');

    const hostId = ID_PREFIX + code;
    const p = new Peer(PEER_OPTS);
    peer = p;
    let step = 'conectando al servidor', done = false, authed = false;
    const cleanup = () => {
      clearTimeout(guard);
      if (peer === p) { peer = null; conn = null; call = null; }
      try { p.destroy(); } catch {}
    };
    // Falla definitiva: se muestra el mensaje y se detiene
    const fail = text => {
      if (done) return; done = true;
      clog('FALLA en el paso «' + step + '»: ' + text);
      cleanup(); role = null; clearTimeout(retryTimer);
      if (NATIVE) { try { window.PalabraNative.stopCallService(); } catch {} }
      setJoinStatus(text, true);
    };
    // Falla transitoria: se reintenta solo mientras quede tiempo
    const retry = (why, finalText) => {
      if (done) return; done = true;
      if (Date.now() + RETRY_GAP_MS < retryUntil) {
        clog('Intento fallido en el paso «' + step + '» (' + why + ') → nuevo intento en ' + (RETRY_GAP_MS / 1000) + ' s');
        cleanup();
        setJoinStatus(opts.rejoin ? 'Se perdió la conexión. Reconectando…' : 'Esperando la llamada… (reintentando)');
        retryTimer = setTimeout(() => { if (role === 'guest') startGuest(code, { pin, retry: true, rejoin: opts.rejoin }); }, RETRY_GAP_MS);
      } else {
        done = false; fail(finalText);
      }
    };
    p.on('error', err => {
      clog('Servidor: error «' + err.type + '» ' + (err.message || ''));
      if ($('call').classList.contains('on') && authed) return;
      if (err.type === 'peer-unavailable') retry('la sala no respondió', 'La llamada no está disponible o ya terminó.');
      else retry('error ' + err.type, 'Error de conexión: ' + err.type);
    });
    p.on('disconnected', () => clog('Servidor: desconectado'));
    const guard = setTimeout(() => {
      if (!authed && peer === p) retry('sin respuesta en ' + (ATTEMPT_TIMEOUT_MS / 1000) + ' s', 'No se pudo conectar. La llamada no está disponible o ya terminó.');
    }, ATTEMPT_TIMEOUT_MS);
    p.on('open', id => {
      clog('Servidor: conectado como …' + shortId(id));
      step = 'solicitando la sala ' + code;
      clog('Solicitando conexión a la sala ' + code);
      const c = p.connect(hostId, { reliable: true });
      conn = c;
      watchIce(c, 'Canal', st => { if (st === 'failed' && authed && conn === c) guestLost('canal sin conexión'); });
      c.on('error', e => clog('Canal: error ' + (e && (e.type || e.message) || e)));
      c.on('open', () => { step = 'esperando respuesta a la clave'; clog('Canal abierto → clave enviada'); safeSend(c, { t: 'auth', pin }); });
      c.on('data', msg => {
        if (!msg || typeof msg.t !== 'string') return;
        if (!authed) {
          if (msg.t === 'auth-ok') {
            authed = true; clearTimeout(guard); guestByeReceived = false; lastCapSeq = 0; directCapAt = 0;
            safeSend(c, { t: 'cam', on: true });          // su cámara se envía siempre
            step = 'iniciando la llamada';
            clog('Clave aceptada → iniciando llamada');
            const k = webLink(c, true, s => { if (call !== k) return; clog('Llamada: video y audio recibidos'); enterCallGuest(); attachRemote(s); }, st => {
              if (call !== k) return;
              if (st === 'disconnected') setPill('Conexión inestable…', false);
              if (st === 'connected') setPill('Subtítulos activos', true);
              if (st === 'failed') guestLost('llamada sin conexión');
            });
            call = k;
          } else if (msg.t === 'auth-fail') {
            fail('Clave incorrecta. Revísela e intente de nuevo.');
          } else if (msg.t === 'reject') {
            // Al reconectar, la otra pantalla puede no haber notado aún el corte: se reintenta
            if (opts.rejoin) retry('la sala aún figura ocupada', 'Esta llamada ya está en curso con otra persona.');
            else fail('Esta llamada ya está en curso con otra persona.');
          }
          return;
        }
        if (msg.t === 'bye') { guestByeReceived = true; clog('La otra persona colgó'); hangUp(); return; }
        if (msg.t === 'sig') { if (call && call.onSignal) call.onSignal(msg); return; }
        onCaption(msg);
      });
      c.on('open', () => setPill('Subtítulos activos', true));
      c.on('close', () => {
        clog('Canal cerrado');
        if (authed && conn === c && role === 'guest') { if (guestByeReceived) hangUp(); else guestLost('canal cerrado'); }
      });
    });
  }

  // Se perdió la conexión durante la llamada: quien lee vuelve a entrar sola, con la misma sala y clave
  function guestLost(reason){
    if (role !== 'guest' || !guestCode) return;
    if (!conn && !call) return;
    clog('Conexión perdida (' + reason + ') → reconectando sola');
    const c0 = conn, k0 = call, p0 = peer;
    conn = null; call = null; peer = null;
    try { c0 && c0.close(); } catch {}
    try { k0 && k0.close(); } catch {}
    try { p0 && p0.destroy(); } catch {}
    clearInterval(camTimer); clearInterval(micTimer);
    show('join');
    setJoinStatus('Se perdió la conexión. Reconectando…');
    retryUntil = Date.now() + REJOIN_RETRY_MS;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { if (role === 'guest') startGuest(guestCode, { pin: guestPin, retry: true, rejoin: true }); }, 2000);
  }

  // Quien lee ve si su micrófono está enviando sonido
  let micTimer = null;
  function startMicIndicator(){
    clearInterval(micTimer);
    let an = null;
    try {
      const t = localStream && localStream.getAudioTracks()[0];
      const ctx = ensureOutCtx();
      if (t && ctx) { an = ctx.createAnalyser(); an.fftSize = 1024; ctx.createMediaStreamSource(new MediaStream([t])).connect(an); }
    } catch {}
    let peak = 0;
    micTimer = setInterval(() => {
      const el = $('micInfo'); if (!el) { clearInterval(micTimer); return; }
      const t = localStream && localStream.getAudioTracks()[0];
      if (!t || t.readyState !== 'live') { el.textContent = 'Su micrófono: no disponible'; return; }
      if (an) peak = Math.max(rms(an), peak * 0.6);
      el.textContent = 'Su micrófono: ' + (peak > 0.01 ? 'enviando sonido' : 'en silencio');
    }, 500);
  }

  function enterCallGuest(){
    if ($('call').classList.contains('on')) return;
    $('videos').classList.add('guest');
    $('videos').classList.toggle('selfoff', !guestCamOn);
    $('localVideo').srcObject = localStream;
    $('captions').style.removeProperty('--cap-size');
    $('captions').innerHTML = '<div class="micinfo" id="micInfo"></div><div class="interim" id="interim"></div>';
    startMicIndicator();
    applySize();
    $('bar').innerHTML = ''; $('bar').classList.remove('many');
    const minus = document.createElement('button'); minus.textContent = 'A−'; minus.setAttribute('aria-label', 'Letra más chica');
    const plus = document.createElement('button'); plus.textContent = 'A+'; plus.setAttribute('aria-label', 'Letra más grande');
    const lbl = document.createElement('span'); lbl.className = 'sizeLbl'; lbl.textContent = 'Tamaño de letra';
    minus.onclick = () => { capSize -= 4; applySize(); };
    plus.onclick = () => { capSize += 4; applySize(); };
    const hang = document.createElement('button'); hang.className = 'hang'; hang.textContent = 'Colgar'; hang.onclick = hangUp;
    const cam = document.createElement('button'); cam.id = 'btnCam'; cam.className = 'cambtn';
    cam.onclick = () => setGuestCam(!guestCamOn);
    $('bar').append(minus, plus, cam, hang);          // v4.8: sin la etiqueta, para que quepan los cuatro botones
    $('bar').classList.add('many', 'guestbar');
    updateCamBtn();
    show('call');
    keepAwake();
  }

  // Subtítulo directo desde la app de quien habla (texto sin puntuar: se puntúa aquí, con la misma regla)
  let directCapAt = 0, lastCapSeq = 0;
  function onDirectCaption(data){
    if (typeof data !== 'string' || data.length > 4000) return;
    let m; try { m = JSON.parse(data); } catch { return; }
    if (!m || (m.t !== 'final' && m.t !== 'interim') || typeof m.text !== 'string') return;
    directCapAt = Date.now();
    const tone = m.tone === 'q' || m.tone === 'e' ? m.tone : '';
    onCaption({ t: m.t, text: puntuar(m.text.slice(0, MAX_TEXT), m.t === 'final', tone), seq: m.seq, direct: true });
  }
  function onCaption(msg){
    // La misma frase puede llegar por los dos caminos: se muestra una sola vez (número de frase)
    if (msg.t === 'final' && Number.isInteger(msg.seq)) { if (msg.seq <= lastCapSeq) return; lastCapSeq = msg.seq; }
    if (msg.t === 'interim' && !msg.direct && Date.now() - directCapAt < 3000) return;
    if (msg.t === 'status') {
      if (msg.s === 'stalled') setPill('Esperando texto…', false);
      else if (msg.s === 'ok') setPill('Subtítulos activos', true);
      return;
    }
    if ((msg.t !== 'final' && msg.t !== 'interim') || typeof msg.text !== 'string') return;
    const text = msg.t === 'interim' ? msg.text.slice(-MAX_TEXT) : msg.text.slice(0, MAX_TEXT);
    const cap = $('captions'), interim = $('interim'); if (!interim) return;
    if (text && $('pill').textContent !== 'Subtítulos activos') setPill('Subtítulos activos', true);
    if (msg.t === 'final') {
      if (!text) return;
      addFinalLine(cap, interim, text, MAX_LINES);
      interim.textContent = '';
      fitCurrent();
    } else {
      showInterim(text);
    }
  }

  // ---------- Arranque ----------
  document.querySelectorAll('.logcopy').forEach(b => b.addEventListener('click', async () => {
    const text = 'Registro Palabra Clara ' + APP_VERSION + '\n' + logLines().join('\n');
    try { await navigator.clipboard.writeText(text); b.textContent = 'Copiado'; setTimeout(() => { b.textContent = 'Copiar registro'; }, 2000); return; } catch {}
    if (NATIVE && typeof window.PalabraNative.share === 'function') { try { window.PalabraNative.share(text); } catch {} }
  }));
  $('btnHost').onclick = () => startHost();
  $('btnCancel').onclick = hangUp;
  $('pinIn').addEventListener('input', () => { $('pinIn').value = $('pinIn').value.replace(/\D/g, '').slice(0, 4); });
  const params = new URLSearchParams(location.search);
  const sala = (params.get('sala') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (sala) {
    show('join');
    if (!NATIVE && /Android/i.test(navigator.userAgent)) {
      const a = document.createElement('a');
      a.className = 'appbtn';
      a.href = 'intent://sala?c=' + sala + '#Intent;scheme=palabraclara;package=' + ANDROID_PACKAGE +
        ';S.browser_fallback_url=' + encodeURIComponent(location.href) + ';end';
      a.textContent = 'Abrir en la app Palabra Clara';
      const pa = document.createElement('p'); pa.className = 'small'; pa.textContent = 'Si tiene la app instalada, tóquelo. Si no, escriba la clave aquí abajo.';
      const lead = document.querySelector('#join .lead');
      lead.before(a, pa);
    }
    $('btnJoin').onclick = () => startGuest(sala);
    $('pinIn').addEventListener('keydown', e => { if (e.key === 'Enter') startGuest(sala); });
  }
  if (!NATIVE && isLocalPage()) {
    $('homeStatus').innerHTML = '<span class="err">Este archivo se abrió desde el teléfono, no desde internet. Abra la app desde su enlace https en Chrome.</span>';
  }
})();
