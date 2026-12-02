// Vite plugin: mounts the Garmin pass-through proxy on the dev and preview servers.

import type { Plugin } from 'vite';
import { garminProxyMiddleware } from './node.ts';
import type { GarminProxyOptions } from './proxy.ts';

export function garminProxy(options: GarminProxyOptions = {}): Plugin {
  const middleware = garminProxyMiddleware(options);
  return {
    name: 'garmin-proxy',
    configureServer: (server) => void server.middlewares.use(middleware),
    configurePreviewServer: (server) => void server.middlewares.use(middleware),
  };
}
