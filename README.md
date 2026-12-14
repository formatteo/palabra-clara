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

Respaldo de la versión anterior: rama `respaldo-v1.5`.
