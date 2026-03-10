# Exportador de Respuestas de Microsoft Forms

## Archivos que si se suben al repositorio
- `export_forms_responses.js`
- `package.json`
- `package-lock.json`
- `forms-export.config.example.json`
- `README.md`
- `.gitignore`

## Archivo que no se debe subir
- `forms-export.config.json`

Ese archivo contiene la URL real del formulario y esta ignorado por Git.

## Que hace
El script abre la vista de resultados de un formulario en Microsoft Forms, filtra por encuestado y exporta cada respuesta encontrada a PDF.

Los PDFs se guardan automaticamente en:

`Formularios [Nombre del encuestado]`

Cada PDF se nombra asi:

`Id del caso - Categorias Mexico - Cobertura a la fecha.pdf`

Ademas, el script genera `export-manifest.json` dentro de esa carpeta.

## Configuracion obligatoria antes de usarlo
1. Copia `forms-export.config.example.json`.
2. Renombra la copia a `forms-export.config.json`.
3. Abre `forms-export.config.json`.
4. Pega la URL real de resultados de Microsoft Forms en `startUrl`.

Ejemplo:

```json
{
  "startUrl": "https://forms.office.com/Pages/DesignPageV2.aspx?..."
}
```

Sin ese archivo el script no arranca.

## Requisitos
- Node.js
- Microsoft Edge
- acceso al formulario
- sesion iniciada en Edge con la cuenta correcta

## Instalacion
```bash
npm install
```

## Uso
```bash
npm run export:forms
```

El script pide:
- `Encuestado a exportar`
- `ID de respuesta de Forms desde el que quieres exportar [todos]`

Si dejas vacio el ID, exporta todo el historial de ese encuestado.
Si escribes por ejemplo `500`, exporta solo respuestas con `responseId >= 500`.

## Como funciona
1. Lee `startUrl` desde `forms-export.config.json`.
2. Se conecta a Edge por CDP en `http://127.0.0.1:9222`.
3. Si Edge no esta expuesto, intenta abrirlo automaticamente con tu perfil `Default`.
4. Ubica una pestaña de Forms util o abre una nueva.
5. Lee el `responseId` real desde el campo `Encuestado` del encabezado.
6. Si diste un ID minimo, salta cerca de ese punto y sigue hacia respuestas mas nuevas.
7. Cuando encuentra una respuesta valida del encuestado, la exporta de inmediato.

## Partes importantes del script
- `getConfig()`: lee y valida `forms-export.config.json`.
- `getStartUrl()`: devuelve la URL configurada del formulario.
- `connectToBrowser()`: abre o reutiliza Edge con CDP.
- `getFormsPage()`: obtiene la pestaña de trabajo en Forms.
- `readResponse()`: lee `responseId`, encuestado, `caseId`, categoria, fecha y `ridx`.
- `collectAndExportResponsesFromId()`: exporta respuestas desde un ID minimo.
- `collectAndExportAllResponses()`: exporta todo el historial del encuestado.
- `exportCurrentResponse()`: genera el PDF y arma el manifiesto.

## Que se puede ajustar
- Cambiar formulario: edita `forms-export.config.json`, no el script.
- Cambiar nombre de carpeta: modifica `buildOutputDir()`.
- Cambiar nombre del PDF: modifica `buildPdfName()`.
- Cambiar campos extraidos: ajusta `readResponse()` y `extractField()`.

## Notas
- El filtro usa el `ID de respuesta de Forms`, no el `LAT-xxxxx` de Jira.
- Si Forms cambia su interfaz o sus etiquetas, habra que ajustar los selectores y textos del script.
