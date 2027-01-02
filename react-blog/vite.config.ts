import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig(({ isSsrBuild }) => ({
  plugins: [react()],
  assetsInclude: ['**/*.md'],
  base: '/',
  build: { copyPublicDir: !isSsrBuild },
  ssr: { noExternal: ['react-syntax-highlighter'] },
}))
