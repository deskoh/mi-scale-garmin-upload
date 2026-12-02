import { garminProxy } from '@mi-scale/garmin/vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { defineConfig } from 'vite';

// `pnpm dev`        -> http://localhost:5173 (localhost counts as a secure context)
// `pnpm dev:phone`  -> https://<lan-ip>:5173 with a self-signed cert, for testing on Android Chrome
export default defineConfig(({ mode }) => ({
  plugins: [garminProxy(), ...(mode === 'https' ? [basicSsl()] : [])],
}));
