# WhatsApp Group Extractor — MVP 0.1

Extensión privada de Chrome para seleccionar grupos visibles en WhatsApp Web y exportar participantes a un libro Excel con:
- Hoja `Todos` (consolidación opcional de números repetidos).
- Una hoja por grupo seleccionado.
- Hoja `Estado` con errores detectados durante la lectura.

## Requisitos
- Google Chrome o Chromium.
- Node.js 20+ y pnpm.
- WhatsApp Web abierto y sesión iniciada.

## Preparación
En la carpeta del proyecto:

```bash
pnpm install
pnpm run prepare:vendor
```

## Instalar en Chrome
1. Abre `chrome://extensions`.
2. Activa **Modo de desarrollador**.
3. Pulsa **Cargar descomprimida**.
4. Selecciona la carpeta `whatsapp-extractor-mvp`.
5. Abre o recarga `https://web.whatsapp.com/`.
6. Pulsa el icono de la extensión y selecciona **Detectar grupos**.

## Limitaciones conocidas del MVP
- WhatsApp Web no ofrece una API pública para enumerar participantes. Esta versión inspecciona el DOM visible y sus selectores pueden requerir ajustes cuando WhatsApp cambie su interfaz.
- La detección inicial solo encuentra chats que estén cargados en la lista lateral y que la heurística identifique como grupos. Desplázate por la lista y vuelve a detectar para cargar más.
- La lectura de participantes intenta recorrer el panel visible, pero no garantiza recuperar todos los miembros en todos los diseños o tamaños de ventana.
- Algunos participantes pueden aparecer solo con nombre, sin número accesible. No se inventan números.
- Prueba primero con un grupo pequeño y verifica manualmente el Excel antes de usarlo para trabajo.
- La extensión no envía mensajes, no inicia conversaciones y no usa endpoints privados.
- Usa los datos únicamente para fines laborales legítimos y respeta las expectativas de privacidad de los integrantes.

## Próxima iteración recomendada
Mejorar la detección de grupos con el DOM actual de WhatsApp Web, añadir progreso por grupo y permitir revisar/editar los resultados antes de exportar.
