import react from '@vitejs/plugin-react'
import { readdirSync, readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import { FONTS } from './src/fonts.js'

// OCR and font files are served at fixed names: tesseract.js builds its
// language file's URL itself, so it can't take a hashed asset name. pdf.js
// likewise loads its image decoders and standard fonts by directory URL.
const dir = (served, from) =>
  Object.fromEntries(readdirSync(from).map((f) => [`${served}/${f}`, `${from}/${f}`]))
const FILES = {
  ...dir('pdfjs/wasm', 'node_modules/pdfjs-dist/wasm'),
  ...dir('pdfjs/standard_fonts', 'node_modules/pdfjs-dist/standard_fonts'),
  ...dir('pdfjs/iccs', 'node_modules/pdfjs-dist/iccs'),
  'tesseract/worker.min.js': 'node_modules/tesseract.js/dist/worker.min.js',
  'tesseract/tesseract-core-simd-lstm.wasm.js': 'node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js',
  'tesseract/eng.traineddata.gz': 'node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
  ...Object.fromEntries(FONTS.map((f) => [`fonts/${f.file}`, f.src])),
  // typed signatures; not a scan-matching candidate, so not in FONTS
  'fonts/DancingScript_400Regular.ttf': 'node_modules/@expo-google-fonts/dancing-script/400Regular/DancingScript_400Regular.ttf',
}
const types = { js: 'text/javascript', ttf: 'font/ttf', wasm: 'application/wasm' }
const staticFiles = {
  name: 'static-files',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const file = FILES[req.url?.slice(1).split('?')[0]]
      if (!file) return next()
      res.setHeader('Content-Type', types[file.split('.').pop()] ?? 'application/octet-stream')
      res.end(readFileSync(file))
    })
  },
  generateBundle() {
    for (const [fileName, file] of Object.entries(FILES))
      this.emitFile({ type: 'asset', fileName, source: readFileSync(file) })
  },
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), staticFiles],
  build: {
    rollupOptions: {
      // the landing, task and legal pages are plain HTML at the top level; the editor lives at /app/
      input: [...readdirSync('.').filter((f) => f.endsWith('.html')), 'app/index.html'],
    },
  },
})
