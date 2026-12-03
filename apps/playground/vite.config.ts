import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react-swc'
import { owcGateway } from '../../packages/gateway/src/vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    // Gives the container real TCP and DNS through this machine (databases, brokers, any host): off unless OWC_GATEWAY=1, and then only
    // public addresses are reachable until OWC_GATEWAY_ALLOW / OWC_GATEWAY_ALLOW_HOST say otherwise (docs/external-databases.md).
    owcGateway({ enabled: ['1', 'true', 'on'].includes(process.env.OWC_GATEWAY ?? '') }),
  ],
  // A host that boots this runtime provisions cross-origin isolation; the
  // coep value is fixed at first boot and cannot change on a later reboot.
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp'
    }
  },
  preview: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp'
    }
  },
  optimizeDeps: {
    exclude: ['quickjs-emscripten']
  },
  resolve: {
    alias: {
      // Add this if you need to resolve WASM files
      'quickjs-emscripten-module': 'quickjs-emscripten/dist/quickjs.wasm'
    }
  },
  assetsInclude: ['**/*.wasm']
})
