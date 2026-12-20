// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
declare global {
  namespace App {
    // interface Error {}
    // interface Locals {}
    // interface PageData {}
    // interface PageState {}
    // interface Platform {} — adapter-cloudflare >= 8 removed `event.platform`;
    // use the `cloudflare:workers` module (see src/cloudflare-workers.d.ts).
  }
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface ImportMetaEnv {
  readonly VITE_PR_NUMBER?: string;
}

export {};
