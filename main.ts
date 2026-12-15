// Entrypoint required by the kit (`node main.ts`). All logic lives in
// main.mjs so Node's type-stripping only touches this one line and the
// real code loads as plain ESM with no transform cost at startup.
import './main.mjs';
