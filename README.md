# Palabra Clara

Videollamada con subtítulos para personas con discapacidad auditiva. Quien habla inicia la llamada y comparte el enlace y la clave; lo que dice se transcribe y aparece en letra grande en la pantalla de la otra persona.

Requisitos: Chrome (Android) y abrir la app desde su enlace https.

## Controles de seguridad (v2.0)

- Sala de un solo uso con clave de 4 números; solo una persona puede entrar y la sala se cierra al colgar.
- Bloqueo de terceros: rechaza conexiones adicionales y cambia enlace y clave tras 5 intentos fallidos.
- Librería PeerJS 1.5.5 incluida en el repositorio (sin CDN externo).
- Política de seguridad de contenido (CSP) y `no-referrer`.
- Reconocimiento de voz en el teléfono cuando Chrome lo permite; si no, servicio de Google (se indica en pantalla).
- Subtítulos mostrados solo como texto plano y con largo máximo.

Respaldos: ramas `respaldo-v1.5` y `respaldo-v2.0`.

## v2.1

- Si no llegan subtítulos en 12 s, prueba otras formas de reconocimiento y muestra una línea de diagnóstico.
- Botón «Solo texto»: libera el micrófono de la llamada para que el reconocimiento funcione; la otra persona lee, pero no escucha la voz.

## v2.3

- Activación automática de subtítulos al iniciar la llamada (cambio de micrófono automático en Android).
- Recuperación automática: si usted habla y no llega texto, la app vuelve a habilitar el reconocimiento sola.
- La otra persona ve «Esperando texto…» mientras los subtítulos se recuperan.
- Respaldo de la versión anterior: rama `respaldo-v2.2`.

## App nativa Android (v3.0)

- Carpeta `android/`: app en Kotlin que muestra la misma app web (incluida en el APK) y capta el micrófono una sola vez.
- El mismo audio va a la llamada y al reconocimiento de voz de Google (`EXTRA_AUDIO_SOURCE`, Android 13 o superior), sin conflicto de micrófono.
- GitHub Actions compila el APK y lo publica en la sección Releases (`apk-prueba`).
- Respaldo de la versión anterior: rama `respaldo-v2.3`.

## v3.1

- Diagnóstico de cámara en pantalla y reintento automático si la cámara entrega imagen negra.
- Botones «Cámara» (delantera/trasera) y «Altavoz/Auricular» en la app.
- Botón grande «Abrir en la app Palabra Clara» al abrir el enlace en Chrome de Android.
- Respaldo de la versión anterior: rama `respaldo-v3.0`.

## v3.2 (pruebas de sonido)

- Indicador «audio recibido» en el diagnóstico de quien habla.
- Botón «Probar sonido» (dos tonos: elemento de audio y Web Audio) y botón «Salida» con tres modos: normal, Web Audio y multimedia.
- Quien lee ve «Su micrófono: enviando sonido / en silencio».
- Respaldo de la versión anterior: rama `respaldo-v3.1`.

## v3.3

- En la app, la voz de la otra persona se reproduce por defecto con la salida «multimedia» (la única que funcionó en la prueba real).
- El indicador «audio recibido» usa las estadísticas de la conexión (el medidor anterior marcaba «sin señal» aunque el audio llegaba).
- Se quitó el botón «Altavoz»; «Salida» permite volver al modo llamada si fuera necesario.
- Respaldo de la versión anterior: rama `respaldo-v3.2`.

## v3.4 (registro de conexión)

- Registro de conexión con hora en las pantallas de espera, de entrada y de llamada, con botón «Copiar registro».
- Registra servidor, desconexiones, reconexiones, cambios de sala, solicitudes, clave, estados ICE, llamada, errores y paso a segundo plano de la app.
- Solo registra: no cambia la lógica de conexión.
- Respaldo de la versión anterior: rama `respaldo-v3.3`.

## v3.5 (correcciones basadas en el registro de conexión)

- App Android: servicio en primer plano con notificación fija mientras la sala está abierta o hay llamada (Android no detiene la app en segundo plano).
- Reconexión al servidor con el MISMO código de sala, con espera creciente (1–10 s) y reconexión inmediata al volver a la app. Ya no se crea una sala nueva ni se destruye la conexión al reconectar.
- El plazo para recibir la clave cuenta desde que el canal está abierto.
- Quien contesta reintenta sola durante 60 s al entrar y durante 2 min si se corta la llamada; quien llama vuelve a la espera con el mismo enlace y clave.
- Al colgar se envía «bye» para distinguir un corte de un cuelgue intencional.
- Respaldo de la versión anterior: rama `respaldo-v3.4`.

## v4.0 (llamada nativa con cancelación de eco)
- En la app Android, quien habla usa una llamada nativa (WebRTC de Android, biblioteca `io.getstream:stream-webrtc-android`) en modo «llamada» del teléfono, con cancelación de eco y supresión de ruido. Ambos pueden hablar al mismo tiempo.
- El reconocimiento de voz recibe el mismo audio del micrófono ya sin eco: solo se transcribe la voz de quien habla.
- La negociación de la llamada (oferta, respuesta y candidatos) viaja por el canal de datos, que solo existe después de validar la clave. El servidor de señalización ya no recibe llamadas.
- Quien lee sigue usando Chrome (o la app) sin cambios en su forma de entrar.
- Transcripción: ya no se descartan frases repetidas; la última frase parcial se entrega si el reconocimiento se corta; el audio se conserva mientras el reconocimiento se reinicia.
- Quien lee conserva hasta 300 frases y puede subir a releer; el botón «Ir a lo último» vuelve al final.
- Si la llamada nativa no está disponible en el teléfono, la app usa el modo anterior (v3.5).
