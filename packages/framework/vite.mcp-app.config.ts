import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'

export default defineConfig({
  plugins: [viteSingleFile()],
  build: {
    outDir: 'dist-mcp-app',
    emptyOutDir: true,
    rollupOptions: {
      input: 'src/mcp-app-ui/entry.html',
    },
  },
})
