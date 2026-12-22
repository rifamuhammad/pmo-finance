/// <reference types="vite/client" />

declare module 'vue' {
  interface ComponentCustomProperties {
    /** Nama tampil unit PMO dari objek unit atau kodenya. Lihat utils/unitName.ts. */
    $unit: typeof import('./utils/unitName').unitName;
  }
}
export {};
